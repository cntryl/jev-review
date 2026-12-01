import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vite-plus/test";
import {
  buildRequest,
  candidateChunks,
  candidateLabels,
  extractFindings,
  plannerEvidence,
  review,
} from "./review.js";
import { buildBacklogPlan, chunkBacklog } from "./backlog.js";
import { requestBytes } from "./requests.js";
import type { JevRequest, JevResponse, ReviewContext, ReviewOptions } from "./types.js";

const context: ReviewContext = {
  repository: "test/repo",
  base: "main",
  head: "HEAD",
  diff: [],
  files: [],
  contracts: [],
};

const settings: ReviewOptions = {
  model: "jev-test",
  threshold: 0.7,
  outputDir: "",
  dryRun: false,
  maxFileBytes: 65_536,
  maxDiffBytes: 262_144,
  maxFileChunks: 8,
  maxContextBytes: 256 * 1024,
  batchSize: 2,
  requestTimeoutMs: 1000,
};

function source(path: string, content: string) {
  return { path, content, part: 1, parts: 1, truncated: false };
}

function answer(request: JevRequest): JevResponse {
  return {
    model: request.model,
    usage: { input_tokens: requestBytes(request), output_tokens: 10 },
    answers: Object.fromEntries(
      Object.keys(request.questions).map((id) => [id, { type: "noul", noul: 0.1 }]),
    ),
  };
}

const request: JevRequest = {
  model: "jev-latest",
  state: {},
  questions: {
    defect: { type: "noul", instructions: "Does a defect exist?" },
    category: {
      type: "choice",
      instructions: "Which category?",
      criteria: {
        wrong_results: "Wrong results",
        no_material_defect: "No defect",
      },
    },
  },
};

test("extractFindings keeps noul and non-null choice leads at threshold", () => {
  const response: JevResponse = {
    model: "jev-test",
    usage: { input_tokens: 1, output_tokens: 1 },
    answers: {
      defect: { type: "noul", noul: 0.3 },
      category: {
        type: "choice",
        choice: "wrong_results",
        confidence: 0.4,
        probabilities: { wrong_results: 0.4, no_material_defect: 0.6 },
      },
    },
  };

  const findings = extractFindings("semantics", request, response, 0.3, "response.json");
  assert.equal(findings.length, 2);
  assert.equal(findings[0]?.question, "Does a defect exist?");
});

test("extractFindings ignores below-threshold and no-defect choice answers", () => {
  const response: JevResponse = {
    model: "jev-test",
    usage: { input_tokens: 1, output_tokens: 1 },
    answers: {
      defect: { type: "noul", noul: 0.29 },
      category: {
        type: "choice",
        choice: "no_material_defect",
        confidence: 0.9,
        probabilities: { wrong_results: 0.1, no_material_defect: 0.9 },
      },
    },
  };

  assert.deepEqual(extractFindings("tests", request, response, 0.3, "response.json"), []);
});

test("extractFindings ignores no-supported-bughunt choices", () => {
  const response: JevResponse = {
    model: "jev-test",
    usage: { input_tokens: 1, output_tokens: 1 },
    answers: {
      category: {
        type: "choice",
        choice: "no_supported_defect",
        confidence: 0.8,
        probabilities: {
          invariant_violation: 0.2,
          no_supported_defect: 0.8,
        },
      },
    },
  };

  assert.deepEqual(
    extractFindings(
      "semantics",
      {
        model: "jev-test",
        state: {},
        questions: {
          category: {
            type: "choice",
            instructions: "Which defect?",
            criteria: {},
          },
        },
      },
      response,
      0.3,
      "response.json",
    ),
    [],
  );
});

