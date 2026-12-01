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

Jev findings are advisory leads. Source and executable evidence decide whether
a lead is a real defect. This repository is currently `private` for local
evaluation; it is not configured for npm publication.

Local evaluation limitations are intentional:

- the CLI does not fetch GitHub issues or PRs; provide saved JSON/text evidence;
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
the violated invariant, and a deterministic test or source check. It is not a
generic “review this code” prompt.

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

`adversarial-review` attacks the exact patch and its tests. Its leads must be
counterexamples or test mutations with expected and actual observations, not
generic redesign advice.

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

Review an uncommitted code worktree:

```sh
jev-review code . --base HEAD --head WORKTREE
```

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
- Exit `1`: invocation, Git, filesystem, timeout, or TypeSafe failure.

Default threshold: `0.30`. Default batch concurrency: `2`. Default request
deadline: `120000 ms`.

Large diffs and files are read through bounded buffers and split into
UTF-8-safe parts. `--max-file-bytes`, `--max-diff-bytes`, and
`--max-file-chunks` control retained context; a truncated final part is marked
explicitly rather than represented as complete.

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
