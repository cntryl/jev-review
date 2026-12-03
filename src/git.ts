import { execFile, spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { promisify } from "node:util";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { hunkHeader, patchPaths } from "./diff.js";
import { JevReviewError } from "./error.js";
import { splitUtf8 } from "./text.js";
import type { Exclusion, ReviewContext, SourceFile, Truncation } from "./types.js";

const execFileAsync = promisify(execFile);

interface GitContextOptions {
  repository: string;
  base: string;
  head: string;
  diffFile?: string;
  includeDiff: boolean;
  files: string[];
  contracts: string[];
  maxFileBytes: number;
  maxDiffBytes: number;
  maxFileChunks: number;
  exclude?: string[];
  includeGenerated?: boolean;
}

async function git(repository: string, args: string[], input?: string): Promise<string> {
  try {
    const command = execFileAsync("git", ["-C", repository, ...args], {
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30_000,
    });
    if (input !== undefined && command.child.stdin) {
      // Git's exit status is authoritative if it closes stdin while returning an error.
      command.child.stdin.on("error", () => {});
      command.child.stdin.end(input);
    }
    return (await command).stdout;
  } catch (error) {
    throw new JevReviewError(`git ${args.join(" ")} failed`, { cause: error });
  }
}

async function gitOptional(repository: string, args: string[]): Promise<string | null> {
  try {
    return await git(repository, args);
  } catch {
    return null;
  }
}

async function collectFile(
  repository: string,
  file: string,
  maxBytes: number,
  maxChunks: number,
  head?: string,
): Promise<SourceFile[]> {
  try {
    const [raw, fileTruncated] = head
      ? await readBoundedGit(repository, ["show", `${head}:${file}`], maxBytes * maxChunks)
      : await readBoundedUtf8(path.resolve(repository, file), maxBytes * maxChunks);
    const [contents, chunkTruncated] = splitUtf8(raw, maxBytes, maxChunks);
    const truncated = fileTruncated || chunkTruncated;
    return contents.map((content, index) => ({
      path: file,
      content,
      truncated: truncated && index === contents.length - 1,
      part: index + 1,
      parts: contents.length + (truncated ? 1 : 0),
    }));
  } catch (error) {
    throw new JevReviewError(`unable to read source file '${file}'`, { cause: error });
  }
}

export async function gitWorktree(repository: string): Promise<string | undefined> {
  return (await gitOptional(repository, ["rev-parse", "--show-toplevel"]))?.replace(/\r?\n$/, "");
}

export async function createReviewContext(options: GitContextOptions): Promise<ReviewContext> {
  const diff: SourceFile[] = [];
  const changed: string[] = [];
  const exclusions: Exclusion[] = [];
  const diffLimit = options.maxDiffBytes * options.maxFileChunks;
  const cwd = await realpath(options.repository);
  const gitRoot = await gitWorktree(cwd);
  const root = gitRoot ?? cwd;
  const worktree = options.head === "WORKTREE";
  const head = worktree ? undefined : await pinRevision(options.repository, options.head);
  const base =
    options.includeDiff && gitRoot && (!worktree || !options.diffFile)
      ? await gitOptional(root, [
          "rev-parse",
          "--verify",
          "--end-of-options",
          `${options.base}^{commit}`,
        ]).then((ref) => ref?.trim())
      : undefined;
  const oldTree = head && base ? (await git(root, ["merge-base", base, head])).trim() : undefined;
  const glob = (file: string) =>
    options.exclude?.find((pattern) =>
      path.posix.matchesGlob(file, pattern.replace(/^(?:\.\/)+/, "")),
    );
  const attr = async (files: string[], tree?: string) => {
    if (!gitRoot || options.includeGenerated) return new Set<string>();
    const paths = [...new Set(files)].filter(
      (file) => file && file !== ".." && !file.startsWith("../") && !path.isAbsolute(file),
    );
    const found = new Set<string>();
    if (!paths.length) return found;
    const values = (
      await git(
        gitRoot,
        [
          "check-attr",
          ...(tree ? [`--source=${tree}`] : []),
          "--stdin",
          "-z",
          "linguist-generated",
        ],
        paths.join("\0") + "\0",
      )
    ).split("\0");
    for (let offset = 0; offset + 2 < values.length; offset += 3) {
      if (values[offset + 2] === "set" || values[offset + 2] === "true") found.add(values[offset]!);
    }
    return found;
  };
  const excluded = (
    file: string,
    kind: Exclusion["kind"],
    generated: Set<string>,
    previous?: string,
  ) => {
    const pattern = glob(file) ?? (previous ? glob(previous) : undefined);
    if (!pattern && !generated.has(file)) return false;
    exclusions.push({
      path: file,
      kind,
      reason: pattern ? "glob" : "linguist-generated",
      ...(pattern ? { pattern } : {}),
    });
    return true;
  };
  if (options.diffFile) {
    const sections = [];
    for await (const [section, truncated] of readPatchSections(options.diffFile, diffLimit)) {
      if (!section.trim()) continue;
      const { file, previous } = patchPaths(section);
      sections.push({
        section,
        truncated,
        file,
        previous,
        label: file ?? previous ?? options.diffFile,
      });
    }
    const [after, before] = await Promise.all([
      attr(
        sections.flatMap(({ file }) => (file ? [file] : [])),
        head,
      ),
      attr(
        sections.flatMap(({ file, previous }) => (!file && previous ? [previous] : [])),
        oldTree,
      ),
    ]);
    for (const { section, truncated, file, previous, label } of sections) {
      if (!excluded(label, "diff", file ? after : before, previous))
        diff.push(...diffParts(section, label, options, truncated));
      if (file) changed.push(file);
    }
  } else if (options.includeDiff) {
    const revision = worktree ? (base ?? options.base) : `${base ?? options.base}...${head}`;
    const hasHead =
      !worktree ||
      base ||
      (await gitOptional(options.repository, ["rev-parse", "--verify", "HEAD"])) !== null;
    if (hasHead) {
      const entries = (
        await git(root, ["diff", "--name-status", "--no-renames", "-z", revision, "--"])
      ).split("\0");
      const changes: { file: string; deleted: boolean }[] = [];
      for (let index = 0; index + 1 < entries.length; index += 2) {
        const file = entries[index + 1];
        if (file) changes.push({ file, deleted: entries[index] === "D" });
      }
      const [after, before] = await Promise.all([
        attr(
          changes.filter(({ deleted }) => !deleted).map(({ file }) => file),
          head,
        ),
        attr(
          changes.filter(({ deleted }) => deleted).map(({ file }) => file),
          oldTree,
        ),
      ]);
      const retained = changes.filter(
        ({ file, deleted }) => !excluded(file, "diff", deleted ? before : after),
      );
      for (let index = 0; index < retained.length; index += 8) {
        const batch = retained.slice(index, index + 8);
        const parts = await Promise.all(
          batch.map(async ({ file }) => {
            const [contents, truncated] = await readBoundedGit(
              root,
              [
                "--literal-pathspecs",
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--binary",
                "--no-renames",
                revision,
                "--",
                file,
              ],
              diffLimit,
            );
            return diffParts(contents, file, options, truncated);
          }),
        );
        diff.push(...parts.flat());
      }
      changed.push(...changes.filter(({ deleted }) => !deleted).map(({ file }) => file));
    }
    if (worktree) changed.push(...(await untrackedPaths(root)));
  }
  const inferredPaths = new Set(changed);
  const sourcePaths = [
    ...new Set([
      ...inferredPaths,
      ...options.files.map((file) =>
        path.relative(root, path.resolve(cwd, file)).split(path.sep).join("/"),
      ),
    ]),
  ];
  const sourceTree = (file: string) =>
    (options.diffFile && !inferredPaths.has(file)) || file === ".." || file.startsWith("../")
      ? undefined
      : head;
  const [historical, current] = await Promise.all([
    attr(
      sourcePaths.filter((file) => sourceTree(file)),
      head,
    ),
    attr(sourcePaths.filter((file) => !sourceTree(file))),
  ]);
  // A glob on either side of a rename also excludes the inferred destination source.
  const removedDiff = new Map(
    exclusions.filter(({ kind }) => kind === "diff").map((item) => [item.path, item]),
  );
  const retainedSources = sourcePaths.filter((file) => {
    const removed = removedDiff.get(file);
    if (removed) {
      exclusions.push({ ...removed, kind: "source" });
      return false;
    }
    return !excluded(file, "source", sourceTree(file) ? historical : current);
  });
  const files: SourceFile[] = [];
  for (let index = 0; index < retainedSources.length; index += 8) {
    const batch = await Promise.all(
      retainedSources
        .slice(index, index + 8)
        .map((file) =>
          collectFile(
            options.repository,
            file,
            options.maxFileBytes,
            options.maxFileChunks,
            sourceTree(file),
          ),
        ),
    );
    files.push(...batch.flat());
  }
  const contracts = await Promise.all(
    options.contracts.map((file) =>
      collectFile(options.repository, file, options.maxFileBytes, options.maxFileChunks),
    ),
  ).then((groups) => groups.flat());
  const truncations: Truncation[] = [];
  for (const [kind, parts, byteLimit] of [
    ["diff", diff, diffLimit],
    ["source", files, options.maxFileBytes * options.maxFileChunks],
    ["contract", contracts, options.maxFileBytes * options.maxFileChunks],
  ] as const) {
    for (const part of parts) {
      if (part.truncated)
        truncations.push({ kind, path: part.path, retainedParts: part.part, byteLimit });
    }
  }
  return {
    repository:
      (await gitOptional(options.repository, ["config", "--get", "remote.origin.url"]))?.trim() ??
      path.resolve(options.repository),
    base: oldTree ?? base ?? options.base,
    head: head ?? options.head,
    exclusions,
    diff,
    files,
    contracts,
    truncations,
  };
}

async function pinRevision(repository: string, ref: string): Promise<string> {
  return (
    await git(repository, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])
  ).trim();
}

