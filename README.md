# ossfix

An autonomous open-source maintenance bot. It finds issues that are realistic to fix, clones the repository, asks an LLM for a minimal patch, verifies the change with the project's own tests, and opens a pull request when you explicitly ask it to.

> **Use this responsibly.** Automated PRs spend maintainers' time. ossfix is conservative by design — it gates on issue quality, requires verification before publishing, opens draft PRs by default, and never pushes unless you pass `--push`. Read a PR before submitting it.

## What it does

- **Discovery** — searches GitHub for open, unassigned bugs with `good first issue` / `help wanted` labels in active, popular repositories, then ranks them with an explainable score.
- **Fix pipeline** — fetches the issue and discussion, clones the repository, plans the change, reads the relevant files, generates a structured patch, applies it with strict guards, runs the repository's tests, and repairs failures for a bounded number of attempts.
- **Deterministic recipes** — common lookup-style requests (dependency/version bumps, SPDX headers, formatter autofix) are handled without an LLM call, using reproducible edits with the same guards as model patches. `--no-recipes` forces the model path.
- **Manual issues** — fix any issue by reference: `ossfix fix owner/repo#123`.
- **Publishing** — forks the repository when needed, pushes a dedicated branch, and opens a draft PR with a factual description and a verification section. `--push` is required. PRs can be labelled by diff size and by the paths they change.
- **Issue claims** — optionally post a visible "I'm working on this" comment (and assign the issue), then release it automatically if no PR lands.
- **Beyond fixes** — triage issues and suggest replies, review existing PRs, batch several issues, release stale claims, and inspect local statistics.
- **Audit trail** — every attempt is recorded under `.ossfix/runs/<id>/` with prompts, plans, patches, diffs, test logs and the PR decision.

## Requirements

- Node.js **>= 20.10** (tested on Node 26)
- `git`
- A GitHub token (classic `repo` scope, or a fine-grained token with read access to public repositories, issues, contents, and pull requests)
- An LLM API key, or a local model served through an OpenAI-compatible endpoint such as Ollama
- Optional: `ripgrep` (faster code search), Docker (sandboxed tests), GitHub CLI (`gh` can provide a token and create forks)

## Install

From a checkout:

```bash
npm install
npm run build
node dist/index.js --help
```

To use the `ossfix` command globally:

```bash
npm link
ossfix --help
```

For development, run TypeScript directly with `npm run dev -- <command>`.

## Quick start

```bash
# 1. Create a documented config and .env.example
ossfix init

# 2. Add credentials to .env
#    GITHUB_TOKEN=...
#    OPENAI_API_KEY=...        (or ANTHROPIC_API_KEY / OPENROUTER_API_KEY)

# 3. Verify the environment, credentials and model connection
ossfix doctor

# 4. Look for suitable issues
ossfix discover

# 5. Try a fix without publishing anything
ossfix fix owner/repo#123

# 6. Review the diff in .ossfix/runs/<id>/diff.patch, then publish
ossfix fix owner/repo#123 --push
```

A dry run still clones the repository, calls the LLM, runs the tests, and commits locally. It stops before pushing and removes the workspace unless `--keep-workspace` is passed.

## Commands

| Command | Purpose |
| --- | --- |
| `ossfix init` | Create `ossfix.config.yaml`, `.env.example` and a `.ossfix/` ignore entry. |
| `ossfix doctor` | Check Node, git, ripgrep, Docker, config, GitHub auth/rate limits and the LLM. |
| `ossfix discover` | Find and rank candidate issues. |
| `ossfix fix <issue>` | Fix one issue. Dry run unless `--push`. |
| `ossfix batch [issues...]` | Fix several issues; discovers candidates when none are given. |
| `ossfix triage <issues...>` | Classify issues, propose labels and an optional comment. |
| `ossfix review <pr>` | Review an existing PR, optionally posting the review. |
| `ossfix prune [--apply]` | Report or release expired claims that never produced a PR. |
| `ossfix stats` | Show recorded attempts, PRs and recent runs. |

Global options: `--config <path>`, `--cwd <dir>`, `--verbose`, `--json`, `--no-color`.

### discover

