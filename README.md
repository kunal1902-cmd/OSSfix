# ossfix

An autonomous open-source maintenance bot that runs on scripts alone. It finds open issues that match a fixed set of deterministic recipes, clones the repository, applies a reproducible edit, verifies the change with the project's own tests, and opens a pull request when you explicitly ask it to. No model, no API keys beyond GitHub.

> **Use this responsibly.** Automated PRs spend maintainers' time. ossfix is conservative by design — it gates on issue quality, requires verification before publishing, opens draft PRs by default, and never pushes unless you pass `--push`. Read a PR before submitting it.

## What it does

- **Discovery** — searches GitHub for open, unassigned issues with `good first issue` / `help wanted` labels in active, popular repositories, then ranks them with an explainable score.
- **Deterministic fixes** — an issue is fixed only when its text matches one of four recipes (dependency bump, version bump, SPDX headers, linter autofix). Every change is a plain, reviewable edit produced by the same code path every time.
- **Manual issues** — fix any issue by reference: `ossfix fix owner/repo#123`.
- **Publishing** — forks the repository when needed, pushes a dedicated branch, and opens a draft PR with a factual description and a verification section. `--push` is required. PRs can be labelled by diff size and by the paths they change.
- **Issue claims** — optionally post a visible "I'm working on this" comment (and assign the issue), then release it automatically if no PR lands.
- **Beyond fixes** — triage issues with rule-based signals, review existing PRs with a fixed checklist, batch several issues, release stale claims, and inspect local statistics.
- **Audit trail** — every attempt is recorded under `.ossfix/runs/<id>/` with the issue snapshot, recipe plan, diff, test logs and the PR decision.

## Requirements

- Node.js **>= 20.10** (tested on Node 26)
- `git`
- A GitHub token (classic `repo` scope, or a fine-grained token with read access to public repositories, issues, contents, and pull requests)
- Optional: `ripgrep` (faster searches), Docker (sandboxed tests), GitHub CLI (`gh` can provide a token and create forks)

There is no LLM configuration and no provider key to set.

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

# 3. Verify the environment and credentials
ossfix doctor

# 4. Look for suitable issues
ossfix discover

# 5. Try a fix without publishing anything
ossfix fix owner/repo#123

# 6. Review the diff in .ossfix/runs/<id>/diff.patch, then publish
ossfix fix owner/repo#123 --push
```

A dry run still clones the repository, applies the recipe, runs the tests, and commits locally. It stops before pushing and removes the workspace unless `--keep-workspace` is passed. If no recipe matches the issue, nothing is changed or committed.

## Commands

| Command | Purpose |
| --- | --- |
| `ossfix init` | Create `ossfix.config.yaml`, `.env.example` and a `.ossfix/` ignore entry. |
| `ossfix doctor` | Check Node, git, ripgrep, Docker, config, GitHub auth and rate limits. |
| `ossfix discover` | Find and rank candidate issues. |
| `ossfix fix <issue>` | Fix one issue with a recipe. Dry run unless `--push`. |
| `ossfix batch [issues...]` | Fix several issues; discovers candidates when none are given. |
| `ossfix triage <issues...>` | Classify issues, propose labels and an optional comment. |
| `ossfix review <pr>` | Review an existing PR, optionally posting the review. |
| `ossfix prune [--apply] [--repo <repo>]` | Report or release expired claims that never produced a PR. |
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
ossfix fix owner/repo#123 --test-command "npm run test:unit"
ossfix fix owner/repo#123 --claim --claim-hours 12          # claim before working
ossfix fix owner/repo#123 --push --label-size --label-track  # label the PR
```

#### Deterministic recipes

ossfix is a recipe runner. It reads the issue title and body, then tries the recipes in a fixed
order. A recipe only runs when the issue text matches its pattern and the exact edit can be
located in the workspace; otherwise the run stops with `skipped` and no branch is created.

| Recipe | Handles | Example |
| --- | --- | --- |
| `dependency-bump` | pinned dependencies in npm, Python, Go and Cargo manifests | "bump lodash from 4.17.20 to 4.17.21" |
| `version-bump` | project version in `package.json`, `pyproject.toml`, `Cargo.toml`, `setup.py` | "release version 1.2.3 → 1.2.4" |
| `license-header` | adding SPDX headers to source files that lack one | "add SPDX license headers" |
| `lint-autofix` | running the repository's own formatter/linter fix script | "fix the lint/formatting errors" |

Recipes never call the network, respect `fix.denyPaths` and `recipes.maxFiles`, and have their
changes verified and diff-checked like any other change. A recipe is capped at the smaller of
`recipes.maxFiles` and `fix.maxFilesChanged`, so it cannot produce a PR that the diff guard
would reject. `dependency-bump` reads the root manifest plus every `Cargo.toml`, `go.mod`,
`pyproject.toml` and requirements file in the repository map, so workspace monorepos work.
`license-header` resolves the identifier from `recipes.license`, then the header the issue
quotes, then headers the repository already uses, then package metadata or the `LICENSE` file —
and when the issue names the files to change, only those are touched while the ones it says to
leave alone are skipped. Configuration files (`*.yml`, `*.toml`, `*.json`, …) are only touched
when the issue names them. Configure recipes with `recipes.enabled`, `recipes.only` /
`recipes.skip` and `recipes.license`.

