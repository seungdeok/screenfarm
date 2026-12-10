# Playwright example: bring your own script

A Playwright script drives a ScreenFarm screen, gets stuck on a one-time code only a person has, asks for a human, and carries on once they are done. No LLM is involved.

## Run it

Start a ScreenFarm server, then, from the repo root:

```sh
npm run build
SCREENFARM_URL=http://localhost:8080 SCREENFARM_API_KEY=<your key> \
  npm start -w @screenfarm/example-playwright-byo
```

The script prints a `control:` link. Open it and type a code into the page: your first click or key makes the screen yours, and the agent waits. Then press Enter in the terminal, which stands in for giving the agent a new instruction. The script calls `resume`, reads the code back and completes the run.

To run it on a WebKit screen (the engine inside Safari) instead of Chromium, set `SF_DRIVER=webkit`. The server needs `MAX_WEBKIT_SCREENS` set to 1 or more. The example's `playwright-core` is the server's version, as `webkit.connect` requires ([WebKit screens](../../docs/self-hosting.md#webkit-screens)).

To run it unattended, as CI does, set `SF_AUTO_HUMAN=1`. The script then plays the human itself over Node's built-in `WebSocket`: it authenticates with the control link's token and types `123456`, and the script calls `resume`.

## Desktop and phone screens

`npm run devices -w @screenfarm/example-playwright-byo` starts one run with four screens: Chromium and WebKit, each as a desktop and as a phone (`Pixel 7` and `iPhone 15`). A target picks a phone with `device`, a name from Playwright's device list. The script prints each screen's `control` link, checks each page's width, and ends the run. Run from a terminal, it waits for Enter first, so you can open the links and look. The server needs `MAX_WEBKIT_SCREENS` set to 2 or more. A phone screen is emulation, not a real phone ([Limitations](../../docs/spec/SPEC.md#10-limitations)).

## What it does

1. `createRun` submits a run with one screen. The links work at once, even if the run is queued.
2. `waitUntilRunning` long-polls until the screen is live.
3. `chromium.connectOverCDP(run.connectUrl)` attaches Playwright to the screen's browser. On a WebKit screen it is `webkit.connect(run.connectUrl)`.
4. `needsHuman(run, { reason })` asks for a person and resolves once the run is `running` again, which is when `resume` is called.
5. `resume(run)` gives the screen back to the agent.
6. `complete` ends the run, which stops the screen's browser.

## A person can step in at any time

Whoever has the control link can click or type on the screen whenever they like, not only when the agent asks. That pauses the run until `resume`. ScreenFarm can't stop the agent itself, so an agent that takes many steps calls `waitUntilRunning(run)` before each one: it returns at once while the agent has the screen and waits while a person works.

There is no time limit on the person. `needsHuman` throws `RunEndedError` if the run ends while it waits, and `NeedsHumanTimeoutError` after `timeoutMs` if you pass one. A timeout leaves the run waiting for a human.

## One person per screen

One person at a time has a screen open. Anyone else who opens a link to it is told who has it and sees nothing of the screen, until that person's page has been closed for 10 seconds. A link is one session: opening the same link in a second tab moves it there. To hand the screen to several people in turn, give each one their own named link:

```ts
const control = await sf.createLink(run, {
  screenId: run.screens[0].id,
  name: "alice",
});
```

## Keep the links secret

Anyone with `connectUrl` controls the screen's browser. See [Limitations](../../docs/spec/SPEC.md#10-limitations). The control link and `SCREENFARM_API_KEY` are secrets too. Don't paste them into shared logs.

Use an `https://` `SCREENFARM_URL` unless the server is on localhost.
