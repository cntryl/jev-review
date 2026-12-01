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

const bughuntCategories = {
  invariant_violation:
    "A concrete input or state transition violates an explicit authority, ownership, identity or visibility invariant.",
  partial_publication:
    "A failure boundary can publish, expose or retain part of an operation that must be atomic.",
  boundary_mismatch:
    "Composed planner, executor, storage, protocol or lifecycle boundaries disagree about one concrete shape.",
  recovery_mismatch:
    "Restart, retry, replay, rollback or stale-state behavior differs from the durable contract.",
  control_gap:
    "A bounded operation skips memory admission, cancellation, timeout or cleanup at a concrete boundary.",
  test_blind_spot:
    "Existing tests can pass because the triggering source state or observation is absent.",
  no_supported_defect:
    "The supplied focused evidence does not support a concrete defect hypothesis.",
};

const optimizeCategories = {
  avoidable_work:
    "The hot path repeats computation, I/O, allocation, traversal or conversion that can be removed.",
  algorithmic_cost:
    "The hot path uses a higher-complexity strategy than the supplied input bounds require.",
  peak_resource:
    "Peak memory, ownership overlap, buffer retention or worker count is materially above the needed result.",
  contention:
    "Locking, synchronization, serialization or duplicate work prevents the available concurrency model from progressing.",
  measurement_gap:
    "The current benchmark cannot distinguish the proposed optimization or verify that output and failure behavior stayed equal.",
  no_supported_optimization:
    "The supplied focused evidence does not support a measurable source-backed optimization.",
};

const bughuntLenses: Partial<Record<ReviewLens, LensDefinition>> = {
  semantics: {
    instructions:
      "Hunt invariants in the named subsystem. For every positive lead, identify in the supplied source a concrete triggering state or input and the exact invariant it violates. Ignore undocumented parity and performance-only concerns.",
    questions: {
      authority_invariant: {
        type: "noul",
        instructions:
          "Is there a concrete state transition or read shape in the focused subsystem that can expose a value from the wrong authority, identity, version or ownership domain?",
      },
      zero_null_identity: {
        type: "noul",
        instructions:
          "Is there a concrete empty, zero, NULL, absent, deleted or retired-state case that follows a code path different from the selected contract and produces wrong visible behavior?",
      },
      invariant_category: {
        type: "choice",
        instructions:
          "Which defect hypothesis is best supported by a concrete source path and trigger?",
        criteria: bughuntCategories,
      },
    },
  },
  planner: {
    instructions:
      "Compose planner, EXPLAIN and runtime boundaries adversarially. Find one concrete source shape for which eligibility, row/source budget, traversal, snapshot or overlay selection disagrees.",
    questions: {
      dispatch_mismatch: {
        type: "noul",
        instructions:
          "Is there a concrete query/source shape where the selected plan, diagnostic path or eligibility helper claims one path while execution dispatch or a higher-precedence helper uses another?",
      },
      rewrite_context_loss: {
        type: "noul",
        instructions:
          "Can an alias, qualification, pushed predicate, CTE, lateral source, ordering, limit, parameter or transaction overlay remove context needed by the optimized path while eligibility still accepts it?",
      },
      composition_category: {
        type: "choice",
        instructions: "Which concrete boundary-composition defect is best supported by the source?",
        criteria: bughuntCategories,
      },
    },
  },
  resources: {
    instructions:
      "Trace one concrete admission, allocation, handoff and cleanup sequence across success, denial and cancellation. Count retained old/new overlap and the last live owner, not merely one allocation request.",
    questions: {
      failure_overlap: {
        type: "noul",
        instructions:
          "Is there a concrete resource-denial or cancellation point after allocation but before handoff where retained old/new overlap, partial output or worker ownership is not admitted and cleaned up?",
      },
      publication_after_failure: {
        type: "noul",
        instructions:
          "Can a later control check, storage error or retry occur after a metric, cache, plan status, output or persistent mutation has already been published as successful?",
      },
      resource_category: {
        type: "choice",
        instructions:
          "Which concrete resource or failure-atomicity defect is best supported by the code?",
        criteria: bughuntCategories,
      },
    },
  },
  tests: {
    instructions:
      "Find a deterministic probe that would fail if the strongest invariant is broken. Prefer exact result/state, failure SQLSTATE, resource boundary and post-restart observations over timing.",
    questions: {
      oracle_escape: {
        type: "noul",
        instructions:
          "Can a concrete missing, duplicate, misordered, stale, corrupt or partially published result still satisfy the supplied test oracle?",
      },
      restart_retry_boundary: {
        type: "noul",
        instructions:
          "Is there an untested concrete transition across rollback, retry, reopen/restart, replay, stale cache/index, interrupted refresh or transaction overlay that can invalidate the invariant?",
      },
      probe_category: {
        type: "choice",
        instructions: "Which focused executable probe is most likely to expose a real defect?",
        criteria: bughuntCategories,
      },
    },
  },
};

