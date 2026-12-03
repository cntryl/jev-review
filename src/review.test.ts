import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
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
  retryReview,
} from "./review.js";
import { buildBacklogPlan, chunkBacklog } from "./backlog.js";
import { parseCases } from "./adversarial.js";
import { requestBytes } from "./requests.js";
import type {
  ConcreteCase,
  JevRequest,
  JevResponse,
  ReviewContext,
  ReviewOptions,
} from "./types.js";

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

test("a 40 KiB contract selects relevant excerpts and bundles adversarial lenses", async () => {
  const outputDir = await mkdtemp(path.join(os.tmpdir(), "jev-review-contract-"));
  const contract = source(
    "contract.md",
    `# Archive\n${"Unrelated archive.\n".repeat(2200)}\n# Stable order\nPreserve ordering for sortItems.\n`,
  );
  const report = await review(
    "adversarial-review",
    {
      ...context,
      diff: [source("sort.ts", "@@ -1 +1 @@\n-sortItems(false)\n+sortItems(true)\n")],
      focus: "sortItems stable order",
      contracts: [contract],
    },
    ["semantics", "tests"],
    { ...settings, outputDir, dryRun: true },
  );
  assert.equal(report.results.length, 1);
  const payload = await readFile(report.results[0]!.requestFile, "utf8");
  assert.match(payload, /Preserve ordering for sortItems/);
  assert.ok(requestBytes(JSON.parse(payload)) <= 27_488);
});

test("repeated exploratory questions cannot produce adversarial leads", async () => {
  const outputDir = await mkdtemp(path.join(os.tmpdir(), "jev-review-observations-"));
  const report = await review(
    "adversarial-review",
    { ...context, diff: [source("sort.ts", "@@ -1 +1 @@\n-before\n+after\n")] },
    ["semantics"],
    { ...settings, outputDir },
    undefined,
    {
      resolveApiKey: async () => "test-key",
      askJev: async (request) => ({
        ...answer(request),
        answers: Object.fromEntries(
          Object.keys(request.questions).map((id) => [
            id,
            { type: "noul", noul: id === "control" ? 0.1 : 0.9 },
          ]),
        ),
      }),
    },
  );
  assert.deepEqual(report.findings, []);
});

const testLocation = { path: "sort.ts", side: "new", startLine: 2, endLine: 2 } as const;

function concreteCase(properties: Partial<ConcreteCase> = {}): ConcreteCase {
  return {
    id: "direct",
    lens: "semantics",
    claim: "Sort returns the wrong order",
    input: [3, 2, 1],
    codePath: "sortItems",
    expected: [1, 2, 3],
    observed: [3, 2, 1],
    evidence: { actual: [3, 2, 1] },
    location: testLocation,
    ...properties,
  };
}

