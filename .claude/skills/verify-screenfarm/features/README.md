# screenfarm verification map

The maintained list of what to verify and how. Read this, then the matching feature file.

## Baseline preconditions

- Run from the repo root with the sandbox off (git, npm).
- `verify.sh doctor` exits 0: the `.nvmrc` Node resolves and `node_modules` matches its CPU.
- Every run works in its own `$TMPDIR/screenfarm-verify-<run-id>` copy. Never drive the user's checkout.

## Driving conventions

- Use `verify.sh` steps; they record command, output and exit code.
- Commands are literal. Run npm scripts, not the tools they wrap, unless a recipe says otherwise.
- After a mutation, reset the scratch copy (`git checkout -q -- . && git clean -fdq -e node_modules` inside it).

## Proof and skip reporting

- Proof is `SUMMARY.txt` plus the step log that shows the reason.
- A guard is proven only by seeing it fail when broken and pass when restored.
- If a step can't run (missing tool, sandbox), report the command and why. Don't report it as verified through another path.

## Feature entry contract

Each feature file has an H1, one paragraph, then `Sub-features`, `How to get to it (user POV)`, `Driving it with verify.sh`, `Gotchas`.

## Features

- [Check chain](./check-chain.md): install, typecheck, lint, build, unit and e2e tests on a clean copy.
- [Core purity guards](./core-purity.md): Biome and TypeScript stop Node APIs in `packages/core`.
- [ADR rules](./adr-rules.md): ADR numbering, first lines, no translations, spec links.
- [Stop hook](./stop-hook.md): Claude Code blocks a turn when checks fail, on the right Node.
- [Web driver](./driver-web.md): one real Chromium per screen, screencast, input, stop and crash handling.
- [Viewer pages](./viewer.md): board, view and control pages in real Chromium, from a queued link to typing into the screen.
- [SDK and example](./sdk.md): the JS client and the Playwright example, from createRun through a human's input to complete, on a real server.
- [Docker image and compose](./docker.md): the image, the standalone compose file, and the CI smoke test against the container.