function diffParts(
  contents: string,
  path: string,
  options: GitContextOptions,
  cut: boolean,
): SourceFile[] {
  const [chunks, chunkTruncated] = splitUtf8(contents, options.maxDiffBytes, options.maxFileChunks);
  const truncated = cut || chunkTruncated;
  return chunks.map((content, index) => ({
    path,
    content,
    truncated: truncated && index === chunks.length - 1,
    part: index + 1,
    parts: chunks.length + (truncated ? 1 : 0),
  }));
}

async function* readPatchSections(file: string, limit: number): AsyncGenerator<[string, boolean]> {
  const gitPrefix = "diff --git ";
  const plainPrefix = "--- ";
  let gitSection = false;
  let plainSection = false;
  let oldLines = 0;
  let newLines = 0;
  let bytes = 0;
  let segments: string[] = [];
  let pending = "";
  let startOfLine = true;
  let truncated = false;
  for await (const chunk of createReadStream(file, { encoding: "utf8" })) {
    const text = pending + String(chunk);
    pending = "";
    for (const segment of text.split(/(?<=\n)/)) {
      if (!segment) continue;
      if (startOfLine) {
        const hunk = hunkHeader.exec(segment);
        if (
          !segment.endsWith("\n") &&
          ([gitPrefix, plainPrefix, "@@ -"].some((prefix) => prefix.startsWith(segment)) ||
            (!hunk && segment.startsWith("@@ -") && segment.length < 128))
        ) {
          pending = segment;
          break;
        }
        const gitHeader = segment.startsWith(gitPrefix);
        const plainHeader =
          !gitSection && oldLines === 0 && newLines === 0 && segment.startsWith(plainPrefix);
        if (gitHeader || (plainHeader && plainSection)) {
          if (bytes) yield [segments.join(""), truncated];
          segments = [];
          bytes = 0;
          truncated = false;
          oldLines = 0;
          newLines = 0;
        }
        gitSection ||= gitHeader;
        plainSection ||= plainHeader;
        if (hunk) {
          oldLines = Number(hunk[2] ?? 1);
          newLines = Number(hunk[4] ?? 1);
        } else {
          if (oldLines > 0 && (segment.startsWith("-") || segment.startsWith(" "))) oldLines -= 1;
          if (newLines > 0 && (segment.startsWith("+") || segment.startsWith(" "))) newLines -= 1;
        }
      }
      const segmentBytes = Buffer.byteLength(segment);
      const room = limit - bytes;
      if (segmentBytes <= room) {
        segments.push(segment);
        bytes += segmentBytes;
      } else if (!truncated) {
        const decoder = new StringDecoder("utf8");
        segments.push(decoder.write(Buffer.from(segment).subarray(0, room)));
        bytes = limit;
        truncated = true;
      }
      startOfLine = segment.endsWith("\n");
    }
  }
  if (pending) {
    segments.push(pending.slice(0, limit - bytes));
    truncated ||= pending.length > limit - bytes;
  }
  if (segments.length) yield [segments.join(""), truncated];
}