export const protocolBughuntQuestions: Partial<Record<ReviewLens, Record<string, string>>> = {
  semantics: {
    authority_invariant:
      "Can one concrete message sequence take the implementation to a state forbidden by the supplied protocol contract?",
    zero_null_identity:
      "Can a concrete boundary-length message cause the implementation to consume a different number of bytes than the supplied protocol contract specifies?",
  },
  resources: {
    failure_overlap:
      "Can a concrete rejected or cancelled operation leave a buffer owned by the reviewed connection past the documented release point?",
    publication_after_failure:
      "Can one concrete failed operation emit a success response before the protocol error is handled?",
  },
  tests: {
    oracle_escape:
      "Can a documented invalid response sequence still satisfy a supplied test assertion?",
    restart_retry_boundary:
      "Is there a concrete documented error-recovery transition whose response order is unasserted in the supplied tests?",
  },
};

const optimizeLenses: Partial<Record<ReviewLens, LensDefinition>> = {
  planner: {
    instructions:
      "Find one measurable optimization in the named hot path. Require an exact repeated operation, input scale, current complexity or allocation, and a deterministic before/after probe. Do not recommend caching, parallelism or rewriting without proving its cost boundary.",
    questions: {
      avoidable_hot_path: {
        type: "noul",
        instructions:
          "Does the focused hot path perform repeated traversal, lookup, conversion, allocation or I/O whose result is stable within one execution?",
      },
      algorithmic_cost: {
        type: "noul",
        instructions:
          "Does the supplied input bound expose a concrete higher-complexity operation that a source-preserving indexed, incremental or partitioned strategy can reduce?",
      },
      optimization_category: {
        type: "choice",
        instructions:
          "Which measurable optimization is best supported by the source and supplied workload?",
        criteria: optimizeCategories,
      },
    },
  },
  resources: {
    instructions:
      "Measure peak resources and ownership across the whole focused operation, including retained overlap, temporary buffers, worker fan-out, cancellation and cleanup. Preserve correctness and failure atomicity.",
    questions: {
      peak_resource_gap: {
        type: "noul",
        instructions:
          "Can the focused operation retain, allocate or duplicate materially more memory, buffers or workers than the final result and active handoff require?",
      },
      serialization_gap: {
        type: "noul",
        instructions:
          "Does a lock, serialized handoff or unnecessary synchronous wait keep independent work from using the supported concurrency model?",
      },
      resource_category: {
        type: "choice",
        instructions:
          "Which resource optimization is best supported by a concrete bounded workload?",
        criteria: optimizeCategories,
      },
    },
  },
  tests: {
    instructions:
      "Define the smallest deterministic benchmark and correctness oracle for the proposed optimization. Prefer bounded input sizes, exact operation/resource counts, output equality and failure-path equality over wall-clock-only timing.",
    questions: {
      benchmark_oracle_gap: {
        type: "noul",
        instructions:
          "Would the supplied benchmark pass despite the focused hot path still performing its avoidable work?",
      },
      equivalence_gap: {
        type: "noul",
        instructions:
          "Can an existing test pass after an optimization changes output, ordering, failure behavior, cancellation or cleanup?",
      },
      measurement_category: {
        type: "choice",
        instructions:
          "Which benchmark or correctness oracle gap matters most for this optimization?",
        criteria: optimizeCategories,
      },
    },
  },
};