#### Issue claims

With `--claim` (or `claim.enabled: true`), ossfix posts a marked comment saying it is
preparing a fix and optionally assigns the issue to the authenticated user. The claim is
released automatically when the run fails, is skipped, or ends as a dry run — the bot
unassigns (if it assigned) and posts a short release note. A successful PR consumes the
claim. Run `ossfix prune` to see outstanding claims and `ossfix prune --apply` to release
expired ones that never produced a PR. If GitHub rejects the release note, the claim is kept
so a later `prune --apply` can retry instead of abandoning a public comment. Claims are off
by default because unsolicited "working on it" comments can be disruptive.

#### Reconciling claims from GitHub

Local state lives on one machine, so an interrupted run or a second checkout can leave an
assignment behind that `prune` never sees. `--repo` reconciles against GitHub itself:

```bash
# Report every open issue assigned to you, and whether a PR is linked
ossfix prune --repo owner/name

# Release the expired ones
ossfix prune --repo owner/name --apply
```

The scan lists open issues assigned to the authenticated account, reads the issue timeline for the
assignment date, and looks for a linked pull request. An issue older than the claim window
(`--hours`, defaulting to `claim.hours`) with no linked PR is released: the assignment is removed
and a release note is posted.

Three guards keep this safe. Only issues that carry an ossfix claim comment from your account are
released, so an assignment a maintainer made by hand is reported but never taken away. Links are
read from the issue timeline's cross-references, not from a `#123` text match, so an unrelated pull
request that merely mentions the number cannot keep a claim alive. And a failed release leaves the
assignment in place and reports the error instead of dropping the record.


#### PR labels

`--label-size` adds `size: S|M|L|XL` based on the diff. `--label-track` adds labels from
`pr.labelTracks` whose path globs match changed files. Both can also be enabled in config.
Missing labels are created on best effort; labelling failures are warnings, never fatal.

### batch

```bash
ossfix batch --query 'label:"good first issue" language:typescript' --count 5
ossfix batch owner/repo#1 owner/repo#2 --push
```

The batch stops when `limits.maxPrsPerRun` or the daily PR budget is reached. A failure on one
issue does not abort the rest. It accepts the same `--claim`, `--label-size` and `--label-track`
flags as `fix`.

### triage

```bash
ossfix triage owner/repo#123
ossfix triage owner/repo#123 --comment --apply-labels
```

Triage reads the issue text and labels, reports a category, difficulty, missing information
and candidate labels, and explains every signal it used. `--comment` and `--apply-labels`
write to GitHub; without them triage is read-only.

### review

```bash
ossfix review owner/repo#456
ossfix review owner/repo#456 --post
```

Reviews the diff with a fixed checklist (secrets, conflict markers, focused/skipped tests,
debug output, TODOs, linked issue, description, size, test coverage), reports findings by
severity, and can post the summary as a PR comment.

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
      ├─ shallow clone ──► repository index + test detection + commit style
      │
      ├─ recipe search ──► no match ──► stop (skipped, claim released)
      │
      ├─ apply the recipe's exact edits inside the workspace
      │
      ├─ guard rails: deny paths, secret scan, file and diff caps
      │
      ├─ verification (install deps + run tests, host or Docker)
      │
      ├─ diff sanity
      │
      └─ commit ──► dry run stop ──or──► fork → push → draft PR
```

If verification fails, the run stops as `failed`; there is no repair loop because there is no
generated code to repair. Fix the recipe or the environment and run again (repeats on the same
issue need `--force` after the attempt limit).

## Configuration

`ossfix init` writes a fully commented `ossfix.config.yaml` that mirrors the built-in defaults. The most important sections:

```yaml
discovery:
  languages: [typescript, javascript, python]
  labels: ["good first issue", "help wanted"]
  minStars: 100
  pushedWithinDays: 90

fix:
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

`GITHUB_TOKEN` is the default token variable; `GH_TOKEN` and `gh auth token` are also accepted. Environment overrides such as `OSSFIX_LOG_LEVEL`, `OSSFIX_WORKSPACE_ROOT` and `OSSFIX_CONFIG` exist for automation.

### GitHub token permissions

For a fine-grained token:

- **Public repositories:** read access (metadata and contents)
- **Issues:** read (and write only if you use `triage --comment` / `--apply-labels` or `--claim`)
- **Pull requests:** read and write
- **Contents:** read and write (to push branches to your fork)

Classic tokens need the `repo` scope. A token without push access can still run dry runs, discovery, triage and review.

## Safety and guardrails

