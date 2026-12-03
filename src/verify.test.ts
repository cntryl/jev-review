import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vite-plus/test";
import { parseCandidates, retryVerification, verify } from "./verify.js";
import type { ReviewOptions, ScoreAnswer } from "./types.js";

const settings: ReviewOptions = {
  dryRun: false,
  threshold: 0.7,
  model: "jev-test",
  maxFileBytes: 1024,
  maxDiffBytes: 1024,
  maxFileChunks: 2,
  maxContextBytes: 16_384,
  batchSize: 2,
  requestTimeoutMs: 1000,
};

function score(value: number): ScoreAnswer {
  return { type: "score", score: value, confidence: 0.8, probabilities: {} };
}

test("verification ranks claims relative to the control and preserves observed probes", async () => {
  const outputDir = await mkdtemp(path.join(os.tmpdir(), "jev-review-verify-"));
  const candidatesFile = path.join(outputDir, "candidates.json");
  const probeOutputs = { reference: "missing", implementation: "stale value" };
  await writeFile(
    candidatesFile,
    JSON.stringify([
      { id: "weak", claim: "A missing lookup uses stale data.", evidence: "No result recorded." },
      {
        id: "strong",
        claim: "A missing lookup returns stale data.",
        evidence: { input: "find xyz", path: "src/store.ts:40" },
        probeOutputs,
      },
    ]),
  );
  const result = await verify(candidatesFile, true, { ...settings, outputDir }, undefined, {
    resolveApiKey: async () => "test-key",
    askJev: async (request) => {
      assert.deepEqual(
        (request.state.candidate_2 as { probeOutputs: unknown }).probeOutputs,
        probeOutputs,
      );
      assert.equal(request.questions.control?.type, "noul");
      const severity = request.questions.control_severity;
      assert.ok(severity?.type === "score" && severity.criteria.length === 5);
      return {
        model: "jev-test",
        usage: { input_tokens: 1, output_tokens: 1 },
        answers: {
          control: { type: "noul", noul: 0.1 },
          control_severity: score(0.06),
          candidate_1: { type: "noul", noul: 0.45 },
          candidate_1_severity: score(0.3),
          candidate_2: { type: "noul", noul: 0.95 },
          candidate_2_severity: score(3.9),
        },
      };
    },
  });
  assert.deepEqual(
    result.ranked.map(({ id, lead }) => [id, lead]),
    [
      ["strong", true],
      ["weak", false],
    ],
  );
  const strongest = result.ranked[0]!;
  assert.equal(strongest.control, 0.1);
  assert.ok(Math.abs(strongest.delta - 0.85) < 1e-9);
  assert.equal(strongest.severity, 3.9);
  assert.equal(strongest.controlSeverity, 0.06);
});

test("verification rejects duplicate candidate identities", () => {
  const candidate = { id: "same", claim: "It failed.", evidence: "Observed an error." };
  assert.throws(
    () => parseCandidates(JSON.stringify([candidate, candidate])),
    /duplicate candidate id 'same'/,
  );
});

test("retrying a failed verification preserves both pinned results and the original payload", async () => {
  const outputDir = await mkdtemp(path.join(os.tmpdir(), "jev-review-verify-retry-"));
  const candidatesFile = path.join(outputDir, "candidates.json");
  const probePair = {
    probe: "node probe.mjs",
    assertion: "The lookup returns missing.",
    baseline: { commit: "a".repeat(40), outcome: "fail", output: "stale" },
    patched: { commit: "b".repeat(40), outcome: "pass", output: "missing" },
  };
  await writeFile(
    candidatesFile,
    JSON.stringify([
      {
        id: "missing-lookup",
        claim: "The patched lookup returns missing.",
        evidence: "One input, both revisions.",
        probePair,
      },
    ]),
  );
  const options = { ...settings, outputDir };
  const failed = await verify(candidatesFile, false, options, undefined, {
    resolveApiKey: async () => "fixture",
    askJev: async () => {
      throw new Error("TypeSafe returned HTTP 503");
    },
  });
  assert.deepEqual(failed.requests[0]?.probePairs?.[0]?.probePair, probePair);
  const saved = JSON.parse(await readFile(failed.requests[0]!.requestFile, "utf8"));
  const replayed = await retryVerification(failed.reportFile, failed, options, undefined, {
    resolveApiKey: async () => "fixture",
    askJev: async (request) => {
      assert.deepEqual(request, saved);
      return {
        model: request.model,
        usage: { input_tokens: 1, output_tokens: 1 },
        answers: {
          control: { type: "noul", noul: 0.1 },
          candidate_1: { type: "noul", noul: 0.95 },
        },
      };
    },
  });
  assert.equal(replayed.coverage.complete, true);
  assert.equal(replayed.priorReceipt, failed.reportFile);
  assert.deepEqual(replayed.ranked[0]?.probePair, probePair);
  assert.deepEqual(replayed.requests[0]?.probePairs, failed.requests[0]?.probePairs);
});