```bash
ossfix discover --language typescript python --label "help wanted" \
  --min-stars 500 --limit 10 --sort updated
ossfix discover --query 'label:"good first issue" language:go archived:false'
```

Results are saved to `.ossfix/last-discovery.json`. `--json` prints a machine-readable array.

### fix

```bash
ossfix fix owner/repo#123                 # dry run, verifies locally
ossfix fix owner/repo#123 --push          # fork if needed, push, open a draft PR
ossfix fix owner/repo#123 --push --no-draft
ossfix fix owner/repo#123 --force         # override soft gates (not closed/archived issues)
ossfix fix owner/repo#123 --allow-unverified --push   # publish even if tests failed
ossfix fix owner/repo#123 --skip-tests --keep-workspace
ossfix fix owner/repo#123 --test-command "npm run test:unit" --max-attempts 4
ossfix fix owner/repo#123 --claim --claim-hours 12          # claim before working
ossfix fix owner/repo#123 --push --label-size --label-track  # label the PR
ossfix fix owner/repo#123 --no-recipes                       # always use the model
```

#### Deterministic recipes

Before calling the model, ossfix tries a small set of free, deterministic fixers for issues
that describe an exact lookup-style change. A recipe only runs when the issue text matches
its pattern and the edit can be verified in the workspace:

| Recipe | Handles | Example |
| --- | --- | --- |
| `dependency-bump` | pinned dependencies in npm, Python, Go and Cargo manifests | "bump lodash from 4.17.20 to 4.17.21" |
| `version-bump` | project version in `package.json`, `pyproject.toml`, `Cargo.toml`, `setup.py` | "release version 1.2.3 → 1.2.4" |
| `license-header` | adding SPDX headers to source files that lack one | "add SPDX license headers" |
| `lint-autofix` | running the repository's own formatter/linter fix script | "fix the lint/formatting errors" |

Recipes never call the network or the LLM, respect `fix.denyPaths` and `recipes.maxFiles`,
and have their changes verified and diff-checked like any model patch. A recipe is capped
at the smaller of `recipes.maxFiles` and `fix.maxFilesChanged`, so it cannot produce a PR
that the diff guard would reject. `dependency-bump`
reads the root manifest plus every `Cargo.toml`, `go.mod`, `pyproject.toml` and requirements
file in the repository map, so workspace monorepos work. `license-header` resolves the
identifier from `recipes.license`, then the header the issue quotes, then headers the
repository already uses, then package metadata or the `LICENSE` file — and when the issue
names the files to change, only those are touched while the ones it says to leave alone are
skipped. Configuration files (`*.yml`, `*.toml`, `*.json`, …) are only touched when the issue
names them. Configure recipes with `recipes.enabled`, `recipes.only` / `recipes.skip` and
`recipes.license`, or disable them for a single run with `--no-recipes`.

#### Issue claims

With `--claim` (or `claim.enabled: true`), ossfix posts a marked comment saying it is
preparing a fix and optionally assigns the issue to the authenticated user. The claim is
released automatically when the run fails, is skipped, or ends as a dry run — the bot
unassigns (if it assigned) and posts a short release note. A successful PR consumes the
claim. Run `ossfix prune` to see outstanding claims and `ossfix prune --apply` to release
expired ones that never produced a PR. If GitHub rejects the release note, the claim is kept
so a later `prune --apply` can retry instead of abandoning a public comment. Claims are off
by default because unsolicited "working on it" comments can be disruptive.

#### PR labels

`--label-size` adds `size: S|M|L|XL` based on the diff. `--label-track` adds labels from
`pr.labelTracks` whose path globs match changed files. Both can also be enabled in config.
Missing labels are created on best effort; labelling failures are warnings, never fatal.

### batch

```bash
ossfix batch --query 'label:"good first issue" language:typescript' --count 5
ossfix batch owner/repo#1 owner/repo#2 --push
```

The batch stops when `limits.maxPrsPerRun` or the daily PR budget is reached. A failure on one issue does not abort the rest. It accepts the same `--claim`, `--label-size`, `--label-track` and `--no-recipes` flags as `fix`.

### triage

```bash
ossfix triage owner/repo#123 --deep
ossfix triage owner/repo#123 --comment --apply-labels
```

