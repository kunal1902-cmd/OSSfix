# ossfix — build plan

A CLI bot that discovers OSS issues, fixes them in a local workspace, verifies with tests,
and opens PRs. Built as a TypeScript/Node project with no heavyweight framework.

## Commands
- `init`      scaffold config + env, validate prerequisites
- `doctor`    check git/rg/docker/token/LLM/config health
- `discover`  search GitHub for open issues, score + rank them
- `fix`       fix one issue end-to-end (plan → patch → test → repair → PR)
- `batch`     discover + fix N issues with budgets and gating
- `triage`    classify issues, find missing info / duplicates, optionally comment
- `review`    review an open PR and optionally post findings
- `stats`     local state and run history

## Pipeline (`fix`)
1. Resolve issue ref (`url`, `owner/repo#123`), fetch issue + comments + repo metadata.
2. Suitability gates (open, unassigned, no linked PR, labels, freshness, stars, size, archived).
3. Fork/clone workspace into `.ossfix/workspaces/...`, create branch, detect stack + test cmd.
4. Gather context: repo map, ripgrep hits from issue keywords, files requested by the planner.
5. LLM plan (feasibility, root cause, files, searches) → LLM patch (structured edits) → apply.
6. Secret scan + path/deny guards, run tests (host or docker), LLM repair loop on failure.
7. Produce PR body (respects PR template / CONTRIBUTING / DCO), push to fork, open draft PR.
8. All artifacts saved under `.ossfix/runs/<id>/`; state store prevents duplicate work.

## Safety defaults
- No publishing without explicit `--push` (and `--yes` for batch).
- Publishing requires passing tests unless `--allow-unverified`.
- Denied paths: `.git/`, CI workflows, env/credential files, lockfiles, binaries, huge files.
- Hard caps: files/year changed, diff size, attempts, PRs/day, repo size, issue count.
- LLM keys never forwarded to test processes; patches scanned for secrets.
- Docker sandbox available for running untrusted repo code.

## Stack
TypeScript (NodeNext ESM), commander, zod, yaml, dotenv, picocolors.
Fetch-based GitHub REST client with rate-limit + retry handling. Provider-agnostic LLM client
(OpenAI-compatible, Anthropic, Ollama). Vitest for tests. No Octokit — small, auditable surface.
