import { falseCase, readNoul, supportQuestion } from "./controls.js";
import { lensDefinitions, protocolBughuntQuestions } from "./lenses.js";
import { createRequestRun, requestBudget, requestBytes, requestDependencies } from "./requests.js";
import { sliceReviewContext } from "./slices.js";
import { jsonRows, slugCommit, sourceTexts } from "./text.js";
import type {
  Finding,
  JevQuestion,
  JevRequest,
  JevResponse,
  LensResult,
  QuestionScore,
  ReviewContext,
  ReviewLens,
  ReviewMode,
  ReviewOptions,
  ReviewReport,
  SourceFile,
} from "./types.js";

export function focusedReview(mode: ReviewMode): boolean {
  return mode === "bughunt" || mode === "optimize" || mode === "adversarial-review";
}

export function plannerEvidence(context: ReviewContext): boolean {
  const planner =
    /(?:^|[^a-z0-9])(?:planner|planning|optimizer|rewrite|explain|(?:query|join)[-_ ]plan)(?:$|[^a-z0-9])/i;
  return (
    planner.test(context.focus ?? "") || evidencePaths(context).some((file) => planner.test(file))
  );
}

function evidencePaths(context: Pick<ReviewContext, "diff" | "files">): string[] {
  return [...new Set([...context.diff, ...context.files].map(({ path }) => path))];
}

export function buildRequest(
  mode: ReviewMode,
  lens: ReviewLens,
  context: ReviewContext,
  model: string,
): JevRequest {
  const definition = lensDefinitions[mode][lens];
  if (!definition) {
    throw new Error(`lens '${lens}' is not valid for review mode '${mode}'`);
  }
  let questions = definition.questions;
  if (mode === "bughunt") {
    const scope = context.focus ?? "the reviewed subsystem";
    const files = evidencePaths(context);
    const location = files.length ? ` Read the supplied evidence for ${files.join(", ")}.` : "";
    const protocol =
      /(?:^|[^a-z0-9])(?:pgwire|protocol|wire|copy[-_ ](?:in|out)|frames?)(?:$|[^a-z0-9])/i;
    const tailored =
      protocol.test(scope) || files.some((file) => protocol.test(file))
        ? protocolBughuntQuestions[lens]
        : undefined;
    questions = Object.fromEntries(
      Object.entries(questions).map(([id, question]) => [
        id,
        {
          ...question,
          instructions: `Review ${scope}.${location} ${tailored?.[id] ?? question.instructions}`,
        },
      ]),
    );
  }
  if (focusedReview(mode)) {
    questions = { ...questions, control: supportQuestion("state.comparison_case") };
  }
  return {
    model,
    state: {
      review_lens: lens,
      review_mode: mode,
      review_intent:
        `${definition.instructions} Report only source-backed defects. A documented fallback, ` +
        "future scope, or performance gap is not a correctness defect unless the supplied contract requires otherwise.",
      repository: context.repository,
      base: context.base,
      head: context.head,
      focus: context.focus ?? "unspecified",
      invariant_required:
        mode === "bughunt"
          ? "Every positive lead must name a concrete triggering input/state, the violated invariant, and one deterministic executable probe. Do not report a generic risk."
          : mode === "optimize"
            ? "Every positive lead must name the exact hot path, current cost or allocation, a measurable optimization, and one deterministic benchmark or executable probe that preserves correctness."
            : undefined,
      ...(focusedReview(mode) ? { comparison_case: falseCase } : {}),
      diff: context.diff,
      changed_files: context.files,
      contracts: context.contracts,
    },
    questions:
      (mode === "prioritize" || mode === "backlog") && lens === "ranking"
        ? {
            ...questions,
            ...candidateQuestion(context.files),
          }
        : questions,
  };
}

function candidateQuestion(files: SourceFile[]): Record<string, JevQuestion> {
  const candidates = candidateLabels(files);
  if (candidates.length === 0) {
    return {};
  }
  return {
    next_item: {
      type: "choice",
      instructions:
        "Which supplied backlog item should be the next finite engineering slice? Consider impact, readiness, dependencies and deterministic closeout.",
      criteria: Object.fromEntries(candidates),
    },
  };
}

export function candidateLabels(files: SourceFile[]): [string, string][] {
  const candidates = new Map<string, string>();
  for (const text of sourceTexts(files).values()) {
    const rows = jsonRows(text) ?? [];
    for (const row of rows) {
      if (!isRecord(row)) {
        continue;
      }
      const rawId = row.number ?? row.id ?? row.key;
      if (typeof rawId !== "string" && typeof rawId !== "number") {
        continue;
      }
      const id = String(rawId);
      const title = row.title ?? row.name;
      if (!id || typeof title !== "string" || title.length === 0) {
        continue;
      }
      candidates.set(`candidate_${id.replace(/[^a-zA-Z0-9_]/g, "_")}`, `${id}: ${title}`);
    }
  }
  return [...candidates];
}

