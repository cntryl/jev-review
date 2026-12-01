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
  review,
} from "./review.js";
import { buildBacklogPlan, chunkBacklog } from "./backlog.js";
import type { JevRequest, JevResponse } from "./types.js";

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

test("deep modes suppress generic leads when their category says no supported result", () => {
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
    },
  };
  const response: JevResponse = {
    model: "jev-test",
    usage: { input_tokens: 1, output_tokens: 1 },
    answers: {
      hotspot: { type: "noul", noul: 0.74 },
      category: {
        type: "choice",
        choice: "no_supported_optimization",
        confidence: 0.8,
        probabilities: { no_supported_optimization: 0.8 },
      },
    },
  };

  assert.deepEqual(extractFindings("resources", deepRequest, response, 0.3, "response.json"), []);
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
