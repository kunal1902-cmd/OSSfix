# ossfix — build plan

A CLI bot that discovers OSS issues, fixes them in a local workspace with deterministic
recipes, verifies with tests, and opens PRs. TypeScript/Node, no framework, no model calls.

## Commands
- `init`      scaffold config + env, validate prerequisites
- `doctor`    check git/rg/docker/token/config health
- `discover`  search GitHub for open issues, score + rank them
- `fix`       fix one issue end-to-end (recipe → test → PR)
- `batch`     discover + fix N issues with budgets and gating
- `triage`    classify issues, report missing info, optionally comment or label
- `review`    review an open PR with a fixed checklist and optionally post findings
- `prune`     release expired issue claims; `--repo` reconciles against GitHub
- `stats`     local state and run history

## Pipeline (`fix`)
1. Resolve issue ref (`url`, `owner/repo#123`), fetch issue + comments + repo metadata.
2. Suitability gates (open, unassigned, no linked PR, labels, freshness, stars, size, archived).
3. Fork/clone workspace into `.ossfix/workspaces/...`, create branch, index files, detect test cmd.
4. Recipe search: dependency bump, version bump, SPDX headers, linter autofix.
   No match → stop as `skipped`; nothing is guessed.
5. Apply the recipe's exact edits, then secret scan + deny-path and size guards.
6. Run tests (host or docker). Failure stops the run; there is no generated code to repair.
7. Produce PR body (respects PR template / CONTRIBUTING / DCO), push to fork, open draft PR.
8. All artifacts saved under `.ossfix/runs/<id>/`; state store prevents duplicate work.

## Safety defaults
- No publishing without explicit `--push`.
- Publishing requires passing tests unless `--allow-unverified`.
- Denied paths: `.git/`, CI workflows, env/credential files, lockfiles, node_modules.
- Caps: files/diff changed, PRs/day, repo size, issue count.
- Claims reconcile against GitHub (`prune --repo`), not only local state; only issues with an
  ossfix claim comment are released.
- Recipe edits are exact-match; ambiguous values stop the run.
- No credentials other than GitHub are required or forwarded to test processes.
- Docker sandbox available for running untrusted repo code.

## Stack
TypeScript (NodeNext ESM), commander, zod, yaml, dotenv, picocolors, picomatch.
Fetch-based GitHub REST client with rate-limit + retry handling. Vitest for tests.
No Octokit, no provider SDKs — small, auditable surface.
