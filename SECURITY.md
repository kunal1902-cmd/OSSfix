# Security policy

## Reporting a vulnerability

Report privately through GitHub's [security advisories](../../security/advisories/new). Do not open
a public issue for a vulnerability.

Please include the ossfix version (`ossfix --version`), the command you ran, and — if you can — the
`.ossfix/runs/<id>/` directory with tokens and private repository names removed.

## What is in scope

ossfix holds a GitHub token and runs untrusted repository code. The following are treated as
security bugs:

- A way to get a token, or any credential from the environment, into a run artifact, a log line, a
  commit, a pull request body or a child process environment.
- A way to bypass the deny-path list, the file caps or the diff caps and reach a denied file
  (CI workflows, `.env` files, keys, lockfiles).
- Secret material surviving the diff scan and reaching a push.
- A push or pull request that happens without `--push`, or without passing verification when
  `test.allowUnverifiedPublish` is false.
- A recipe that edits something other than the exact value it matched, or edits more files than its
  cap.
- Path traversal out of `.ossfix/workspaces/` or `.ossfix/runs/`.
- A shell injection in the commands ossfix builds for git, package managers or the test runner.

## What is not in scope

- A pull request that is correct but unwelcome. That is a social problem; see the contribution rules
  in the README.
- Issues ossfix declines to fix. Refusing is the intended behaviour, not a bypass.
- Findings that require an already-compromised machine, an already-leaked token, or write access to
  the local `.ossfix/` directory.
- Rate-limit exhaustion.

## Design commitments

These are the assumptions the threat model rests on. A change that breaks one is a regression:

- Repository code never sees the GitHub token. Test processes run with a sanitised environment.
- Publishing is opt-in (`--push`) and gated on verification.
- Every change comes from a fixed recipe; there is no generated code and no model in the path.
- Nothing is published from an ambiguous match — the run stops instead.
- Docker sandboxing exists for repositories whose test suites you do not trust.
