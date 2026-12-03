import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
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

test("saved backlog estimation avoids GitHub and writes a private report outside the repo", async () => {
  await writeFile(path.join(scratch, "issues.json"), JSON.stringify([{ number: 1, title: "One" }]));
  const { stdout } = await cli(
    "backlog",
    "--estimate",
    "--max-requests",
    "1",
    "--file",
    "issues.json",
    "--github-repo",
    "fixture/missing",
  );
  assert.match(stdout, /planned.*1 scheduled/i);
  assert.match(stdout, /Report: \//);
});

async function fixtureRepo() {
  const repo = await mkdtemp(path.join(scratch, "project-"));
  const git = (...args: string[]) => execFileAsync("git", ["-C", repo, ...args]);
  await git("init", "-q");
  const commit = (message: string) =>
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-qm",
      message,
    );
  await writeFile(path.join(repo, "example.ts"), "export const total = 1;\n");
  await git("add", "example.ts");
  await commit("Initial");
  await writeFile(path.join(repo, "example.ts"), "export const total = 2;\n");
  await git("add", "example.ts");
  await commit("Change");
  return { repo, git };
}

function reportPath(stdout: string): string {
  const file = /(?:^|\. )Report: (.+)$/m.exec(stdout)?.[1];
  assert.ok(file && path.isAbsolute(file));
  return file;
}

test("bundled dry-run receipts survive return and deletion without touching a clean worktree", async () => {
  const { repo, git } = await fixtureRepo();
  const before = (await git("status", "--porcelain")).stdout;
  assert.equal(before, "");
  const { stdout } = await execFileAsync(
    process.execPath,
    [path.join(bundle, "cli.mjs"), "code", ".", "--base", "HEAD^", "--head", "HEAD", "--dry-run"],
    { cwd: repo, env: { ...process.env, TMPDIR: repo } },
  );
  const file = reportPath(stdout);
  const receiptDir = path.dirname(file);
  const relative = path.relative(await realpath(repo), await realpath(receiptDir));
  assert.ok(relative.startsWith("../"));
  assert.equal((await stat(receiptDir)).mode & 0o777, 0o700);
  const report = JSON.parse(await readFile(file, "utf8"));
  for (const request of report.results) await access(request.requestFile);
  await rm(receiptDir, { recursive: true });
  await assert.rejects(access(receiptDir), { code: "ENOENT" });
  assert.equal((await git("status", "--porcelain")).stdout, before);
});

test("the bundled CLI distinguishes four completion states and an all-excluded run", async () => {
  const { repo } = await fixtureRepo();
  const input = path.join(scratch, "code-exit-candidates.json");
  await writeFile(
    input,
    JSON.stringify([
      {
        id: "total-changed",
        lens: "semantics",
        claim: "The exported total changed to two.",
        input: "Read total",
        codePath: "example.ts total",
        expected: 1,
        observed: 2,
        evidence: "The old export is 1 and the new export is 2.",
        location: { path: "example.ts", side: "new", startLine: 1, endLine: 1 },
      },
    ]),
  );

  const stub = path.join(scratch, "provider.mjs");
  await writeFile(
    stub,
    `
globalThis.fetch = async (url, options) => {
  if (process.env.FIXTURE_SCORE === "blocked") throw Error("unexpected network call");
  const request = JSON.parse(options.body);
  return Response.json({
    model: request.model, usage: { input_tokens: 42, output_tokens: 4 },
    answers: Object.fromEntries(Object.entries(request.questions).map(([key, question]) => [
      key, question.type === "choice"
        ? { type: "choice", choice: Object.keys(question.criteria)[0], probabilities: {}, confidence: 0.2 }
        : { type: "noul", noul: key === "control" ? 0.1 : Number(process.env.FIXTURE_SCORE) },
    ])),
  });
};
`,
  );
  async function run(score: string, ...args: string[]) {
    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          "--import",
          stub,
          path.join(bundle, "cli.mjs"),
          "code",
          ".",
          "--base",
          "HEAD^",
          "--head",
          "HEAD",
          "--lens",
          "semantics,tests",
          ...args,
        ],
        {
          cwd: repo,
          env: { ...process.env, TYPESAFE_API_KEY: "fixture-key", FIXTURE_SCORE: score },
        },
      );
      return { stdout, code: 0 };
    } catch (error) {
      const failure = error as { stdout: string; code: number };
      return { stdout: failure.stdout, code: failure.code };
    }
  }
  for (const [cap, code, withCandidate] of [
    ["2", 0, false],
    ["3", 2, true],
    ["0", 1, true],
    ["1", 3, true],
  ] as const) {
    const result = await run(
      "0.9",
      "--max-requests",
      cap,
      ...(withCandidate ? ["--candidates", input] : []),
    );
    assert.equal(result.code, code, result.stdout);
    const file = reportPath(result.stdout);
    const report = JSON.parse(await readFile(file, "utf8"));
    assert.equal(report.requestSummary.sent, Number(cap));
    const incomplete = code === 1 || code === 3;
    assert.equal(report.coverage.complete, !incomplete);
    assert.equal(report.coverage.uncoveredHunks.length, incomplete ? 1 : 0);
    assert.equal(report.findings.length, code === 2 || code === 3 ? 1 : 0);
    if (code === 0) assert.match(result.stdout, /Exploratory questions[\s\S]*example\.ts:1/);
    await rm(path.dirname(file), { recursive: true });
  }
  const filtered = await run("blocked", "--exclude", "**/*.ts");
  assert.equal(filtered.code, 0);
  assert.match(filtered.stdout, /Excluded diff example\.ts/);
  const file = reportPath(filtered.stdout);
  const report = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(report.results, []);
  assert.equal(report.requestSummary.sent, 0);
  assert.equal(report.coverage.complete, true);
  await rm(path.dirname(file), { recursive: true });
});

