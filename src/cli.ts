#!/usr/bin/env node
import path from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createReviewContext } from "./git.js";
import { defaultLenses } from "./lenses.js";
import { candidateLabels, focusedReview, plannerEvidence, review } from "./review.js";
import { defaultContextBytes, defaultInputTokens } from "./requests.js";
import { verify } from "./verify.js";
import { sourceTexts } from "./text.js";
import {
  applyBacklogPlan,
  buildBacklogPlan,
  fetchBacklog,
  normalizeBacklogEvidence,
} from "./backlog.js";
import type { BacklogPlan } from "./backlog.js";
import type { ReviewContext, ReviewLens, ReviewMode } from "./types.js";

interface CliOptions {
  mode: ReviewMode;
  focus?: string;
  base: string;
  head: string;
  diffFile?: string;
  files: string[];
  contracts: string[];
  lenses: ReviewLens[];
  explicitLenses: boolean;
  model: string;
  threshold: number;
  outputDir: string;
  apiKeyFile?: string;
  dryRun: boolean;
  maxFileBytes: number;
  maxDiffBytes: number;
  maxFileChunks: number;
  maxContextBytes: number;
  maxInputTokens: number;
  batchSize: number;
  requestTimeoutMs: number;
  githubRepo?: string;
  backlogState: "open" | "closed" | "all";
  backlogLimit: number;
  backlogPlanFile?: string;
  applyPlanFile?: string;
  candidatesFile?: string;
  severity: boolean;
}

const modeHelp: Record<ReviewMode, { summary: string; evidence: string; example: string }> = {
  code: {
    summary: "Review planner/runtime parity, semantics, resources, and test strength.",
    evidence:
      "Provide a base/head diff or an explicit --diff file. Changed source is inferred; add --file for evidence outside the diff.",
    example: "jev-review code . --base origin/main --head HEAD --contract docs/product-contract.md",
  },
  bughunt: {
    summary:
      "Deep hypothesis-driven hunt for invariant, boundary, failure-atomicity and recovery defects.",
    evidence:
      "Require --focus <subsystem> and at least one --contract. Supply a diff or explicit source; every positive lead must name a trigger, invariant and probe.",
    example:
      "jev-review bughunt . --focus column-storage --contract docs/columnar-table-contract.md",
  },
  optimize: {
    summary:
      "Find a measurable optimization in one named hot path while preserving output and failure behavior.",
    evidence:
      "Require --focus <hot path> and at least one --contract. Supply a diff or focused source plus a benchmark or workload bound.",
    example: "jev-review optimize . --focus backlog-apply --contract docs/backlog-contract.md",
  },
  "adversarial-review": {
    summary:
      "Challenge a frozen implementation diff against its exact purpose, acceptance contract and tests.",
    evidence:
      "Require a source diff and at least one --contract. Use --focus to state the claim being disproved.",
    example:
      "jev-review adversarial-review . --base origin/main --head HEAD --focus column-join-plan --contract docs/columnar-table-contract.md",
  },
  issue: {
    summary: "Review issue scope, deterministic evidence, acceptance criteria, and dependencies.",
    evidence:
      "Provide the issue body as one or more --file inputs and add roadmap/contract files that define dependencies and scope.",
    example: "jev-review issue . --file target/issue.json --contract docs/product-roadmap.md",
  },
  document: {
    summary:
      "Review documentation accuracy, cross-document consistency, clarity, and operator expectations.",
    evidence:
      "Provide the document with --file and the source contracts or neighboring docs with --contract.",
    example:
      "jev-review document . --file docs/production-readiness.md --contract docs/product-roadmap.md",
  },
  prioritize: {
    summary:
      "Assess backlog impact, readiness, dependencies, and the rationale for a next finite slice.",
    evidence:
      "Provide current backlog evidence with --file and the owning roadmap/readiness files with --contract.",
    example:
      "jev-review prioritize . --file target/open-issues.json --contract docs/product-roadmap.md",
  },
  backlog: {
    summary:
      "Triage a GitHub issue backlog and plan P0-P3 priorities, labels, dependencies and milestones.",
    evidence:
      "Fetch issues from GitHub with --github-repo, or supply saved --file evidence. Use --dry-run before approved mutations.",
    example: "jev-review backlog . --github-repo owner/repo --limit 10000 --dry-run",
  },
  verify: {
    summary: "Rank concrete claims against their evidence and a known-false control.",
    evidence:
      "Supply --candidates <JSON file> with id, claim, evidence, and optional probeOutputs. Use --severity for a 0–4 impact score.",
    example: "jev-review verify --candidates candidates.json --severity",
  },
};

