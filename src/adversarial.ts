import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { falseCase, readNoul, supportQuestion } from "./controls.js";
import { JevReviewError } from "./error.js";
import { defaultLenses, lensDefinitions } from "./lenses.js";
import { jsonRows } from "./text.js";
import type {
  ConcreteCase,
  ContextObservation,
  DiffHunk,
  Finding,
  JevRequest,
  JevResponse,
  JsonValue,
  Location,
  QuestionObservation,
  ReviewContext,
  ReviewLens,
  ReviewMode,
  SourceFile,
} from "./types.js";

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseLocation(value: unknown): Location | undefined {
  if (!record(value)) return;
  const { path: rawPath, side, startLine, endLine } = value;
  if (
    typeof rawPath !== "string" ||
    !rawPath ||
    rawPath.includes("\0") ||
    path.posix.isAbsolute(rawPath) ||
    rawPath.split("/").includes("..") ||
    (side !== "old" && side !== "new") ||
    typeof startLine !== "number" ||
    !Number.isSafeInteger(startLine) ||
    startLine < 1 ||
    typeof endLine !== "number" ||
    !Number.isSafeInteger(endLine) ||
    endLine < startLine
  )
    return;
  const normalized = path.posix.normalize(rawPath);
  if (normalized === "." || normalized.endsWith("/")) return;
  return { path: normalized, side, startLine, endLine };
}

export function validEvidence(value: unknown): value is string | object {
  return typeof value === "string"
    ? Boolean(value.trim())
    : typeof value === "object" && value !== null && Object.keys(value).length > 0;
}

function validValue(value: unknown): value is JsonValue {
  // Values come from JSON.parse. Missing values and empty text cannot describe a case.
  return value !== undefined && (typeof value !== "string" || Boolean(value.trim()));
}

function normalize(value: JsonValue): JsonValue {
  return typeof value === "string" ? value.trim() : value;
}

export function patchReview(mode: ReviewMode): mode is "code" | "adversarial-review" {
  return mode === "code" || mode === "adversarial-review";
}

export function parseCases(
  value: string,
  mode: "code" | "adversarial-review" = "adversarial-review",
): ConcreteCase[] {
  const document: unknown = JSON.parse(value);
  const rows =
    record(document) && Array.isArray(document.candidates) ? document.candidates : jsonRows(value);
  if (!rows)
    throw new JevReviewError("review cases must be an array or an object with a candidates array");
  const ids = new Set<string>();
  return rows.map((row, index) => {
    if (!record(row)) throw new JevReviewError(`invalid review case at index ${index}`);
    const { id, lens, claim, input, codePath, expected, observed, evidence } = row;
    const cited = parseLocation(row.location);
    const changeAnchor = parseLocation(row.changeAnchor);
    if (
      !cited ||
      (row.changeAnchor !== undefined && !changeAnchor) ||
      !validEvidence(evidence) ||
      typeof id !== "string" ||
      !id.trim() ||
      typeof lens !== "string" ||
      !defaultLenses[mode].includes(lens as ReviewLens) ||
      typeof claim !== "string" ||
      !claim.trim() ||
      !validValue(input) ||
      typeof codePath !== "string" ||
      !codePath.trim() ||
      !validValue(expected) ||
      !validValue(observed)
    ) {
      throw new JevReviewError(
        `invalid review case at index ${index}: supply id, lens, claim, input, codePath, expected, observed, evidence and a valid location`,
      );
    }
    if (ids.has(id)) throw new JevReviewError(`duplicate review case id '${id}'`);
    ids.add(id);
    return {
      id,
      lens: lens as ReviewLens,
      claim,
      input,
      codePath,
      expected,
      observed,
      evidence,
      location: cited,
      ...(changeAnchor ? { changeAnchor } : {}),
    };
  });
}

function sameSide(a: Location, b: Location): boolean {
  return a.path === b.path && a.side === b.side;
}

export function qualifyCase(
  candidate: ConcreteCase,
  hunks: { hunk: DiffHunk; source: SourceFile }[],
  context: ReviewContext,
  lenses: ReviewLens[],
): { source: SourceFile; indirect: boolean } | ContextObservation {
  const covers = (target: Location) =>
    hunks.find(({ hunk }) =>
      hunk.changed.some(
        (span) =>
          sameSide(span, target) &&
          span.startLine <= target.startLine &&
          span.endLine >= target.endLine,
      ),
    );
  const direct = covers(candidate.location);
  const anchor = candidate.changeAnchor && covers(candidate.changeAnchor);
  const overlaps = hunks.some(({ hunk }) =>
    hunk.changed.some(
      (span) =>
        sameSide(span, candidate.location) &&
        span.startLine <= candidate.location.endLine &&
        span.endLine >= candidate.location.startLine,
    ),
  );
  const unavailable =
    context.exclusions?.some(({ path }) => path === candidate.location.path) ||
    context.truncations?.some(
      ({ kind, path }) => kind === "diff" && path === candidate.location.path,
    );
  const reason = !lenses.includes(candidate.lens)
    ? "lens not selected"
    : isDeepStrictEqual(normalize(candidate.expected), normalize(candidate.observed))
      ? "expected and observed results match"
      : !direct && unavailable
        ? "cited path is excluded or has unknown changed-line coverage"
        : !direct && (overlaps || !anchor)
          ? "location lacks a changed range or a valid changed call site"
          : undefined;
  if (reason)
    return {
      id: candidate.id,
      lens: candidate.lens,
      claim: candidate.claim,
      reason,
      locations: [candidate.location, ...(candidate.changeAnchor ? [candidate.changeAnchor] : [])],
    };
  return { source: (direct ?? anchor)!.source, indirect: !direct };
}