test("direct and indirect case anchors gate leads, with strongest duplicates and a per-lens cap", async () => {
  const diff = source(
    "sort.ts",
    "@@ -1,4 +1,4 @@\n // unchanged first line\n-before\n+after\n // unchanged third line\n-old\n+new\n",
  );
  const via = { path: "helper.ts", side: "new", startLine: 5, endLine: 5 } as const;
  const changeAtFour = { ...testLocation, startLine: 4, endLine: 4 };
  const candidates = parseCases(
    JSON.stringify([
      concreteCase(),
      concreteCase({ id: "duplicate", location: changeAtFour }),
      concreteCase({ id: "indirect", input: [4, 3], location: via, changeAnchor: testLocation }),
      concreteCase({ id: "weak-link", input: [10, 20], location: via, changeAnchor: testLocation }),
      concreteCase({ id: "bad-control", input: [1, 2] }),
      concreteCase({ id: "out-of-diff", location: via }),
      concreteCase({
        id: "wrong-side-range",
        location: { ...testLocation, side: "old", startLine: 1, endLine: 2 },
      }),
      concreteCase({
        id: "unchanged-call",
        location: via,
        changeAnchor: { ...testLocation, startLine: 3, endLine: 3 },
      }),
      concreteCase({ id: "same-output", observed: [1, 2, 3] }),
    ]),
  );
  const report = await review(
    "adversarial-review",
    { ...context, diff: [diff] },
    ["semantics", "tests"],
    { ...settings, cases: candidates, maxLeadsPerLens: 2 },
    undefined,
    {
      resolveApiKey: async () => "test-key",
      askJev: async (request) => {
        const response = answer(request);
        const candidate = request.state.candidate as ConcreteCase | undefined;
        if (!candidate) return response;
        assert.equal(request.state.review_lens, candidate.lens);
        assert.ok(
          (request.state.diff as { content: string }[]).some(({ content }) =>
            content.includes("+after"),
          ),
        );
        response.answers.control = {
          type: "noul",
          noul: candidate.id === "bad-control" ? 0.31 : 0.3,
        };
        response.answers.support = {
          type: "noul",
          noul: candidate.id === "duplicate" ? 0.96 : 0.95,
        };
        if (request.questions.causal_link)
          response.answers.causal_link = {
            type: "noul",
            noul: candidate.id === "weak-link" ? 0.69 : 0.89,
          };
        return response;
      },
    },
  );
  assert.equal(report.requestSummary.sent, 6);
  assert.deepEqual(
    report.contextObservations.map(({ id }) => id),
    ["out-of-diff", "wrong-side-range", "unchanged-call", "same-output"],
  );
  assert.deepEqual(
    report.findings.map(({ caseIds }) => caseIds),
    [["direct", "duplicate"], ["indirect"]],
  );
  assert.deepEqual(report.findings[0]?.locations, [testLocation, changeAtFour]);
  assert.equal(report.findings[0]?.probability, 0.96);
  assert.deepEqual(report.findings[1]?.locations, [via, testLocation]);
  assert.equal(report.findings[1]?.causalProbability, 0.89);

  const capped = await review(
    "adversarial-review",
    { ...context, diff: [diff] },
    ["semantics"],
    { ...settings, cases: candidates.slice(0, 3), maxLeadsPerLens: 1 },
    undefined,
    {
      resolveApiKey: async () => "test-key",
      askJev: async (request) => {
        const response = answer(request);
        if (request.questions.support) response.answers.support = { type: "noul", noul: 0.9 };
        if (request.questions.causal_link)
          response.answers.causal_link = { type: "noul", noul: 0.8 };
        return response;
      },
    },
  );
  assert.deepEqual(capped.leadCounts, { semantics: { promoted: 1, capped: 1 } });
  assert.equal(capped.findings.length, 1);
});

test("one question cluster keeps the strongest score and the examined changed lines across slices", async () => {
  const patch = (file: string, line: number) =>
    source(file, `@@ -${line} +${line} @@\n-${"b".repeat(1600)}\n+${"a".repeat(1600)}\n`);
  const report = await review(
    "adversarial-review",
    { ...context, diff: [patch("a.ts", 3), patch("b.ts", 7)] },
    ["semantics"],
    { ...settings, maxContextBytes: 7000 },
    undefined,
    {
      resolveApiKey: async () => "test-key",
      askJev: async (request) => {
        const response = answer(request);
        const file = (request.state.diff as { path: string }[])[0]?.path;
        response.answers.wrong_observable = { type: "noul", noul: file === "a.ts" ? 0.81 : 0.92 };
        return response;
      },
    },
  );
  assert.equal(report.requestSummary.sent, 2);
  const clustered = report.observations.filter(
    ({ questionId }) => questionId === "wrong_observable",
  );
  assert.equal(clustered.length, 1);
  assert.equal(clustered[0]?.probability, 0.92);
  assert.deepEqual(
    clustered[0]?.locations.filter(({ side }) => side === "new"),
    [
      { path: "a.ts", side: "new", startLine: 3, endLine: 3 },
      { path: "b.ts", side: "new", startLine: 7, endLine: 7 },
    ],
  );
  assert.equal(report.findings.length, 0);
});

