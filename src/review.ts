import {
  bundleRequests,
  capFindings,
  caseFindings,
  caseRequest,
  clusterQuestions,
  patchReview,
  qualifyCase,
  record,
} from "./adversarial.js";
import { selectContracts } from "./contracts.js";
import { excerptForLocation, fragmentLocations, indexPatch } from "./diff.js";
import { JevReviewError } from "./error.js";
import { coverage, requestSummary } from "./report.js";
import { falseCase, readNoul, supportQuestion } from "./controls.js";
import { lensDefinitions, protocolBughuntQuestions } from "./lenses.js";
import {
  createRequestRun,
  loadSavedRequest,
  requestBudget,
  requestBytes,
  requestDependencies,
} from "./requests.js";
import { sliceReviewContext } from "./slices.js";
import { jsonRows, slugCommit, sourceTexts } from "./text.js";
import type {
  ContextObservation,
  DiffHunk,
  ContractSelection,
  ConcreteCase,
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
  RequestReceipt,
  Truncation,
  Exclusion,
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
  return [
    ...new Set(
      [...context.diff, ...context.files].map(({ path, originalPath }) => originalPath ?? path),
    ),
  ];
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
      if (!record(row)) {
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
    if (questionId === "control" || !Object.hasOwn(request.questions, questionId)) continue;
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

interface ReviewJob {
  request: JevRequest;
  name: string;
  lenses: ReviewLens[];
  slice: number;
  priority: number;
  hunkIndex: ReadonlyMap<number, DiffHunk>;
  selection?: ContractSelection;
}

function evidence(request: JevRequest): Pick<ReviewContext, "diff" | "files" | "contracts"> {
  return {
    diff: request.state.diff as SourceFile[],
    files: request.state.changed_files as SourceFile[],
    contracts: request.state.contracts as SourceFile[],
  };
}

function newJobs(identity: string, hunkIndex: ReadonlyMap<number, DiffHunk>, lastSlice = 0) {
  let slice = lastSlice;
  return (
    lenses: ReviewLens[],
    request: JevRequest,
    priority: number,
    selection?: ContractSelection,
  ): ReviewJob => ({
    lenses,
    request,
    slice: ++slice,
    name: `${identity}-${lenses[0]}-${slice}`,
    priority,
    hunkIndex,
    selection,
  });
}

function assessJob(job: ReviewJob, receipt: RequestReceipt, threshold: number): LensResult {
  const { request, lenses, slice, priority, selection } = job;
  const scope = evidence(request);
  const candidate = request.state.candidate as ConcreteCase | undefined;
  const files = [
    ...new Set([...evidencePaths(scope), ...(candidate ? [candidate.location.path] : [])]),
  ];
  const hunkIds = [
    ...new Set(scope.diff.flatMap(({ hunkId }) => (hunkId === undefined ? [] : [hunkId]))),
  ];
  const lens = lenses[0]!;
  const response = receipt.response;
  const control = readNoul(response?.answers.control);
  const mode = request.state.review_mode as ReviewMode;
  const result: LensResult = {
    ...receipt,
    lens,
    slice,
    files,
    control,
    scores: [],
    findings: [],
    lenses,
    priority,
    selection,
    hunkIds,
    diffFiles: [...new Set(scope.diff.map(({ path }) => path))],
  };
  if (!response || !receipt.responseFile) return result;

  const missing = Object.entries(request.questions).filter(
    ([id, question]) =>
      !response.answers[id] ||
      (question.type === "noul" && readNoul(response.answers[id]) === null),
  );
  if (missing.length) {
    result.error = `TypeSafe omitted valid answers for ${missing.map(([id]) => id).join(", ")}`;
    result.status = "failed";
    result.failureCause = "invalid_response";
  }
  if (focusedReview(mode)) {
    result.scores = Object.keys(request.questions).flatMap((questionId): QuestionScore[] => {
      const probability = readNoul(response.answers[questionId]);
      return questionId !== "control" && probability !== null
        ? [
            {
              questionId,
              probability,
              control,
              delta: control === null ? null : probability - control,
            },
          ]
        : [];
    });
  }
  if (!patchReview(mode)) {
    result.findings = extractFindings(
      lens,
      request,
      response,
      threshold,
      receipt.responseFile,
      files,
    );
  } else if (candidate) {
    result.findings = caseFindings(candidate, request, response, threshold, receipt.responseFile);
  } else {
    const locations = scope.diff.flatMap((part) => {
      const hunk = part.hunkId === undefined ? undefined : job.hunkIndex.get(part.hunkId);
      return hunk ? fragmentLocations(part, hunk) : [];
    });
    result.observations = Object.entries(request.questions).flatMap(([questionId, question]) => {
      if (questionId === "control") return [];
      const answer = response.answers[questionId];
      const choice = answer?.type === "choice" ? answer.choice : undefined;
      const probability =
        answer?.type === "choice" ? answer.probabilities?.[answer.choice] : readNoul(answer);
      if (
        typeof probability !== "number" ||
        !Number.isFinite(probability) ||
        probability < 0 ||
        probability > 1
      )
        return [];
      const [prefix, id] = questionId.split("__", 2);
      return [
        {
          lens: id ? (prefix as ReviewLens) : lens,
          questionId: id ?? questionId,
          question: question.instructions,
          probability,
          ...(choice === undefined ? {} : { answer: choice }),
          locations,
          files,
          ...(!scope.diff.length ? { contextFiles: files } : {}),
        },
      ];
    });
  }
  return result;
}

type RequestRun = Awaited<ReturnType<typeof createRequestRun>>;

function splitJob(job: ReviewJob, make: ReturnType<typeof newJobs>): ReviewJob[] {
  const { request } = job;
  if (request.state.candidate) return [];
  const build = (scope: Pick<ReviewContext, "diff" | "files">): JevRequest => ({
    ...request,
    state: { ...request.state, diff: scope.diff, changed_files: scope.files },
    questions: request.questions.next_item
      ? {
          ...Object.fromEntries(
            Object.entries(request.questions).filter(([id]) => id !== "next_item"),
          ),
          ...candidateQuestion(scope.files),
        }
      : request.questions,
  });
  const shared = requestBytes(build({ diff: [], files: [] }));
  const tighter = shared + Math.floor((requestBytes(request) - shared) / 2);
  const structured =
    request.state.review_mode === "backlog" || request.state.review_mode === "prioritize";
  const scope = { ...evidence(request), repository: "", base: "", head: "" };
  try {
    const children = sliceReviewContext(scope, build, tighter, structured);
    if (children.length > 1)
      return children.map((child) => make(job.lenses, build(child), job.priority, job.selection));
  } catch (error) {
    if (!(error instanceof JevReviewError)) throw error;
  }
  return [];
}

async function dispatch(
  jobs: ReviewJob[],
  run: RequestRun,
  threshold: number,
  make: ReturnType<typeof newJobs>,
): Promise<LensResult[]> {
  const results: LensResult[] = [];
  const tiers = new Map<number, ReviewJob[]>();
  for (const job of jobs) {
    const tier = tiers.get(job.priority) ?? [];
    tier.push(job);
    tiers.set(job.priority, tier);
  }
  for (const rank of [...tiers.keys()].sort((a, b) => a - b)) {
    let pending = tiers.get(rank)!;
    while (pending.length) {
      const receipts = await run.execute(pending);
      const retries: ReviewJob[] = [];
      for (const [index, receipt] of receipts.entries()) {
        const job = pending[index]!;
        const result = assessJob(job, receipt, threshold);
        results.push(result);
        if (receipt.failureCause !== "token_limit" || run.remaining - retries.length < 2) continue;
        const children = splitJob(job, make);
        if (children.length && children.length <= run.remaining - retries.length) {
          result.retried = true;
          retries.push(...children);
        }
      }
      pending = retries;
    }
  }
  return results;
}

const defaultMaxLeads = 5;

type ReviewScope = Pick<ReviewReport, "mode" | "repository" | "base" | "head" | "threshold">;

async function writeReview(
  run: RequestRun,
  identity: string,
  scope: ReviewScope,
  options: Pick<ReviewOptions, "dryRun" | "estimate" | "maxRequests" | "maxLeadsPerLens">,
  results: LensResult[],
  attempted: LensResult[],
  planned: number,
  metadata: {
    truncations?: Truncation[];
    exclusions?: Exclusion[];
    contextObservations?: ContextObservation[];
    caseCount?: number;
    scorableCases?: number;
    priorReceipt?: string;
    hunks?: DiffHunk[] | null;
    lenses?: ReviewLens[];
  },
): Promise<ReviewReport> {
  const maxLeadsPerLens = options.maxLeadsPerLens ?? defaultMaxLeads;
  const allFindings = results.flatMap((result) => result.findings);
  const { promoted, counts } = capFindings(
    patchReview(scope.mode) ? allFindings : [],
    scope.mode === "adversarial-review" ? maxLeadsPerLens : Infinity,
  );
  if (scope.mode === "adversarial-review") {
    for (const lens of metadata.lenses ?? []) counts[lens] ??= { promoted: 0, capped: 0 };
  }
  const truncations = metadata.truncations ?? [];
  const report: ReviewReport = {
    ...scope,
    generatedAt: new Date().toISOString(),
    dryRun: options.dryRun || Boolean(options.estimate),
    estimate: options.estimate,
    truncations,
    exclusions: metadata.exclusions ?? [],
    results,
    findings: patchReview(scope.mode) ? promoted : allFindings,
    observations: clusterQuestions(results.flatMap(({ observations }) => observations ?? [])),
    contextObservations: metadata.contextObservations ?? [],
    caseCount: metadata.caseCount ?? 0,
    scorableCases: metadata.scorableCases ?? 0,
    leadCounts: counts,
    maxLeadsPerLens,
    requestSummary: requestSummary(attempted, options.maxRequests, planned),
    coverage: coverage(results, truncations, metadata.hunks ?? null),
    priorReceipt: metadata.priorReceipt,
  };
  return { ...report, reportFile: await run.writeReport(identity, report) };
}

export async function review(
  mode: ReviewMode,
  context: ReviewContext,
  lenses: ReviewLens[],
  options: ReviewOptions,
  apiKeyFile?: string,
  dependencies = requestDependencies,
): Promise<ReviewReport> {
  const identity = slugCommit(context.head);
  const budget = requestBudget(options);
  const contracts = selectContracts(context.contracts, options.contractSections ?? [], budget);
  const indexed = indexPatch(context.diff);
  const scope = { ...context, diff: indexed.parts };
  const hunks = indexed.hunks.map(({ hunk }) => hunk);
  const make = newJobs(identity, new Map(hunks.map((hunk) => [hunk.id, hunk])));
  const structured = mode === "backlog" || mode === "prioritize";
  const groups =
    mode === "adversarial-review" && lenses.length ? [lenses] : lenses.map((lens) => [lens]);
  const contextObservations: ContextObservation[] = [];
  const jobs: ReviewJob[] = [];
  const baseBuild = (lens: ReviewLens, part: ReviewContext) =>
    buildRequest(mode, lens, part, options.model);
  // Keep patch-backed review ahead of supplemental source under a capped schedule.
  const paths = new Set(scope.diff.map(({ path }) => path));
  const patchScope = { ...scope, files: scope.files.filter(({ path }) => paths.has(path)) };
  const supplemental = {
    ...scope,
    diff: [],
    files: scope.files.filter(({ path }) => !paths.has(path)),
  };
  const excludedAll =
    !scope.diff.length && !scope.files.length && Boolean(context.exclusions?.length);
  try {
    if (patchReview(mode))
      for (const candidate of options.cases ?? []) {
        const qualified = qualifyCase(candidate, indexed.hunks, context, lenses);
        if ("reason" in qualified) {
          contextObservations.push(qualified);
          continue;
        }
        const part = { ...scope, diff: [qualified.source], files: [] };
        const build = (selected: ReviewContext) =>
          caseRequest(mode, candidate, selected, options.model, qualified.indirect);
        let request = contracts.prepare(part, build);
        if (requestBytes(request) > budget) {
          const excerpt = excerptForLocation(
            qualified.source,
            qualified.indirect ? candidate.changeAnchor! : candidate.location,
          );
          request = contracts.prepare({ ...part, diff: [excerpt] }, build);
        }
        if (requestBytes(request) > budget) {
          if (context.contracts.length) throw contracts.failure();
          throw new JevReviewError(
            `case '${candidate.id}' exceeds the effective ${budget}-byte request budget`,
          );
        }
        jobs.push(make([candidate.lens], request, 0, contracts.selection(request)));
      }
    if (!excludedAll) {
      for (const group of groups) {
        const build = (part: ReviewContext) =>
          contracts.prepare(part, (selected) =>
            mode === "adversarial-review"
              ? bundleRequests(group, selected, options.model, baseBuild)
              : baseBuild(group[0]!, selected),
          );
        const combined = build(scope);
        const scopes =
          scope.diff.length &&
          supplemental.files.length &&
          (options.maxRequests !== undefined || requestBytes(combined) > budget)
            ? [patchScope, supplemental]
            : [scope];
        for (const input of scopes) {
          for (const part of sliceReviewContext(input, build, budget, structured)) {
            const request = build(part);
            const priority = part.diff.length
              ? 0
              : options.maxRequests === undefined ||
                  group.some((lens) => lens === "semantics" || lens === "tests")
                ? 1
                : 2;
            jobs.push(make(group, request, priority, contracts.selection(request)));
          }
        }
      }
    }
  } catch (error) {
    if (
      error instanceof JevReviewError &&
      context.contracts.length &&
      /request budget|shared contracts/.test(error.message) &&
      !error.message.startsWith("contract material cannot fit")
    )
      throw contracts.failure();
    throw error;
  }
  const run = await createRequestRun(options, apiKeyFile, dependencies);
  const results = await dispatch(jobs, run, options.threshold, make);
  return writeReview(
    run,
    identity,
    {
      mode,
      repository: context.repository,
      base: context.base,
      head: context.head,
      threshold: options.threshold,
    },
    options,
    results,
    results,
    jobs.length,
    {
      ...context,
      hunks,
      contextObservations,
      caseCount: options.cases?.length,
      scorableCases: (options.cases?.length ?? 0) - contextObservations.length,
      lenses,
    },
  );
}

function sourceArtifacts(value: unknown): value is SourceFile[] {
  return (
    Array.isArray(value) &&
    value.every(
      (part) =>
        record(part) &&
        typeof part.path === "string" &&
        typeof part.content === "string" &&
        typeof part.truncated === "boolean" &&
        Number.isSafeInteger(part.part) &&
        Number.isSafeInteger(part.parts) &&
        (part.hunkId === undefined || Number.isSafeInteger(part.hunkId)) &&
        (part.patchOffset === undefined || Number.isSafeInteger(part.patchOffset)),
    )
  );
}

export async function retryReview(
  priorReceipt: string,
  previous: ReviewReport,
  options: ReviewOptions,
  apiKeyFile?: string,
  dependencies = requestDependencies,
): Promise<ReviewReport> {
  const { mode, base, head, repository, threshold, results, truncations } = previous;
  if (
    !Object.hasOwn(lensDefinitions, mode) ||
    mode === "verify" ||
    typeof repository !== "string" ||
    typeof base !== "string" ||
    typeof head !== "string" ||
    !Number.isFinite(threshold) ||
    threshold < 0 ||
    threshold > 1 ||
    !Array.isArray(results) ||
    previous.dryRun ||
    !Array.isArray(truncations) ||
    !results.every(
      (result) =>
        record(result) &&
        typeof result.requestFile === "string" &&
        Number.isSafeInteger(result.slice) &&
        typeof result.lens === "string" &&
        Array.isArray(result.files) &&
        Array.isArray(result.findings) &&
        (result.error === null || typeof result.error === "string"),
    )
  ) {
    throw new JevReviewError("invalid review receipt for --retry-failed");
  }
  const replayable = results.filter(
    ({ error, retried, status }) => error && !retried && status !== "skipped",
  );
  const identity = slugCommit(head);
  const hunks = previous.coverage?.hunks ?? null;
  const lastSlice = results.reduce((latest, result) => Math.max(latest, result.slice), 0);
  const make = newJobs(identity, new Map(hunks?.map((hunk) => [hunk.id, hunk])), lastSlice);
  const jobs = await Promise.all(
    replayable.map(async (result): Promise<ReviewJob> => {
      const request = await loadSavedRequest(priorReceipt, result.requestFile);
      if (
        request.state.review_mode !== mode ||
        !sourceArtifacts(request.state.diff) ||
        !sourceArtifacts(request.state.changed_files) ||
        !sourceArtifacts(request.state.contracts) ||
        !Object.hasOwn(lensDefinitions[mode], result.lens)
      )
        throw new JevReviewError(
          `saved request '${result.requestFile}' does not match its review receipt`,
        );
      return make(
        result.lenses ?? [result.lens],
        request,
        result.priority ?? (request.state.diff.length ? 0 : 1),
        result.selection,
      );
    }),
  );
  const run = await createRequestRun(options, apiKeyFile, dependencies);
  const scheduled: ReviewJob[] = [];
  const preserved = new Map<LensResult, LensResult>();
  let planned = 0;
  let reserved = 0;
  const ordered = jobs
    .map((job, index) => ({ job, original: replayable[index]! }))
    .sort((a, b) => a.job.priority - b.job.priority);
  for (const { job, original } of ordered) {
    const rejected =
      original.failureCause === "token_limit" || original.error?.includes("max_tokens_exceeded");
    const children = rejected && run.remaining - reserved >= 2 ? splitJob(job, make) : [];
    if (children.length > 0 && children.length <= run.remaining - reserved) {
      preserved.set(original, { ...original, retried: true });
      scheduled.push(...children);
      reserved += children.length;
    } else {
      scheduled.push(job);
      reserved += 1;
    }
    planned += 1;
  }
  const attempted = await dispatch(scheduled, run, threshold, make);
  const replacements = new Map(jobs.map(({ slice }, index) => [slice, replayable[index]!]));
  for (const result of attempted) {
    const original = replacements.get(result.slice);
    if (original && result.status === "skipped") {
      // Keep the failed request retryable in a later run when this invocation had no room for it.
      preserved.set(original, original);
    }
  }
  const carried = results.flatMap((result) => {
    const kept = replayable.includes(result) ? preserved.get(result) : result;
    return kept ? [kept] : [];
  });
  // Older code receipts recorded generic answers as findings. Carry them as observations.
  const carriedResults =
    mode === "code"
      ? carried.map((result): LensResult => {
          const generic = result.findings.filter((finding) => !finding.case);
          if (generic.length === 0) return result;
          return {
            ...result,
            findings: result.findings.filter((finding) => finding.case),
            observations: [
              ...(result.observations ?? []),
              ...generic.map((finding) => ({
                lens: finding.lens,
                questionId: finding.questionId,
                question: finding.question,
                probability: finding.probability,
                ...(finding.type === "choice" ? { answer: finding.answer } : {}),
                locations: finding.locations ?? [],
                files: finding.files,
              })),
            ],
          };
        })
      : carried;
  const merged = [...carriedResults, ...attempted.filter((result) => result.status !== "skipped")];
  return writeReview(
    run,
    identity,
    { mode, repository, base, head, threshold },
    {
      ...options,
      maxLeadsPerLens: previous.maxLeadsPerLens,
    },
    merged,
    attempted,
    planned,
    {
      ...previous,
      priorReceipt,
      hunks,
      lenses: [...new Set(merged.flatMap(({ lenses, lens }) => lenses ?? [lens]))],
    },
  );
}