const adversarialReviewLenses: Partial<Record<ReviewLens, LensDefinition>> = {
  planner: {
    instructions:
      "Challenge an exact frozen diff. Find a concrete counterexample where the implemented plan claims, eligibility, or dispatch disagrees with runtime behavior. A generic concern is not a finding.",
    questions: {
      counterexample: {
        type: "noul",
        instructions:
          "Does the exact diff admit a concrete query or source shape where EXPLAIN/planning selects a path that runtime cannot or does not take?",
      },
      unsupported_assumption: {
        type: "noul",
        instructions:
          "Does the diff depend on an unstated assumption about aliasing, source order, parameters, overlays, traversal, limits or configuration?",
      },
      defect_category: {
        type: "choice",
        instructions: "Which concrete patch defect is best supported?",
        criteria: bughuntCategories,
      },
    },
  },
  semantics: {
    instructions:
      "Try to disprove the patch's stated purpose using the supplied acceptance contract and exact source. Require a triggering input, violated invariant and expected-vs-actual observation.",
    questions: {
      wrong_observable: {
        type: "noul",
        instructions:
          "Is there a concrete input for which this exact patch returns, stores, recovers or diagnoses a different observable than the supplied contract?",
      },
      regression_path: {
        type: "noul",
        instructions:
          "Does the patch regress an unchanged supported path because of shared helpers, altered dispatch, widened eligibility or moved ownership?",
      },
      defect_category: {
        type: "choice",
        instructions: "Which source-backed counterexample is strongest?",
        criteria: bughuntCategories,
      },
    },
  },
  resources: {
    instructions:
      "Review only the frozen patch's changed ownership, cancellation, deadline, reservation and publication boundaries. Treat unrelated pre-existing behavior as out of scope.",
    questions: {
      changed_failure_path: {
        type: "noul",
        instructions:
          "Does the diff introduce a concrete failure or cancellation point where a reservation, worker, owner, metric or partial output is mishandled?",
      },
      changed_plan_side_effect: {
        type: "noul",
        instructions:
          "Can a planning or eligibility call added by this diff mutate state, admit work, or fail differently before execution?",
      },
      defect_category: {
        type: "choice",
        instructions: "Which changed-path defect is strongest?",
        criteria: bughuntCategories,
      },
    },
  },
  tests: {
    instructions:
      "Attack the patch's regression test. Find a concrete mutation that changes behavior but leaves the test green.",
    questions: {
      test_can_pass: {
        type: "noul",
        instructions:
          "Can the exact test pass with wrong rows, the wrong access path, a partial result, or a changed failure boundary that matters to the acceptance contract?",
      },
      missing_counterexample: {
        type: "noul",
        instructions:
          "Is a concrete neighboring shape absent that would distinguish the patch's correct implementation from a weaker or over-broad one?",
      },
      defect_category: {
        type: "choice",
        instructions: "Which test mutation is most likely to expose a real defect?",
        criteria: bughuntCategories,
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

const backlogLenses: Partial<Record<ReviewLens, LensDefinition>> = {
  labels: {
    instructions:
      "Inventory existing repository labels before proposing taxonomy changes. Prefer existing labels and explain every proposed create/add/remove action.",
    questions: {
      label_plan_supported: {
        type: "noul",
        instructions:
          "Does the supplied issue and label evidence support a concrete P0-P3, type, area, or workflow label decision without guessing?",
      },
      label_category: {
        type: "choice",
        instructions: "Which label action is most strongly supported by the issue evidence?",
        criteria: backlogCategories,
      },
    },
  },
  milestones: {
    instructions:
      "Group issues into finite milestones by outcome, dependencies, readiness and release risk. Identify explicit split and merge candidates.",
    questions: {
      milestone_plan_supported: {
        type: "noul",
        instructions:
          "Does the issue evidence support a concrete milestone create, split, merge or reassignment plan?",
      },
      milestone_category: {
        type: "choice",
        instructions: "Which milestone action best organizes the supplied backlog?",
        criteria: backlogCategories,
      },
    },
  },
  graph: {
    instructions:
      "Build a source-backed issue dependency graph. Separate explicit dependencies, duplicate/supersession candidates and uncertain relationships.",
    questions: {
      dependency_graph_supported: {
        type: "noul",
        instructions:
          "Does the issue body or comments establish a concrete blocked-by, blocks, duplicate-of or supersedes relationship?",
      },
      graph_category: {
        type: "choice",
        instructions: "Which dependency or graph relationship is most strongly supported?",
        criteria: backlogCategories,
      },
    },
  },
  ranking: prioritizeLenses.ranking!,
  impact: prioritizeLenses.impact!,
  readiness: prioritizeLenses.readiness!,
  dependencies: prioritizeLenses.dependencies!,
};

export const lensDefinitions: Record<ReviewMode, Partial<Record<ReviewLens, LensDefinition>>> = {
  code: codeLenses,
  bughunt: bughuntLenses,
  optimize: optimizeLenses,
  "adversarial-review": adversarialReviewLenses,
  issue: issueLenses,
  document: documentLenses,
  prioritize: prioritizeLenses,
  backlog: backlogLenses,
  verify: {},
};

export const defaultLenses: Record<ReviewMode, ReviewLens[]> = {
  code: ["planner", "semantics", "resources", "tests"],
  bughunt: ["planner", "semantics", "resources", "tests"],
  optimize: ["planner", "resources", "tests"],
  "adversarial-review": ["planner", "semantics", "resources", "tests"],
  issue: ["scope", "evidence", "acceptance", "dependencies"],
  document: ["accuracy", "consistency", "clarity", "operator_expectations"],
  prioritize: ["impact", "readiness", "dependencies", "ranking"],
  backlog: ["impact", "readiness", "dependencies", "graph", "labels", "milestones", "ranking"],
  verify: [],
};
