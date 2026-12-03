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
  hunkId?: number;
  patchOffset?: number;
  originalPath?: string;
  section?: SectionRange;
}

export interface Location {
  path: string;
  side: "old" | "new";
  startLine: number;
  endLine: number;
}

export interface DiffHunk {
  id: number;
  path: string;
  header: string;
  changed: Location[];
  oldPath: string;
  newPath: string;
  // Side, line number, start and end offsets within the original hunk slice.
  lines: [Location["side"], number, number, number][];
}

export interface Exclusion {
  path: string;
  kind: "diff" | "source";
  reason: "glob" | "linguist-generated";
  pattern?: string;
}

export interface SectionRange {
  path: string;
  heading: string;
  startLine: number;
  endLine: number;
  fragment?: number;
}

export interface ContractSelection {
  selected: SectionRange[];
  omitted: SectionRange[];
}

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface ConcreteCase {
  id: string;
  lens: ReviewLens;
  claim: string;
  input: JsonValue;
  codePath: string;
  expected: JsonValue;
  observed: JsonValue;
  evidence: string | object;
  location: Location;
  changeAnchor?: Location;
}

export interface ContextObservation {
  id: string;
  lens: ReviewLens;
  claim: string;
  reason: string;
  locations: Location[];
}

export interface QuestionObservation {
  lens: ReviewLens;
  questionId: string;
  question: string;
  probability: number;
  locations: Location[];
  files: string[];
  contextFiles?: string[];
  answer?: string;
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
  exclusions?: Exclusion[];
}

export interface ReviewOptions {
  model: string;
  threshold: number;
  outputDir?: string;
  worktree?: string;
  estimate?: boolean;
  maxRequests?: number;
  maxLeadsPerLens?: number;
  contractSections?: string[];
  cases?: ConcreteCase[];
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
  case?: ConcreteCase;
  caseIds?: string[];
  locations?: Location[];
  causalProbability?: number;
}

export interface RequestReceipt {
  requestFile: string;
  responseFile: string | null;
  response: JevResponse | null;
  error: string | null;
  errorFile?: string;
  status?: RequestStatus;
  failureCause?: string;
  sent?: boolean;
  estimatedInputTokens?: number;
}

export interface QuestionScore {
  questionId: string;
  probability: number;
  control: number | null;
  delta: number | null;
}

export type RequestStatus = "planned" | "skipped" | "succeeded" | "failed";

export interface LensResult extends RequestReceipt {
  lens: ReviewLens;
  slice: number;
  files: string[];
  findings: Finding[];
  control: number | null;
  scores: QuestionScore[];
  retried?: boolean;
  lenses?: ReviewLens[];
  hunkIds?: number[];
  diffFiles?: string[];
  selection?: ContractSelection;
  observations?: QuestionObservation[];
  priority?: number;
}

export interface UsageTotals {
  calls: number;
  sharedCalls: number;
  estimatedInputTokens: number;
  reportedInputTokens: number;
  reportedOutputTokens: number;
  reportedCalls: number;
}

export interface RequestSummary {
  version: 1;
  maxRequests: number | null;
  planned: number;
  scheduled: number;
  sent: number;
  succeeded: number;
  skipped: number;
  failures: Record<string, number>;
  usage: UsageTotals;
  byLens: Record<string, UsageTotals>;
  byFile: Record<string, UsageTotals>;
  estimatedPlannedInputTokens: number;
  largest: { files: string[]; lenses: ReviewLens[]; estimatedInputTokens: number }[];
}

export interface Coverage {
  version: 1;
  complete: boolean;
  files: string[];
  uncoveredFiles: string[];
  contextFiles: string[];
  hunks: DiffHunk[] | null;
  uncoveredHunks: DiffHunk[] | null;
  unknownDiffFiles: string[];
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
  estimate?: boolean;
  reportFile?: string;
  priorReceipt?: string;
  requestSummary: RequestSummary;
  coverage: Coverage;
  exclusions: Exclusion[];
  observations: QuestionObservation[];
  contextObservations: ContextObservation[];
  caseCount: number;
  scorableCases: number;
  maxLeadsPerLens: number;
  leadCounts: Partial<Record<ReviewLens, { promoted: number; capped: number }>>;
}
