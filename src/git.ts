import { execFile, spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { promisify } from "node:util";
import { open } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { JevReviewError } from "./error.js";
import { splitUtf8 } from "./text.js";
import type { ReviewContext, SourceFile, Truncation } from "./types.js";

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
}

async function git(repository: string, args: string[]): Promise<string> {
  try {
    const result = await execFileAsync("git", ["-C", repository, ...args], {
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30_000,
    });
    return result.stdout;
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

export async function createReviewContext(options: GitContextOptions): Promise<ReviewContext> {
  let diff: SourceFile[] = [];
  let changed: string[] = [];
  const diffLimit = options.maxDiffBytes * options.maxFileChunks;
  if (options.diffFile) {
    for await (const [section, truncated] of readPatchSections(options.diffFile, diffLimit)) {
      const { file, previous } = patchPaths(section);
      diff.push(...diffParts(section, file ?? previous ?? options.diffFile, options, truncated));
      if (file) changed.push(file);
    }
  } else if (options.includeDiff) {
    const worktree = options.head === "WORKTREE";
    const revision = worktree ? options.base : `${options.base}...${options.head}`;
    const hasHead =
      !worktree ||
      (await gitOptional(options.repository, ["rev-parse", "--verify", "HEAD"])) !== null;
    if (hasHead) {
      const entries = (
        await git(options.repository, ["diff", "--name-status", "--no-renames", "-z", revision])
      ).split("\0");
      const changes: { file: string; deleted: boolean }[] = [];
      for (let index = 0; index + 1 < entries.length; index += 2) {
        const file = entries[index + 1];
        if (file) changes.push({ file, deleted: entries[index] === "D" });
      }
      for (let index = 0; index < changes.length; index += 8) {
        const batch = changes.slice(index, index + 8);
        const parts = await Promise.all(
          batch.map(async ({ file }) => {
            const [contents, truncated] = await readBoundedGit(
              options.repository,
              ["--literal-pathspecs", "diff", "--binary", "--no-renames", revision, "--", file],
              diffLimit,
            );
            return diffParts(contents, file, options, truncated);
          }),
        );
        diff.push(...parts.flat());
      }
      changed = changes.filter(({ deleted }) => !deleted).map(({ file }) => file);
    }
    if (worktree) changed.push(...(await untrackedPaths(options.repository)));
  }
  const inferredPaths = new Set(changed);
  const sourcePaths = [...new Set([...inferredPaths, ...options.files])];
  const sourceHead = options.head === "WORKTREE" ? undefined : options.head;
  const files: SourceFile[] = [];
  for (let index = 0; index < sourcePaths.length; index += 8) {
    const batch = await Promise.all(
      sourcePaths
        .slice(index, index + 8)
        .map((file) =>
          collectFile(
            options.repository,
            file,
            options.maxFileBytes,
            options.maxFileChunks,
            options.diffFile && !inferredPaths.has(file) ? undefined : sourceHead,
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
    base: options.base,
    head: options.head,
    diff,
    files,
    contracts,
    truncations,
  };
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
  const prefix = "diff --git ";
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
      if (startOfLine && segment.length < prefix.length && prefix.startsWith(segment)) {
        pending = segment;
        break;
      }
      if (startOfLine && segment.startsWith(prefix) && bytes) {
        yield [segments.join(""), truncated];
        segments = [];
        bytes = 0;
        truncated = false;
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

const gitPathEscapes: Record<string, string> = {
  a: "\u0007",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  '"': '"',
  "\\": "\\",
};

function decodeGitPath(value: string): string | undefined {
  if (!value.startsWith('"')) return value;
  if (!value.endsWith('"') || value.length < 2) return undefined;
  const chunks = value.slice(1, -1).split(/\\([0-3][0-7]{2}|[abfnrtv"\\])/g);
  const bytes: Buffer[] = [];
  for (const [index, chunk] of chunks.entries()) {
    if (index % 2 === 0) {
      if (/["\\]/.test(chunk)) return undefined;
      bytes.push(Buffer.from(chunk));
    } else if (chunk.length === 3) {
      bytes.push(Buffer.from([Number.parseInt(chunk, 8)]));
    } else {
      bytes.push(Buffer.from(gitPathEscapes[chunk]!));
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(bytes));
  } catch {
    return undefined;
  }
}

function patchPaths(section: string): { file?: string; previous?: string } {
  const endOfHeader = section.search(/^(?:@@|GIT binary patch)/m);
  const headers = endOfHeader < 0 ? section : section.slice(0, endOfHeader);
  const decode = (raw: string | undefined, prefix: string): string | undefined => {
    if (!raw) return undefined;
    const value = decodeGitPath(raw.replace(/\t$/, ""));
    if (!value?.startsWith(prefix) || value === "/dev/null") return undefined;
    const file = value.slice(prefix.length);
    return file && !file.includes("\0") && !path.isAbsolute(file) && !file.split("/").includes("..")
      ? file
      : undefined;
  };
  return {
    file:
      decode(/^\+\+\+ (.+)$/m.exec(headers)?.[1], "b/") ??
      decode(/^rename to (.+)$/m.exec(headers)?.[1], ""),
    previous:
      decode(/^--- (.+)$/m.exec(headers)?.[1], "a/") ??
      decode(/^rename from (.+)$/m.exec(headers)?.[1], ""),
  };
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
