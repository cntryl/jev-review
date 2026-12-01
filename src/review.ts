import { mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { askJev, resolveApiKey } from "./jev.js";
import { lensDefinitions } from "./lenses.js";
import { slugCommit } from "./text.js";
import type {
  Finding,
  JevQuestion,
  JevRequest,
  LensResult,
  ReviewContext,
  ReviewLens,
  ReviewMode,
  ReviewOptions,
  ReviewReport,
  SourceFile,
} from "./types.js";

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
      diff: context.diff,
      changed_files: context.files,
      contracts: context.contracts,
    },
    questions:
      (mode === "prioritize" || mode === "backlog") && lens === "ranking"
        ? {
            ...definition.questions,
            ...candidateQuestion(context.files),
          }
        : definition.questions,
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
  for (const file of files) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(file.content);
    } catch {
      continue;
    }
    const rows = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.items)
        ? parsed.items
        : [];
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
  result: Awaited<ReturnType<typeof askJev>>,
  threshold: number,
  responseFile: string,
): Finding[] {
  const findings: Finding[] = [];
  const mode = request.state.review_mode;
  const gated = mode === "bughunt" || mode === "optimize" || mode === "adversarial-review";
  const supported = !Object.values(result.answers).some(
    (answer) =>
      answer.type === "choice" &&
      (answer.choice.startsWith("no_material_") || answer.choice.startsWith("no_supported_")),
  );
  if (gated && !supported) {
    return findings;
  }
  for (const [questionId, answer] of Object.entries(result.answers)) {
    if (answer.type === "noul") {
      if (answer.noul >= threshold) {
        findings.push({
          lens,
          question: request.questions[questionId]?.instructions ?? questionId,
          type: answer.type,
          probability: answer.noul,
          answer: `yes (${answer.noul.toFixed(2)})`,
          responseFile,
        });
      }
      continue;
    }
    const probability = answer.probabilities[answer.choice] ?? 0;
    if (
      !answer.choice.startsWith("no_material_") &&
      !answer.choice.startsWith("no_supported_") &&
      probability >= threshold
    ) {
      findings.push({
        lens,
        question: request.questions[questionId]?.instructions ?? questionId,
        type: answer.type,
        probability,
        answer: answer.choice,
        responseFile,
      });
    }
  }
  return findings;
}

export async function review(
  mode: ReviewMode,
  context: ReviewContext,
  lenses: ReviewLens[],
  options: ReviewOptions,
  apiKeyFile?: string,
  dependencies: {
    resolveApiKey: typeof resolveApiKey;
    askJev: typeof askJev;
  } = { resolveApiKey, askJev },
): Promise<ReviewReport> {
  const outputDir = path.resolve(options.outputDir);
  await mkdir(outputDir, { recursive: true });
  const apiKey = options.dryRun ? "" : await dependencies.resolveApiKey(apiKeyFile);
  const identity = slugCommit(context.head);
  const results: LensResult[] = [];
  for (let offset = 0; offset < lenses.length; offset += options.batchSize) {
    const batch = lenses.slice(offset, offset + options.batchSize);
    const completed = await Promise.all(
      batch.map(async (lens): Promise<LensResult> => {
        const request = buildRequest(mode, lens, context, options.model);
        const sourceHash = createHash("sha256")
          .update(JSON.stringify(request))
          .digest("hex")
          .slice(0, 12);
        const receipt = `${identity}-${lens}-${sourceHash}`;
        const requestFile = path.join(outputDir, `${receipt}-request.json`);
        const responseFile = path.join(outputDir, `${receipt}-response.json`);
        await writeFile(requestFile, `${JSON.stringify(request, null, 2)}\n`);
        if (options.dryRun) {
          return {
            lens,
            requestFile,
            responseFile: null,
            response: null,
            findings: [],
          };
        }
        const response = await dependencies.askJev(request, apiKey, options.requestTimeoutMs);
        await writeFile(responseFile, `${JSON.stringify(response, null, 2)}\n`);
        return {
          lens,
          requestFile,
          responseFile,
          response,
          findings: extractFindings(lens, request, response, options.threshold, responseFile),
        };
      }),
    );
    results.push(...completed);
  }
  const report: ReviewReport = {
    mode,
    repository: context.repository,
    base: context.base,
    head: context.head,
    threshold: options.threshold,
    generatedAt: new Date().toISOString(),
    results,
    findings: results.flatMap((result) => result.findings),
    dryRun: options.dryRun,
  };
  await writeFile(
    path.join(outputDir, `${identity}-${Date.now()}-report.json`),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  return report;
}
