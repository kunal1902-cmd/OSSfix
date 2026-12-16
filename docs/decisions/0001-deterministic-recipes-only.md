# 0001: Run on deterministic recipes only

- **Status:** Accepted
- **Date:** 2026-12-14
- **Supersedes:** the model-assisted fix path (LLM client, prompts, patch engine, repair loop)

## Problem

ossfix originally asked a language model to produce a patch, then tried to verify it with the
repository's tests and repair it when verification failed. That design carried a cost that grew
with every repository it touched:

- A generated patch can be plausible and wrong. Tests are a weak gate: many repositories have
  partial suites, and a change that passes them can still be incorrect.
- Publishing needed provider credentials alongside the GitHub token, which widened what a run
  had access to and what had to be kept out of the test process environment.
- A model call is not reproducible. The same issue could produce a different diff on a second run,
  so the audit trail in `.ossfix/runs/<id>/` described one attempt rather than a rule.
- Prompt injection is a live risk when the input is attacker-controlled issue text and the output
  is a push to a branch.
- Failure handling was the hardest part: retry budgets, repair rounds, confidence thresholds and
  attempt limits were all mechanisms for managing uncertainty that the design itself created.

## Options considered

1. **Keep the model path and tighten the gates.** More verification, lower confidence thresholds,
   more repair rounds. Accepts the nondeterminism and the credential surface, and makes the
   complexity permanent.
2. **Deterministic recipes only.** A fixed set of change classes, each with a pattern that must
   match the issue and an edit that must be located exactly in the workspace. No match means the
   run stops as `skipped` and nothing is written.
3. **Recipes plus an optional opt-in model layer.** Keeps both code paths and two sets of safety
   rules to maintain.

## Decision

Option 2. A run either matches one of the four recipes — dependency bump, version bump, SPDX
headers, linter autofix — or it stops without creating a branch.

Consequences in the code: `src/llm/` was deleted (client, prompts, schemas, ~990 lines), the
model-era patch and source-search engines went with it, and `llm.*`, `fix.maxAttempts`,
`fix.minConfidence`, `fix.maxNewFiles`, `fix.allowPaths` and `workspace.maxSizeMb` were removed
from the config and template. `fix` no longer has a repair loop, and `triage` and `review` were
rewritten as rule-based signals and a fixed checklist.

## Cost

- **Coverage.** Most open issues are now out of scope by construction. A bug that needs a real
  diagnosis will never be fixed by ossfix, and that is the common case.
- **Recipe maintenance.** Each new change class is code plus tests, not a prompt edit.
- **Less impressive demos.** The bot declines more work than it accepts.

These are accepted: a skipped issue costs a maintainer nothing, while a wrong or unreviewable pull
request costs them time and trust.

## Consequences

- Every diff in `.ossfix/runs/<id>/` can be reproduced by re-running the same command against the
  same commit, which is what makes the audit trail meaningful.
- Publishing needs only a GitHub token, and repository code runs without credentials in its
  environment.
- Ambiguous input is a terminal state rather than something to resolve probabilistically: when a
  value is not found exactly once, the recipe stops instead of editing something close.
- `triage` reports `needs-info` and `review` reports fixed-checklist findings instead of generating
  prose about a change.
- The guard rails (deny paths, secret scan, file and diff caps) now protect a small, known set of
  edits, so they can be checked exhaustively rather than heuristically.

Revisit only if recipes prove too narrow in practice **and** a future design can keep
reproducibility, credential isolation and prompt-injection resistance at the same level. A drop in
`skipped` rate is not on its own a reason to bring a model back.