function usage(mode?: ReviewMode): string {
  const modeSection = mode
    ? `
Mode: ${mode}
${modeHelp[mode].summary}
${mode === "verify" ? "Questions: one yes/no judgment per candidate and a control in each request" : `Default lenses: ${defaultLenses[mode].join(",")}`}
Evidence: ${modeHelp[mode].evidence}
Example:
  ${modeHelp[mode].example}
`
    : `
Commands:
  code                    Review a Git diff and its source (default review mode)
  bughunt                 Deep focused invariant and failure-boundary hunt
  optimize                Find measurable hot-path and resource optimizations
  adversarial-review      Challenge a frozen diff for concrete counterexamples
  issue                   Review issue scope, evidence, acceptance and dependencies
  document                Review documentation accuracy, consistency and reader impact
  prioritize              Compare backlog evidence and recommend a next slice
  backlog                 Triage and organize a GitHub issue backlog
  verify                  Rank evidence-backed candidates against controls
  describe                Emit machine-readable local usage and guardrails
`;
  return `jev-review <code|bughunt|optimize|adversarial-review|issue|document|prioritize|backlog|verify> [repository]
${modeSection}
Options:
  --mode <name>           Mode when using the 'review' alias
  --focus <subsystem>     Required subsystem or hot-path focus
  --base <ref>            Base Git ref (default: HEAD)
  --head <ref>            Head Git ref (default: WORKTREE)
  --diff <file>           Read an existing unified/binary diff
  --file <path>           Add a source or evidence file (repeatable)
  --contract <path>       Add an acceptance contract or design doc (repeatable)
  --github-repo <owner/repo> Fetch backlog issues from GitHub
  --state <open|closed|all> GitHub issue state (default: open)
  --limit <n>             Maximum GitHub issues to fetch (default: 10000)
  --plan <path>           Write the generated backlog plan to a path
  --apply <path>          Apply an approved backlog plan (incompatible with --dry-run)
  --candidates <path>     Candidate JSON for verify mode
  --severity              Add a 0–4 severity estimate in verify mode
  --lens <csv>            Override the mode's default lenses
  --model <name>          TypeSafe model alias (default: jev-latest)
  --threshold <number>    Lead threshold (default: 0.70 for focused review/verify, 0.30 otherwise)
  --output <dir>          Receipt directory (default: target/jev-review)
  --api-key-file <path>   Jev key file (default: ~/.config/typesafe/jev.key)
  --max-file-bytes <n>    Per-file source cap (default: 65536)
  --max-diff-bytes <n>    Bytes per diff chunk (default: 262144)
  --max-file-chunks <n>   Maximum chunks retained per source or diff input (default: 8)
  --max-context-bytes <n>  Maximum serialized bytes per request (default: ${defaultContextBytes})
  --max-input-tokens <n>   Input token budget estimated from UTF-8 bytes (default: ${defaultInputTokens})
  --batch-size <n>        Maximum concurrent Jev requests (default: 2)
  --request-timeout-ms <n> TypeSafe request deadline (default: 120000)
  --dry-run               Write requests without calling TypeSafe
  -h, --help              Show help

Credentials: TYPESAFE_API_KEY or ~/.config/typesafe/jev.key.
Receipts: target/jev-review/ by default; exact source is hashed into names.
Exits: 0 no threshold lead, 2 verification lead, 1 invocation/API failure.
`;
}

function fail(message: string): never {
  process.stderr.write(`jev-review: ${message}\n\n${usage()}`);
  process.exit(1);
}