export function bundleRequests(
  lenses: ReviewLens[],
  scope: ReviewContext,
  model: string,
  build: (lens: ReviewLens, scope: ReviewContext) => JevRequest,
): JevRequest {
  if (lenses.length === 1) return build(lenses[0]!, scope);
  const requests = lenses.map((lens) => build(lens, scope));
  const { review_lens: _lens, review_intent: _intent, ...shared } = requests[0]!.state;
  return {
    model,
    state: {
      ...shared,
      review_lenses: lenses,
      lens_intents: Object.fromEntries(
        lenses.map((lens, index) => [lens, requests[index]!.state.review_intent]),
      ),
    },
    questions: {
      control: supportQuestion("state.comparison_case"),
      ...Object.fromEntries(
        lenses.flatMap((lens, index) =>
          Object.entries(requests[index]!.questions)
            .filter(([id]) => id !== "control")
            .map(([id, question]) => [`${lens}__${id}`, question]),
        ),
      ),
    },
  };
}

export function caseRequest(
  mode: "code" | "adversarial-review",
  candidate: ConcreteCase,
  scope: ReviewContext,
  model: string,
  indirect: boolean,
): JevRequest {
  return {
    model,
    state: {
      review_mode: mode,
      review_lens: candidate.lens,
      review_intent: lensDefinitions[mode][candidate.lens]?.instructions,
      focus: scope.focus,
      candidate,
      comparison_case: falseCase,
      diff: scope.diff,
      changed_files: scope.files,
      contracts: scope.contracts,
    },
    questions: {
      support: {
        type: "noul",
        instructions:
          "Does the supplied evidence establish the specific expected-versus-observed discrepancy for the input in `state.candidate`? Assess the evidence at the cited source location.",
      },
      ...(indirect
        ? {
            causal_link: {
              type: "noul" as const,
              instructions:
                "Does the changed call site in `state.candidate.changeAnchor` cause the observed discrepancy at `state.candidate.location` for the stated input?",
            },
          }
        : {}),
      control: supportQuestion("state.comparison_case"),
    },
  };
}

export function caseFindings(
  candidate: ConcreteCase,
  request: JevRequest,
  response: JevResponse,
  threshold: number,
  responseFile: string,
): Finding[] {
  const control = readNoul(response.answers.control);
  const support = readNoul(response.answers.support);
  const causalProbability = readNoul(response.answers.causal_link);
  if (
    control === null ||
    control > 0.3 ||
    support === null ||
    (request.questions.causal_link && causalProbability === null)
  )
    return [];
  const probability = Math.min(support, causalProbability ?? 1);
  if (probability < threshold || probability <= control) return [];
  const locations = [
    candidate.location,
    ...(request.questions.causal_link ? [candidate.changeAnchor!] : []),
  ];
  return [
    {
      lens: candidate.lens,
      question: candidate.claim,
      type: "noul",
      probability,
      answer: "yes",
      responseFile,
      questionId: candidate.id,
      files: [...new Set(locations.map(({ path }) => path))],
      control,
      delta: probability - control,
      case: candidate,
      caseIds: [candidate.id],
      locations,
      ...(causalProbability === null ? {} : { causalProbability }),
    },
  ];
}

export function uniqueLocations(locations: Location[]): Location[] {
  return [...new Map(locations.map((loc) => [JSON.stringify(loc), loc])).values()];
}

export function clusterQuestions(observations: QuestionObservation[]): QuestionObservation[] {
  const groups = new Map<string, QuestionObservation>();
  for (const item of observations) {
    const key = `${item.lens}/${item.questionId}`;
    const previous = groups.get(key);
    groups.set(key, {
      ...(previous && previous.probability >= item.probability ? previous : item),
      locations: uniqueLocations([...(previous?.locations ?? []), ...item.locations]),
      files: [...new Set([...(previous?.files ?? []), ...item.files])],
      contextFiles: [...new Set([...(previous?.contextFiles ?? []), ...(item.contextFiles ?? [])])],
    });
  }
  return [...groups.values()];
}

function canonical(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key]!)]),
    );
  }
  return value;
}

export function capFindings(findings: Finding[], limit: number) {
  const groups = new Map<ReviewLens, Map<string, Finding>>();
  for (const finding of findings) {
    const candidate = finding.case;
    if (!candidate) continue;
    const group = groups.get(finding.lens) ?? new Map<string, Finding>();
    const key = JSON.stringify(
      [candidate.codePath, candidate.input, candidate.expected, candidate.observed].map((value) =>
        canonical(normalize(value)),
      ),
    );
    const previous = group.get(key);
    group.set(
      key,
      previous
        ? {
            ...(finding.probability > previous.probability ? finding : previous),
            files: [...new Set([...previous.files, ...finding.files])],
            locations: uniqueLocations([
              ...(previous.locations ?? []),
              ...(finding.locations ?? []),
            ]),
            caseIds: [...new Set([...(previous.caseIds ?? []), ...(finding.caseIds ?? [])])],
          }
        : finding,
    );
    groups.set(finding.lens, group);
  }
  const promoted: Finding[] = [];
  const counts: Partial<Record<ReviewLens, { promoted: number; capped: number }>> = {};
  for (const [lens, group] of groups) {
    const sorted = [...group.values()].sort((a, b) => b.probability - a.probability);
    promoted.push(...sorted.slice(0, limit));
    counts[lens] = {
      promoted: Math.min(limit, group.size),
      capped: Math.max(0, group.size - limit),
    };
  }
  return { promoted, counts };
}