test("a null category cannot suppress a strong focused yes/no answer", () => {
  const deepRequest: JevRequest = {
    model: "jev-test",
    state: { review_mode: "optimize" },
    questions: {
      hotspot: { type: "noul", instructions: "Is there a hotspot?" },
      category: {
        type: "choice",
        instructions: "Which opportunity?",
        criteria: {},
      },
      control: {
        type: "noul",
        instructions: "Does the supplied evidence substantiate the control claim?",
      },
    },
  };
  const response: JevResponse = {
    model: "jev-test",
    usage: { input_tokens: 1, output_tokens: 1 },
    answers: {
      hotspot: { type: "noul", noul: 0.81 },
      control: { type: "noul", noul: 0.12 },
      category: {
        type: "choice",
        choice: "no_supported_optimization",
        confidence: 0.8,
        probabilities: { no_supported_optimization: 0.8 },
      },
    },
  };

  const findings = extractFindings("resources", deepRequest, response, 0.7, "response.json");
  assert.deepEqual(
    findings.map(({ probability, control }) => [probability, control]),
    [[0.81, 0.12]],
  );
});

test("dry run writes requests without reading a key or making a request", async () => {
  const output = await mkdtemp(path.join(os.tmpdir(), "jev-review-"));
  const report = await review(
    "code",
    {
      repository: "test/repo",
      base: "HEAD",
      head: "WORKTREE",
      diff: [
        {
          path: "<git-diff>",
          content: "diff --git a/a b/a",
          truncated: false,
          part: 1,
          parts: 1,
        },
      ],
      files: [],
      contracts: [],
    },
    ["tests"],
    {
      model: "jev-latest",
      threshold: 0.3,
      outputDir: output,
      dryRun: true,
      maxFileBytes: 1024,
      maxDiffBytes: 1024,
      maxFileChunks: 2,
      maxContextBytes: 65_536,
      batchSize: 1,
      requestTimeoutMs: 1_000,
    },
    undefined,
    {
      resolveApiKey: async () => {
        throw new Error("dry run read a key");
      },
      askJev: async () => {
        throw new Error("dry run made a request");
      },
    },
  );

  assert.equal(report.results.length, 1);
  assert.equal(report.results[0]?.response, null);
  const request = JSON.parse(await readFile(report.results[0]?.requestFile ?? "", "utf8"));
  assert.equal(request.model, "jev-latest");
});

test("backlog ranking selects among supplied structured candidates", () => {
  const backlogRequest = buildRequest(
    "prioritize",
    "ranking",
    {
      repository: "test/repo",
      base: "HEAD",
      head: "WORKTREE",
      diff: [],
      files: [
        {
          path: "issues.json",
          content: JSON.stringify([
            { number: 12, title: "Fix replay recovery" },
            { number: 19, title: "Qualify vector search" },
          ]),
          truncated: false,
          part: 1,
          parts: 1,
        },
      ],
      contracts: [],
    },
    "jev-latest",
  );

  const candidate = backlogRequest.questions.next_item;
  assert.equal(candidate?.type, "choice");
  assert.deepEqual(candidate?.type === "choice" ? candidate.criteria : {}, {
    candidate_12: "12: Fix replay recovery",
    candidate_19: "19: Qualify vector search",
  });
});

test("candidateLabels and candidateChunks support massive backlogs", () => {
  const issues = Array.from({ length: 10_000 }, (_, number) => ({
    number: number + 1,
    title: `Issue ${number + 1}`,
  }));
  const files = [
    {
      path: "issues.json",
      content: JSON.stringify(issues),
      truncated: false,
      part: 1,
      parts: 1,
    },
  ];

  assert.equal(candidateLabels(files).length, 10_000);
  const chunks = candidateChunks(files, 128);
  assert.equal(chunks.length, 79);
  assert.equal(chunks[0]?.length, 128);
  assert.equal(chunks.at(-1)?.length, 16);
});

test("backlog plan partitions 10000 issues and emits P0-P3 assessments", () => {
  const issues = Array.from({ length: 10_000 }, (_, index) => ({
    number: index + 1,
    title: index === 0 ? "Production outage" : `Issue ${index + 1}`,
    body: "",
    url: `https://github.com/test/repo/issues/${index + 1}`,
    state: "open",
    labels: [],
    milestone: null,
    assignees: [],
    comments: [],
    createdAt: "",
    updatedAt: "",
  }));

  assert.equal(chunkBacklog(issues, 128).length, 79);
  const plan = buildBacklogPlan("test/repo", issues);
  assert.equal(plan.items.length, 10_000);
  assert.equal(plan.items[0]?.priority, "P0");
  assert.equal(plan.items[9999]?.priority, "P3");
});

