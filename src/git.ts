import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { open } from "node:fs/promises";
import path from "node:path";
import { JevReviewError } from "./error.js";
import { splitUtf8 } from "./text.js";
import type { ReviewContext, SourceFile } from "./types.js";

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
  maxContextBytes: number;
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
  let diff: string;
  let changed: string[];
  if (options.diffFile) {
    [diff] = await readBoundedUtf8(options.diffFile, options.maxDiffBytes * options.maxFileChunks);
    changed = changedPathsFromDiff(diff);
  } else if (!options.includeDiff) {
    diff = "";
    changed = [];
  } else if (options.head === "WORKTREE") {
    const hasHead =
      (await gitOptional(options.repository, ["rev-parse", "--verify", "HEAD"])) !== null;
    if (!hasHead) {
      diff = "";
      changed = await untrackedPaths(options.repository);
    } else {
      [diff] = await readBoundedGit(
        options.repository,
        ["diff", "--binary", options.base],
        options.maxDiffBytes * options.maxFileChunks,
      );
      changed = [
        ...(await git(options.repository, ["diff", "--name-only", options.base]))
          .trim()
          .split("\n")
          .filter(Boolean),
        ...(await untrackedPaths(options.repository)),
      ];
    }
  } else {
    [diff] = await readBoundedGit(
      options.repository,
      ["diff", "--binary", `${options.base}...${options.head}`],
      options.maxDiffBytes * options.maxFileChunks,
    );
    changed = (
      await git(options.repository, ["diff", "--name-only", `${options.base}...${options.head}`])
    )
      .trim()
      .split("\n")
      .filter(Boolean);
  }
  const [diffParts, diffTruncated] = splitUtf8(diff, options.maxDiffBytes, options.maxFileChunks);
  const sourcePaths = [...new Set([...changed, ...options.files])];
  const sourceHead = options.diffFile || options.head === "WORKTREE" ? undefined : options.head;
  const files = await Promise.all(
    sourcePaths.map((file) =>
      collectFile(
        options.repository,
        file,
        options.maxFileBytes,
        options.maxFileChunks,
        sourceHead,
      ),
    ),
  ).then((groups) => groups.flat());
  const contracts = await Promise.all(
    options.contracts.map((file) =>
      collectFile(options.repository, file, options.maxFileBytes, options.maxFileChunks),
    ),
  ).then((groups) => groups.flat());
  const contextBytes = [...diffParts, ...files, ...contracts]
    .map((part) =>
      typeof part === "string" ? Buffer.byteLength(part) : Buffer.byteLength(part.content),
    )
    .reduce((total, bytes) => total + bytes, 0);
  if (contextBytes > options.maxContextBytes) {
    throw new JevReviewError(
      `review evidence is ${contextBytes} bytes; reduce --file/--contract scope below --max-context-bytes=${options.maxContextBytes}`,
    );
  }
  return {
    repository:
      (await gitOptional(options.repository, ["config", "--get", "remote.origin.url"]))?.trim() ??
      path.resolve(options.repository),
    base: options.base,
    head: options.head,
    diff: diffParts.map((content, index) => ({
      path: "<git-diff>",
      content,
      truncated: diffTruncated && index === diffParts.length - 1,
      part: index + 1,
      parts: diffParts.length + (diffTruncated ? 1 : 0),
    })),
    files,
    contracts,
  };
}

export function changedPathsFromDiff(diff: string): string[] {
  const paths = new Set<string>();
  for (const line of diff.split("\n")) {
    const match = /^\+\+\+ (.+)$/.exec(line);
    if (!match?.[1]) {
      continue;
    }
    const raw = match[1];
    const decoded = raw.startsWith('"') ? JSON.parse(raw) : raw;
    if (decoded === "/dev/null") {
      continue;
    }
    if (typeof decoded === "string" && decoded.startsWith("b/")) {
      paths.add(decoded.slice(2));
    }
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