function take(args: string[], index: number): string {
  const value = args[index + 1];
  if (value === undefined) {
    return fail(`missing value after ${args[index]}`);
  }
  return value;
}

function parseLenses(mode: ReviewMode, value: string): ReviewLens[] {
  const values = value.split(",").map((part) => part.trim());
  for (const lens of values) {
    if (!defaultLenses[mode].includes(lens as ReviewLens)) {
      fail(`review lens '${lens}' is not valid for mode '${mode}'`);
    }
  }
  return [...new Set(values)] as ReviewLens[];
}

function parseMode(command: string | undefined): ReviewMode {
  if (command === "review" || command === "code" || command === undefined) {
    return "code";
  }
  if (
    command === "bughunt" ||
    command === "optimize" ||
    command === "adversarial-review" ||
    command === "issue" ||
    command === "document" ||
    command === "prioritize" ||
    command === "backlog" ||
    command === "verify"
  ) {
    return command;
  }
  return fail(`unknown command '${command}'`);
}

function parse(args: string[]): { repository: string; options: CliOptions } {
  const command = args[0];
  if (command === "--help" || command === "-h") {
    process.stdout.write(usage());
    process.exit(0);
  }
  if (command === "describe") {
    process.stdout.write(`${JSON.stringify(agentDescription(), null, 2)}\n`);
    process.exit(0);
  }
  if (!command) {
    return fail("expected a review command");
  }
  let mode = parseMode(command);
  const modeWasExplicit = command !== "review" && command !== "code";
  let lensValue: string | undefined;
  let thresholdOverride: number | undefined;
  const positionals: string[] = [];
  const options: CliOptions = {
    mode,
    base: "HEAD",
    head: "WORKTREE",
    files: [],
    contracts: [],
    lenses: defaultLenses[mode],
    explicitLenses: false,
    model: "jev-latest",
    threshold: 0.3,
    outputDir: "target/jev-review",
    dryRun: false,
    maxFileBytes: 65_536,
    maxDiffBytes: 262_144,
    maxFileChunks: 8,
    maxContextBytes: defaultContextBytes,
    maxInputTokens: defaultInputTokens,
    batchSize: 2,
    requestTimeoutMs: 120_000,
    backlogState: "open",
    backlogLimit: 10_000,
    severity: false,
  };
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    switch (arg) {
      case "--base":
        options.base = take(args, index++);
        break;
      case "--head":
        options.head = take(args, index++);
        break;
      case "--mode":
        if (modeWasExplicit) {
          fail(`--mode cannot override the '${command}' command`);
        }
        mode = take(args, index++) as ReviewMode;
        if (!Object.hasOwn(defaultLenses, mode)) {
          fail(`unknown review mode '${mode}'`);
        }
        options.mode = mode;
        options.lenses = defaultLenses[mode];
        break;
      case "--focus":
        options.focus = take(args, index++);
        break;
      case "--diff":
        options.diffFile = take(args, index++);
        break;
      case "--file":
        options.files.push(take(args, index++));
        break;
      case "--contract":
        options.contracts.push(take(args, index++));
        break;
      case "--github-repo":
        options.githubRepo = take(args, index++);
        break;
      case "--state": {
        const state = take(args, index++);
        if (state !== "open" && state !== "closed" && state !== "all") {
          fail("backlog state must be open, closed or all");
        }
        options.backlogState = state;
        break;
      }
      case "--limit":
        options.backlogLimit = Number(take(args, index++));
        break;
      case "--plan":
        options.backlogPlanFile = take(args, index++);
        break;
      case "--apply":
        options.applyPlanFile = take(args, index++);
        break;
      case "--candidates":
        options.candidatesFile = take(args, index++);
        break;
      case "--severity":
        options.severity = true;
        break;
      case "--lens":
        lensValue = take(args, index++);
        break;
      case "--model":
        options.model = take(args, index++);
        break;
      case "--threshold":
        thresholdOverride = Number(take(args, index++));
        break;
      case "--output":
        options.outputDir = take(args, index++);
        break;
      case "--api-key-file":
        options.apiKeyFile = take(args, index++);
        break;
      case "--max-file-bytes":
        options.maxFileBytes = Number(take(args, index++));
        break;
      case "--max-diff-bytes":
        options.maxDiffBytes = Number(take(args, index++));
        break;
      case "--max-file-chunks":
        options.maxFileChunks = Number(take(args, index++));
        break;
      case "--max-context-bytes":
        options.maxContextBytes = Number(take(args, index++));
        break;
      case "--max-input-tokens":
        options.maxInputTokens = Number(take(args, index++));
        break;
      case "--batch-size":
        options.batchSize = Number(take(args, index++));
        break;
      case "--request-timeout-ms":
        options.requestTimeoutMs = Number(take(args, index++));
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--help":
      case "-h":
        process.stdout.write(usage(options.mode));
        process.exit(0);
        break;
      default:
        if (arg?.startsWith("-")) {
          return fail(`unknown option '${arg}'`);
        }
        if (arg !== undefined) {
          positionals.push(arg);
        }
    }
  }
  if (positionals.length > 1) {
    return fail("only one repository path may be supplied");
  }
  options.threshold = thresholdOverride ?? (focusedReview(mode) || mode === "verify" ? 0.7 : 0.3);
  if (!(options.threshold >= 0 && options.threshold <= 1)) {
    return fail("threshold must be between 0 and 1");
  }
  if (
    !(
      Number.isSafeInteger(options.maxFileBytes) &&
      options.maxFileBytes >= 4 &&
      Number.isSafeInteger(options.maxDiffBytes) &&
      options.maxDiffBytes >= 4
    )
  ) {
    return fail("byte limits must be safe integers of at least 4");
  }
  if (
    ![options.maxFileChunks, options.batchSize].every(
      (limit) => Number.isSafeInteger(limit) && limit > 0,
    )
  ) {
    return fail("chunk and batch limits must be positive integers");
  }
  if (
    !(
      Number.isSafeInteger(options.requestTimeoutMs) &&
      options.requestTimeoutMs > 0 &&
      options.requestTimeoutMs <= 2_147_483_647
    )
  ) {
    return fail("request timeout must be a positive integer up to 2147483647 ms");
  }
  if (!(Number.isSafeInteger(options.maxContextBytes) && options.maxContextBytes > 0)) {
    return fail("max context bytes must be a positive safe integer");
  }
  if (
    !Number.isSafeInteger(options.maxInputTokens) ||
    options.maxInputTokens < 1024 ||
    options.maxInputTokens > 262_000
  ) {
    return fail("input token budget must be an integer from 1024 to 262000");
  }
  if (
    !(
      Number.isSafeInteger(options.backlogLimit) &&
      options.backlogLimit >= 1 &&
      options.backlogLimit <= 10_000
    )
  ) {
    return fail("backlog limit must be between 1 and 10000");
  }
  if (lensValue !== undefined) {
    options.lenses = parseLenses(options.mode, lensValue);
    options.explicitLenses = true;
  }
  if (options.applyPlanFile && options.dryRun) {
    fail("--apply cannot be combined with --dry-run");
  }
  if (mode === "verify") {
    if (!options.candidatesFile) fail("verify requires --candidates <JSON file>");
    if (options.applyPlanFile) fail("--apply is unavailable in verify mode");
  } else if (options.candidatesFile || options.severity) {
    fail("--candidates and --severity require verify mode");
  }
  return {
    repository: path.resolve(positionals[0] ?? process.cwd()),
    options,
  };
}