- **Publishing is opt-in.** `fix` and `batch` never push without `--push`.
- **Verification before publishing.** If tests fail or no test command is detected, publishing is refused unless `--allow-unverified` or `test.allowUnverifiedPublish` is set.
- **Draft PRs by default.** One issue, one branch, one PR. Rates are capped per run and per day, and open-PR count is checked.
- **No generated code.** Every change comes from a fixed recipe that reads exact values from the issue and the repository. There is nothing to hallucinate and no prompt to inject.
- **Path guards.** `.git/**`, `.ossfix/**`, CI workflows, actions, lockfiles, secrets, keys and `node_modules` are denied by default; recipes skip denied paths.
- **Secret scanning.** Anything that looks like a token, private key or assigned credential in the diff blocks publication.
- **Exact edits.** A recipe refuses to guess: when the expected value is not found exactly once, it stops instead of editing something close.
- **Sanitised environment.** Repository code runs without GitHub credentials in its environment. Docker sandboxing is available for untrusted test suites: `test.sandbox: docker` installs dependencies and runs the tests in a language image, which needs the Docker daemon running (not just the CLI). With the default `host` sandbox, a missing local test runner is reported as a failed verification, and publishing is refused.
- **No security exploitation.** Issues labelled `security` are blocked by default; ossfix will not develop public exploit code.
- **Claims are bounded.** A claim is never left hanging: a failed or dry run releases it, and `ossfix prune --apply` cleans up expired claims that were interrupted.
- **Audit trail.** The issue snapshot, recipe plan, diff and logs are saved per attempt. Old runs are pruned to the newest 50.

## Repository layout

```
.ossfix/
  state.json            # attempts, PRs, daily usage
  last-discovery.json
  runs/<id>/            # meta.json, recipe plan, issue snapshot, diff, test logs
  workspaces/<id>/      # temporary clones (removed unless kept)
```

The project is TypeScript ESM. Source modules:

```
src/
  cli.ts, index.ts, runtime.ts, config.ts, logger.ts
  github/               # REST client, issue context, gates, claims, PR labels
  discovery/            # search, filtering and ranking
  recipes/              # deterministic, model-free fixers
  workspace/            # git, repo index, test detection and runner
  tasks/                # fix, batch, discover, triage, review, doctor, init, stats, prune
  state/                # atomic state store and run recorder
  util/                 # shell, fs, text, secrets, errors
```

## Troubleshooting

- **`no deterministic recipe matched this issue`** — the issue needs a change no recipe can make. That is expected: ossfix does not improvise. Pick an issue from the recipe classes or hang a maintainer-written fix on `ossfix review`.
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

Tests cover the recipe engine and its guards, secret redaction/scanning, config loading, test detection, issue scoring, triage and review rules, state locking, and the GitHub client against stubbed HTTP servers. Real API calls require credentials and are not part of the test suite.

## Limitations

- **Recipes only.** ossfix fixes the four change classes above. It will not debug an arbitrary failure or design a feature; unmatched issues are skipped by design.
- **No semantic proof.** A passing test suite reduces risk but cannot prove the change is complete.
- Some test suites need databases, browsers or network access. Use Docker or set a narrower `test.command`.
- Discovery covers label-based, public issues only; it does not scan every open issue.
- The bot cannot negotiate scope with maintainers. If an issue is ambiguous, let triage report `needs-info` instead of forcing a fix.
- Do not point it at repositories whose contribution guidelines prohibit automated contributions.

## Maintaining this repository

CI runs `npm run typecheck`, `npm test` and `npm run build` on Node 20 and 22, on Linux and
Windows. `ci-gate` is the only required status check, so a new job can be added without touching
branch protection. A red gate means the pull request is not reviewed until it is fixed.

Dependabot handles dependency updates. Minor and patch bumps are grouped into one pull request per
dependency type; majors arrive one per pull request, because a major bump is the one that needs a
human reading the changelog. Nothing merges itself — `ci-gate` plus a review is the gate. Both
ecosystems wait three days after a release before proposing it, and npm majors wait fourteen.

Dependabot **security** updates are enabled in repository settings, not in `dependabot.yml`
(Settings → Code security). Security updates deliberately ignore the cooldown and the grouping
above, so a fix for a vulnerable version is never delayed by this policy.

The rules a change to the bot must keep:

1. A recipe edits only the exact value it matched. Ambiguous input stops the run.
2. Nothing is published without `--push` and passing tests, unless `--allow-unverified` says so.
3. No model calls and no new network calls in the fix path.
4. Deny paths, file caps, diff caps and the secret scan apply to every new code path.
5. The GitHub token never reaches repository code, a child process environment or a run artifact.
6. A new runtime dependency needs a short record in [`docs/decisions/`](docs/decisions/), stating
   what it replaces and what it costs.

Design decisions live in `docs/decisions/` as short records: problem, options, decision, cost.
Start with [0001: run on deterministic recipes only](docs/decisions/0001-deterministic-recipes-only.md),
which explains why the model path was removed.

Report security issues through [SECURITY.md](SECURITY.md), not in a public issue.

## License

MIT
