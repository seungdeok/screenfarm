# Playwright example: bring your own script

A Playwright script drives a ScreenFarm screen, gets stuck on a one-time code only a person has, asks for a human, and carries on once they are done. No LLM is involved.

## Run it

Start a ScreenFarm server, then, from the repo root:

```sh
npm run build
SCREENFARM_URL=http://localhost:8080 SCREENFARM_API_KEY=<your key> \
  npm start -w @screenfarm/example-playwright-byo
```

The script prints a `control:` link. Open it, press **Take control**, type a code into the page, and press **Done**. The script reads the code back and completes the run.

To run it on a WebKit screen (the engine inside Safari) instead of Chromium, set `SF_DRIVER=webkit`. The server needs `MAX_WEBKIT_SCREENS` set to 1 or more. The example's `playwright-core` is the server's version, as `webkit.connect` requires ([WebKit screens](../../docs/self-hosting.md#webkit-screens)).

To run it unattended, as CI does, set `SF_AUTO_HUMAN=1`. The script then plays the human itself over Node's built-in `WebSocket`: it authenticates with the control link's token, takes the lease, types `123456` and releases the lease, which resumes the run.

## What it does

1. `createRun` submits a run with one screen. The links work at once, even if the run is queued.
2. `waitUntilRunning` long-polls until the screen is live.
3. `chromium.connectOverCDP(run.connectUrl)` attaches Playwright to the screen's browser. On a WebKit screen it is `webkit.connect(run.connectUrl)`.
4. `needsHuman(run, { reason })` asks for a person and resolves once the run is `running` again.
5. `complete` ends the run, which stops the screen's browser.

## The 10-minute lease

A human holds control for at most 10 minutes. When the lease expires, control goes back to the script and `needsHuman` resolves, even if the human wasn't done. If the script is still blocked, check the page and call `needsHuman` again.

`needsHuman` throws `RunEndedError` if the run ends while it waits, and `NeedsHumanTimeoutError` after `timeoutMs` if you pass one. A timeout leaves the run waiting for a human.

## One link per person

A link is one session. If the same link is opened in a second tab or by a second person, the newer page takes over and the older one says "This link was opened somewhere else". To let several people watch or help, give each one their own link:

```ts
const url = await sf.createLink(run, { scope: "run:view" });
const control = await sf.createLink(run, {
  scope: "screen:control",
  screenId: run.screens[0].id,
});
```

## Keep the links secret

Anyone with `connectUrl` controls the screen's browser. See [Limitations](../../docs/spec/SPEC.md#10-limitations). The control link and `SCREENFARM_API_KEY` are secrets too. Don't paste them into shared logs.

Use an `https://` `SCREENFARM_URL` unless the server is on localhost.