function validateReviewContext(options: CliOptions, context: ReviewContext): void {
  if (
    (options.mode === "bughunt" ||
      options.mode === "optimize" ||
      options.mode === "adversarial-review") &&
    (!options.focus?.trim() || options.contracts.length === 0)
  ) {
    fail(`${options.mode} requires --focus <subsystem or claim> and at least one --contract`);
  }
  context.focus = options.focus;
  if (
    options.mode !== "code" &&
    options.mode !== "bughunt" &&
    options.mode !== "optimize" &&
    options.mode !== "adversarial-review" &&
    options.mode !== "backlog" &&
    context.files.length === 0
  ) {
    fail(`mode '${options.mode}' requires at least one --file evidence input`);
  }
  if (options.mode === "backlog" && !options.githubRepo && context.files.length === 0) {
    fail("backlog requires --github-repo <owner/repo> or at least one --file evidence input");
  }
  if (options.mode === "prioritize" && candidateLabels(context.files).length === 0) {
    fail(
      "prioritize requires structured JSON items with number/id/key and title/name; use --file target/open-issues.json",
    );
  }
  const hasDiff = context.diff.some((part) => part.content.trim().length > 0);
  if (options.mode === "adversarial-review" && !hasDiff) {
    fail("adversarial-review requires a non-empty frozen diff");
  }
  if (
    (options.mode === "code" || options.mode === "bughunt" || options.mode === "optimize") &&
    context.files.length === 0 &&
    !hasDiff
  ) {
    fail("code review found no changed source; use --file for explicit source evidence");
  }
}