export function changedPathsFromDiff(diff: string): string[] {
  const paths = new Set<string>();
  for (const section of diff.split(/(?=^diff --git )/m)) {
    const { file } = patchPaths(section);
    if (file) paths.add(file);
  }
  return [...paths];
}

async function untrackedPaths(repository: string): Promise<string[]> {
  const raw = await git(repository, ["ls-files", "--others", "--exclude-standard", "-z"]);
  return raw.split("\0").filter(Boolean);
}

async function readBoundedUtf8(file: string, maxBytes: number): Promise<[string, boolean]> {
  const handle = await open(file, "r");
  try {
    const stat = await handle.stat();
    const limit = Math.max(1, maxBytes + 4);
    const buffer = Buffer.alloc(Math.min(Number(stat.size), limit));
    const result = await handle.read(buffer, 0, buffer.length, 0);
    return [buffer.subarray(0, result.bytesRead).toString("utf8"), stat.size > BigInt(maxBytes)];
  } finally {
    await handle.close();
  }
}

async function readBoundedGit(
  repository: string,
  args: string[],
  maxBytes: number,
): Promise<[string, boolean]> {
  const child = spawn("git", ["-C", repository, ...args]);
  const chunks: Buffer[] = [];
  let retained = 0;
  let truncated = false;
  child.stdout.on("data", (chunk: Buffer) => {
    const room = maxBytes + 4 - retained;
    if (room <= 0) {
      truncated = true;
      child.kill("SIGTERM");
      return;
    }
    const bounded = chunk.subarray(0, room);
    chunks.push(bounded);
    retained += bounded.length;
    if (bounded.length < chunk.length) {
      truncated = true;
      child.kill("SIGTERM");
    }
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8").slice(0, 2_000 - stderr.length);
  });
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  if (!truncated && exitCode !== 0) {
    throw new JevReviewError(`git ${args.join(" ")} failed${stderr ? `: ${stderr.trim()}` : ""}`);
  }
  return [Buffer.concat(chunks).toString("utf8"), truncated];
}
