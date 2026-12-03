# Repository Guidelines

## Project Structure

- `src/cli.ts` is the entry point. `src/git.ts` gathers evidence, and `src/text.ts` chunks UTF-8 input.
- `src/review.ts` builds lens requests, `src/verify.ts` scores candidates, and `src/backlog.ts` handles GitHub issue plans.
- Tests sit beside modules in `src/`. Benchmarks live in `bench/`, bundles in `dist/`, and receipts in private directories outside the worktree by default.

## Build and Development

Use Node.js 22.18 or newer. Install with `npm ci`. These scripts use Vite+.

- `npm run check` checks formatting, lint, and types. `npm run fmt` applies formatting.
- `npm test` runs unit tests. `npm run bench` runs benchmarks.
- `npm run build` bundles the CLI. Use `npm link` to expose `jev-review` locally, then run `jev-review describe`.
- `npm run ci` runs checks, unit tests, benchmarks, and the bundle build.

## Coding Style

Use strict TypeScript, Node ESM, and `.js` extensions in relative imports. Use two-space indentation, double quotes, statement terminators, camelCase identifiers, and PascalCase types. Update CLI help, `describe`, and README examples when command behavior changes.

## Testing

Use `vite-plus/test` and `node:assert/strict` in `<module>.test.ts`. Name tests for observable behavior and stub TypeSafe and GitHub calls. Run focused tests with `npm test -- src/review.test.ts`.

## Commits and Pull Requests

Use short imperative subjects such as `Add deep bug hunt review modes`. In PRs, explain the behavior change, link relevant issues, list checks run, and show changed CLI output.

## Splitting Large Reviews

Pin the commits and inventory changed paths. Split by behavior, keeping implementation, tests, and contracts together. From the pinned head, use `git diff "$base...$head" -- path` and pass the saved patch with `--diff`. Use `--estimate` to inspect request counts and set a `--max-requests` allowance. Inspect `--dry-run` receipts for excluded paths, omitted contract sections, and retention cuts. Review cross-module behavior in a dedicated pass and reconcile uncovered hunks. Use `--retry-failed <report>` for failed requests with intact artifacts. Split budget-skipped evidence into a new review.

## Using Jev to Improve Outcomes

Define the expected outcome or target score and rubric before changing code. Use `optimize --focus` with a named metric, workload, and behavior contract. Compare revisions on the same probes, rubric, and controls. Confirm improvements with executable evidence and cases held out during tuning.

Read the code and record each candidate's input, source location, and expected and observed behavior. For code or adversarial review, attach cases via `--candidates` with old or new patch lines. Use grouped lens answers to guide investigation. Cite the changed call site and capture the causal path when the effect occurs in unchanged code. Run `jev-review verify --candidates candidates.json`, optionally with `--severity`. Use `probePair` to record the same probe and assertion with results from distinct pinned revisions. Compare scores against the control and confirm leads on the implementation and pinned reference build. Use relevant lenses and supply observed protocol behavior.

## Local Credentials and Evidence

Keep `TYPESAFE_API_KEY`, `~/.config/typesafe/jev.key`, and receipts out of Git. Apply GitHub backlog plans only after explicit approval.