test("explicit contract sections match exact headings outside fenced code", async () => {
  const scope = {
    ...context,
    files: [source("sort.ts", "export function stableSort() {}")],
    contracts: [
      source(
        "contract.md",
        "# Other\nSeparate requirements\n\n```md\n# Wanted\nIn a fence\n```\n\n## Wanted\nOnly this rule.\n\n## Wanted more\nOther rule.\n",
      ),
    ],
  };
  const result = await review("code", scope, ["tests"], {
    ...settings,
    contractSections: ["Wanted"],
    dryRun: true,
  });
  const request = JSON.parse(await readFile(result.results[0]!.requestFile, "utf8"));
  assert.deepEqual(
    request.state.contracts.map(({ content }: { content: string }) => content),
    ["## Wanted\nOnly this rule.\n\n"],
  );
  assert.deepEqual(result.results[0]?.selection?.selected, [
    { path: "contract.md", heading: "Wanted", startLine: 9, endLine: 11 },
  ]);
  await assert.rejects(
    review("code", scope, ["tests"], {
      ...settings,
      contractSections: ["Other"],
      maxContextBytes: 500,
      dryRun: true,
    }),
    /500-byte.*contract.md: \d+ bytes/,
  );
});

test("concurrent token rejection reserves every child against a 50-call dispatch allowance", async () => {
  const patch = (index: number) =>
    source(
      `file-${index}.ts`,
      `@@ -1,2 +1,2 @@\n-${"a".repeat(625)}\n-${"b".repeat(625)}\n+${"c".repeat(625)}\n+${"d".repeat(625)}\n`,
    );
  let calls = 0;
  let active = 0;
  let peak = 0;
  const report = await review(
    "code",
    { ...context, diff: Array.from({ length: 30 }, (_, index) => patch(index)) },
    ["tests"],
    { ...settings, maxRequests: 50, batchSize: 8, maxContextBytes: 5400 },
    undefined,
    {
      resolveApiKey: async () => "test-key",
      askJev: async (request) => {
        calls += 1;
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active -= 1;
        const part = (request.state.diff as { content: string; path: string }[])[0]!;
        if (
          (part.content.includes("@@") && part.content.includes("d".repeat(625))) ||
          part.path === "file-0.ts"
        )
          throw new Error("TypeSafe returned HTTP 400: max_tokens_exceeded");
        return answer(request);
      },
    },
  );
  assert.ok(peak > 1);
  assert.equal(calls, 50);
  assert.equal(report.requestSummary.sent, calls);
  assert.ok(report.requestSummary.failures.token_limit! >= 30);
  assert.equal(report.coverage.complete, false);
  assert.equal(report.coverage.hunks?.length, 30);
  assert.ok(report.coverage.uncoveredHunks?.some(({ path }) => path === "file-0.ts"));
  assert.ok(report.coverage.uncoveredHunks!.length < 30, "fully recovered hunks count as covered");
});

