import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  applyBacklogPlan,
  buildBacklogPlan,
  normalizeBacklogEvidence,
  sealBacklogPlan,
} from "./backlog.js";
import type { BacklogIssue } from "./backlog.js";

function issue(number = 1): BacklogIssue {
  return {
    number,
    title: `Issue ${number}`,
    body: "Production regression",
    url: `https://github.com/test/repo/issues/${number}`,
    state: "open",
    labels: ["bug"],
    milestone: "Old milestone",
    assignees: ["octocat"],
    comments: [{ author: "octocat", body: "Confirmed in replay.", createdAt: "2026-01-01" }],
    createdAt: "2026-01-01",
    updatedAt: "2026-01-02",
  };
}

test("normalization preserves issue comments and rejects duplicate identities", () => {
  const normalized = normalizeBacklogEvidence([
    [
      { ...issue(), number: 1 },
      { ...issue(), number: 1, title: "Duplicate identity" },
    ],
  ]);

  assert.equal(normalized.length, 1);
  assert.deepEqual(normalized[0]?.comments, issue().comments);
});

test("backlog plans bind snapshot state, limit, and proposed mutations", async () => {
  const plan = buildBacklogPlan("test/repo", [issue()], {
    state: "closed",
    limit: 7,
  });
  assert.equal(plan.state, "closed");
  assert.equal(plan.limit, 7);
  assert.match(plan.planHash, /^[a-f0-9]{64}$/);

  plan.items[0]!.addLabels.push("priority/P0");
  await assert.rejects(
    applyBacklogPlan(".", "test/repo", plan, { execute: async () => "[]" }),
    /plan hash mismatch/,
  );
});

test("milestone merge reassigns issues before closing the source", async () => {
  const plan = buildBacklogPlan("test/repo", [issue()], {
    state: "open",
    limit: 10,
  });
  plan.milestoneActions.push({
    action: "merge",
    title: "Old milestone",
    targetTitle: "New milestone",
  });
  sealBacklogPlan(plan);
  const commandCalls: string[][] = [];
  const receipts: string[] = [];
  const execute = async (_cwd: string, args: string[]) => {
    commandCalls.push(args);
    if (args[0] === "issue") {
      return JSON.stringify([issue()]);
    }
    if (args.some((arg) => arg.includes("milestones?"))) {
      return JSON.stringify([
        { number: 10, title: "Old milestone" },
        { number: 20, title: "New milestone" },
      ]);
    }
    return "{}";
  };

  await applyBacklogPlan(".", "test/repo", plan, {
    execute,
    onMutation: async (mutation) => {
      receipts.push(mutation.kind);
    },
  });

  const editIndex = commandCalls.findIndex((args) => args[0] === "issue" && args[1] === "edit");
  const closeIndex = commandCalls.findIndex(
    (args) => args.includes("state=closed") && args.includes("repos/test/repo/milestones/10"),
  );
  assert.notEqual(editIndex, -1);
  assert.ok(editIndex < closeIndex);
  assert.ok(commandCalls[editIndex]?.includes("New milestone"));
  assert.deepEqual(receipts, ["issue", "milestone"]);
});