test("bughunt requests include focus and require concrete probe hypotheses", () => {
  const bughunt = buildRequest(
    "bughunt",
    "semantics",
    {
      repository: "test/repo",
      base: "main",
      head: "HEAD",
      diff: [],
      files: [],
      contracts: [],
      focus: "column-storage",
    },
    "jev-latest",
  );

  assert.equal(bughunt.state.focus, "column-storage");
  assert.match(String(bughunt.state.invariant_required), /trigger.*invariant.*probe/i);
  assert.equal(bughunt.questions.authority_invariant?.type, "noul");
  assert.notEqual(
    bughunt.questions.authority_invariant?.instructions,
    "Does the supplied change contain a concrete case that can return the wrong observable result or status?",
  );
});

test("a protocol focus produces protocol questions and no implied planner evidence", () => {
  const scope = { ...context, focus: "COPY protocol", files: [source("src/pgwire/copy.rs", "")] };
  const request = buildRequest("bughunt", "semantics", scope, "jev-test");
  assert.equal(plannerEvidence(scope), false);
  assert.match(
    request.questions.authority_invariant?.instructions ?? "",
    /COPY protocol.*pgwire\/copy\.rs.*message sequence/,
  );
  assert.equal(plannerEvidence({ ...scope, files: [source("src/query/planner.rs", "")] }), true);
});

test("an oversized 144-file patch retains every source and diff under the request budget", async () => {
  const outputDir = await mkdtemp(path.join(os.tmpdir(), "jev-review-batches-"));
  const files = Array.from({ length: 144 }, (_, index) =>
    source(`src/module-${index}.ts`, "code\n".repeat(1000)),
  );
  const diff = files.map(({ path }) => source(path, "+changed\n".repeat(400)));
  const contract = source("contract.md", "Every change preserves behavior.");
  const budget = 16_000;
  const report = await review(
    "adversarial-review",
    { ...context, files, diff, contracts: [contract], focus: "preserve ordering" },
    ["semantics"],
    { ...settings, outputDir, maxContextBytes: budget, dryRun: true },
  );
  const requests: JevRequest[] = await Promise.all(
    report.results.map(async ({ requestFile }) => JSON.parse(await readFile(requestFile, "utf8"))),
  );
  assert.ok(requests.length > 1);
  assert.ok(requests.every((request) => requestBytes(request) <= budget));
  assert.deepEqual(
    requests.flatMap(({ state }) => state.changed_files),
    files,
  );
  assert.deepEqual(
    requests.flatMap(({ state }) => state.diff),
    diff,
  );
  assert.ok(
    requests.every(({ state }) => JSON.stringify(state.contracts) === JSON.stringify([contract])),
  );
});

test("a failed lens keeps receipts and does not prevent later lenses from running", async () => {
  const outputDir = await mkdtemp(path.join(os.tmpdir(), "jev-review-lenses-"));
  const report = await review(
    "code",
    context,
    ["planner", "semantics", "tests"],
    { ...settings, outputDir },
    undefined,
    {
      resolveApiKey: async () => "test-key",
      askJev: async (request) => {
        if (request.state.review_lens === "semantics") throw new Error("failed lens");
        return answer(request);
      },
    },
  );
  assert.deepEqual(
    report.results.map(({ lens, error }) => ({ lens, error })),
    [
      { lens: "planner", error: null },
      { lens: "semantics", error: "failed lens" },
      { lens: "tests", error: null },
    ],
  );
  for (const result of report.results) await readFile(result.requestFile);
  assert.match(await readFile(report.results[1]!.errorFile!, "utf8"), /failed lens/);
  await readFile(report.results[2]!.responseFile!);
});

