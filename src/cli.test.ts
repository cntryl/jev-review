import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, test } from "vite-plus/test";

const execFileAsync = promisify(execFile);
const project = fileURLToPath(new URL("../", import.meta.url));
const scratch = await mkdtemp(path.join(os.tmpdir(), "jev-review-cli-"));
const bundle = path.join(scratch, "bundle");

beforeAll(async () => {
  await execFileAsync(
    process.execPath,
    [path.join(project, "node_modules/vite-plus/bin/vp"), "pack", "--out-dir", bundle],
    { cwd: project },
  );
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

function cli(...args: string[]) {
  return execFileAsync(process.execPath, [path.join(bundle, "cli.mjs"), ...args], { cwd: scratch });
}

test("dry-run rejects an apply request before opening its plan", async () => {
  await assert.rejects(
    cli("backlog", "--github-repo", "fixture/project", "--apply", "missing-plan.json", "--dry-run"),
    { code: 1, stderr: /--apply cannot be combined with --dry-run/ },
  );
});

test("adversarial review rejects an empty patch even with source evidence", async () => {
  await writeFile(path.join(scratch, "fixture.ts"), "export const total = 1;\n");
  await writeFile(path.join(scratch, "contract.md"), "A review must examine the frozen change.\n");
  await writeFile(path.join(scratch, "empty.patch"), "");

  await assert.rejects(
    cli(
      "adversarial-review",
      "--diff",
      "empty.patch",
      "--focus",
      "fixture",
      "--contract",
      "contract.md",
      "--file",
      "fixture.ts",
      "--dry-run",
    ),
    { code: 1, stderr: /adversarial-review requires a non-empty frozen diff/ },
  );
});
