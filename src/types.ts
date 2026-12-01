export type ReviewMode =
  | "code"
  | "bughunt"
  | "optimize"
  | "adversarial-review"
  | "issue"
  | "document"
  | "prioritize"
  | "backlog"
  | "verify";

export type ReviewLens =
  | "planner"
  | "semantics"
  | "resources"
  | "tests"
  | "scope"
  | "evidence"
  | "acceptance"
  | "dependencies"
  | "accuracy"
  | "consistency"
  | "clarity"
  | "operator_expectations"
  | "impact"
  | "readiness"
  | "ranking"
  | "labels"
  | "milestones"
  | "graph";

export interface NoulQuestion {
  type: "noul";
  instructions: string;
}

export interface ChoiceQuestion {
  type: "choice";
  instructions: string;
  criteria: Record<string, string>;
}

export interface ScoreQuestion {
  type: "score";
  instructions: string;
  criteria: string[];
}

export type JevQuestion = NoulQuestion | ChoiceQuestion | ScoreQuestion;

export interface JevRequest {
  model: string;
  state: Record<string, unknown>;
  questions: Record<string, JevQuestion>;
}

export interface NoulAnswer {
  type: "noul";
  noul: number;
}

export interface ChoiceAnswer {
  type: "choice";
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
}

export interface ScoreAnswer {
  type: "score";
  score: number;
  confidence: number;
  probabilities: Record<string, number>;
}

export type JevAnswer = NoulAnswer | ChoiceAnswer | ScoreAnswer;

export interface JevResponse {
  model: string;
  answers: Record<string, JevAnswer>;
  usage: {
    input_tokens: number;
    output_tokens: number;
  };
}

export interface SourceFile {
  path: string;
  content: string;
  truncated: boolean;
  part: number;
  parts: number;
  fragment?: number;
  fragments?: number;
}

export interface Truncation {
  kind: "diff" | "source" | "contract";
  path: string;
  retainedParts: number;
  byteLimit: number;
}

export interface ReviewContext {
  repository: string;
  base: string;
  head: string;
  diff: SourceFile[];
  files: SourceFile[];
  contracts: SourceFile[];
  focus?: string;
  truncations?: Truncation[];
}

export interface ReviewOptions {
  model: string;
  threshold: number;
  outputDir: string;
  dryRun: boolean;
  maxFileBytes: number;
  maxDiffBytes: number;
  maxFileChunks: number;
  maxContextBytes: number;
  maxInputTokens?: number;
  batchSize: number;
  requestTimeoutMs: number;
}

export interface Finding {
  lens: ReviewLens;
  question: string;
  type: JevAnswer["type"];
  probability: number;
  answer: string;
  responseFile: string;
  questionId: string;
  files: string[];
  control?: number;
  delta?: number;
}

export interface RequestReceipt {
  requestFile: string;
  responseFile: string | null;
  response: JevResponse | null;
  error: string | null;
  errorFile?: string;
}

export interface QuestionScore {
  questionId: string;
  probability: number;
  control: number | null;
  delta: number | null;
}

export interface LensResult extends RequestReceipt {
  lens: ReviewLens;
  slice: number;
  files: string[];
  findings: Finding[];
  control: number | null;
  scores: QuestionScore[];
  retried?: boolean;
}

export interface ReviewReport {
  mode: ReviewMode;
  repository: string;
  base: string;
  head: string;
  threshold: number;
  generatedAt: string;
  truncations: Truncation[];
  results: LensResult[];
  findings: Finding[];
  dryRun: boolean;
}
