import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { JevReviewError } from "./error.js";

const execFileAsync = promisify(execFile);

export type Priority = "P0" | "P1" | "P2" | "P3";

export interface BacklogIssue {
  number: number;
  title: string;
  body: string;
  url: string;
  state: string;
  labels: string[];
  milestone: string | null;
  assignees: string[];
  comments: Array<{ author: string; body: string; createdAt: string }>;
  createdAt: string;
  updatedAt: string;
}

export interface BacklogPlanItem {
  number: number;
  title: string;
  priority: Priority;
  confidence: number;
  addLabels: string[];
  removeLabels: string[];
  milestone: string | null;
  milestoneAction: "keep" | "assign" | "create" | "split" | "merge";
  comment: string;
  evidence: string[];
}

export interface BacklogPlan {
  schema: "jev-review/backlog-plan/v1";
  repository: string;
  snapshotHash: string;
  state: BacklogState;
  limit: number;
  generatedAt: string;
  items: BacklogPlanItem[];
  milestoneActions: Array<{
    action: "create" | "merge";
    title: string;
    targetTitle?: string;
  }>;
  planHash: string;
}

export type BacklogState = "open" | "closed" | "all";
export type GitHubExecutor = (repository: string, args: string[]) => Promise<string>;

export interface BacklogMutationReceipt {
  kind: "issue" | "milestone";
  action: string;
  target: string;
  completedAt: string;
}

async function gh(repository: string, args: string[]): Promise<string> {
  try {
    const result = await execFileAsync("gh", args, {
      cwd: repository,
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000,
    });
    return result.stdout;
  } catch (error) {
    throw new JevReviewError(`gh ${args.join(" ")} failed`, { cause: error });
  }
}

function optionalString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function namedValues(values: unknown, field: "name" | "login"): string[] {
  if (!Array.isArray(values)) {
    return [];
  }
  return values
    .map((value) =>
      typeof value === "string"
        ? value
        : value && typeof value === "object" && field in value
          ? typeof (value as Record<string, unknown>)[field] === "string"
            ? String((value as Record<string, unknown>)[field])
            : ""
          : "",
    )
    .filter(Boolean);
}

export function normalizeBacklogEvidence(evidence: unknown[]): BacklogIssue[] {
  const issues: BacklogIssue[] = [];
  const seen = new Set<number>();
  const rows = evidence.flatMap((value) => {
    if (Array.isArray(value)) {
      return value;
    }
    if (value && typeof value === "object" && Array.isArray((value as { items?: unknown }).items)) {
      return (value as { items: unknown[] }).items;
    }
    return [value];
  });
  for (const row of rows) {
    if (!row || typeof row !== "object") {
      continue;
    }
    const value = row as Record<string, unknown>;
    const number = Number(value.number ?? value.id ?? value.key);
    if (!Number.isSafeInteger(number) || number < 1 || seen.has(number)) {
      continue;
    }
    seen.add(number);
    const title = typeof value.title === "string" ? value.title : optionalString(value.name);
    if (!title) {
      continue;
    }
    const milestone =
      value.milestone && typeof value.milestone === "object"
        ? optionalString((value.milestone as { title?: unknown }).title)
        : optionalString(value.milestone);
    const comments = Array.isArray(value.comments)
      ? value.comments
          .filter((comment): comment is Record<string, unknown> =>
            Boolean(comment && typeof comment === "object"),
          )
          .map((comment) => ({
            author:
              comment.author && typeof comment.author === "object"
                ? optionalString((comment.author as { login?: unknown }).login)
                : optionalString(comment.author),
            body: optionalString(comment.body),
            createdAt: optionalString(comment.createdAt ?? comment.created_at),
          }))
      : [];
    issues.push({
      number,
      title,
      body: optionalString(value.body),
      url: optionalString(value.url),
      state: optionalString(value.state) || "open",
      labels: namedValues(value.labels, "name"),
      milestone: milestone || null,
      assignees: namedValues(value.assignees, "login"),
      comments,
      createdAt: optionalString(value.createdAt ?? value.created_at),
      updatedAt: optionalString(value.updatedAt ?? value.updated_at),
    });
  }
  return issues;
}