function agentDescription(): Record<string, unknown> {
  return {
    command: "jev-review",
    version: "0.1-local",
    modes: {
      code: {
        lenses: defaultLenses.code,
        required: "Git base/head diff or --diff; changed source is inferred",
        recommended: ["--contract <contract>"],
        example:
          "jev-review code . --base origin/main --head HEAD --contract docs/product-contract.md",
      },
      bughunt: {
        lenses: defaultLenses.bughunt,
        lensSelection:
          "Includes planner when the focus or a supplied path identifies planner evidence; --lens overrides selection",
        required: ["--focus <subsystem>", "--contract <authoritative invariant>"],
        recommended: ["--file <focused caller/callee source>", "--lens <focused lens csv>"],
        example:
          "jev-review bughunt . --focus column-storage --contract docs/columnar-table-contract.md",
      },
      optimize: {
        lenses: defaultLenses.optimize,
        required: ["--focus <hot path>", "--contract <performance or behavior contract>"],
        recommended: ["--file <focused source>", "--file <benchmark>", "--threshold 0.70"],
        example: "jev-review optimize . --focus backlog-apply --contract docs/backlog-contract.md",
      },
      "adversarial-review": {
        lenses: defaultLenses["adversarial-review"],
        required: ["--focus <claim>", "--contract <acceptance contract>", "frozen diff"],
        recommended: ["--file <focused caller/callee source>"],
        example:
          "jev-review adversarial-review . --base origin/main --head HEAD --focus column-join-plan --contract docs/columnar-table-contract.md",
      },
      issue: {
        lenses: defaultLenses.issue,
        required: "--file <saved issue JSON/text>",
        recommended: ["--contract <roadmap or contract>"],
        example: "jev-review issue . --file target/issue.json --contract docs/product-roadmap.md",
      },
      document: {
        lenses: defaultLenses.document,
        required: "--file <document>",
        recommended: ["--contract <authoritative neighboring doc>"],
        example: "jev-review document . --file docs/guide.md --contract docs/product-contract.md",
      },
      prioritize: {
        lenses: defaultLenses.prioritize,
        required: '--file <JSON array or {"items": []} with number/id/key and title/name>',
        recommended: ["--contract <roadmap>", "--contract <readiness record>"],
        example:
          "jev-review prioritize . --file target/open-issues.json --contract docs/product-roadmap.md",
      },
      backlog: {
        lenses: defaultLenses.backlog,
        required: "--github-repo <owner/repo> or --file <saved backlog JSON>",
        recommended: ["--state open", "--limit 10000", "--contract <roadmap>"],
        example: "jev-review backlog . --github-repo owner/repo --limit 10000 --dry-run",
      },
      verify: {
        required:
          "--candidates <JSON array or {candidates: []} of id, claim, evidence, optional probeOutputs>",
        recommended: ["--severity", "--dry-run"],
        example: "jev-review verify --candidates candidates.json --severity",
      },
    },
    defaults: {
      threshold: 0.3,
      focusedThreshold: 0.7,
      batchSize: 2,
      requestTimeoutMs: 120000,
      maxContextBytes: defaultContextBytes,
      maxInputTokens: defaultInputTokens,
      receiptDirectory: "target/jev-review",
      model: "jev-latest",
    },
    exits: {
      0: "No finding reached the threshold",
      2: "At least one lead requires source/executable verification",
      1: "Invocation, incomplete evidence, filesystem, deadline, or TypeSafe failure",
    },
    safety: {
      credentials: "TYPESAFE_API_KEY or ~/.config/typesafe/jev.key",
      dryRun:
        "--dry-run writes requests without a TypeSafe call or key lookup. Live backlog can still fetch GitHub issues. --apply is incompatible.",
      reviewPolicy:
        "Jev returns advisory probabilities; source and executable evidence decide defects and priority",
    },
  };
}

