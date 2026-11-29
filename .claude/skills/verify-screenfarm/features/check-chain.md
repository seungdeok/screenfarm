# Check chain

A contributor clones the repo, installs with the `.nvmrc` Node, and every npm script that CI runs passes. Installs on an older Node are refused.

## Sub-features

- `chain-install` installs from the lockfile with Node 26.
- `chain-scripts` typecheck (including `test/`), lint, build, test and test:e2e pass.
- `chain-engine` npm refuses to install on Node below 26.

## How to get to it (user POV)

- `npm ci` then `npm run typecheck && npm run lint && npm run build && npm test && npm run test:e2e`.
- The same chain runs in CI (`.github/workflows/ci.yml`, job `check`).

## Driving it with verify.sh

Preconditions:

- `verify.sh doctor` exits 0.

- **Install and run.** Run `verify.sh launch` then `verify.sh check`. Summary shows `OK install`, `OK typecheck`, `OK lint`, `OK build`, `OK test`, `OK test-e2e`.
- **Engine check.** In the scratch copy run `PATH="$HOME/.nvm/versions/node/v20.19.3/bin:/usr/bin:/bin" npm ci --dry-run`. Exit code is non-zero and output contains `EBADENGINE`.
- **CI.** Run `gh pr checks <n> -R seungdeok/screenfarm --watch`. `check` is `pass`.

## Gotchas

- `npm ci` without `--ignore-scripts` runs `lefthook install`, which needs a git repo; the scratch copy has one.
- `test:e2e` runs the web driver against a real Chromium (see [Web driver](./driver-web.md)), so it needs `CHROMIUM_PATH`. CI runs only `npm test`.
