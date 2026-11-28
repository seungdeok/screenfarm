---
name: verify-screenfarm
description: Prove screenfarm behavior by actually running it, not by reading code. Today the surface is the contributor toolchain (npm scripts, core purity guards, ADR rules, the Claude Code Stop hook); later phases add the server, viewer and Docker image. Use before opening a PR, after touching config/tests/hooks, and whenever a check "should" pass but you haven't seen it pass.
---

# verify-screenfarm

Everything runs in a throwaway copy of the working tree (uncommitted changes included), so the user's checkout, `node_modules` and git state are never touched. Evidence stays in `.omc/verify/<run-id>/` (git-ignored) after cleanup.

Helper: `.claude/skills/verify-screenfarm/bin/verify.sh`. Git and npm need the sandbox off.

## Launch

There is no long-running app yet. "Launch" means: copy the tree to `$TMPDIR/screenfarm-verify-<run-id>`, `git init` it (Biome reads `.gitignore` through git), and `npm ci --ignore-scripts` with the Node from `.nvmrc`.

```sh
.claude/skills/verify-screenfarm/bin/verify.sh all      # launch + check + guards + hook + cleanup, one run
```

Ready means `install` is `OK` in the summary. For step-by-step work: `verify.sh launch`, then `check`, `guards`, `hook`, `cleanup` (they reuse the last run; set `VERIFY_RUN_ID` to pick another).

## Doctor

```sh
.claude/skills/verify-screenfarm/bin/verify.sh doctor
```

Read-only. Prints which Node `scripts/with-repo-node.sh` resolves (version, CPU, path) and whether `node_modules` has the TypeScript and Biome native packages for that CPU. Run it first when anything fails strangely. On this machine nvm's Node 26 is x64 and fnm's is arm64; if `node_modules` was installed with the other one, TypeScript dies with "Unable to resolve @typescript/typescript-darwin-…". Fix: `npm ci` under the Node doctor reports.

## Drive

`verify.sh` steps, each recorded with its command, output and exit code:

- `check`: `npm run typecheck`, `lint`, `build`, `test`, `test:e2e` must pass.
- `guards`: break one guard at a time, the matching check must fail, then the copy is reset with `git checkout`/`git clean`:
  - core tsconfig gets Node types (`tsconfig.base.json` `types: ["node"]`) → `test/purity.test.ts` fails
  - Biome `overrides` removed → `test/purity.test.ts` fails
  - a type error in `test/` → `npm run typecheck` fails
  - ADR 0003 renamed to a duplicate 0004 → `test/adr.test.ts` fails
- `hook`: runs the Stop hook command from `.claude/settings.json` with `PATH=/usr/bin:/bin` (as a fresh shell would): passes on a clean tree, exits 2 after adding a badly formatted file.

Feature recipes live in [features/](features/README.md).

## Evidence

`.omc/verify/<run-id>/SUMMARY.txt` lists every step as `OK`/`FAIL` with the expected and actual result; each step has `<step>.log`. A guard counts only if its log shows the failure for the right reason (a `×` on the named test, a `TS2322`, a Biome diagnostic), not a crash. Quote the summary lines and the relevant log line in the PR or report.

Proof standards: run the real npm scripts and the real hook command, never a hand-written equivalent; for "this check protects X" claims, show it failing when X is broken and passing when restored.

## Cleanup

`verify.sh cleanup` (or the end of `all`) deletes only `$TMPDIR/screenfarm-verify-<run-id>`, the directory this run created. Evidence in `.omc/verify/` is kept. Nothing outside those two paths is created.

## Extending

When a phase adds a runnable surface (server API, viewer, Docker image), add a `verify.sh` step and a feature file for it in the same PR: launch the real thing, drive it the way a user would (curl/Playwright against `PUBLIC_URL`), and capture responses, screenshots and logs into the run's evidence directory.
