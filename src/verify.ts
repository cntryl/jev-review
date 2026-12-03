import { readFile } from "node:fs/promises";
import { parseLocation, record, validEvidence } from "./adversarial.js";
import {
  falseCase,
  readNoul,
  readSeverity,
  severityQuestion,
  supportQuestion,
} from "./controls.js";
import { JevReviewError } from "./error.js";
import { requestSummary } from "./report.js";
import {
  createRequestRun,
  loadSavedRequest,
  packRequests,
  requestBudget,
  requestDependencies,
} from "./requests.js";
import type { JevRequest, JsonValue, Location, RequestReceipt, ReviewOptions } from "./types.js";

interface ProbeResult {
  commit: string;
  outcome: "pass" | "fail";
  output: string;
}

interface ProbePair {
  probe: string;
  assertion: string;
  baseline: ProbeResult;
  patched: ProbeResult;
}

interface Candidate {
  id: string;
  claim: string;
  evidence: string | object;
  probeOutputs?: unknown;
  probePair?: ProbePair;
  lens?: string;
  input?: JsonValue;
  codePath?: string;
  expected?: JsonValue;
  observed?: JsonValue;
  location?: Location;
  changeAnchor?: Location;
}

interface IgnoredFields {
  id: string;
  fields: string[];
}

function discardedKeys(supplied: object, retained: object, prefix = ""): string[] {
  return Object.keys(supplied)
    .filter((key) => !Object.hasOwn(retained, key))
    .map((key) => prefix + key);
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
  retried?: boolean;
  probePairs?: { id: string; comparison: string; probePair: ProbePair }[];
}

function probePairFor(value: unknown, id: string): ProbePair {
  const invalid = (field: string, requirement: string): never => {
    throw new JevReviewError(`candidate '${id}' ${field} ${requirement}`);
  };
  if (!record(value))
    return invalid("probePair", "must contain one probe, one assertion, and both revision results");
  const { probe, assertion } = value;
  if (typeof probe !== "string" || !probe.trim())
    return invalid("probePair.probe", "requires a shared probe command or description");
  if (typeof assertion !== "string" || !assertion.trim())
    return invalid("probePair.assertion", "requires a shared assertion");
  const parseResult = (side: "baseline" | "patched"): ProbeResult => {
    const result = value[side];
    const field = `probePair.${side}`;
    if (!record(result)) return invalid(field, "result is required");
    const { commit, outcome, output } = result;
    if (typeof commit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit))
      return invalid(
        `${field}.commit`,
        "must be a full Git commit hash (40 or 64 hexadecimal characters)",
      );
    if (outcome !== "pass" && outcome !== "fail")
      return invalid(`${field}.outcome`, 'must be "pass" or "fail"');
    if (typeof output !== "string")
      return invalid(
        `${field}.output`,
        "requires an output excerpt (an empty string is valid for silent probes)",
      );
    for (const key of ["probe", "assertion"] as const) {
      if (Object.hasOwn(result, key) && result[key] !== value[key])
        return invalid(`${field}.${key}`, `does not match the shared ${key}`);
    }
    return { commit, outcome, output };
  };
  const baseline = parseResult("baseline");
  const patched = parseResult("patched");
  if (baseline.commit.toLowerCase() === patched.commit.toLowerCase())
    return invalid("probePair", "requires baseline and patched results from distinct commits");
  return { probe, assertion, baseline, patched };
}

