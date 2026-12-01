import { readFile } from "node:fs/promises";
import {
  falseCase,
  readNoul,
  readSeverity,
  severityQuestion,
  supportQuestion,
} from "./controls.js";
import { JevReviewError } from "./error.js";
import { createRequestRun, packRequests, requestBudget, requestDependencies } from "./requests.js";
import type { JevRequest, RequestReceipt, ReviewOptions } from "./types.js";

interface Candidate {
  id: string;
  claim: string;
  evidence: string | object;
  probeOutputs?: unknown;
}

interface CandidateResult extends Candidate {
  probability: number;
  control: number;
  delta: number;
  severity: number | null;
  controlSeverity: number | null;
  lead: boolean;
  responseFile: string;
}

interface VerificationRequest extends RequestReceipt {
  candidates: string[];
  control: number | null;
  controlSeverity: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseCandidates(text: string): Candidate[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new JevReviewError("candidates must be valid JSON", { cause: error });
  }
  const rows = isRecord(value) ? value.candidates : value;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new JevReviewError("supply a non-empty candidates array");
  }
  const ids = new Set<string>();
  return rows.map((row: unknown, index) => {
    if (
      !isRecord(row) ||
      typeof row.id !== "string" ||
      !row.id.trim() ||
      /[\s\p{C}]/u.test(row.id) ||
      typeof row.claim !== "string" ||
      !row.claim.trim() ||
      !(
        (typeof row.evidence === "string" && row.evidence.trim()) ||
        (row.evidence !== null &&
          typeof row.evidence === "object" &&
          Object.keys(row.evidence).length)
      )
    ) {
      throw new JevReviewError(
        `candidate ${index + 1} requires an id without whitespace, a claim, and non-empty evidence`,
      );
    }
    if (ids.has(row.id)) throw new JevReviewError(`duplicate candidate id '${row.id}'`);
    ids.add(row.id);
    return { id: row.id, claim: row.claim, evidence: row.evidence, probeOutputs: row.probeOutputs };
  });
}

function buildVerificationRequest(
  candidates: Candidate[],
  model: string,
  severity: boolean,
): JevRequest {
  const state: JevRequest["state"] = { comparison_case: falseCase };
  const questions: JevRequest["questions"] = { control: supportQuestion("state.comparison_case") };
  if (severity) questions.control_severity = severityQuestion("state.comparison_case");
  for (const [index, candidate] of candidates.entries()) {
    const key = `candidate_${index + 1}`;
    state[key] = candidate;
    questions[key] = supportQuestion(`state.${key}`);
    if (severity) questions[`${key}_severity`] = severityQuestion(`state.${key}`);
  }
  return { model, state, questions };
}

export async function verify(
  candidatesFile: string,
  severity: boolean,
  options: ReviewOptions,
  apiKeyFile?: string,
  dependencies = requestDependencies,
) {
  const candidates = parseCandidates(await readFile(candidatesFile, "utf8"));
  const build = (items: Candidate[]) => buildVerificationRequest(items, options.model, severity);
  const batches = packRequests(
    candidates,
    build,
    requestBudget(options),
    ({ id }) => `candidate '${id}'`,
  );
  const run = await createRequestRun(options, apiKeyFile, dependencies);
  const receipts = await run.execute(
    batches.map((batch, index) => ({ name: `verify-${index + 1}`, request: build(batch) })),
  );
  const ranked: CandidateResult[] = [];
  const requests: VerificationRequest[] = [];
  for (const [index, receipt] of receipts.entries()) {
    const batch = batches[index]!;
    const answers = receipt.response?.answers;
    const control = readNoul(answers?.control);
    const controlSeverity = readSeverity(answers?.control_severity);
    const result = { ...receipt, candidates: batch.map(({ id }) => id), control, controlSeverity };
    requests.push(result);
    if (options.dryRun || receipt.error) continue;
    if (control === null || (severity && controlSeverity === null)) {
      result.error = "TypeSafe omitted a valid control answer";
      continue;
    }
    for (const [offset, candidate] of batch.entries()) {
      const key = `candidate_${offset + 1}`;
      const probability = readNoul(answers?.[key]);
      const score = readSeverity(answers?.[`${key}_severity`]);
      if (probability === null || (severity && score === null)) {
        result.error = `TypeSafe omitted a valid answer for candidate '${candidate.id}'`;
        continue;
      }
      ranked.push({
        ...candidate,
        probability,
        control,
        delta: probability - control,
        severity: score,
        controlSeverity,
        lead: probability >= options.threshold && probability > control && control <= 0.3,
        responseFile: receipt.responseFile!,
      });
    }
  }
  ranked.sort(
    (left, right) =>
      right.delta - left.delta ||
      right.probability - left.probability ||
      left.id.localeCompare(right.id),
  );
  const report = {
    mode: "verify",
    threshold: options.threshold,
    dryRun: options.dryRun,
    requests,
    ranked,
  };
  const reportFile = await run.writeReport("verify", report);
  return { ...report, reportFile };
}
