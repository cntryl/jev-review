#!/usr/bin/env node
import path from "node:path";
import { createReviewContext } from "./git.js";
import { defaultLenses } from "./lenses.js";
import { candidateLabels, review } from "./review.js";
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
  model: string;
  threshold: number;
  outputDir: string;
  apiKeyFile?: string;
  dryRun: boolean;
  maxFileBytes: number;
  maxDiffBytes: number;
  maxFileChunks: number;
  maxContextBytes: number;
  batchSize: number;
  requestTimeoutMs: number;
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
};

function usage(mode?: ReviewMode): string {
  const modeSection = mode
    ? `
Mode: ${mode}
${modeHelp[mode].summary}
Default lenses: ${defaultLenses[mode].join(",")}
Evidence: ${modeHelp[mode].evidence}
Example:
  ${modeHelp[mode].example}
`
    : `
Commands:
  code                    Review a Git diff and its source (default review mode)
  bughunt                 Deep focused invariant and failure-boundary hunt
  adversarial-review      Challenge a frozen diff for concrete counterexamples
  issue                   Review issue scope, evidence, acceptance and dependencies
  document                Review documentation accuracy, consistency and reader impact
  prioritize              Compare backlog evidence and recommend a next slice
  describe                Emit machine-readable local usage and guardrails
`;
  return `jev-review <code|bughunt|adversarial-review|issue|document|prioritize> [repository]
${modeSection}
Options:
  --mode <name>           Mode when using the 'review' alias
  --focus <subsystem>     Required subsystem focus for bughunt mode
  --base <ref>            Base Git ref (default: HEAD)
  --head <ref>            Head Git ref (default: WORKTREE)
  --diff <file>           Read an existing unified/binary diff
  --file <path>           Add a source or evidence file (repeatable)
  --contract <path>       Add an acceptance contract or design doc (repeatable)
  --lens <csv>            Override the mode's default lenses
  --model <name>          TypeSafe model alias (default: jev-latest)
  --threshold <number>    Finding probability threshold (default: 0.30)
  --output <dir>          Receipt directory (default: target/jev-review)
  --api-key-file <path>   Jev key file (default: ~/.config/typesafe/jev.key)
  --max-file-bytes <n>    Per-file source cap (default: 65536)
  --max-diff-bytes <n>    Diff cap (default: 262144)
  --max-file-chunks <n>   Maximum chunks retained per source/diff (default: 8)
  --max-context-bytes <n>  Maximum total evidence in one Jev lens (default: 8388608)
  --batch-size <n>        Maximum concurrent Jev lenses (default: 2)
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
    command === "adversarial-review" ||
    command === "issue" ||
    command === "document" ||
    command === "prioritize"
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
  const positionals: string[] = [];
  const options: CliOptions = {
    mode,
    base: "HEAD",
    head: "WORKTREE",
    files: [],
    contracts: [],
    lenses: defaultLenses[mode],
    model: "jev-latest",
    threshold: 0.3,
    outputDir: "target/jev-review",
    dryRun: false,
    maxFileBytes: 65_536,
    maxDiffBytes: 262_144,
    maxFileChunks: 8,
    maxContextBytes: 8 * 1024 * 1024,
    batchSize: 2,
    requestTimeoutMs: 120_000,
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
      case "--lens":
        lensValue = take(args, index++);
        break;
      case "--model":
        options.model = take(args, index++);
        break;
      case "--threshold":
        options.threshold = Number(take(args, index++));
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
  if (!(options.maxFileChunks > 0 && options.batchSize > 0)) {
    return fail("chunk and batch limits must be positive");
  }
  if (!(options.requestTimeoutMs > 0)) {
    return fail("request timeout must be positive");
  }
  if (!(Number.isSafeInteger(options.maxContextBytes) && options.maxContextBytes > 0)) {
    return fail("max context bytes must be a positive safe integer");
  }
  if (lensValue) {
    options.lenses = parseLenses(options.mode, lensValue);
  }
  return {
    repository: path.resolve(positionals[0] ?? process.cwd()),
    options,
  };
}

function validateReviewContext(options: CliOptions, context: ReviewContext): void {
  if (
    (options.mode === "bughunt" || options.mode === "adversarial-review") &&
    (!options.focus?.trim() || options.contracts.length === 0)
  ) {
    fail(`${options.mode} requires --focus <subsystem or claim> and at least one --contract`);
  }
  context.focus = options.focus;
  if (
    options.mode !== "code" &&
    options.mode !== "bughunt" &&
    options.mode !== "adversarial-review" &&
    context.files.length === 0
  ) {
    fail(`mode '${options.mode}' requires at least one --file evidence input`);
  }
  if (options.mode === "prioritize" && candidateLabels(context.files).length === 0) {
    fail(
      "prioritize requires structured JSON items with number/id/key and title/name; use --file target/open-issues.json",
    );
  }
  if (
    (options.mode === "code" ||
      options.mode === "bughunt" ||
      options.mode === "adversarial-review") &&
    context.files.length === 0 &&
    !context.diff.some((part) => part.content.trim().length > 0)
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
        required: ["--focus <subsystem>", "--contract <authoritative invariant>"],
        recommended: ["--file <focused caller/callee source>", "--lens <focused lens csv>"],
        example:
          "jev-review bughunt . --focus column-storage --contract docs/columnar-table-contract.md",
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
    },
    defaults: {
      threshold: 0.3,
      batchSize: 2,
      requestTimeoutMs: 120000,
      maxContextBytes: 8388608,
      receiptDirectory: "target/jev-review",
      model: "jev-latest",
    },
    exits: {
      0: "No finding reached the threshold",
      2: "At least one lead requires source/executable verification",
      1: "Invocation, Git, filesystem, deadline, or TypeSafe failure",
    },
    safety: {
      credentials: "TYPESAFE_API_KEY or ~/.config/typesafe/jev.key",
      dryRun: "--dry-run writes requests without key resolution or network access",
      reviewPolicy:
        "Jev returns advisory probabilities; source and executable evidence decide defects and priority",
    },
  };
}

async function main(): Promise<void> {
  const { repository, options } = parse(process.argv.slice(2));
  const context = await createReviewContext({
    repository,
    base: options.base,
    head: options.head,
    diffFile: options.diffFile,
    includeDiff:
      options.mode === "code" ||
      options.mode === "bughunt" ||
      options.mode === "adversarial-review",
    files: options.files,
    contracts: options.contracts,
    maxFileBytes: options.maxFileBytes,
    maxDiffBytes: options.maxDiffBytes,
    maxFileChunks: options.maxFileChunks,
    maxContextBytes: options.maxContextBytes,
  });
  validateReviewContext(options, context);
  const report = await review(options.mode, context, options.lenses, options, options.apiKeyFile);
  if (report.dryRun) {
    process.stdout.write(`Wrote ${report.results.length} Jev requests to ${options.outputDir}\n`);
    return;
  }

  process.stdout.write(
    `${report.results.length} Jev reviews complete; ${report.findings.length} finding(s) at or above ${report.threshold.toFixed(2)}\n`,
  );
  for (const finding of report.findings) {
    process.stdout.write(
      `- [${finding.lens}] ${finding.answer} (${finding.probability.toFixed(2)}): ${finding.question}\n`,
    );
  }
  if (report.findings.length > 0) {
    process.exitCode = 2;
  }
}

main().catch((error: unknown) => {
  const detail = error instanceof Error ? error.message : String(error);
  process.stderr.write(`jev-review: ${detail}\n`);
  process.exitCode = 1;
});