`--deep` clones the repository for code-aware context. `--comment` and `--apply-labels` write to GitHub; without them triage is read-only.

### review

```bash
ossfix review owner/repo#456
ossfix review owner/repo#456 --post
```

Reviews the diff, reports findings by severity, and can post the summary as a PR comment.

### stats

```bash
ossfix stats --runs 10
```

## How a fix works

```
issue + discussion
      │
      ├─ preflight gates (open, unassigned, no linked PR, labels, size)
      │
      ├─ optional claim comment ──► released if no PR lands
      │
      ├─ shallow clone ──► repository map + test detection + commit style
      │
      ├─ deterministic recipes (free) ──► skip the model on an exact match
      │
      ├─ ripgrep context ──► planner (feasibility, root cause, files to read)
      │
      ├─ file bundle ──► patch (exact find/replace edits or new files)
      │
      ├─ guard rails: deny paths, secrets, conflicts, size caps
      │
      ├─ verification (install + test, host or Docker)
      │     └─ on failure: repair → re-verify (bounded attempts)
      │
      ├─ diff sanity + secret scan
      │
      └─ commit ──► dry run stop ──or──► fork → push → draft PR
```

The planner can decline work (`needs-info`, `out-of-scope`, `already-fixed`, `not-a-bug`). Declining is cheap and expected; a low-confidence fix is skipped unless you pass `--force`.

## Configuration

`ossfix init` writes a fully commented `ossfix.config.yaml` that mirrors the built-in defaults. The most important sections:

```yaml
llm:
  provider: openai          # openai | anthropic | openrouter | ollama | custom
  # model: gpt-4.1
  maxContextChars: 140000
  maxTokensPerRun: 600000

discovery:
  languages: [typescript, javascript, python]
  labels: ["good first issue", "help wanted"]
  minStars: 100
  pushedWithinDays: 90

fix:
  maxAttempts: 3
  maxFilesChanged: 8
  maxDiffLines: 600
  skipAssigned: true

test:
  installDeps: auto         # auto | always | never
  sandbox: host             # host | docker
  allowUnverifiedPublish: false

pr:
  draft: true
  labels: []
  labelSize: false
  labelTracks:
    - label: "track: backend"
      paths: ["src/server/**"]

recipes:
  enabled: true
  maxFiles: 40
  # only: [dependency-bump, version-bump]
  # skip: [lint-autofix]

claim:
  enabled: false
  hours: 24
  assign: false

limits:
  maxPrsPerDay: 5
  maxPrsPerRun: 3
  maxOpenPrs: 20
```

Credentials are read from the environment (`.env` is loaded automatically, without overwriting existing variables):

| Provider | Key variable | Default model |
| --- | --- | --- |
| `openai` | `OPENAI_API_KEY` | `gpt-4.1` |
| `anthropic` | `ANTHROPIC_API_KEY` | `claude-sonnet-4-5` |
| `openrouter` | `OPENROUTER_API_KEY` | `anthropic/claude-sonnet-4.5` |
| `ollama` | none | `qwen2.5-coder:14b` |
| `custom` | `LLM_API_KEY` | must be set |

`GITHUB_TOKEN` is the default token variable; `GH_TOKEN` and `gh auth token` are also accepted. Environment overrides such as `OSSFIX_LLM_MODEL`, `OSSFIX_LLM_PROVIDER`, `OSSFIX_LOG_LEVEL` and `OSSFIX_CONFIG` exist for automation.

### GitHub token permissions

For a fine-grained token:

- **Public repositories:** read access (metadata and contents)
- **Issues:** read (and write only if you use `triage --comment` / `--apply-labels`)
- **Pull requests:** read and write
- **Contents:** read and write (to push branches to your fork)

Classic tokens need the `repo` scope. A token without push access can still run dry runs, discovery, triage and review.

## Safety and guardrails