export function parseCandidates(
  text: string,
  onIgnored?: (item: IgnoredFields) => void,
): Candidate[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new JevReviewError("candidates must be valid JSON", { cause: error });
  }
  const rows = record(value) ? value.candidates : value;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new JevReviewError("supply a non-empty candidates array");
  }
  const ids = new Set<string>();
  return rows.map((row: unknown, index) => {
    if (
      !record(row) ||
      typeof row.id !== "string" ||
      !row.id.trim() ||
      typeof row.claim !== "string" ||
      !row.claim.trim() ||
      !validEvidence(row.evidence)
    ) {
      throw new JevReviewError(
        `candidate ${index + 1} requires an id, a claim, and non-empty evidence`,
      );
    }
    if (ids.has(row.id)) throw new JevReviewError(`duplicate candidate id '${row.id}'`);
    ids.add(row.id);
    const candidate: Candidate = {
      id: row.id,
      claim: row.claim,
      evidence: row.evidence,
      probeOutputs: row.probeOutputs,
    };
    const ignored: string[] = [];
    for (const field of ["input", "expected", "observed"] as const) {
      if (Object.hasOwn(row, field)) candidate[field] = row[field] as JsonValue;
    }
    for (const field of ["lens", "codePath"] as const) {
      if (!Object.hasOwn(row, field)) continue;
      const value = row[field];
      if (typeof value !== "string" || !value.trim())
        throw new JevReviewError(`candidate '${row.id}' ${field} must be non-empty text`);
      candidate[field] = value;
    }
    for (const field of ["location", "changeAnchor"] as const) {
      if (!Object.hasOwn(row, field)) continue;
      const location = parseLocation(row[field]);
      if (!location)
        throw new JevReviewError(
          `candidate '${row.id}' ${field} requires path, side, startLine and endLine`,
        );
      candidate[field] = location;
      ignored.push(...discardedKeys(row[field] as object, location, `${field}.`));
    }
    if (Object.hasOwn(row, "probePair")) {
      const pair = probePairFor(row.probePair, row.id);
      candidate.probePair = pair;
      const supplied = row.probePair as Record<string, object>;
      ignored.push(
        ...discardedKeys(supplied, pair, "probePair."),
        ...discardedKeys(supplied.baseline!, pair.baseline, "probePair.baseline."),
        ...discardedKeys(supplied.patched!, pair.patched, "probePair.patched."),
      );
    }
    const fields = [...discardedKeys(row, candidate), ...ignored].sort();
    if (fields.length) onIgnored?.({ id: row.id, fields });
    return candidate;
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
    const question = supportQuestion(`state.${key}`);
    if (candidate.probePair)
      question.instructions += ` Compare the baseline and patched results in \`state.${key}.probePair\` under their shared assertion.`;
    questions[key] = question;
    if (severity) questions[`${key}_severity`] = severityQuestion(`state.${key}`);
  }
  return { model, state, questions };
}

function verificationCases(request: JevRequest): [string, Candidate][] {
  const entries = Object.entries(request.state).filter(([key]) => /^candidate_\d+$/.test(key));
  const candidates = parseCandidates(JSON.stringify(entries.map(([, candidate]) => candidate)));
  return entries.map(([key], index) => [key, candidates[index]!]);
}

function splitVerification(request: JevRequest, cases: [string, Candidate][]): JevRequest[] {
  if (cases.length < 2) return [];
  const half = Math.ceil(cases.length / 2);
  return [cases.slice(0, half), cases.slice(half)].map((group) => {
    const keys = new Set(group.flatMap(([key]) => [key, `${key}_severity`]));
    return {
      ...request,
      state: Object.fromEntries(
        Object.entries(request.state).filter(
          ([key]) => !key.startsWith("candidate_") || keys.has(key),
        ),
      ),
      questions: Object.fromEntries(
        Object.entries(request.questions).filter(
          ([key]) => !key.startsWith("candidate_") || keys.has(key),
        ),
      ),
    };
  });
}

type RequestRun = Awaited<ReturnType<typeof createRequestRun>>;

