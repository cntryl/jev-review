import { failureCause } from "./requests.js";
import type {
  Coverage,
  DiffHunk,
  LensResult,
  RequestSummary,
  Truncation,
  UsageTotals,
} from "./types.js";

function emptyUsage(): UsageTotals {
  return {
    calls: 0,
    sharedCalls: 0,
    estimatedInputTokens: 0,
    reportedInputTokens: 0,
    reportedOutputTokens: 0,
    reportedCalls: 0,
  };
}

export function requestSummary(
  attempted: LensResult[],
  maxRequests: number | undefined,
  planned: number,
): RequestSummary {
  const byLens = new Map<string, UsageTotals>();
  const byFile = new Map<string, UsageTotals>();
  const failures = new Map<string, number>();
  const usage = emptyUsage();
  let succeeded = 0;
  let skipped = 0;
  const accumulate = (totals: UsageTotals, result: LensResult, shared: boolean) => {
    totals.calls += 1;
    totals.sharedCalls += Number(shared);
    totals.estimatedInputTokens += result.estimatedInputTokens ?? 0;
    const data = result.response?.usage;
    if (!data || !Number.isFinite(data.input_tokens) || !Number.isFinite(data.output_tokens))
      return;
    totals.reportedCalls += 1;
    totals.reportedInputTokens += data.input_tokens;
    totals.reportedOutputTokens += data.output_tokens;
  };
  for (const result of attempted) {
    const lenses = result.lenses ?? [result.lens];
    const shared = lenses.length > 1 || result.files.length > 1;
    if (result.status === "skipped") {
      skipped += 1;
      continue;
    }
    if (result.status === "succeeded") succeeded += 1;
    if (result.error) {
      const cause = result.failureCause ?? failureCause(result.error);
      failures.set(cause, (failures.get(cause) ?? 0) + 1);
    }
    if (!result.sent && result.status !== "planned") continue;
    accumulate(usage, result, shared);
    for (const lens of lenses) {
      const totals = byLens.get(lens) ?? emptyUsage();
      accumulate(totals, result, shared);
      byLens.set(lens, totals);
    }
    for (const file of result.files) {
      const totals = byFile.get(file) ?? emptyUsage();
      accumulate(totals, result, shared);
      byFile.set(file, totals);
    }
  }
  return {
    version: 1,
    maxRequests: maxRequests ?? null,
    planned,
    scheduled: attempted.length - skipped,
    sent: attempted.filter(({ sent }) => sent).length,
    succeeded,
    skipped,
    failures: Object.fromEntries(failures),
    usage,
    byLens: Object.fromEntries(byLens),
    byFile: Object.fromEntries(byFile),
    estimatedPlannedInputTokens: attempted.reduce(
      (total, result) => total + (result.estimatedInputTokens ?? 0),
      0,
    ),
    largest: [...attempted]
      .sort((a, b) => (b.estimatedInputTokens ?? 0) - (a.estimatedInputTokens ?? 0))
      .slice(0, 5)
      .map((result) => ({
        files: result.files,
        lenses: result.lenses ?? [result.lens],
        estimatedInputTokens: result.estimatedInputTokens ?? 0,
      })),
  };
}

export function coverage(
  results: LensResult[],
  truncations: Truncation[],
  hunks: DiffHunk[] | null,
): Coverage {
  const required = results.filter(({ retried }) => !retried);
  const missing = required.filter(({ status, error }) => status === "planned" || error !== null);
  const files = [...new Set(required.flatMap((result) => result.files))];
  const changed = new Set(required.flatMap(({ diffFiles }) => diffFiles ?? []));
  const unknownDiffFiles = [
    ...new Set(truncations.filter(({ kind }) => kind === "diff").map(({ path }) => path)),
  ];
  const uncoveredFiles = [
    ...new Set([
      ...missing.flatMap((result) => result.files),
      ...truncations.filter(({ kind }) => kind !== "contract").map(({ path }) => path),
    ]),
  ];
  const uncovered = new Set(missing.flatMap(({ hunkIds }) => hunkIds ?? []));
  return {
    version: 1,
    complete: missing.length === 0 && truncations.length === 0,
    files,
    uncoveredFiles,
    contextFiles: hunks === null ? [] : files.filter((file) => !changed.has(file)),
    hunks,
    uncoveredHunks:
      hunks?.filter(({ id, path }) => uncovered.has(id) || unknownDiffFiles.includes(path)) ?? null,
    unknownDiffFiles,
  };
}

export function reviewExit(complete: boolean, leads: boolean): number {
  return Number(!complete) + (leads ? 2 : 0);
}