test("structured ranking slices keep complete candidate records", async () => {
  const outputDir = await mkdtemp(path.join(os.tmpdir(), "jev-review-ranking-"));
  const items = Array.from({ length: 90 }, (_, index) => ({
    id: index + 1,
    title: `Item ${index + 1}`,
    body: "One issue with supporting evidence. ".repeat(12),
  }));
  const report = await review(
    "prioritize",
    { ...context, files: [source("issues.json", JSON.stringify({ items }))] },
    ["ranking"],
    { ...settings, outputDir, maxContextBytes: 6000, dryRun: true },
  );
  assert.ok(report.results.length > 1);
  const requests: JevRequest[] = await Promise.all(
    report.results.map(async ({ requestFile }) => JSON.parse(await readFile(requestFile, "utf8"))),
  );
  const candidateIds = requests.flatMap(({ questions }) =>
    questions.next_item?.type === "choice" ? Object.keys(questions.next_item.criteria) : [],
  );
  assert.deepEqual(
    candidateIds,
    items.map(({ id }) => `candidate_${id}`),
  );
});

test("a TypeSafe token rejection is retried with smaller slices", async () => {
  const outputDir = await mkdtemp(path.join(os.tmpdir(), "jev-review-retry-"));
  const files = ["one.ts", "two.ts"].map((name) => source(name, "code\n".repeat(300)));
  const report = await review(
    "code",
    { ...context, files },
    ["tests"],
    { ...settings, outputDir },
    undefined,
    {
      resolveApiKey: async () => "test-key",
      askJev: async (request) => {
        if ((request.state.changed_files as unknown[]).length > 1)
          throw new Error("TypeSafe returned HTTP 400: max_tokens_exceeded");
        return answer(request);
      },
    },
  );
  assert.equal(report.results[0]?.retried, true);
  assert.deepEqual(
    [...new Set(report.results.slice(1).flatMap(({ files }) => files))],
    ["one.ts", "two.ts"],
  );
  assert.ok(report.results.slice(1).every(({ error }) => error === null));
});

test("token-limit retries keep a shared contract larger than the files", async () => {
  const outputDir = await mkdtemp(path.join(os.tmpdir(), "jev-review-shared-contract-"));
  const files = ["one.ts", "two.ts"].map((name) => source(name, "code\n".repeat(300)));
  const contract = source("contract.md", "Shared contract rule.\n".repeat(330));
  const scope = { ...context, files, contracts: [contract] };
  const largestSingleRequest = Math.max(
    ...files.map((file) =>
      requestBytes(buildRequest("code", "tests", { ...scope, files: [file] }, settings.model)),
    ),
  );
  const report = await review("code", scope, ["tests"], { ...settings, outputDir }, undefined, {
    resolveApiKey: async () => "test-key",
    askJev: async (request) => {
      assert.deepEqual(request.state.contracts, [contract]);
      if (requestBytes(request) > largestSingleRequest) {
        throw new Error("TypeSafe returned HTTP 400: max_tokens_exceeded");
      }
      return answer(request);
    },
  });

  assert.equal(report.results[0]?.retried, true);
  assert.deepEqual(
    report.results.slice(1).map(({ files, error }) => ({ files, error })),
    files.map(({ path }) => ({ files: [path], error: null })),
  );
});

test("optimize requests require measurable hot-path evidence", () => {
  const optimize = buildRequest(
    "optimize",
    "resources",
    {
      repository: "test/repo",
      base: "main",
      head: "HEAD",
      diff: [],
      files: [],
      contracts: [],
      focus: "backlog-apply",
    },
    "jev-latest",
  );

  assert.equal(optimize.state.focus, "backlog-apply");
  assert.match(String(optimize.state.invariant_required), /hot path.*measurable.*probe/i);
  assert.equal(optimize.questions.peak_resource_gap?.type, "noul");
});

test("adversarial review asks for an exact patch counterexample", () => {
  const reviewRequest = buildRequest(
    "adversarial-review",
    "planner",
    {
      repository: "test/repo",
      base: "main",
      head: "HEAD",
      diff: [],
      files: [],
      contracts: [],
      focus: "column-join-plan",
    },
    "jev-latest",
  );

  assert.equal(reviewRequest.state.focus, "column-join-plan");
  assert.match(String(reviewRequest.state.review_intent), /counterexample|frozen diff/i);
  assert.equal(reviewRequest.questions.counterexample?.type, "noul");
});