- **Publishing is opt-in.** `fix` and `batch` never push without `--push`.
- **Verification before publishing.** If tests fail or no test command is detected, publishing is refused unless `--allow-unverified` or `test.allowUnverifiedPublish` is set.
- **Draft PRs by default.** One issue, one branch, one PR. Rates are capped per run and per day, and open-PR count is checked.
- **No test tampering.** Prompts forbid deleting, skipping or weakening tests. The repair loop fixes implementation failures instead.
- **Path guards.** `.git/**`, `.ossfix/**`, CI workflows, actions, lockfiles, secrets, keys and `node_modules` are denied by default. Explicit `allowPaths` can override configured denies but never `.git` or `.ossfix`.
- **Secret scanning.** Anything that looks like a token, private key or assigned credential in the patch blocks publication.
- **Patch validation.** Edits must match exactly once (or opt into `replaceAll`), must stay inside the repository, cannot touch binaries or symlinks, and cannot contain conflict markers. Limits apply to files, new files, file size and diff length.
- **Sanitised environment.** Repository code runs without GitHub/LLM credentials in its environment. Docker sandboxing is available for untrusted test suites.
- **No security exploitation.** Issues labelled `security` are blocked by default; ossfix will not develop public exploit code.
- **Claims are bounded.** A claim is never left hanging: a failed or dry run releases it, and `ossfix prune --apply` cleans up expired claims that were interrupted.
- **Audit trail.** Prompts, plans, patches, diffs and logs are saved per attempt. Old runs are pruned to the newest 50.

## Repository layout

```
.ossfix/
  state.json            # attempts, PRs, daily usage
  last-discovery.json
  runs/<id>/            # meta.json, prompts, plan, patch, diff, test logs
  workspaces/<id>/      # temporary clones (removed unless kept)
```

The project is TypeScript ESM. Source modules:

```
src/
  cli.ts, index.ts, runtime.ts, config.ts, logger.ts
  github/               # REST client, issue context, gates, claims, PR labels
  llm/                  # provider clients, schemas, prompts
  discovery/            # search, filtering and ranking
  recipes/              # deterministic, model-free fixers
  workspace/            # git, repo map, search, patch engine, tests
  tasks/                # fix, batch, discover, triage, review, doctor, init, stats, prune
  state/                # atomic state store and run recorder
  util/                 # shell, fs, json, text, secrets, errors
```

## Troubleshooting

- **`Missing LLM credential`** — export the provider key or put it in `.env`; run `ossfix doctor`.
- **`429 ... no credits remaining`** — the key is valid but the account has no balance. Add credits, switch `llm.provider`, or point `OSSFIX_LLM_MODEL` at a free OpenRouter model such as `nvidia/nemotron-3-ultra-550b-a55b:free`. Free models are rate-limited and weaker at exact patches.
- **`Model returned an empty response`** — reasoning models can spend the whole token budget on hidden reasoning. Raise `llm.maxTokens` or choose a non-reasoning model.
- **`No GitHub token found`** — set `GITHUB_TOKEN`; `gh auth login` also works when `gh` is installed.
- **Rate limits** — ossfix waits out short windows and stops rather than burning the quota. `doctor` shows remaining requests. Reduce discovery queries or run later.
- **No test command detected** — set `test.command` in the config. Publishing stays blocked unless you explicitly allow unverified changes.
- **`git push` rejected** — the token probably lacks contents write access, or the branch already exists and is not an ossfix branch. Check the hint in the error and the run artifacts.
- **Fork not ready** — GitHub can take a minute; re-run the command.
- **Windows** — long paths can exceed the limit for deep dependency trees; enable long paths or use Docker.

## Development

```bash
npm run typecheck
npm test
npm run build
```

Tests cover the patch engine and guards, secret redaction/scanning, JSON repair, config loading, test detection, issue scoring, state locking, and the GitHub/LLM clients against stubbed HTTP servers. Real API calls require credentials and are not part of the test suite.

## Limitations

- LLM patches are not guaranteed to be correct. The verification loop reduces risk but cannot prove semantic correctness.
- Some test suites need databases, browsers or network access. Use Docker or set a narrower `test.command`.
- Discovery covers label-based, public issues only; it does not scan every open issue.
- The bot cannot negotiate scope with maintainers. If an issue is ambiguous, let triage report `needs-info` instead of forcing a fix.
- Do not point it at repositories whose contribution guidelines prohibit automated or LLM-assisted contributions.

## License

MIT
