import type { JevQuestion, ReviewLens, ReviewMode } from "./types.js";

export interface LensDefinition {
  instructions: string;
  questions: Record<string, JevQuestion>;
}

const codeCategories = {
  wrong_results:
    "The change can return missing, extra, mislabeled, incorrectly ordered or semantically wrong rows.",
  corruption: "The change can accept, hide, misclassify or publish corrupt persistent state.",
  planning_divergence:
    "Planning or EXPLAIN can describe an execution path the runtime will not use, or omit one it will use.",
  resource_safety:
    "The change can under-account, leak, retain, over-allocate, fail to cancel, or change failure boundaries.",
  compatibility:
    "The change can break a supported wire, SQL, persistence, lifecycle or client contract.",
  test_gap:
    "The test corpus does not prove a material acceptance criterion or can pass despite the defect.",
  no_material_defect: "No material source-backed defect is visible in the supplied evidence.",
};

const issueCategories = {
  scope_ambiguity:
    "The requested scope, exclusions or dependency boundary is ambiguous enough to admit conflicting implementations.",
  missing_reproduction: "The report lacks deterministic reproduction or source-backed evidence.",
  weak_acceptance:
    "Acceptance criteria do not prove the user-visible outcome or leave important failure cases unchecked.",
  dependency_blocker:
    "A named prerequisite is incomplete, unavailable or incorrectly treated as complete.",
  duplicate_or_conflict:
    "The request duplicates or conflicts with another tracked contract or open item.",
  no_material_gap: "The issue is sufficiently specific and executable without a material gap.",
};

const documentCategories = {
  factual_error:
    "A statement is directly contradicted by current source, tests, configuration, Git state or retained evidence.",
  stale_evidence:
    "A result, revision, status or dependency is stale, missing its exact source identity, or mislabeled as passing.",
  contract_drift:
    "Two documents or a public contract disagree about behavior, scope, precedence, support or failure policy.",
  unsafe_instruction:
    "The documentation can direct a reader into a destructive, insecure or unrecoverable operation.",
  unclear_operator_action:
    "A reader cannot reliably determine the supported path, required checks, expected result or recovery action.",
  expectation_overstatement:
    "The document implies capability, performance, compatibility or production readiness beyond the supplied evidence.",
  no_material_gap:
    "The documentation is accurate, consistent and actionable for its stated audience.",
};

const backlogCategories = {
  customer_impact: "The item has the strongest direct customer, correctness or production impact.",
  dependency_unlock: "The item unlocks the largest set of required downstream work.",
  evidence_gap:
    "The item blocks support claims because executable or operational proof is missing.",
  implementation_risk:
    "The item should move first because delay concentrates technical or review risk.",
  quick_deterministic_close:
    "The item has low ambiguity and can be closed with a small, deterministic slice.",
  deprioritize: "The item is outside current scope, superseded, or can safely wait.",
  no_supported_choice: "The supplied backlog evidence does not support selecting a next item.",
};

const codeLenses: Partial<Record<ReviewLens, LensDefinition>> = {
  planner: {
    instructions:
      "Review planner, optimizer, access-path selection and EXPLAIN/runtime parity. Focus on a source shape where the described plan does not match execution.",
    questions: {
      path_divergence: {
        type: "noul",
        instructions:
          "Does the supplied change contain a concrete case where planning, EXPLAIN and runtime access-path selection disagree?",
      },
      legality_gap: {
        type: "noul",
        instructions:
          "Does a rewrite, join order, pruning rule, expression capability or storage-mode decision admit a path that violates query semantics?",
      },
      planner_category: {
        type: "choice",
        instructions: "What is the strongest planner defect indicated by the supplied evidence?",
        criteria: codeCategories,
      },
    },
  },
  semantics: {
    instructions:
      "Review SQL and storage semantics against the supplied contracts. Include NULL, type identity, aliasing, ordering, transaction visibility and corruption behavior.",
    questions: {
      result_defect: {
        type: "noul",
        instructions:
          "Does the supplied change contain a concrete case that can return the wrong observable result or status?",
      },
      state_defect: {
        type: "noul",
        instructions:
          "Can this source publish, retain or recover persistent state that violates the documented contract?",
      },
      semantic_category: {
        type: "choice",
        instructions: "What is the strongest semantic defect indicated by the supplied evidence?",
        criteria: codeCategories,
      },
    },
  },
  resources: {
    instructions:
      "Review memory admission, ownership, cancellation, deadlines, worker cleanup, retries and error atomicity.",
    questions: {
      resource_defect: {
        type: "noul",
        instructions:
          "Does this source under-account, leak, retain or allocate memory unsafely for a bounded failure, cancellation or success path?",
      },
      control_gap: {
        type: "noul",
        instructions:
          "Can a long-running scan, decode, merge, refresh or retry fail to observe cancellation or deadline control at the required boundary?",
      },
      resource_category: {
        type: "choice",
        instructions:
          "What is the strongest resource-safety defect indicated by the supplied evidence?",
        criteria: codeCategories,
      },
    },
  },
  tests: {
    instructions:
      "Adversarially review test strength, exact oracles and acceptance coverage. A test is defective when it can pass while a material requirement is violated.",
    questions: {
      oracle_gap: {
        type: "noul",
        instructions:
          "Can the supplied tests pass despite missing, extra, wrong or improperly typed output in the changed behavior?",
      },
      boundary_gap: {
        type: "noul",
        instructions:
          "Is a material boundary untested: empty input, null, limit/offset, transaction overlay, rollback, restart, corruption, low memory, cancellation, or alternate access path?",
      },
      test_category: {
        type: "choice",
        instructions:
          "What is the strongest test or acceptance-evidence gap indicated by the supplied evidence?",
        criteria: codeCategories,
      },
    },
  },
};

