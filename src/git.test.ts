import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { changedPathsFromDiff, createReviewContext } from "./git.js";

const execFileAsync = promisify(execFile);

test("changedPathsFromDiff handles quoted paths and skips deletions", () => {
  const diff = [
    'diff --git "a/docs/operator guide.md" "b/docs/operator guide.md"',
    "--- a/docs/operator guide.md",
    '+++ "b/docs/operator guide.md"',
    "@@ -1 +1 @@",
    "+++ b/not-a-file.ts",
    "+hello",
    "diff --git a/removed.ts b/removed.ts",
    "--- a/removed.ts",
    "+++ /dev/null",
  ].join("\n");

  assert.deepEqual(changedPathsFromDiff(diff), ["docs/operator guide.md"]);
});

test("saved patches retain later files and identify a file cut by the cap", async () => {
  const repository = await mkdtemp(path.join(os.tmpdir(), "jev-review-patch-"));
  const diffFile = path.join(repository, "review.patch");
  const markers = (file: string) =>
    `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n`;
  const second = `${markers("second.ts")}-before\n+after\n`;
  await writeFile(diffFile, `${markers("first.ts")}-before\n+${"a".repeat(80_000)}\n${second}`);
  await writeFile(path.join(repository, "first.ts"), "x".repeat(300));
  await writeFile(path.join(repository, "second.ts"), "after\n");

  const context = await createReviewContext({
    repository,
    base: "HEAD",
    head: "WORKTREE",
    diffFile,
    includeDiff: true,
    files: [],
    contracts: [],
    maxFileBytes: 128,
    maxDiffBytes: 128,
    maxFileChunks: 2,
  });
  assert.deepEqual(context.truncations, [
    { kind: "diff", path: "first.ts", retainedParts: 2, byteLimit: 256 },
    { kind: "source", path: "first.ts", retainedParts: 2, byteLimit: 256 },
  ]);
  assert.equal(context.diff.find(({ path }) => path === "second.ts")?.content, second);
});

test("review context keeps historical head and worktree sources distinct", async () => {
  const repository = await mkdtemp(path.join(os.tmpdir(), "jev-review-git-"));
  await execFileAsync("git", ["-C", repository, "init"]);
  await execFileAsync("git", ["-C", repository, "config", "user.email", "jev@example.test"]);
  await execFileAsync("git", ["-C", repository, "config", "user.name", "Jev Review"]);
  await writeFile(path.join(repository, "tracked.txt"), "committed\n");
  await execFileAsync("git", ["-C", repository, "add", "tracked.txt"]);
  await execFileAsync("git", ["-C", repository, "commit", "-m", "Initial"]);
  await writeFile(path.join(repository, "tracked.txt"), "worktree\n");
  await writeFile(path.join(repository, "untracked.txt"), "new\n");

  const worktree = await createReviewContext({
    repository,
    base: "HEAD",
    head: "WORKTREE",
    includeDiff: true,
    files: [],
    contracts: [],
    maxFileBytes: 1024,
    maxDiffBytes: 1024,
    maxFileChunks: 2,
  });
  assert.equal(worktree.files.find((file) => file.path === "tracked.txt")?.content, "worktree\n");
  assert.equal(worktree.files.find((file) => file.path === "untracked.txt")?.content, "new\n");
  assert.equal(worktree.repository, repository);

  const historical = await createReviewContext({
    repository,
    base: "HEAD",
    head: "HEAD",
    includeDiff: true,
    files: ["tracked.txt"],
    contracts: [],
    maxFileBytes: 1024,
    maxDiffBytes: 1024,
    maxFileChunks: 2,
  });
  assert.equal(
    historical.files.find((file) => file.path === "tracked.txt")?.content,
    "committed\n",
  );
});