test("replay validates all payloads and resends only failures with their original settings", async () => {
  const initial = await review(
    "code",
    context,
    ["planner", "semantics", "tests"],
    settings,
    undefined,
    {
      resolveApiKey: async () => "test-key",
      askJev: async (request) => {
        if (request.state.review_lens !== "tests") throw new Error("TypeSafe returned HTTP 503");
        return answer(request);
      },
    },
  );
  const failed = initial.results.filter(({ error }) => error);
  const successful = initial.results.find(({ status }) => status === "succeeded")!;
  const payload = await readFile(failed[0]!.requestFile, "utf8");
  const send: JevRequest[] = [];
  const dependencies = {
    resolveApiKey: async () => "test-key",
    askJev: async (request: JevRequest) => {
      send.push(request);
      return {
        ...answer(request),
        answers: Object.fromEntries(
          Object.keys(request.questions).map((id) => [id, { type: "noul", noul: 0.8 }]),
        ),
      } as JevResponse;
    },
  };
  await writeFile(failed[0]!.requestFile, payload.replace(settings.model, "different-jev"));
  await assert.rejects(
    retryReview(initial.reportFile!, initial, settings, undefined, dependencies),
    /receipt hash/,
  );
  assert.equal(send.length, 0);
  await writeFile(failed[0]!.requestFile, payload);

  const replayed = await retryReview(
    initial.reportFile!,
    initial,
    { ...settings, model: "ignored", threshold: 1 },
    undefined,
    dependencies,
  );
  assert.equal(replayed.priorReceipt, initial.reportFile);
  assert.equal(replayed.requestSummary.sent, 2);
  assert.deepEqual(send[0], JSON.parse(payload));
  assert.ok(send.every(({ model }) => model === settings.model));
  assert.ok(replayed.results.some(({ responseFile }) => responseFile === successful.responseFile));
  assert.equal(replayed.coverage.complete, true);
  assert.equal(replayed.threshold, settings.threshold);
  assert.deepEqual(replayed.findings, []);
  assert.ok(replayed.observations.some(({ lens }) => lens === "semantics"));

  const legacyFinding = {
    lens: "tests" as const,
    question: "Can the tests miss the defect?",
    type: "noul" as const,
    probability: 0.9,
    answer: "yes",
    responseFile: successful.responseFile!,
    questionId: "legacy-question",
    files: successful.files,
  };
  const legacy = {
    ...initial,
    coverage: undefined,
    results: initial.results.map((result) =>
      result === successful
        ? { ...result, findings: [legacyFinding], observations: undefined }
        : result,
    ),
  } as unknown as typeof initial;
  const restored = await retryReview(
    initial.reportFile!,
    legacy,
    { ...settings, maxRequests: 1 },
    undefined,
    dependencies,
  );
  assert.equal(restored.requestSummary.sent, 1);
  assert.equal(restored.requestSummary.skipped, 1);
  assert.equal(restored.coverage.hunks, null);
  assert.equal(restored.coverage.complete, false);
  assert.deepEqual(restored.findings, []);
  assert.ok(
    restored.observations.some(({ questionId }) => questionId === legacyFinding.questionId),
  );
  const final = await retryReview(
    restored.reportFile!,
    restored,
    settings,
    undefined,
    dependencies,
  );
  assert.equal(final.requestSummary.sent, 1);
  assert.equal(final.coverage.complete, true);
});

test("diff retention cuts leave coverage unknown even after successful calls", async () => {
  const diff = {
    ...source("sort.ts", "@@ -1 +1 @@\n-before\n+partial"),
    truncated: true,
    parts: 2,
  };
  const report = await review(
    "code",
    {
      ...context,
      diff: [diff],
      truncations: [{ kind: "diff", path: "sort.ts", retainedParts: 1, byteLimit: 26 }],
    },
    ["tests"],
    settings,
    undefined,
    { resolveApiKey: async () => "test-key", askJev: async (request) => answer(request) },
  );
  assert.equal(report.requestSummary.succeeded, 1);
  assert.equal(report.coverage.complete, false);
  assert.deepEqual(report.coverage.unknownDiffFiles, ["sort.ts"]);
  assert.deepEqual(
    report.coverage.uncoveredHunks?.map(({ id }) => id),
    [1],
  );
  assert.deepEqual(
    report.coverage.hunks?.[0]?.changed.map(({ side }) => side),
    ["old"],
  );
});

