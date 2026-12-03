# jev-review

Local TypeScript CLI for typed Jev reviews of:

- `code`: planner/runtime parity, semantics, resources, and test strength
- `bughunt`: deep invariant, composition, failure-atomicity, and recovery probes
- `optimize`: measurable hot-path, algorithmic, resource, and benchmark probes
- `adversarial-review`: concrete counterexamples against a frozen implementation diff
- `issue`: scope, deterministic evidence, acceptance criteria, and dependencies
- `document`: factual accuracy, consistency, clarity, and operator expectations
- `prioritize`: impact, readiness, dependency order, and next-slice rationale
- `backlog`: batched GitHub issue triage with P0-P3, label, dependency, and milestone planning
- `verify`: evidence-backed candidate ranking with a known-false control and optional severity scores

Jev findings are advisory leads. Source and executable evidence decide whether
a lead is a real defect. This repository is currently `private` for local
evaluation; it is not configured for npm publication.

Local evaluation limitations are intentional:

- individual issue and pull request reviews use saved JSON or text evidence;
- Jev returns typed probabilities and categories, not patch-ready explanations;
- backlog JSON arrays (or `{ "items": [...] }`) can be ranked by concrete
  `number`/`id`/`key` and `title`/`name`; other formats receive rationale review
  but not a named candidate choice;
- GitHub backlog runs support up to 10,000 open issues; mutation plans require
  explicit approval and stale snapshots are rejected before writes;
- a threshold result is a probe to verify, not proof of a defect or priority.

## Local setup

```sh
npm install
npm run ci
npm link
```

Node.js 22.18 or newer is required. The project is locked to Vite+ for format,
lint, type check, unit test, benchmark, and pack commands.

## Credentials

Set `TYPESAFE_API_KEY`, or store only the key in
`~/.config/typesafe/jev.key`. The CLI never copies the key into a request or
receipt. TypeSafe receives the review evidence: diff chunks and the file or
contract contents you explicitly supply, plus changed files inferred from a Git
diff.

## Review commands

For agent integrations, emit self-describing machine-readable usage:

```sh
jev-review describe
```

The command lists mode requirements, default lenses, examples, exits and safety
policy. Invalid evidence combinations fail before any TypeSafe request.

Review a code diff:

```sh
jev-review code /path/to/repo \
  --base origin/main \
  --head HEAD \
  --contract docs/product-contract.md
```

