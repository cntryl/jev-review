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

Challenge a frozen implementation:

```sh
jev-review adversarial-review /path/to/repo \
  --base origin/main \
  --head HEAD \
  --focus column-join-plan \
  --contract docs/columnar-table-contract.md
```

`adversarial-review` requires a non-empty frozen patch. Its leads should
identify counterexamples or test mutations with expected and actual observations.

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
  --plan target/jev-review/backlog-plan.json
```

Apply an explicitly approved plan:

```sh
jev-review backlog . --github-repo owner/repo \
  --apply target/jev-review/approved-backlog-plan.json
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

Generate and inspect requests without network access:

```sh
jev-review document . --file README.md --dry-run
```

`review --mode <mode>` is retained as a command alias.

## Receipts and exits

Requests, responses, and reports are written under `target/jev-review/`.
Receipt names include the source snapshot hash, so changed worktrees do not
overwrite earlier evidence. Keep this directory ignored in reviewed
repositories.

- Exit `0`: no Jev lead reached the threshold.
- Exit `2`: at least one lead reached the threshold and needs verification.
- Exit `1`: invocation, incomplete evidence, filesystem, timeout, or TypeSafe failure.

The default lead threshold is `0.70` for `bughunt`, `optimize`,
`adversarial-review`, and `verify`, and `0.30` for other modes. Focused
review categories are recorded in the responses. The yes/no probability
determines whether a lead qualifies. Requests are saved before execution,
and failures get an error receipt.

The default request deadline is `120000 ms` with up to two concurrent requests.
`--max-context-bytes` caps serialized request bytes at 256 KiB by default.
`--max-input-tokens` defaults to 28,000 and uses serialized UTF-8 bytes as a
conservative estimate with reserved space for server overhead. Large reviews
are split by file or issue group. A review request rejected for its token
count is split and retried when the evidence can be divided further.

`--max-file-bytes`, `--max-diff-bytes`, and `--max-file-chunks` control
retention. The CLI and report identify each truncated source, diff, or contract.
Split reviews by behavior, with relevant tests and contracts in each slice.
When a single candidate or shared contract exceeds the budget, provide a
focused excerpt. After reviewing the slices, reconcile coverage and examine
behavior that crosses their boundaries.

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
