## What changed and why

<!-- One or two sentences. Link the issue this closes. -->

Closes #

## How I verified it

<!-- The commands you ran, and the output that matters. -->

```bash
npm run typecheck
npm test
```

## Checklist

- [ ] `npm run typecheck`, `npm test` and `npm run build` pass
- [ ] New behaviour has a test; changed behaviour updates the existing one
- [ ] No model calls, no new network dependency in the fix path
- [ ] Recipes still refuse to guess: an ambiguous match stops the run instead of editing
- [ ] Nothing is published without `--push` and passing tests
- [ ] Deny paths, diff caps and secret scanning still apply to the new code
- [ ] No secrets, tokens or credentials in code, tests, fixtures, logs or run artifacts
- [ ] README / PLAN updated if a command, flag or config key changed
- [ ] AI tools used: yes / no