export async function fetchBacklog(
  repository: string,
  repo: string,
  limit = 10_000,
  state: BacklogState = "open",
  execute: GitHubExecutor = gh,
): Promise<BacklogIssue[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
    throw new RangeError("backlog limit must be between 1 and 10000");
  }
  const raw = await execute(repository, [
    "issue",
    "list",
    "--repo",
    repo,
    "--state",
    state,
    "--limit",
    String(limit),
    "--json",
    "number,title,body,url,state,labels,milestone,assignees,comments,createdAt,updatedAt",
  ]);
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new JevReviewError("GitHub issue list returned an unexpected response");
  }
  const issues = normalizeBacklogEvidence(parsed);
  if (issues.length !== parsed.length) {
    throw new JevReviewError("GitHub issue list returned duplicate or invalid issues");
  }
  return issues;
}

export function chunkBacklog(issues: BacklogIssue[], batchSize: number): BacklogIssue[][] {
  if (!(Number.isSafeInteger(batchSize) && batchSize > 0)) {
    throw new RangeError("backlog batch size must be a positive safe integer");
  }
  const chunks: BacklogIssue[][] = [];
  for (let offset = 0; offset < issues.length; offset += batchSize) {
    chunks.push(issues.slice(offset, offset + batchSize));
  }
  return chunks;
}

export function inferPriority(issue: BacklogIssue): Priority {
  const text = `${issue.title}\n${issue.body}\n${issue.labels.join("\n")}`.toLowerCase();
  if (/\b(security|data loss|corruption|production|outage|critical|p0)\b/.test(text)) {
    return "P0";
  }
  if (/\b(blocker|broken|regression|customer|p1)\b/.test(text)) {
    return "P1";
  }
  if (/\b(dependency|milestone|release|p2)\b/.test(text) || issue.milestone) {
    return "P2";
  }
  return "P3";
}

function snapshotHash(issues: BacklogIssue[]): string {
  return createHash("sha256").update(JSON.stringify(issues)).digest("hex").slice(0, 16);
}

function hashPlan(plan: Omit<BacklogPlan, "planHash">): string {
  const { generatedAt: _generatedAt, ...stable } = plan;
  return createHash("sha256").update(JSON.stringify(stable)).digest("hex");
}

export function sealBacklogPlan(plan: BacklogPlan): BacklogPlan {
  const { planHash: _planHash, ...mutable } = plan;
  plan.planHash = hashPlan(mutable);
  return plan;
}

export function buildBacklogPlan(
  repository: string,
  issues: BacklogIssue[],
  options: { state?: BacklogState; limit?: number } = {},
): BacklogPlan {
  const plan: BacklogPlan = {
    schema: "jev-review/backlog-plan/v1",
    repository,
    snapshotHash: snapshotHash(issues),
    state: options.state ?? "open",
    limit: options.limit ?? 10_000,
    generatedAt: new Date().toISOString(),
    items: issues.map((issue) => ({
      number: issue.number,
      title: issue.title,
      priority: inferPriority(issue),
      confidence: issue.body.trim() || issue.comments.length ? 0.6 : 0.4,
      addLabels: [],
      removeLabels: [],
      milestone: issue.milestone,
      milestoneAction: "keep",
      comment: "",
      evidence: [
        issue.url,
        issue.body ? "issue body" : "missing issue body",
        `${issue.comments.length} comment(s)`,
      ],
    })),
    milestoneActions: [],
    planHash: "",
  };
  return sealBacklogPlan(plan);
}