async function dispatchVerification(
  run: RequestRun,
  jobs: { request: JevRequest; original?: VerificationRequest }[],
  severity: boolean,
  options: ReviewOptions,
) {
  const ranked: CandidateResult[] = [];
  const results: { result: VerificationRequest; original?: VerificationRequest }[] = [];
  let pending = jobs;
  let slice = 0;
  while (pending.length) {
    const receipts = await run.execute(
      pending.map(({ request }) => ({ name: `verify-${++slice}`, request })),
    );
    const retries: typeof jobs = [];
    for (const [index, receipt] of receipts.entries()) {
      const { request, original } = pending[index]!;
      const cases = verificationCases(request);
      const answers = receipt.response?.answers;
      const control = readNoul(answers?.control);
      const controlSeverity = readSeverity(answers?.control_severity);
      const probePairs = cases.flatMap(([, { id, probePair }]) =>
        probePair
          ? [
              {
                id,
                probePair,
                comparison: `${probePair.baseline.outcome} → ${probePair.patched.outcome}`,
              },
            ]
          : [],
      );
      const result: VerificationRequest = {
        ...receipt,
        ...(probePairs.length ? { probePairs } : {}),
        candidates: cases.map(([, { id }]) => id),
        control,
        controlSeverity,
      };
      results.push({ result, original });
      if (receipt.failureCause === "token_limit" && run.remaining - retries.length >= 2) {
        const children = splitVerification(request, cases);
        if (children.length) {
          result.retried = true;
          retries.push(...children.map((request) => ({ request })));
        }
      }
      if (receipt.status !== "succeeded") continue;
      if (control === null || (severity && controlSeverity === null)) {
        result.error = "TypeSafe omitted a valid control answer";
      } else {
        for (const [key, candidate] of cases) {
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
      if (result.error) {
        result.status = "failed";
        result.failureCause = "invalid_response";
      }
    }
    pending = retries;
  }
  return { results, ranked };
}

async function verificationReport(
  run: RequestRun,
  options: ReviewOptions,
  severity: boolean,
  requests: VerificationRequest[],
  attempted: VerificationRequest[],
  planned: number,
  ranked: CandidateResult[],
  priorReceipt?: string,
  ignoredFields: IgnoredFields[] = [],
) {
  ranked.sort(
    (left, right) =>
      right.delta - left.delta ||
      right.probability - left.probability ||
      left.id.localeCompare(right.id),
  );
  const uncoveredCases = [
    ...new Set(
      requests
        .filter(({ retried, status, error }) => !retried && (error || status === "planned"))
        .flatMap(({ candidates }) => candidates),
    ),
  ];
  const report = {
    mode: "verify",
    severity,
    threshold: options.threshold,
    dryRun: options.dryRun || Boolean(options.estimate),
    estimate: options.estimate,
    requests,
    ranked,
    priorReceipt,
    ignoredFields,
    requestSummary: requestSummary(
      attempted.map((result, slice) => ({
        ...result,
        lens: "evidence",
        slice,
        files: [],
        scores: [],
        findings: [],
      })),
      options.maxRequests,
      planned,
    ),
    coverage: { version: 1, complete: uncoveredCases.length === 0, uncoveredCases },
  };
  return { ...report, reportFile: await run.writeReport("verify", report) };
}

export async function verify(
  candidatesFile: string,
  severity: boolean,
  options: ReviewOptions,
  apiKeyFile?: string,
  dependencies = requestDependencies,
) {
  const ignoredFields: IgnoredFields[] = [];
  const candidates = parseCandidates(await readFile(candidatesFile, "utf8"), (item) =>
    ignoredFields.push(item),
  );
  const build = (items: Candidate[]) => buildVerificationRequest(items, options.model, severity);
  const batches = packRequests(
    candidates,
    build,
    requestBudget(options),
    ({ id }) => `candidate '${id}'`,
  );
  const run = await createRequestRun(options, apiKeyFile, dependencies);
  const { results, ranked } = await dispatchVerification(
    run,
    batches.map((items) => ({ request: build(items) })),
    severity,
    options,
  );
  const requests = results.map(({ result }) => result);
  return verificationReport(
    run,
    options,
    severity,
    requests,
    requests,
    batches.length,
    ranked,
    undefined,
    ignoredFields,
  );
}

export async function retryVerification(
  priorReceipt: string,
  previous: Record<string, unknown>,
  options: ReviewOptions,
  apiKeyFile?: string,
  dependencies = requestDependencies,
) {
  if (
    previous.dryRun ||
    typeof previous.threshold !== "number" ||
    previous.threshold < 0 ||
    previous.threshold > 1 ||
    !Array.isArray(previous.requests) ||
    !Array.isArray(previous.ranked) ||
    !previous.requests.every(
      (row) =>
        record(row) &&
        typeof row.requestFile === "string" &&
        Array.isArray(row.candidates) &&
        (row.error === null || typeof row.error === "string"),
    )
  )
    throw new JevReviewError("invalid verification receipt for --retry-failed");
  const requests = previous.requests as VerificationRequest[];
  const failed = requests.filter(
    ({ error, retried, status }) => error && !retried && status !== "skipped",
  );
  const jobs = await Promise.all(
    failed.map(async (original) => {
      const request = await loadSavedRequest(priorReceipt, original.requestFile);
      const cases = verificationCases(request);
      if (
        JSON.stringify(cases.map(([, { id }]) => id)) !== JSON.stringify(original.candidates) ||
        request.questions.control?.type !== "noul" ||
        !cases.every(([key]) => request.questions[key]?.type === "noul")
      )
        throw new JevReviewError(
          `saved request '${original.requestFile}' does not match its verification receipt`,
        );
      return { request, original };
    }),
  );
  const carriedRanked = previous.ranked as CandidateResult[];
  const severity =
    typeof previous.severity === "boolean"
      ? previous.severity
      : jobs.some(({ request }) => Boolean(request.questions.control_severity)) ||
        carriedRanked.some(({ severity }) => severity !== null);
  const run = await createRequestRun(options, apiKeyFile, dependencies);
  const settings = { ...options, threshold: previous.threshold };
  const { results, ranked } = await dispatchVerification(run, jobs, severity, settings);
  const replaced = new Set(
    results.flatMap(({ original, result }) =>
      original && result.status !== "skipped" ? [original] : [],
    ),
  );
  const carried = requests.filter((request) => !replaced.has(request));
  const rescored = new Set([...replaced].flatMap(({ candidates }) => candidates));
  const attempted = results.map(({ result }) => result);
  return verificationReport(
    run,
    settings,
    severity,
    [...carried, ...attempted.filter(({ status }) => status !== "skipped")],
    attempted,
    jobs.length,
    [...carriedRanked.filter(({ id }) => !rescored.has(id)), ...ranked],
    priorReceipt,
  );
}