`code` groups lens answers as exploratory questions with their scores and
the changed locations examined. Pass `--candidates cases.json` in the same
format as [adversarial review](#challenge-a-frozen-implementation) to score
checkable behaviors anchored to the patch. Findings require different
expected and observed results and a passing evidence score. Coverage
continues to track reviewed files and hunks when there are zero findings.

Run a focused deep bug hunt:

```sh
jev-review bughunt /path/to/repo \
  --focus column-storage \
  --base origin/main \
  --head HEAD \
  --contract docs/columnar-table-contract.md
```

`bughunt` requires a named subsystem and an authoritative contract. Its
positive leads are hypotheses to probe: each must identify a concrete trigger,
the violated invariant, and a deterministic test or source check. The default
lenses follow the focus and supplied file paths. A planner lens requires a
planner-related focus or path for automatic selection. Use `--lens` to choose
lenses explicitly. Protocol-focused reviews use questions about message
sequences, boundaries, and recovery.

### Verify concrete candidates

Read the implementation first and record one checkable claim per candidate.
Include the exact input, the file and function, and the expected behavior
from a contract or reference implementation. Attach probe output when
available. This example uses a JSON array. An object with a `candidates`
array also works.

```json
[
  {
    "id": "missing-key",
    "claim": "A lookup for a missing key returns a stale value.",
    "evidence": {
      "source": "src/store.ts:40, lookup()",
      "input": "Look up xyz in an empty store.",
      "expected": "Return a missing result."
    },
    "probeOutputs": {
      "reference": "missing",
      "implementation": "stale value"
    }
  }
]
```

```sh
jev-review verify --candidates candidates.json --severity --dry-run
jev-review verify --candidates candidates.json --severity
```

Each request asks one yes/no question per candidate and includes a known-false
control. Results are ranked by the probability difference from that request's
control and saved with the original claim and evidence. `--severity` adds a
0–4 estimate of user-visible impact and the control's severity. A lead requires
the configured threshold and a control score of at most `0.30`. A high control
score calls for a narrower question or stronger evidence. Confirm candidates
with executable probes before fixing them. For compatibility reviews, run the
same probe against the pinned reference version and the implementation build.
Use a trace from the actual driver when a claim depends on driver behavior.

`verify` also accepts the candidate files used by `code` and
`adversarial-review`. It retains `input`, `codePath`, `expected`, `observed`,
`location`, and `changeAnchor`. The CLI names unsupported fields on stderr
and records them in the receipt.

For a before-and-after check, add `probePair` to the candidate:

```json
{
  "id": "missing-key-fixed",
  "claim": "The patched lookup returns a missing result for an absent key.",
  "evidence": "The probe opens an empty store and queries xyz.",
  "probePair": {
    "probe": "node probes/missing-key.mjs",
    "assertion": "The lookup returns a missing result.",
    "baseline": {
      "commit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "outcome": "fail",
      "output": "got stale record"
    },
    "patched": {
      "commit": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "outcome": "pass",
      "output": "got missing result"
    }
  }
}
```

Wrap this candidate in the same JSON array as the single-run example. Use
distinct full Git commit hashes and record a `pass` or `fail` against the same
assertion for each revision. Both results stay together in the request and
receipt. The CLI prints the comparison, including pairs with the same outcome.
Existing `probeOutputs` can accompany a pair or describe a single run.

Find measurable optimizations without dropping correctness:

```sh
jev-review optimize /path/to/repo \
  --focus backlog-apply \
  --base origin/main \
  --head HEAD \
  --contract docs/backlog-apply-contract.md \
  --file bench/backlog.bench.ts \
  --threshold 0.70
```

`optimize` requires a named hot path and contract. Its positive leads must name
an exact cost or retained resource, a bounded workload, a source-preserving
improvement, and a deterministic benchmark or probe.

### Challenge a frozen implementation

Supply a contract and concrete cases:

```sh
jev-review adversarial-review /path/to/repo \
  --base origin/main \
  --head HEAD \
  --focus 'Batch totals include every item' \
  --contract docs/batch-contract.md \
  --exclude 'docs/**/*.json' \
  --candidates /tmp/batch-cases.json \
  --max-requests 50
```

Each case supplies a probe input, its expected and observed results, and a
location in the frozen patch. The following case cites added lines 42–43.

```json
[
  {
    "id": "batch-misses-tail",
    "lens": "semantics",
    "claim": "The batch total drops the final item.",
    "input": [2, 4, 8],
    "codePath": "batchTotal → accumulate",
    "expected": 14,
    "observed": 6,
    "evidence": {
      "probe": "node probes/batch-tail.mjs",
      "stdout": "expected 14, observed 6"
    },
    "location": {
      "path": "src/batch.ts",
      "side": "new",
      "startLine": 42,
      "endLine": 43
    }
  }
]
```

Use `"side": "old"` for removed lines. If the effect is in unchanged code,
set `location` to that code and supply a `changeAnchor` with the same shape
for the changed call site. Include the causal path in `evidence` so Jev can
score it independently. The receipt includes ranked cases that pass the
evidence threshold and a known-false control at or below `0.30`. Equivalent
cases are grouped and the strongest result carries their locations.
`--max-leads-per-lens` defaults to five.

Exploratory questions for selected lenses share each patch slice. The report
groups them by lens and question ID with their strongest score and examined
locations. Cases without a valid changed anchor appear under context
observations. Runs without scorable cases still return exploratory scores.

Review an issue body or saved GitHub evidence:

```sh
jev-review issue /path/to/repo \
  --file target/issue.json \
  --contract docs/product-roadmap.md
```

Review documentation:

```sh
jev-review document /path/to/repo \
  --file docs/production-readiness.md \
  --contract docs/product-roadmap.md \
  --contract docs/feature-support.md
```

Prioritize a backlog:

```sh
jev-review prioritize /path/to/repo \
  --file target/open-issues.json \
  --contract docs/product-roadmap.md \
  --contract docs/production-readiness.md
```

Triage a live GitHub backlog and write a dry-run plan:

```sh
jev-review backlog . --github-repo owner/repo --limit 10000 --dry-run \
  --plan /tmp/jev-backlog-plan.json
```

Apply an explicitly approved plan:

```sh
jev-review backlog . --github-repo owner/repo \
  --apply /tmp/jev-approved-backlog-plan.json
```

GitHub apply is currently a manual integration boundary: live mutation
operations require repository permissions and should be used only after
dry-run output and stale-snapshot checks are verified.
Use `--dry-run` and `--apply` in separate invocations.

Review an uncommitted code worktree:

```sh
jev-review code . --base HEAD --head WORKTREE
```

When a saved patch is supplied with a commit as `--head`, inferred changed
files are read from that commit. Supplemental `--file` inputs outside the
patch use the working tree.

Use repeatable `--exclude <glob>` to filter normalized paths in the diff
and source evidence, including explicit `--file` inputs. Generated paths
marked `linguist-generated` in the corresponding Git tree or worktree are
excluded by default. `--include-generated` restores those paths subject to
explicit globs. Each exclusion is recorded in the report. If filtering
removes all review evidence, the run records zero requests.

Inspect a plan before sending requests:

```sh
jev-review code . --base origin/main --head HEAD --estimate --max-requests 50
jev-review backlog . --file /tmp/saved-issues.json --estimate
jev-review document . --file README.md --dry-run
```

`--estimate` uses local inputs. It prints planned and scheduled requests,
estimated input tokens, and the five largest slices. For a GitHub backlog,
provide saved issue data with `--file`. `--dry-run` saves the exact planned
requests and skips TypeSafe calls. A backlog dry run can fetch GitHub issues
when `--github-repo` is supplied.

`review --mode <mode>` is retained as a command alias.

## Receipts and exits

The CLI prints an absolute report path. The default is a unique private run
directory under the OS temp root, with a home cache fallback if that root
is inside the worktree. Use `--output` for a chosen receipt directory and
`--plan` for a chosen backlog plan path.

| Exit | Meaning                                          |
| ---- | ------------------------------------------------ |
| `0`  | Complete with zero leads, or successful planning |
| `1`  | Incomplete with zero leads, or invocation failed |
| `2`  | Complete with leads                              |
| `3`  | Incomplete with leads                            |

The versioned `requestSummary` and `coverage` fields record dispatches,
successes, failures by cause, budget skips, and uncovered files and hunks.
A split hunk needs a successful result for every required fragment.
Truncated diff paths have unknown coverage. Provider token usage appears
when TypeSafe reports it. Shared calls contribute once to the total and
appear under each applicable lens and file.

Replay failures using the original saved request payloads and thresholds:

```sh
jev-review --retry-failed /path/to/previous-report.json --max-requests 10
```

The merged report links to its previous receipt, carries forward successes,
and gives counts for the new dispatches. Keep the previous report and its
request artifacts until recovery is complete. Older receipts without hunk
metadata report coverage by file. Requests skipped by the original budget
remain uncovered. Take a new review slice for that evidence.

The default lead threshold is `0.70` for `bughunt`, `optimize`,
`adversarial-review`, and `verify`, and `0.30` for other modes. The default
request deadline is 120 seconds with up to two concurrent requests.
`--max-requests` caps provider calls across an invocation, including token
retries. A token-rejected request is split when all child calls can fit
within the remaining allowance.

`--max-context-bytes` caps serialized request bytes at 256 KiB by default.
`--max-input-tokens` defaults to 28,000. Planning uses serialized UTF-8
bytes as a conservative token estimate with framing headroom.

Contracts are included in full when they fit. Otherwise the planner ranks
Markdown excerpts against the focus and each evidence slice, using up to a
third of the effective request budget. The report records selected and
omitted sections by path and line range. Use repeatable
`--contract-section 'Exact heading'` to choose sections explicitly:

```sh
jev-review code . --base origin/main --head HEAD --contract docs/operations.md \
  --contract-section 'Startup recovery' --estimate
```

`--max-file-bytes`, `--max-diff-bytes`, and `--max-file-chunks` control
retention. Split large reviews by behavior, including relevant tests and
contracts in each slice, then reconcile coverage and examine behavior that
crosses their boundaries.

## Local development

```sh
npm run check
npm test
npm run bench
npm run build
npm run ci
```

These scripts use Vite+ for all lint, format, type check, test, benchmark, and
pack operations. The first implementation remains TypeScript; its CLI,
request/response schema and receipt format are the migration boundary if a
future profile justifies rewriting the executor in Go.
