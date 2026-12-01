import type { JevAnswer, NoulQuestion, ScoreQuestion } from "./types.js";

export const falseCase = {
  claim: "Looking up a missing record returns an old record instead of the missing result.",
  evidence: {
    input: "Look up record 'xyz' in an empty store.",
    expected: "The lookup returns a missing result.",
    observed: "The lookup returned a missing result.",
  },
};

export function supportQuestion(casePath: string): NoulQuestion {
  return {
    type: "noul",
    instructions: `Does the evidence in \`${casePath}\` substantiate its claim for the stated input? Use the supplied source and observed results for behavior facts.`,
  };
}

export function severityQuestion(casePath: string): ScoreQuestion {
  return {
    type: "score",
    instructions: `What user-visible impact is established by the evidence in \`${casePath}\`?`,
    criteria: [
      "The evidence establishes no defect or user-visible impact.",
      "A minor inconvenience leaves the operation usable.",
      "A feature is impaired and a practical workaround exists.",
      "An operation is blocked or gives an incorrect result without a practical workaround.",
      "The defect causes loss of data, loss of service, or persistent corruption of a session or state.",
    ],
  };
}

export function readNoul(answer: JevAnswer | undefined): number | null {
  return answer?.type === "noul" &&
    Number.isFinite(answer.noul) &&
    answer.noul >= 0 &&
    answer.noul <= 1
    ? answer.noul
    : null;
}

export function readSeverity(answer: JevAnswer | undefined): number | null {
  return answer?.type === "score" &&
    Number.isFinite(answer.score) &&
    answer.score >= 0 &&
    answer.score <= 4
    ? answer.score
    : null;
}