function backlogIssuesFromContext(context: ReviewContext) {
  const evidence: unknown[] = [];
  for (const text of sourceTexts(context.files).values()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    evidence.push(parsed);
  }
  return normalizeBacklogEvidence(evidence);
}

async function main(): Promise<void> {
  const { repository, options } = parse(process.argv.slice(2));
  if (options.mode === "verify") {
    const report = await verify(
      path.resolve(repository, options.candidatesFile!),
      options.severity,
      options,
      options.apiKeyFile,
    );
    if (report.dryRun) {
      process.stdout.write(
        `Wrote ${report.requests.length} verification requests. Report: ${report.reportFile}\n`,
      );
      return;
    }
    process.stdout.write(
      `Candidate\tYes\tControl\tDelta${options.severity ? "\tSeverity\tControl severity" : ""}\tLead\tClaim\n`,
    );
    for (const candidate of report.ranked) {
      const scores = [
        candidate.id,
        candidate.probability.toFixed(2),
        candidate.control.toFixed(2),
        candidate.delta.toFixed(2),
      ];
      if (options.severity)
        scores.push(candidate.severity!.toFixed(2), candidate.controlSeverity!.toFixed(2));
      scores.push(candidate.lead ? "yes" : "", candidate.claim.replace(/[\s\p{C}]+/gu, " ").trim());
      process.stdout.write(`${scores.join("\t")}\n`);
    }
    for (const request of report.requests) {
      if (request.error)
        process.stderr.write(`verify ${request.candidates.join(", ")}: ${request.error}\n`);
      else if (request.control !== null && request.control > 0.3)
        process.stderr.write(
          `verify ${request.candidates.join(", ")}: control scored ${request.control.toFixed(2)}; no lead promoted\n`,
        );
    }
    process.stdout.write(`Report: ${report.reportFile}\n`);
    process.exitCode = report.requests.some(({ error }) => error)
      ? 1
      : report.ranked.some(({ lead }) => lead)
        ? 2
        : 0;
    return;
  }
  if (options.applyPlanFile) {
    if (!options.githubRepo) {
      fail("--apply requires --github-repo <owner/repo>");
    }
    const raw = await readFile(options.applyPlanFile, "utf8");
    const plan = JSON.parse(raw) as BacklogPlan;
    if (plan.repository !== options.githubRepo) {
      fail("approved backlog plan repository does not match --github-repo");
    }
    const receiptFile = `${options.applyPlanFile}.receipt.json`;
    const mutations: unknown[] = [];
    await writeFile(
      receiptFile,
      `${JSON.stringify({ repository: options.githubRepo, planHash: plan.planHash, status: "applying", mutations }, null, 2)}\n`,
    );
    await applyBacklogPlan(repository, options.githubRepo, plan, {
      onMutation: async (mutation) => {
        mutations.push(mutation);
        await writeFile(
          receiptFile,
          `${JSON.stringify({ repository: options.githubRepo, planHash: plan.planHash, status: "applying", mutations }, null, 2)}\n`,
        );
      },
    });
    await writeFile(
      receiptFile,
      `${JSON.stringify({ repository: options.githubRepo, planHash: plan.planHash, status: "complete", mutations }, null, 2)}\n`,
    );
    process.stdout.write(`Applied approved backlog plan ${options.applyPlanFile}\n`);
    return;
  }
  const context = await createReviewContext({
    repository,
    base: options.base,
    head: options.head,
    diffFile: options.diffFile,
    includeDiff:
      options.mode === "code" ||
      options.mode === "bughunt" ||
      options.mode === "optimize" ||
      options.mode === "adversarial-review",
    files: options.files,
    contracts: options.contracts,
    maxFileBytes: options.maxFileBytes,
    maxDiffBytes: options.maxDiffBytes,
    maxFileChunks: options.maxFileChunks,
  });
  if (options.mode === "backlog" && options.githubRepo) {
    const issues = await fetchBacklog(
      repository,
      options.githubRepo,
      options.backlogLimit,
      options.backlogState,
    );
    context.files.push({
      path: `${options.githubRepo}-issues.json`,
      content: JSON.stringify(issues),
      truncated: false,
      part: 1,
      parts: 1,
    });
  }
  validateReviewContext(options, context);
  if (
    options.mode === "bughunt" &&
    !plannerEvidence(context) &&
    options.lenses.includes("planner")
  ) {
    if (options.explicitLenses) {
      process.stderr.write(
        "bughunt: planner lens explicitly selected without a planner-specific focus or path\n",
      );
    } else {
      options.lenses = options.lenses.filter((lens) => lens !== "planner");
      process.stderr.write(
        "bughunt: skipped planner lens because the focus and paths lack planner evidence\n",
      );
    }
  }
  if (options.mode === "backlog") {
    const repo = options.githubRepo ?? context.repository;
    const plan = buildBacklogPlan(repo, backlogIssuesFromContext(context), {
      state: options.backlogState,
      limit: options.backlogLimit,
    });
    const planPath = path.resolve(
      options.backlogPlanFile ?? path.join(options.outputDir, "backlog-plan.json"),
    );
    await mkdir(path.dirname(planPath), { recursive: true });
    await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`);
  }
  const report = await review(options.mode, context, options.lenses, options, options.apiKeyFile);
  for (const cut of report.truncations) {
    process.stderr.write(
      `Truncated ${cut.kind} ${cut.path}: retained ${cut.retainedParts} parts within the ${cut.byteLimit}-byte cap\n`,
    );
  }
  if (report.dryRun) {
    process.stdout.write(`Wrote ${report.results.length} Jev requests to ${options.outputDir}\n`);
    return;
  }

  for (const result of report.results) {
    if (result.error) {
      process.stderr.write(
        `${result.lens} slice ${result.slice}: ${result.error}${result.retried ? " (split and retried)" : ""}\n`,
      );
    } else if (result.control !== null && result.control > 0.3) {
      process.stderr.write(
        `${result.lens} slice ${result.slice}: control scored ${result.control.toFixed(2)}; no lead promoted\n`,
      );
    }
  }
  const complete = report.results.filter(({ error }) => !error).length;
  process.stdout.write(
    `${complete} Jev requests complete; ${report.findings.length} lead(s) at or above ${report.threshold.toFixed(2)}\n`,
  );
  for (const finding of report.findings) {
    const baseline =
      finding.control === undefined
        ? ""
        : `, control ${finding.control.toFixed(2)}, Δ ${finding.delta!.toFixed(2)}`;
    const files = finding.files.length ? ` [${finding.files.join(", ")}]` : "";
    const answer = finding.type === "noul" ? "yes" : finding.answer;
    process.stdout.write(
      `- [${finding.lens}] ${answer} (${finding.probability.toFixed(2)}${baseline})${files}: ${finding.question}\n`,
    );
  }
  const incomplete =
    report.truncations.length || report.results.some(({ error, retried }) => error && !retried);
  process.exitCode = incomplete ? 1 : report.findings.length > 0 ? 2 : 0;
}

main().catch((error: unknown) => {
  const detail = error instanceof Error ? error.message : String(error);
  process.stderr.write(`jev-review: ${detail}\n`);
  process.exitCode = 1;
});
