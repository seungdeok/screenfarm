# SDK and Playwright example

`packages/sdk-js` is a `fetch`-only client: `createRun`, `getRun`, `waitUntilRunning`, `needsHuman`, `resume`, `createLink`, `releaseScreen`, `complete` and `cancel`, long-polling `/wait` for 25s at a time. A second, Node-only entry, `@screenfarm/sdk/adb`, has `adbTunnel(connect_url)`: a loopback port for `adb connect` that opens a WebSocket to an Android screen's `connect_url` per connection. `examples/playwright-byo` uses it with Playwright: it drives a screen over `connectUrl`, asks for a human, and with `SF_AUTO_HUMAN=1` plays the human over `/ws` itself. `sdk.e2e.test.ts` runs the example against the built server and a real Chromium.

## Sub-features

- `sdk-wait` `waitUntilRunning` follows a run from queued to running; a run that ends first throws `RunEndedError`.
- `sdk-needs-human` `needsHuman` resolves when the run is `running` again, throws `RunEndedError` when it ends, and `NeedsHumanTimeoutError` after `timeoutMs` without touching the run.
- `sdk-errors` API errors become `ScreenFarmError` with `code` and `status`, also for a body that isn't JSON.
- `example-auto-human` the example's human authenticates with the control token and types onto the screen, which switches it to them; the script then calls `resume`, reads the text back and completes the run.
- `example-cleanup` after the run completes, the screen's Chromium is gone.

## How to get to it (user POV)

- `npm run build`, then `CHROMIUM_PATH=/path/to/chrome-headless-shell npm run test:e2e`. The test starts the server itself, or uses `SCREENFARM_URL` and `SCREENFARM_API_KEY` when set.
- By hand: start the server and follow `examples/playwright-byo/README.md`.
- Unit tests with a fake `fetch` (`packages/sdk-js/test/sdk.test.ts`) run in `npm test`.
- `packages/sdk-js/test/adb.test.ts` runs `adbTunnel` against a local WebSocket server in `npm test`. By hand: `adb connect` the tunnel's `address` and look for `CNXN` arriving at whatever the WebSocket is piped to.

## Driving it with verify.sh

Preconditions:

- `verify.sh doctor` prints `chromium: <path>`.

- **The flow works.** Run `verify.sh check`. `OK test-e2e`, and `test-e2e.log` lists the 2 `the SDK and the Playwright example against a real server` tests as passed.
- **No leftovers.** After the run, `pgrep -fl chrome-headless-shell` shows no `screenfarm-` profiles.

## Gotchas

- The e2e runs the built `packages/server/dist` and `examples/playwright-byo/dist`, so it needs a build first; `verify.sh check` builds before `test-e2e`.
- The Chromium check only runs when the test started the server itself. Against `SCREENFARM_URL` it can't see the server's processes.
