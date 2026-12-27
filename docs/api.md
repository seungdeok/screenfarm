# API

A Korean version is in [api.ko.md](api.ko.md).

How to call the server's HTTP and WebSocket API. The contract (every route, field, error code and close code) is [SPEC §8](spec/SPEC.md#8-httpws-api); this page doesn't repeat it, and links there instead. The JS SDK in [`packages/sdk-js`](../packages/sdk-js) wraps the REST part. See [concepts](concepts.md) for runs, tokens and leases.

## Basics

- JSON in, JSON out. Bodies are limited to 64 KB.
- Every link the server returns starts with `PUBLIC_URL`, or, if it is unset, with the address you called.
- Authentication is `Authorization: Bearer <token>`. `POST /runs` takes the API key. Every other call takes a token for the run: the `token` that `POST /runs` returns (`run:admin`), or the token from one of the run's links.
- Errors are `{"error": {"code": "...", "message": "..."}}`. Branch on `code`, never on the message. The codes and their statuses are in [Error codes](spec/SPEC.md#error-codes).

## Create a run and wait for it

```sh
curl -s -X POST http://localhost:8080/runs \
  -H "Authorization: Bearer $SCREENFARM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"targets": [{"driver": "web", "start_url": "https://example.com"}]}'
```

The `202` answer comes at once, even while the run waits in the queue. It is a RunView plus the run's `token` and links:

```json
{
  "id": "…",
  "state": "booting",
  "queue_position": null,
  "reason": null,
  "version": 1,
  "screens": [
    { "id": "…", "state": "booting", "lease": { "holder": "agent" },
      "control_url": "…", "connect_url": "…" }
  ],
  "token": "sf1.…",
  "control_url": "http://localhost:8080/c/…#token=…",
  "connect_url": "ws://localhost:8080/cdp/…?token=…"
}
```

To wait for `running`, long-poll `/wait` with the `version` you have, and loop until the state is the one you want:

```sh
curl -s "http://localhost:8080/runs/$ID/wait?version=1" -H "Authorization: Bearer $TOKEN"
```

Each call returns as soon as the version changes, or after 30 seconds with the same RunView. A call made with the `run:admin` token also counts as activity, so a run you are waiting on isn't cancelled for being idle.

Then attach Playwright with `chromium.connectOverCDP(connect_url)`. For a WebKit screen (`"driver": "webkit"`), use `webkit.connect(connect_url)` with the server's Playwright major.minor version ([§8](spec/SPEC.md#8-httpws-api)). End the run with `POST /runs/:id/complete` or `DELETE /runs/:id`. A person with `control_url` can end it too (`POST /runs/:id/end`), and the run becomes `ended_by_human`.

### A WebKit screen through Playwright MCP

[`@playwright/mcp`](https://github.com/microsoft/playwright-mcp) takes a remote browser only from a config file, not from the environment. For a WebKit screen, give it `browserName` and the screen's `connect_url` as `remoteEndpoint`:

```json
{ "browser": { "browserName": "webkit", "remoteEndpoint": "ws://localhost:8080/pw/…?token=…" } }
```

```sh
npx @playwright/mcp@<version> --config screenfarm.json
```

Leave `isolated` out. With it, the agent works in a new context of its own, which the live view and the recording don't show, so a person can't see or take over what it does. Pick a version whose `playwright-core` has the server's major.minor (`npm view @playwright/mcp@<version> dependencies.playwright-core`). The file holds the run's token, so keep it readable by you only.

## An Android screen

With the SDK, ask for an `android` screen and give its `connectUrl` to `adbTunnel` from `@screenfarm/sdk/adb`. It listens on a local port; `adb connect` that address.

```ts
import { ScreenFarm } from "@screenfarm/sdk";
import { adbTunnel } from "@screenfarm/sdk/adb";

const sf = new ScreenFarm({ baseUrl: "http://localhost:8080", apiKey });
const run = await sf.createRun({ targets: [{ driver: "android" }] });
await sf.waitUntilRunning(run);
const tunnel = await adbTunnel(run.connectUrl);
// adb connect <tunnel.address>, then adb shell, adb install, Appium or Maestro as usual.
await tunnel.close();
await sf.complete(run);
```

An `ios` screen works the same way, except that its `connectUrl` is the base URL of a WebDriver server.

### Install your app

iOS and Android screens start without your app. `installApp` from `@screenfarm/sdk/app` uploads it to the screen and resolves once it is installed ([§8](spec/SPEC.md#8-httpws-api)). Give it a Simulator `.app` folder (built with `-sdk iphonesimulator`; it is zipped with `ditto`, so macOS only), a `.zip` of one, or a single `.apk`.

```ts
import { installApp } from "@screenfarm/sdk/app";

await installApp(sf, run, run.screens[0].id, "build/MyApp.apk");
```

Then start it yourself: on Android, `adb shell am start -W -n <package>/<launcher activity>` (`monkey` can leave it in the background); on iOS, WebDriverAgent's `activateApp` with its bundle id, or a new session with `bundleId`. An app that installs but doesn't start was most likely built for a device, or for x86_64 only on an Apple Silicon Mac. The app goes with the screen when the run ends, so install it again in each run.

## Ask for a person

1. `POST /runs/:id/needs-human` with `{"reason": "..."}`. The run becomes `needs_human`.
2. Give a person `control_url`. Their first click or key on the screen makes it theirs. The page shows that a person is working.
3. When they are done, `POST /runs/:id/resume` gives every screen back to the agent and moves the run back to `running`. A chat bot calls it when it gets a new instruction. Wait for it with `/wait`.

A person can also click or type while the run is `running`, without being asked. That moves the run to `needs_human` until `resume`. ScreenFarm can't stop your agent, so check that the run is `running` before each step. The SDK's `needsHuman` does steps 1 and 3 (waiting), `resume` gives the screen back, and `waitUntilRunning` waits while a person works.

## One person per screen

One person at a time has a screen open. A second link to the same screen is refused with `screen_in_use` and close `4423`, and its page says who has the screen, until the first page has been closed for 10 seconds. A link is also one session: opening the same link again moves it to the newer tab, and the older one closes with `4409`.

To hand a screen to several people in turn, issue a named link per person with the run's admin token. `label` on `POST /runs` names the links it returns.

```sh
curl -s -X POST "http://localhost:8080/runs/$ID/links" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"screen_id": "'"$SCREEN_ID"'", "name": "alice"}'
```

The `201` answer is `{"url": "http://localhost:8080/c/…#token=…", "screen_id": "…"}`. The SDK's `createLink` does the same.

A link keeps its screen while its page is open. To hand the screen to someone else while the page is still open, free it with the admin token: `POST /runs/$ID/screens/$SCREEN_ID/release` (the SDK's `releaseScreen`). The page that had it closes and says so. The rules are in [SPEC §8](spec/SPEC.md#8-httpws-api).

## See what happened

The server records every screen while it is live and keeps a log of each run, until the run is removed, an hour after it ends by default (`RUN_RETENTION_MINUTES`). Get them with the run's admin token, also after the run ended:

```sh
curl -s -H "Authorization: Bearer $TOKEN" "http://localhost:8080/runs/$ID/screens/$SCREEN_ID/recording" -o run.mp4
curl -s -H "Authorization: Bearer $TOKEN" "http://localhost:8080/runs/$ID/screens/$SCREEN_ID/screenshot" -o now.jpg
curl -s -H "Authorization: Bearer $TOKEN" "http://localhost:8080/runs/$ID/log"
```

`screenshot?at=3000` is the frame 3 seconds after the screen went live. The log is `{"entries": [{"at", "kind", "message"}]}`: state changes and why the run ended, who took each screen, screen failures, and page errors. The SDK's `recording`, `screenshot` and `log` do the same. What each holds is in [SPEC §8](spec/SPEC.md#8-httpws-api).

## The viewer WebSocket

The viewer pages use `WS /ws`. You only need it to build your own viewer, or to play the human in a test, as [`examples/playwright-byo/src/human.ts`](../examples/playwright-byo/src/human.ts) does. A session looks like this:

```text
→ {"type": "auth", "token": "<control token>"}
← {"type": "hello", "scope": "screen:control", "runId": "…", "screenIds": ["…"]}
← {"type": "run", "run": {…}}
← {"type": "frame", "screenId": "…", "data": "<base64 JPEG>", "metadata": {…}}
→ {"type": "input", "screenId": "…", "event": {"kind": "text", "text": "123456"}}
← {"type": "run", "run": {…}}
```

The token goes in the first message, never in the URL. Every message, error code, close code and limit is in [`/ws` messages](spec/SPEC.md#ws-messages).