test("token-rejected replay saves the parent until both child dispatches fit", async () => {
  const scope = {
    ...context,
    files: ["a.ts", "b.ts"].map((file) => source(file, "small chunk\n".repeat(400))),
  };
  let sent = 0;
  const provider = {
    resolveApiKey: async () => "test-key",
    askJev: async (request: JevRequest) => {
      sent += 1;
      if ((request.state.changed_files as unknown[]).length === 2)
        throw new Error("TypeSafe returned HTTP 400: max_tokens_exceeded");
      return answer(request);
    },
  };
  const initial = await review(
    "code",
    scope,
    ["tests"],
    { ...settings, maxRequests: 1 },
    undefined,
    provider,
  );
  assert.equal(sent, 1);
  assert.equal(initial.coverage.complete, false);
  assert.equal(initial.results[0]?.retried, undefined);

  sent = 0;
  const capped = await retryReview(
    initial.reportFile!,
    initial,
    { ...settings, maxRequests: 1 },
    undefined,
    provider,
  );
  assert.equal(sent, 1);
  assert.equal(capped.coverage.complete, false);
  assert.equal(capped.results[0]?.retried, undefined);
  assert.deepEqual(
    JSON.parse(await readFile(capped.results[0]!.requestFile, "utf8")),
    JSON.parse(await readFile(initial.results[0]!.requestFile, "utf8")),
  );

  sent = 0;
  const complete = await retryReview(
    capped.reportFile!,
    capped,
    { ...settings, maxRequests: 2 },
    undefined,
    provider,
  );
  assert.equal(sent, 2);
  assert.equal(complete.coverage.complete, true);
  assert.equal(complete.results.find(({ error }) => error)?.retried, true);
  assert.deepEqual(
    complete.results.filter(({ status }) => status === "succeeded").map(({ files }) => files),
    [["a.ts"], ["b.ts"]],
  );
});

test("code review clusters strong generic answers as observations with unchanged coverage", async () => {
  const patch = (file: string, line: number) =>
    source(file, `@@ -${line} +${line} @@\n-${"a".repeat(1200)}\n+${"b".repeat(1200)}\n`);
  const scope = { ...context, diff: [patch("a.ts", 2), patch("b.ts", 8)] };
  const run = (probability: number) =>
    review("code", scope, ["resources"], { ...settings, maxContextBytes: 5500 }, undefined, {
      resolveApiKey: async () => "test-key",
      askJev: async (request) => ({
        ...answer(request),
        answers: Object.fromEntries(
          Object.keys(request.questions).map((id) => [id, { type: "noul", noul: probability }]),
        ),
      }),
    });
  const high = await run(0.95);
  const low = await run(0.1);
  assert.deepEqual(high.findings, []);
  assert.ok(high.results.every(({ findings }) => findings.length === 0));
  assert.deepEqual(high.coverage, low.coverage);
  assert.deepEqual(high.coverage.files, ["a.ts", "b.ts"]);
  assert.equal(high.coverage.hunks?.length, 2);
  assert.ok(high.results.length > 1);
  const grouped = high.observations.find(
    ({ lens, probability }) => lens === "resources" && probability === 0.95,
  );
  assert.ok(grouped);
  assert.deepEqual(
    grouped.locations.filter(({ side }) => side === "new"),
    [
      { path: "a.ts", side: "new", startLine: 2, endLine: 2 },
      { path: "b.ts", side: "new", startLine: 8, endLine: 8 },
    ],
  );
  assert.equal(
    high.observations.filter(({ questionId }) => questionId === grouped.questionId).length,
    1,
  );
});

test("code review only scores checkable cases with changed-line anchors", async () => {
  const report = await review(
    "code",
    {
      ...context,
      diff: [source("sort.ts", "@@ -2 +2 @@\n-sortAscending(items)\n+sortDescending(items)\n")],
    },
    ["semantics"],
    {
      ...settings,
      cases: [
        concreteCase(),
        concreteCase({ id: "unanchored", location: { ...testLocation, startLine: 1, endLine: 1 } }),
        concreteCase({ id: "matching", observed: [1, 2, 3] }),
      ],
    },
    undefined,
    {
      resolveApiKey: async () => "test-key",
      askJev: async (request) => {
        const response = answer(request);
        if (request.questions.support) {
          assert.equal(request.state.review_mode, "code");
          assert.equal((request.state.candidate as ConcreteCase).id, "direct");
          response.answers.support = { type: "noul", noul: 0.9 };
        }
        return response;
      },
    },
  );
  assert.equal(report.requestSummary.sent, 2);
  assert.equal(report.coverage.complete, true);
  assert.equal(report.coverage.hunks?.length, 1);
  assert.deepEqual(
    report.findings.map(({ case: candidate, locations }) => [candidate?.id, locations]),
    [["direct", [testLocation]]],
  );
  assert.deepEqual(
    report.contextObservations.map(({ id }) => id),
    ["unanchored", "matching"],
  );
});