const issueLenses: Partial<Record<ReviewLens, LensDefinition>> = {
  scope: {
    instructions:
      "Review issue scope as an engineering contract. Identify ambiguity between included behavior, explicit exclusions, release boundaries and user impact.",
    questions: {
      ambiguous_scope: {
        type: "noul",
        instructions:
          "Could two competent engineers implement materially different behavior from this issue's scope and expected outcome?",
      },
      wrong_product_scope: {
        type: "noul",
        instructions:
          "Does the issue request capability outside the current product or documented finite release contract without acknowledging that expansion?",
      },
      scope_category: {
        type: "choice",
        instructions: "What is the strongest issue-scope gap?",
        criteria: issueCategories,
      },
    },
  },
  evidence: {
    instructions:
      "Review deterministic evidence, current behavior and reproduction against the exact baseline named by the issue.",
    questions: {
      reproduction_gap: {
        type: "noul",
        instructions:
          "Is the issue missing a deterministic reproduction, source path, workflow route, commit or retained observable output needed to distinguish the claimed defect?",
      },
      stale_baseline: {
        type: "noul",
        instructions:
          "Is the issue's current-behavior evidence inconsistent with, stale relative to, or unsupported by the supplied source snapshot?",
      },
      evidence_category: {
        type: "choice",
        instructions: "What is the strongest deterministic-evidence gap?",
        criteria: issueCategories,
      },
    },
  },
  acceptance: {
    instructions:
      "Review acceptance criteria as executable proofs of the expected user-visible outcome, including failure and recovery behavior.",
    questions: {
      weak_acceptance: {
        type: "noul",
        instructions:
          "Could every listed criterion pass while the issue's user/operator impact remains unresolved?",
      },
      missing_negative_path: {
        type: "noul",
        instructions:
          "Is a material failure, boundary, rollback, cancellation, corruption or compatibility case absent from acceptance?",
      },
      acceptance_category: {
        type: "choice",
        instructions: "What is the strongest acceptance-criteria gap?",
        criteria: issueCategories,
      },
    },
  },
  dependencies: {
    instructions:
      "Review issue dependencies, blockers and readiness claims against source and current evidence.",
    questions: {
      unmet_dependency: {
        type: "noul",
        instructions:
          "Does the issue depend on a capability or external prerequisite that is incomplete or incorrectly treated as complete?",
      },
      dependency_misorder: {
        type: "noul",
        instructions:
          "Should this issue wait for another named contract, format, API, implementation or qualification gate before coding begins?",
      },
      dependency_category: {
        type: "choice",
        instructions: "What is the strongest dependency defect?",
        criteria: issueCategories,
      },
    },
  },
};