export async function applyBacklogPlan(
  cwd: string,
  repo: string,
  plan: BacklogPlan,
  dependencies: {
    execute?: GitHubExecutor;
    onMutation?: (receipt: BacklogMutationReceipt) => Promise<void> | void;
  } = {},
): Promise<void> {
  if (plan.schema !== "jev-review/backlog-plan/v1") {
    throw new JevReviewError("unsupported backlog plan schema");
  }
  const { planHash: actualPlanHash, ...mutable } = plan;
  if (actualPlanHash !== hashPlan(mutable)) {
    throw new JevReviewError("backlog plan hash mismatch; approve the current plan before apply");
  }
  const execute = dependencies.execute ?? gh;
  const current = await fetchBacklog(cwd, repo, plan.limit, plan.state, execute);
  const currentHash = snapshotHash(current);
  if (currentHash !== plan.snapshotHash) {
    throw new JevReviewError(
      `backlog plan is stale: expected ${plan.snapshotHash}, current snapshot is ${currentHash}`,
    );
  }
  const milestones: Array<{ number: number; title: string }> = [];
  if (plan.milestoneActions.some((action) => action.action === "merge")) {
    const rawMilestones = await execute(cwd, [
      "api",
      `repos/${repo}/milestones?state=all&per_page=100`,
    ]);
    const milestoneRows: unknown = JSON.parse(rawMilestones);
    if (!Array.isArray(milestoneRows)) {
      throw new JevReviewError("GitHub milestone list returned an unexpected response");
    }
    milestones.push(
      ...milestoneRows.filter((milestone): milestone is { number: number; title: string } =>
        Boolean(
          milestone &&
          typeof milestone === "object" &&
          typeof (milestone as { number?: unknown }).number === "number" &&
          typeof (milestone as { title?: unknown }).title === "string",
        ),
      ),
    );
  }
  for (const action of plan.milestoneActions) {
    if (action.action !== "merge") {
      continue;
    }
    if (!action.targetTitle || action.targetTitle === action.title) {
      throw new JevReviewError(`milestone merge '${action.title}' has no distinct target`);
    }
    if (!milestones.some((milestone) => milestone.title === action.title)) {
      throw new JevReviewError(`unable to find milestone '${action.title}'`);
    }
    if (
      !milestones.some((milestone) => milestone.title === action.targetTitle) &&
      !plan.milestoneActions.some(
        (candidate) => candidate.action === "create" && candidate.title === action.targetTitle,
      )
    ) {
      throw new JevReviewError(`unable to find target milestone '${action.targetTitle}'`);
    }
  }
  const reportMutation = async (receipt: Omit<BacklogMutationReceipt, "completedAt">) => {
    await dependencies.onMutation?.({
      ...receipt,
      completedAt: new Date().toISOString(),
    });
  };
  for (const action of plan.milestoneActions) {
    if (action.action === "create") {
      await execute(cwd, [
        "api",
        "--method",
        "POST",
        `repos/${repo}/milestones`,
        "-f",
        `title=${action.title}`,
      ]);
      await reportMutation({ kind: "milestone", action: "create", target: action.title });
    }
    if (action.action === "merge" && action.targetTitle) {
      const source = milestones.find((milestone) => milestone.title === action.title);
      if (!source) {
        throw new JevReviewError(`unable to find milestone '${action.title}'`);
      }
      for (const sourceIssue of current.filter((item) => item.milestone === action.title)) {
        await execute(cwd, [
          "issue",
          "edit",
          String(sourceIssue.number),
          "--repo",
          repo,
          "--milestone",
          action.targetTitle,
        ]);
        await reportMutation({
          kind: "issue",
          action: "milestone-reassign",
          target: String(sourceIssue.number),
        });
      }
      await execute(cwd, [
        "api",
        "--method",
        "PATCH",
        `repos/${repo}/milestones/${source.number}`,
        "-f",
        "state=closed",
      ]);
      await reportMutation({ kind: "milestone", action: "close", target: action.title });
    }
  }
  const currentByNumber = new Map(current.map((issue) => [issue.number, issue]));
  for (const item of plan.items) {
    const args = ["issue", "edit", String(item.number), "--repo", repo];
    for (const label of item.addLabels) {
      args.push("--add-label", label);
    }
    for (const label of item.removeLabels) {
      args.push("--remove-label", label);
    }
    const currentIssue = currentByNumber.get(item.number);
    if (!currentIssue) {
      throw new JevReviewError(`plan item #${item.number} is absent from the current snapshot`);
    }
    if (
      item.milestone &&
      item.milestoneAction !== "keep" &&
      item.milestone !== currentIssue.milestone
    ) {
      args.push("--milestone", item.milestone);
    }
    if (
      item.addLabels.length ||
      item.removeLabels.length ||
      args.some((arg) => arg === "--milestone")
    ) {
      await execute(cwd, args);
      await reportMutation({ kind: "issue", action: "edit", target: String(item.number) });
    }
    if (item.comment.trim()) {
      await execute(cwd, [
        "issue",
        "comment",
        String(item.number),
        "--repo",
        repo,
        "--body",
        item.comment,
      ]);
      await reportMutation({ kind: "issue", action: "comment", target: String(item.number) });
    }
  }
}