export function candidateChunks(files: SourceFile[], batchSize: number): [string, string][][] {
  if (!(Number.isSafeInteger(batchSize) && batchSize > 0)) {
    throw new RangeError("candidate batch size must be a positive safe integer");
  }
  const candidates = candidateLabels(files);
  const chunks: [string, string][][] = [];
  for (let offset = 0; offset < candidates.length; offset += batchSize) {
    chunks.push(candidates.slice(offset, offset + batchSize));
  }
  return chunks;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function extractFindings(
  lens: ReviewLens,
  request: JevRequest,
  result: JevResponse,
  threshold: number,
  responseFile: string,
  files: string[] = [],
): Finding[] {
  const findings: Finding[] = [];
  const mode = request.state.review_mode as ReviewMode;
  const control = readNoul(result.answers.control);
  if (request.questions.control && (control === null || control > 0.3)) return findings;
  for (const [questionId, answer] of Object.entries(result.answers)) {
    if (questionId === "control") continue;
    let probability: number | null;
    let label: string;
    if (answer.type === "noul") {
      probability = readNoul(answer);
      label = "yes";
    } else if (
      answer.type === "choice" &&
      !focusedReview(mode) &&
      !answer.choice.startsWith("no_material_") &&
      !answer.choice.startsWith("no_supported_")
    ) {
      probability = answer.probabilities[answer.choice] ?? 0;
      label = answer.choice;
    } else {
      continue;
    }
    if (
      probability === null ||
      probability < threshold ||
      (control !== null && probability <= control)
    )
      continue;
    findings.push({
      lens,
      questionId,
      question: request.questions[questionId]?.instructions ?? questionId,
      type: answer.type,
      probability,
      answer: answer.type === "noul" ? `yes (${probability.toFixed(2)})` : label,
      responseFile,
      files,
      ...(control === null ? {} : { control, delta: probability - control }),
    });
  }
  return findings;
}

export async function review(
  mode: ReviewMode,
  context: ReviewContext,
  lenses: ReviewLens[],
  options: ReviewOptions,
  apiKeyFile?: string,
  dependencies = requestDependencies,
): Promise<ReviewReport> {
  const identity = slugCommit(context.head) || "review";
  const budget = requestBudget(options);
  const run = await createRequestRun(options, apiKeyFile, dependencies);
  const build = (lens: ReviewLens, scope: ReviewContext) =>
    buildRequest(mode, lens, scope, options.model);
  const structured = mode === "backlog" || mode === "prioritize";
  const results: LensResult[] = [];
  const nextSlice = new Map<ReviewLens, number>();
  const job = (lens: ReviewLens, scope: ReviewContext) => {
    const slice = (nextSlice.get(lens) ?? 0) + 1;
    nextSlice.set(lens, slice);
    return {
      lens,
      scope,
      slice,
      request: build(lens, scope),
      name: `${identity}-${lens}-${slice}`,
    };
  };
  let jobs = lenses.flatMap((lens) =>
    sliceReviewContext(context, (scope) => build(lens, scope), budget, structured).map((scope) =>
      job(lens, scope),
    ),
  );
  while (jobs.length > 0) {
    const receipts = await run.execute(jobs);
    const retries: typeof jobs = [];
    for (const [index, receipt] of receipts.entries()) {
      const { lens, scope, slice, request } = jobs[index]!;
      const files = evidencePaths(scope);
      const control = readNoul(receipt.response?.answers.control);
      const findings =
        receipt.response && receipt.responseFile
          ? extractFindings(
              lens,
              request,
              receipt.response,
              options.threshold,
              receipt.responseFile,
              files,
            )
          : [];
      const scores: QuestionScore[] = [];
      if (focusedReview(mode) && receipt.response) {
        for (const [questionId, answer] of Object.entries(receipt.response.answers)) {
          if (questionId === "control") continue;
          const probability = readNoul(answer);
          if (probability === null) continue;
          scores.push({
            questionId,
            probability,
            control,
            delta: control === null ? null : probability - control,
          });
        }
      }
      const result: LensResult = { ...receipt, lens, slice, files, control, scores, findings };
      results.push(result);
      if (receipt.response) {
        const missing = Object.keys(request.questions).filter(
          (id) => !receipt.response?.answers[id],
        );
        if (missing.length) result.error = `TypeSafe omitted answers for ${missing.join(", ")}`;
        else if (request.questions.control && control === null)
          result.error = "TypeSafe returned an invalid control answer";
      }
      if (!receipt.error?.includes("max_tokens_exceeded")) continue;
      try {
        const sharedBytes = requestBytes(build(lens, { ...scope, diff: [], files: [] }));
        const tighter = sharedBytes + Math.floor((requestBytes(request) - sharedBytes) / 2);
        const children = sliceReviewContext(
          scope,
          (part) => build(lens, part),
          tighter,
          structured,
        );
        if (children.length > 1) {
          retries.push(...children.map((part) => job(lens, part)));
          result.retried = true;
        }
      } catch {
        // Keep the original service error when the shared evidence prevents a smaller request.
      }
    }
    jobs = retries;
  }
  const report: ReviewReport = {
    mode,
    repository: context.repository,
    base: context.base,
    head: context.head,
    threshold: options.threshold,
    generatedAt: new Date().toISOString(),
    truncations: context.truncations ?? [],
    results,
    findings: results.flatMap((result) => result.findings),
    dryRun: options.dryRun,
  };
  await run.writeReport(identity, report);
  return report;
}