const documentLenses: Partial<Record<ReviewLens, LensDefinition>> = {
  accuracy: {
    instructions:
      "Review documentation against current source, tests, commands, configuration, Git identity and retained receipts. Prefer one exact contradiction over broad wording concerns.",
    questions: {
      factual_contradiction: {
        type: "noul",
        instructions:
          "Does any material documentation claim contradict the supplied source, executable evidence, configuration or source identity?",
      },
      stale_result: {
        type: "noul",
        instructions:
          "Does the document call a pending, failed, canceled, unavailable or stale result passed, current, merged or supported?",
      },
      accuracy_category: {
        type: "choice",
        instructions: "What is the strongest documentation accuracy defect?",
        criteria: documentCategories,
      },
    },
  },
  consistency: {
    instructions:
      "Compare the document with supplied contracts, roadmaps, readiness records and neighboring documentation. Find ownership or precedence conflicts.",
    questions: {
      contract_drift: {
        type: "noul",
        instructions:
          "Do two supplied documents disagree about a material behavior, scope boundary, release order, evidence status or operator limit?",
      },
      broken_linkage: {
        type: "noul",
        instructions:
          "Does a required link, owner, issue, dependency or evidence receipt point to the wrong identity or contradict this document?",
      },
      consistency_category: {
        type: "choice",
        instructions: "What is the strongest cross-document consistency defect?",
        criteria: documentCategories,
      },
    },
  },
  clarity: {
    instructions:
      "Review documentation for a named reader: developer, operator, reviewer or release owner. Verify that the next action and expected outcome are unambiguous.",
    questions: {
      ambiguous_action: {
        type: "noul",
        instructions:
          "Can a target reader not determine the supported action, exact command, expected output or stopping condition from this document?",
      },
      unsafe_instruction: {
        type: "noul",
        instructions:
          "Does the document contain an unsafe destructive, security, recovery or data-loss instruction without the required precondition and rollback boundary?",
      },
      clarity_category: {
        type: "choice",
        instructions: "What is the strongest documentation clarity defect?",
        criteria: documentCategories,
      },
    },
  },
  operator_expectations: {
    instructions:
      "Review capability, performance, compatibility and production-readiness claims from the user's perspective. Distinguish supported behavior from evidence gaps and future work.",
    questions: {
      overclaim: {
        type: "noul",
        instructions:
          "Does the document imply a capability, performance result, compatibility level or production guarantee that the supplied evidence does not establish?",
      },
      hidden_limit: {
        type: "noul",
        instructions:
          "Is a material fallback, corruption boundary, resource limit, unsupported shape or external dependency likely to surprise the intended reader?",
      },
      expectation_category: {
        type: "choice",
        instructions: "What is the strongest user/operator expectation gap?",
        criteria: documentCategories,
      },
    },
  },
};

const prioritizeLenses: Partial<Record<ReviewLens, LensDefinition>> = {
  impact: {
    instructions:
      "Rank backlog items by observable correctness, customer, operator and release impact. Do not reward novelty or activity without an outcome.",
    questions: {
      stop_ship_item: {
        type: "noul",
        instructions:
          "Does the supplied backlog contain at least one item that plausibly blocks the stated next user or release outcome?",
      },
      impact_category: {
        type: "choice",
        instructions: "What factor should dominate prioritization?",
        criteria: backlogCategories,
      },
    },
  },
  readiness: {
    instructions:
      "Assess which backlog item has enough evidence, contract and ownership to execute safely now.",
    questions: {
      readiness_gap: {
        type: "noul",
        instructions:
          "Is a candidate being proposed for implementation before its contract, reproduction, prerequisite or acceptance evidence is sufficient?",
      },
      readiness_category: {
        type: "choice",
        instructions: "Which readiness concern should change the ordering?",
        criteria: backlogCategories,
      },
    },
  },
  dependencies: {
    instructions:
      "Assess backlog dependency order and identify work that incorrectly jumps ahead of an open prerequisite.",
    questions: {
      dependency_violation: {
        type: "noul",
        instructions:
          "Does the supplied proposed order start later work while a documented correctness, format, API, storage or qualification dependency remains open?",
      },
      dependency_category: {
        type: "choice",
        instructions: "What dependency-based reason should dominate the next selection?",
        criteria: backlogCategories,
      },
    },
  },
  ranking: {
    instructions:
      "Select the next finite slice from the supplied backlog using impact, readiness, dependency order and deterministic closeout evidence.",
    questions: {
      ranking_supported: {
        type: "noul",
        instructions:
          "Does the supplied evidence settle which candidate should be selected next without asking the user routine clarification?",
      },
      ranking_category: {
        type: "choice",
        instructions: "Which prioritization rationale best supports the next slice?",
        criteria: backlogCategories,
      },
    },
  },
};

export const lensDefinitions: Record<ReviewMode, Partial<Record<ReviewLens, LensDefinition>>> = {
  code: codeLenses,
  issue: issueLenses,
  document: documentLenses,
  prioritize: prioritizeLenses,
};

export const defaultLenses: Record<ReviewMode, ReviewLens[]> = {
  code: ["planner", "semantics", "resources", "tests"],
  issue: ["scope", "evidence", "acceptance", "dependencies"],
  document: ["accuracy", "consistency", "clarity", "operator_expectations"],
  prioritize: ["impact", "readiness", "dependencies", "ranking"],
};