test("verification dry run retains patch details and legacy output and names discarded fields", async () => {
  const supported = {
    id: "wrong-total",
    lens: "semantics",
    claim: "The total for a single item changed.",
    evidence: { source: "example.ts:1" },
    probeOutputs: { prior: 1, current: 2 },
    input: [1],
    codePath: "total",
    expected: 1,
    observed: 2,
    location: { path: "example.ts", side: "new", startLine: 1, endLine: 1 },
  };
  const input = path.join(scratch, "structured-verification.json");
  await writeFile(input, JSON.stringify([{ ...supported, scratchNote: "internal" }]));
  const { stdout, stderr } = await cli(
    "verify",
    "--candidates",
    input,
    "--dry-run",
    "--output",
    scratch,
  );
  const report = JSON.parse(await readFile(reportPath(stdout), "utf8"));
  const request = JSON.parse(await readFile(report.requests[0].requestFile, "utf8"));
  assert.deepEqual(request.state.candidate_1, supported);
  assert.match(stderr, /wrong-total.*discard.*scratchNote/i);
  assert.deepEqual(report.ignoredFields, [{ id: "wrong-total", fields: ["scratchNote"] }]);
});

test("verification dry run pairs both outcomes in the request and receipt", async () => {
  const probePair = {
    probe: "node probes/total.mjs",
    assertion: "The total for [1] is 1.",
    baseline: { commit: "a".repeat(40), outcome: "fail", output: "got 2" },
    patched: { commit: "b".repeat(40), outcome: "pass", output: "got 1" },
  };
  const input = path.join(scratch, "paired-verification.json");
  const unchanged = {
    ...probePair,
    baseline: { ...probePair.baseline, outcome: "pass", output: "got 1" },
  };
  await writeFile(
    input,
    JSON.stringify([
      {
        id: "total-fixed",
        claim: "The total is corrected.",
        evidence: "Same executable probe on both revisions.",
        probePair,
      },
      {
        id: "total-stable",
        claim: "The total stays correct.",
        evidence: "The assertion passes on both revisions.",
        probePair: unchanged,
      },
    ]),
  );
  const { stdout } = await cli("verify", "--candidates", input, "--dry-run", "--output", scratch);
  const report = JSON.parse(await readFile(reportPath(stdout), "utf8"));
  const request = JSON.parse(await readFile(report.requests[0].requestFile, "utf8"));
  assert.deepEqual(request.state.candidate_1.probePair, probePair);
  assert.deepEqual(report.requests[0].probePairs, [
    { id: "total-fixed", comparison: "fail → pass", probePair },
    { id: "total-stable", comparison: "pass → pass", probePair: unchanged },
  ]);
  assert.match(stdout, /total-fixed.*fail.*pass/);
  assert.match(stdout, /total-stable.*same outcome/);
});

test("verification rejects incomplete and mismatched probe pairs before planning", async () => {
  const input = path.join(scratch, "invalid-probe-pair.json");
  const baseline = { commit: "a".repeat(40), outcome: "fail", output: "wrong total" };
  const common = { probe: "node probes/total.mjs", assertion: "The total is 1.", baseline };
  const broken = [
    [{ ...common }, /patch-total.*probePair\.patched.*required/i],
    [
      { ...common, patched: { ...baseline, outcome: "pass" } },
      /patch-total.*baseline and patched.*distinct/i,
    ],
    [
      { ...common, patched: { ...baseline, commit: "HEAD" } },
      /patch-total.*patched\.commit.*full/i,
    ],
    [
      {
        ...common,
        patched: { ...baseline, commit: "b".repeat(40), probe: "node probes/other.mjs" },
      },
      /patch-total.*patched\.probe.*shared probe/i,
    ],
  ] as const;
  for (const [probePair, error] of broken) {
    await writeFile(
      input,
      JSON.stringify([
        { id: "patch-total", claim: "The total is fixed.", evidence: "Probe fixtures", probePair },
      ]),
    );
    await assert.rejects(cli("verify", "--candidates", input, "--dry-run", "--output", scratch), {
      code: 1,
      stderr: error,
    });
  }
});
