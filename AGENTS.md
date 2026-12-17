# screenfarm

## Where things are

- Spec: `docs/spec/SPEC.md`. It changes only through an ADR.
- Decisions: `docs/adr/`
- Packages: `packages/core` (pure logic), `packages/server`, `packages/viewer`, `packages/sdk-js`, `packages/drivers/*`
- Examples: `examples/`. Tests: `test/` and per package.

## Commands

Node 26 (see `.nvmrc`), and `ffmpeg` with libx264 on `PATH` for the recording tests (`brew install ffmpeg`, `apt-get install ffmpeg`).

```sh
npm ci                # install
npm run typecheck     # tsc
npm run lint          # biome check
npm test              # vitest
npm run build         # tsc -b
npm run test:e2e      # e2e tests
```

A Claude Code `Stop` hook runs typecheck, lint and test before a turn ends. For an independent review of a change, use the `reviewer` subagent (`.claude/agents/reviewer.md`).

## Working rules

- Everything committed or posted to GitHub (code, docs, issues, PRs, commits) is in English. The only exception is `*.ko.md`.
- One issue, one branch, one PR. Parallel work happens in separate git worktrees.
- Spec changes go through an ADR first.
- Read the relevant `docs/spec/SPEC.md` section before changing behavior. If code and spec disagree, the same PR fixes one of them (the spec through an ADR).
- Tests come first for behavior changes.
- Show a change works by running it (`.claude/skills/verify-screenfarm/bin/verify.sh all`, and the e2e tests for a driver), not by reading the code.
- core stays pure. Don't add `@types/node` to it.
- Don't leave workarounds, dead code or deprecated paths behind. The next change copies whatever it finds.
- Don't write a comment that defends a shortcut, explains why the real fix wasn't made, or warns the next person. Make the fix, or add a check that fails.
- If the same mistake keeps happening, add a lint rule or a test instead of another line in this file.
