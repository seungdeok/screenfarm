# Contributing

Thanks for helping. A Korean version is in [CONTRIBUTING.ko.md](CONTRIBUTING.ko.md). If the two differ, this file wins.

## Setup

Install and check commands are in [AGENTS.md](AGENTS.md#commands). `npm ci` also installs the pre-commit hook in [`lefthook.yml`](lefthook.yml). CI runs the same checks on every pull request.

## Branches, commits and pull requests

Follow the [working rules](AGENTS.md#working-rules). On top of those:

- Name the branch `<type>/<issue>-<short-title>`, for example `feat/12-run-queue`.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages and PR titles: `<type>(<area>): <summary>`. The types match the `type:*` labels, plus `fix`, `test` and `refactor`.
- Fill in the [pull request template](.github/pull_request_template.md) and link the issue with `Closes #N`.

Spec changes follow [`docs/adr/README.md`](docs/adr/README.md).

## Adding a driver

A driver starts and stops one kind of screen. The web driver in [`packages/drivers/web`](packages/drivers/web) is the reference. Adding one changes the spec's scope, so open an issue and write an ADR first.

1. **Implement `ScreenDriver`** from [`packages/core/src/types.ts`](packages/core/src/types.ts) in a new workspace, `packages/drivers/<name>`:
   - `start(screen, onExit)` resolves once the screen is ready for an agent, and rejects if it can't start. Clean up whatever you started before rejecting.
   - `stop(screenId)` stops the screen and removes its data. It may be called while `start` is still running, and must leave nothing behind.
   - `connectUrl(screenId)` returns the screen's local endpoint. `/cdp/:screenId` pipes the agent's connection to it unfiltered.
   - `stream(screenId, onFrame)` starts sending frames and returns a function that stops them. The server only streams screens someone is watching.
   - `input(screenId, event)` applies one `InputEvent`. The server has already checked the lease and clamped coordinates to the last frame.
2. **Wire up `onExit`.** Call it once if the screen dies on its own after `start` resolved. The run then fails and its resources are returned. Don't call it for a failed `start` (reject instead) or after `stop` (the screen is already `released`). The web driver unregisters a screen before killing it for exactly this reason.
3. **Register it and its pool.** Pass the driver in `drivers` in [`packages/server/src/index.ts`](packages/server/src/index.ts), under the name targets use as `driver`. Add a pool to the list in `startServer` ([`packages/server/src/http.ts`](packages/server/src/http.ts)) with its capacity vector and `drivers: ["<name>"]`, and a config variable for its size if it needs one (a spec change). Screens demand `{web_slot: 1}` unless told otherwise, and `POST /runs` doesn't take a demand yet, so give the new driver's targets their own demand where targets are parsed.
4. **Test it** against the real thing, like `packages/drivers/web/test/driver.e2e.test.ts`: start, stream, input, stop, a crash reported through `onExit`, and a stop during start.

## Reporting problems

- A bug: open a [bug report](https://github.com/seungdeok/screenfarm/issues/new?template=bug.yml).
- A security problem: don't open a public issue. See [SECURITY.md](SECURITY.md).

## Code of conduct

This project follows the [Code of Conduct](CODE_OF_CONDUCT.md).
