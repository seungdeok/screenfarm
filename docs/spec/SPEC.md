# ScreenFarm spec

- Status: Draft
- Version: 0.1
- Last updated: 2026-12-27

This is the normative spec. It changes only through an ADR (see [docs/adr/README.md](../adr/README.md)).

A Korean translation is in [SPEC.ko.md](SPEC.ko.md). If the two differ, this file wins.

## 1. Summary

ScreenFarm is a self-hosted service that runs screens for automation agents. A screen is a browser (in v0.1, a headless Chromium) that an agent drives. One person at a time can open a screen's link, see it live and work on it. The agent pauses while they do.

You start it with `docker compose up`. A script creates a run with one HTTP call and gets two links per screen right away: a control link for a person and a `connect_url` for Playwright. The run may wait in a queue until there is room. When the agent gets stuck, it asks for a human and waits. It carries on when its program calls resume, for example when someone gives it a new instruction.

## 2. Motivation

Agents that drive real screens get stuck: captchas, logins, two-factor prompts, judgment calls. Someone has to see what the agent sees and step in for a moment. Then the agent should carry on.

Hosted device farms bill per minute and run on someone else's hardware. That doesn't fit every team:

- iOS needs Apple hardware. Apple's macOS license allows two macOS VMs per host. A farm that bills per minute on shared hardware conflicts with that.
- Teams test internal apps that can't leave their network.
- Many teams already own Mac minis or servers that sit idle.

ScreenFarm runs on hardware you already have. v0.1 covers web screens only. The core is built for more kinds of screens, each with its own resources, so mobile drivers can come later without a redesign.

## 3. Principles

These are hard rules. Changing one needs an ADR.

1. **Agents attach to screens; they never live inside them.** An agent is the user's own process. It connects from outside, through `connect_url` and the API.
2. **A token is the right to open a screen. A lease is who works on it *right now*.** Opening a control link does not stop the agent; a person's input on the screen does.
3. **core is pure and deterministic. Clock, ids and signing are injected.** See [Core purity](#core-purity).
4. **Links work before the screen is ready.** `POST /runs` returns every link at once, even when the run is still queued.
5. **Low learning curve: Docker only.** No `docker.sock`, VMs, UDP port ranges or external database. A self-hoster needs to know Docker, a `.env` file and URLs. Two exceptions, both for device screens. iOS screens, and Android screens on a Mac, need a device host, a program that runs on a Mac outside Docker ([ADR 0033](../adr/0033-ios-simulator-screens-through-a-mac-host.md), [ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)). Android screens in the container need a Linux x86-64 host with KVM, with `/dev/kvm` passed into the container ([ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)).
6. **Secure by default.** An API key is required to create runs. Tokens are scoped and short-lived.

### Core purity

`packages/core` holds the scheduler, run and lease state, and token logic. It does no I/O and reads no ambient state. Everything else it needs is passed in:

```ts
export interface FarmDeps {
  now(): number;                               // server: Date.now
  newId(): string;                             // server: crypto.randomUUID
  sign(data: string): string;                  // server: base64url(HMAC-SHA256(TOKEN_SECRET, data))
  verify(data: string, sig: string): boolean;  // server: timingSafeEqual
}
```

Two checks enforce this, and `test/purity.test.ts` checks both:

- Biome rejects `node:*`, `ws` and `@screenfarm/*` imports and the globals `Date`, `setTimeout`, `setInterval`, `setImmediate`, `fetch`, `WebSocket`, `process`, `crypto` and `performance` in `packages/core/src`.
- core compiles with `"types": []` and no DOM lib, and does not depend on `@types/node`. Node globals fail the type check.

core methods are synchronous. They change state and return a list of effects (`start_screen`, `stop_screen`, `run_changed`, `run_dropped`). The server applies the effects in order. Driver results come back in a later event-loop turn as new core calls. core is never called from inside itself.

## 4. Scope

### v0.1

- Web screens: one headless Chromium per screen, or one headless WebKit (the Safari engine, Playwright's build) per screen.
- An external agent (for example a Playwright script) creates a run, waits until it is `running`, and drives it through `connect_url`.
- Live view and human takeover in the browser: one control page per screen, for one person at a time ([ADR 0029](../adr/0029-one-person-per-screen-and-the-screen-switches-between-agent-and-person-by-itself.md)).
- Runs with several screens across several pools, scheduled by resource demand.
- A JavaScript SDK used from inside this repo, and one example project.
- More control links for a screen, one per person, each with an optional display name ([ADR 0015](../adr/0015-one-link-is-one-session-with-one-socket.md), [ADR 0029](../adr/0029-one-person-per-screen-and-the-screen-switches-between-agent-and-person-by-itself.md)).
- One multi-arch Docker image, configured with environment variables.
- iOS Simulator screens on a Mac, through a device host outside Docker ([ADR 0033](../adr/0033-ios-simulator-screens-through-a-mac-host.md)).
- Android emulator screens, one emulator per screen, on a Mac through the device host ([ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)). In the container on a Linux x86-64 host with KVM: decided, not built yet.
- A recording and screenshots of each screen, and a debug log of each run, kept in memory until the run is removed ([ADR 0040](../adr/0040-the-server-keeps-each-run-s-recording-and-log-in-memory-until-the-run-is-removed.md)).

### Later

- Real iPhones.
- Multi-tenant isolation: a separate uid per screen, or a container per screen.
- Keeping the queue position on reservation timeout, or aging.
- Persistence (Postgres).
- WebRTC live view (neko).
- `npx create-screenfarm`, a scaffold that copies the compose file and `.env.example` and generates keys.

### Out of scope

- A built-in LLM agent.
- Webhooks.
- Hibernating screens or keeping them between runs.
- Several instances sharing state.
- Pausing one screen of a multi-screen run.
- A proxy that blocks agent input during takeover ([ADR 0004](../adr/0004-cooperative-pause-for-human-takeover.md)).
- npm packages, config files and an admin UI ([ADR 0005](../adr/0005-self-hosted-docker-image-is-the-only-distribution.md)).

## 5. Concepts

- A **run** is one job for one agent. It owns one or more screens.
- A **screen** is one browser, started by a driver in a pool. In v0.1 each screen belongs to exactly one run. The model allows a screen to be shared later.
- A **pool** has a capacity, a resource vector such as `{web_slot: 4}` or `{kvm: 2}`, and the drivers it can run. Each screen has a demand (default `{web_slot: 1}`). There are two default pools: `web: {web_slot: N}` for the `web` driver, and `webkit: {webkit_slot: N}` for the `webkit` driver, which exists only when `MAX_WEBKIT_SCREENS` is above 0. A `webkit` screen's demand is `{webkit_slot: 1}` ([ADR 0022](../adr/0022-webkit-screens-through-playwright.md)). An `ios` pool, `ios: {ios_slot: N}`, for the `ios` driver, and an `android` pool, `android: {android_slot: N}`, for the `android` driver, each there only when `MAX_IOS_SCREENS` or `MAX_ANDROID_SCREENS` is above 0. A run that needs a kind the device host's newest hello says it can't run gets `422 unsatisfiable`; the device host checks again every 30 seconds for a kind it can't run yet, and says hello again when that changes ([ADR 0044](../adr/0044-the-device-host-checks-again-and-the-server-follows-its-newest-hello.md)). Their screens' demands are `{ios_slot: 1}` and `{android_slot: 1}`. They run on the **device host**, a program from this repo that runs on a Mac outside Docker and that the server drives over one WebSocket authenticated with a shared key, with the [messages of the device host](../../packages/device-host/README.md#messages) ([ADR 0033](../adr/0033-ios-simulator-screens-through-a-mac-host.md)). When that connection drops, the screens on it fail and the server logs why; a screen started while it is down fails at once. With `DEVICE_HOST_TEST_SCREENS=1` its screens are test screens, which show a test pattern; otherwise an `ios` screen is an iOS Simulator and an `android` screen is an Android Emulator. Android screens run where `ANDROID_HOST` says; only `device-host` is built ([ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)). Decided, not built yet: with `ANDROID_HOST=container`, an `android` screen runs in the container.
- A **device**: a screen may start as a device from Playwright's device list, such as `iPhone 15` or `Pixel 7`. It then has that device's viewport, scale, user agent and touch. Without one, a screen is a 1280×800 desktop. ([ADR 0023](../adr/0023-a-target-can-start-its-screen-as-a-device.md))
- A **lease** says who works on a screen right now: the agent, or a person.

### Run states

| From | Event | To |
|---|---|---|
| — | submit | `queued` |
| `queued` | the scheduler reserves part of what the run needs | `reserving` |
| `queued`, `reserving` | the scheduler reserves everything | `booting` (screens start) |
| `reserving` | reservation timeout (60 s) | `queued`, at the tail, all reservations returned |
| `booting` | every screen is live | `running` |
| `booting`, `running`, `needs_human` | a screen fails to start or its process exits | `failed` |
| `running` | the agent asks for a human, or a person's input reaches one of its screens | `needs_human` |
| `needs_human` | resume, by the program that drives the agent. Every screen's lease goes back to the agent ([ADR 0029](../adr/0029-one-person-per-screen-and-the-screen-switches-between-agent-and-person-by-itself.md)) | `running` |
| `running`, `needs_human` | complete | `completed` |
| any non-terminal | cancel | `cancelled` |
| any non-terminal | a person ends it from a control link ([ADR 0027](../adr/0027-a-person-with-the-control-link-can-end-the-run.md)) | `ended_by_human` |
| any non-terminal | no activity for 10 minutes (idle reaping) | `cancelled` |
| terminal | `RUN_RETENTION_MINUTES` after it ended, 1 hour by default | removed |

`completed`, `failed`, `cancelled` and `ended_by_human` are terminal. Any move to a terminal state stops the run's screens and returns all its resources.

Activity means an API call made with the run's admin token, an open `/cdp`, `/pw` or `/adb` connection, a `/wda` request, an app upload while it runs ([ADR 0037](../adr/0037-an-agent-installs-its-app-by-uploading-it-to-the-screen.md)), or a control page that has one of the run's screens open. A page counts for up to 30 minutes after the person's last input on the screen (or after it opened, if there was none); its own reconnects don't restart that. So a run kept only by an open page with nobody typing is cancelled 40 minutes after the last input ([ADR 0030](../adr/0030-an-open-control-page-counts-as-activity-for-up-to-30-minutes-after-its-last-input.md)). The SDK long-polls while it waits, so a run that is waiting for a slot or for a human is not reaped.

### Screen states

`pending → booting → live → released`, or `failed` if it can't start or its process exits. When a screen is stopped it is marked `released` first, so its exit is not counted as a failure.

### Lease states

([ADR 0029](../adr/0029-one-person-per-screen-and-the-screen-switches-between-agent-and-person-by-itself.md))

| From | Event | To |
|---|---|---|
| agent | input from the control link that has the screen open | human. A `running` run goes to `needs_human`. |
| human | resume | agent |

A page closing doesn't change the lease. There is no time limit.

### Who has a screen open

See [Tokens & leases](#7-tokens--leases).

| From | Event | To |
|---|---|---|
| free | a control link authenticates on `/ws` | open, by that link |
| open | another link authenticates | refused: `screen_in_use` |
| open | its socket closes or stops answering pings | open, in a 10 s grace |
| open (in grace) | the same link authenticates again | open, grace cleared |
| open (in grace) | the grace is over | free |

## 6. Scheduling

([ADR 0008](../adr/0008-head-of-line-gang-reservation-scheduling.md), [ADR 0014](../adr/0014-place-the-head-against-a-fixed-target-placement.md))

A **reservation** holds capacity for a run without starting anything. An **allocation** is a full reservation whose screens have been started. The scheduler runs after every change and every tick:

1. Free capacity per pool and key is capacity minus everything reserved or allocated.
2. The head of the queue (`queued` and `reserving` runs, oldest first) is placed again from scratch, against the free capacity plus what it holds itself. Each screen may go to a pool that runs its driver, and only to its named pool if it names one ([ADR 0018](../adr/0018-a-named-pool-must-run-the-screens-driver.md)).
   - If all its screens fit at once in some placement, it gets that placement and moves to `booting`.
   - Otherwise it uses its target placement: a placement of the whole run in the pools as they are when empty (one exists, see the submit rule). It reserves each screen whose target pool has room for it now, in that pool, and nothing else. If that is part of the run, it is `reserving`. The target depends only on the run and the pools, so it is the same on every pass, and what the head holds never stands in the way of the rest of its target.
3. The keys the head still needs, per pool, are contested.
4. Runs behind the head start only if some placement fits all their screens at once and touches no contested key.
5. When a run is allocated, repeat for the new head.

Rules:

- Only the head holds a partial reservation, so runs can't deadlock.
- A head that can't finish within 60 s returns everything and goes to the tail.
- A run gets resources once, when it moves to `booting`. It never gets more later.
- At submit, the whole run must fit at once in the pools as they are when empty: every screen in one of its allowed pools, with no pool over any key of its capacity. Otherwise `POST /runs` fails with `422 unsatisfiable`. For example, with `MAX_WEB_SCREENS=4` a run of 5 web screens is rejected, and a screen that needs `{kvm: 3}` is rejected even if there are two pools with `{kvm: 2}` each. A run that fits only by using several pools is accepted. The check is exact ([ADR 0013](../adr/0013-reject-a-run-that-cannot-fit-as-a-whole.md)).
- A run has at most 16 targets.
- `queue_position` is the 1-based position among `queued` and `reserving` runs.

## 7. Tokens & leases

([ADR 0009](../adr/0009-human-lease-bound-to-viewer-websocket.md))

### Tokens

A token looks like `sf1.<base64url(claims JSON)>.<signature>`. The claims are `{v: 1, scp, run, scr?, exp, jti, name?}`. `name` is a control link's display name. Tokens live 24 hours. core checks the signature and expiry through the injected `verify`. The server signs with HMAC-SHA256 and `TOKEN_SECRET`.

| Scope | Grants |
|---|---|
| `run:admin` (run R) | everything on R, except opening a screen on `/ws` |
| `screen:control` (screen S) | opening S on `/ws`, one person at a time: its frames, its run's state, input to S, and ending its run while it has S open |

- Reads (run state, `/wait`) work as long as the run exists, including terminal runs until they are removed (`RUN_RETENTION_MINUTES`).
- Changes (needs-human, resume, complete, cancel, end, input, `/cdp`, `/pw`, `/wda`, `/adb`, and the app upload) need a non-terminal run.
- A token for a run that has been removed gets `run_not_found`.
- Input needs the control link that has the screen open, on that socket.

Links returned by `POST /runs`:

| Link | Token scope | Where the token goes |
|---|---|---|
| `control_url` (`/c/:screenId`) | `screen:control` | `#token=` fragment |
| `connect_url` (`/cdp/:screenId`, or `/pw/:screenId` for a WebKit screen) | `run:admin` | `?token=` query |

Page tokens stay in the fragment so they are not sent to the server or logged. The viewer WebSocket takes its token only in its first message, never in the query. `connect_url` keeps the token in the query so `chromium.connectOverCDP(connect_url)` and `webkit.connect(connect_url)` work with no extra headers.

### Leases

([ADR 0029](../adr/0029-one-person-per-screen-and-the-screen-switches-between-agent-and-person-by-itself.md))

- One person per screen. The first control link to authenticate on `/ws` for a screen has it open. Another link (a different `jti`) is refused with `screen_in_use` while it is open, and for 10 s after its socket closes, so a reload gets it back.
- The server pings every 15 s and terminates a socket that hasn't answered by the next ping.
- A token has one socket ([`/ws` messages](#ws-messages)). A new socket with the same `jti` replaces the old one at once. The last tab wins.
- The first input from the page that has the screen open makes the lease the person's. A `running` run goes to `needs_human` with no reason, so the agent's program can see that a person is working. There are no lease messages.
- `POST /runs/:id/resume` with the admin token gives every screen of the run back to the agent and moves it to `running`. Nothing else does: not a page closing, and not time.
- A link keeps its screen until its page closes (and the grace ends), its token expires, or the script frees it with `POST /runs/:id/screens/:screenId/release` (admin token). That closes the link's page with `4411` and frees the screen for another link; it doesn't change the lease. There is no idle timeout: an open page keeps its screen. It keeps the run alive only for 30 minutes after its last input, or after it opened if there was none ([ADR 0030](../adr/0030-an-open-control-page-counts-as-activity-for-up-to-30-minutes-after-its-last-input.md)).

## 8. HTTP/WS API

Errors are `{error: {code, message}}`, with the codes in [Error codes](#error-codes). Request bodies are limited to 64 KB; an empty body counts as `{}`. Returned URLs are built from `PUBLIC_URL`, or, when it is unset, from `http://` and the request's `Host` header; a malformed `Host`, or a request carrying `X-Forwarded-Proto`, `X-Forwarded-Host` or `Forwarded`, then gets `400 bad_request` ([ADR 0026](../adr/0026-links-follow-the-request-host-when-public-url-is-unset.md)).

| Method and path | Auth | Request | Response |
|---|---|---|---|
| `GET /healthz` | none | | `200 {ok: true, recording_bytes}` |
| `POST /runs` | `Bearer <SCREENFARM_API_KEY>` | `{targets: [{driver: "web" \| "webkit" \| "ios" \| "android", device?, pool?, start_url?}], label?, agent?: {type: "external"}, pause_policy?: "run"}` | `202` RunView plus `{token, control_url, connect_url}`, or `400`, `401`, `422 unsatisfiable` |
| `GET /runs/:id` | Bearer, any token for the run (terminal OK) | | `200 RunView`, or `404 run_not_found` |
| `GET /runs/:id/wait?version=&timeout_ms=` | Bearer, any token for the run (terminal OK) | | `200 RunView`, see below |
| `POST /runs/:id/needs-human` | `run:admin` | `{reason}` | `200 RunView`, or `409 invalid_state` unless `running` |
| `POST /runs/:id/resume` | `run:admin` | | `200 RunView`, with every screen's lease back with the agent. No change if `running`. `409 invalid_state` unless `running` or `needs_human` |
| `POST /runs/:id/complete` | `run:admin` | | `200 RunView` |
| `DELETE /runs/:id` | `run:admin` | | `200 RunView` (cancelled) |
| `POST /runs/:id/end` | `run:admin` or `screen:control` | | `200 RunView` (`ended_by_human`). The whole run ends, every screen stops. A control link must have its screen open, else `403 forbidden` ([ADR 0027](../adr/0027-a-person-with-the-control-link-can-end-the-run.md)) |
| `POST /runs/:id/screens/:screenId/release` | `run:admin` | | `200 RunView`. Frees the screen for another link and closes the page that had it with `4411` ([§7](#leases)). `403 forbidden` for a screen of another run |
| `POST /runs/:id/links` | `run:admin` | `{screen_id, name?, scope?}` | `201 {url, screen_id}`, see below |
| `GET /runs/:id/screens/:screenId/recording` | `run:admin` (terminal OK) | | `200 video/mp4`, see below. `404 not_recorded` before the first 2 seconds are recorded, `503 recording_unavailable` without `ffmpeg` |
| `GET /runs/:id/screens/:screenId/screenshot?at=` | `run:admin` (terminal OK) | | `200 image/jpeg`, see below. `404 not_recorded` if there is no frame at that time |
| `GET /runs/:id/log` | `run:admin` (terminal OK) | | `200 {entries: [{at, kind, message}]}`, see below |
| `GET /c/:screenId`, `/assets/*` | none (token in the fragment) | | the control page |
| `WS /ws` | first message | see below | see below |
| `WS /cdp/:screenId?token=` | `run:admin`, run not terminal, screen live | raw CDP | raw CDP, bridged to the screen's Chromium over its DevTools pipe. A call on a session the connection didn't attach is refused. A refused upgrade gets an HTTP error response. |
| `WS /pw/:screenId?token=` | `run:admin`, run not terminal, screen live | the Playwright protocol | the Playwright protocol, bridged unfiltered to the screen's WebKit. A refused upgrade gets an HTTP error response. |
| `WS /adb/:screenId?token=` | `run:admin`, run not terminal, screen live | the adb protocol | the adb protocol, piped unfiltered to the screen's emulator through the device host ([ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)). A refused upgrade gets an HTTP error response. |
| `GET /wda/:screenId/:token/*` and every other method | `run:admin` in the path, run not terminal, screen live | WebDriverAgent's HTTP API | WebDriverAgent's answer, passed through unfiltered from the screen's Simulator ([ADR 0033](../adr/0033-ios-simulator-screens-through-a-mac-host.md)) |
| `PUT /runs/:id/screens/:screenId/app` | `run:admin`, run not terminal, an `ios` or `android` screen that is live | the app: a zip of one Simulator `.app` (`application/zip`) or an `.apk` (`application/vnd.android.package-archive`) | `204` once it is installed, see below ([ADR 0037](../adr/0037-an-agent-installs-its-app-by-uploading-it-to-the-screen.md)) |

- `GET /healthz`: `recording_bytes` is how many bytes all kept recordings take now, of live and ended screens together ([ADR 0045](../adr/0045-settings-for-the-recording-cap-and-how-long-an-ended-run-is-kept.md)).
- `POST /runs`: `agent` and `pause_policy` may be left out. If present, they must have the values shown, the only ones in v0.1. `targets` has 1 to 16 items. `start_url` must be an absolute URL. `device` is a name from the device list of the Playwright version the server ships, for any driver but `android`; an unknown name gets `400`. An `android` target with `device` or `start_url` gets `400` too. Without `device`, the screen is a 1280×800 desktop. On a touch device, a human's click is sent as a tap. `label` is the display name of the control links it returns: a string of at most 64 characters. The top-level links are the first screen's, and each item of `screens` also has its own `control_url` and `connect_url`.
- `WS /cdp`: the agent attaches with Playwright's `chromium.connectOverCDP(connect_url)` or any CDP client. Messages are passed through one for one, and a message that holds a NUL byte closes the socket. A screen takes one `/cdp` connection at a time: a new one replaces the one before it, which is closed. When the connection closes, its sessions are detached, the browser contexts it created are disposed, auto-attach, target discovery, request interception, permission grants and ignored certificate errors are turned off, and downloads are denied again ([ADR 0025](../adr/0025-web-screens-serve-devtools-over-a-pipe.md)).
- `WS /pw`: the agent attaches with `webkit.connect(connect_url)`, using the same Playwright major.minor version as the server. Messages are passed through one for one; a message that holds a NUL byte closes the socket. `/pw` on a screen of another driver, and `/cdp` on a WebKit screen, get `404 not_found`.
- `/wda`: an iOS screen's `connect_url` is its base URL, for a WebDriver client such as Appium's or WebdriverIO's. The token is in the path because WebDriver clients add their own paths to the base URL and drop its query. `/wda/:screenId/:token/status` reaches WebDriverAgent's `/status`, query included. Connection headers aren't passed on, and the `Host` WebDriverAgent sees is `127.0.0.1`. Its answers also carry `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox; default-src 'none'`. `/cdp` and `/pw` on an iOS screen, and `/wda` on another driver's screen, get `404 not_found`. `502 bad_gateway` means WebDriverAgent couldn't be reached.
- `WS /adb`: an Android screen's `connect_url`. `adb` can't open a WebSocket, so the SDK's `adbTunnel(connect_url)` listens on a local port for `adb connect`, and opens one WebSocket per adb connection. The bytes go both ways unfiltered, as binary messages. The connection closes when either side closes it and when the run ends. `/cdp`, `/pw` and `/wda` on an Android screen, and `/adb` on another driver's screen, get `404 not_found`. `502 bad_gateway` means the screen's adb couldn't be reached.
- `PUT /runs/:id/screens/:screenId/app`: the body needs a `Content-Length` of at most 1 GiB, the one exception to the 64 KB limit. An Android app is a single `.apk`; split APKs and `.aab` bundles aren't taken. The agent starts the app itself once it is installed. In the SDK, `installApp(sf, run, screenId, path)` from `@screenfarm/sdk/app` sends a `.app` folder, a `.zip` or an `.apk`, and `ScreenFarm.installApp(run, screenId, blob)` sends a `Blob`. Checks, in order, before the body is read: the token, as on every route (`403 forbidden` for a URL whose run isn't the token's, `404 run_not_found` when the token's own run has been removed); `403 forbidden` for a screen of another run; `404 not_found` for another driver's screen; `409 invalid_state` for a terminal run or a screen that isn't live. A wrong content type or no `Content-Length` gets `400`, over 1 GiB `413`, an archive that fails the checks or an app the device refuses `422 install_failed`, an unreachable device host `502 bad_gateway`, another install already running on the same screen, or too little disk, `409 invalid_state` (the device host keeps 5 GiB free beyond what the installs in progress reserve: a zip's length plus 4 GiB, four times an `.apk`'s length plus 1 GiB, [ADR 0049](../adr/0049-an-app-upload-reserves-disk-for-what-its-zip-can-unpack-to.md)), and a request past 10 minutes, an install step past 2 minutes or an upload that gets less than 1 MiB in 30 seconds `408 install_timeout`. The run ending or the screen stopping stops the upload and the install with `409 invalid_state`. An app installed on a screen goes with it when the screen stops.
- `/ws` input on an iOS screen: coordinates are in points. A press and release is a tap, a press, move and release is a swipe, and the wheel scrolls by a swipe of the same distance. Text that a US keyboard can't type is pasted through the Simulator's pasteboard.
- Recordings ([ADR 0040](../adr/0040-the-server-keeps-each-run-s-recording-and-log-in-memory-until-the-run-is-removed.md)): the server records every live screen, watched or not, from when it goes live until its runs are removed or the server restarts. Nothing is written to disk.
  - `recording` is fragmented MP4, H.264 at up to 60 fps, each frame timed by when it came and a still screen's last frame repeated every 250 ms. A keyframe starts every 2 seconds; past `MAX_RECORDING_MIB` a screen (256 MiB by default), the oldest 2 seconds go. A frame of another size is scaled to the first frame's size.
  - `screenshot` without `at` is the newest frame, as the driver sent it. `at` is a whole number of ms since the screen went live: the frame at that time, cut from the recording. `400` for anything else.
  - Without `ffmpeg` on the server's `PATH`, or with `MAX_RECORDING_MIB=0`, the server logs it at start, keeps only each screen's newest frame, and `recording` and `screenshot?at=` get `503 recording_unavailable` ([ADR 0045](../adr/0045-settings-for-the-recording-cap-and-how-long-an-ended-run-is-kept.md)).
- `log` ([ADR 0040](../adr/0040-the-server-keeps-each-run-s-recording-and-log-in-memory-until-the-run-is-removed.md)): the run's newest 1000 entries, oldest first, kept in memory until the run is removed. `at` is an ISO 8601 time. `kind` is one of:
  - `state`: the run's state changed, with the reason for `needs_human` and why it ended.
  - `screen`: a screen went live, stopped, failed or exited.
  - `person`: a person took a screen, or it went back to the agent.
  - `driver`: a screen failed to start or to stop.
  - What a screen's page did wrong ([ADR 0041](../adr/0041-a-chromium-screen-s-log-leaves-out-its-console-so-the-page-can-t-tell-it-is-watched.md)). On `web` screens, `network` (a failed load), `browser` (another error Chromium logged) and `crash`. On `webkit` screens, `console` (a `console.error`), `exception` (an uncaught exception) and `crash`, from the pages of the screen's own context, not from a context the agent made. A `web` screen's log has no console messages or exceptions: the driver keeps CDP's `Runtime` domain off, since pages can notice it.
- `/ws` input on an Android screen ([ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)): coordinates are in the frame's pixels, which the driver scales to the device's. A press and release is a tap, a press, move and release is a swipe, and the wheel scrolls by a swipe of the same distance, sent once the wheel has moved more than a touch would before it counts as a swipe. Keys go in as hardware keys. Text goes in through the emulator's clipboard and a paste, so any language works.
- `POST /runs/:id/links` issues one more control link for `screen_id` with a new token (a fresh `jti`), built like the links of `POST /runs`. `name` is its display name: a string of at most 64 characters, shown to a person refused from the screen while this link has it. `scope` may be left out; any value but `screen:control` gets `400`. A screen of another run gets `403 forbidden`, and a terminal run `409 invalid_state`. The new token expires no later than the admin token that asked for it. Give each person their own link: a link is one session ([`/ws` messages](#ws-messages)).
- `/wait`: `version` is required. The call returns as soon as the run's `version` differs from it, at once if it already does, or after `timeout_ms` (default and maximum 30000) with the unchanged RunView.

`RunView` is `{id, state, queue_position, reason, version, screens: [{id, state, lease: {holder}}]}`. `holder` is `agent` or `human`.

- `queue_position` is set while the run is `queued` or `reserving`, otherwise `null`.
- `reason` is the one given to needs-human. It is cleared when the run goes back to `running`, and stays on a run that ended while `needs_human`. Otherwise `null`, also when a person's input moved the run to `needs_human`.
- `version` goes up on every change to what the RunView shows: `state`, `queue_position`, `reason`, or a screen's `state` or `lease.holder`. So `/wait` also returns when a person starts on a screen of a run that asked for one ([ADR 0038](../adr/0038-a-run-s-version-goes-up-on-every-change-to-its-runview.md)).

The API key is compared with `timingSafeEqual` on SHA-256 digests.

### Error codes

`HTTP` is the status when a REST call or a refused WebSocket upgrade returns the code. `/ws` marks the codes an `{type: "error"}` message can carry.

| Code | HTTP | `/ws` | Meaning |
|---|---|---|---|
| `bad_request` | 400 | | The body or query is malformed. |
| `bad_message` | | yes | A `/ws` message is malformed or unknown. |
| `unauthorized` | 401 | yes | The key or token is missing, invalid or expired. |
| `forbidden` | 403 | yes | The token doesn't allow this, or is for another run or screen. |
| `run_not_found` | 404 | | The run doesn't exist, or was removed. `/ws` reports it as `invalid_state`. |
| `not_found` | 404 | | No such route. |
| `not_recorded` | 404 | | The screen has nothing recorded for that: no frame yet, a time outside what is kept, or a recording shorter than 2 seconds. |
| `invalid_state` | 409 | yes | The run or screen isn't in a state that allows this. |
| `screen_in_use` | 409 | yes | Another control link has the screen open. |
| `input_busy` | | yes | The screen already has 32 inputs in flight, or its browser has stopped taking them. Input was dropped. |
| `install_timeout` | 408 | | An app upload and its install took more than 10 minutes, the install step more than 2, or the upload got less than 1 MiB in 30 seconds. |
| `payload_too_large` | 413 | | The body is over 64 KB, or an app is over 1 GiB. |
| `unsatisfiable` | 422 | | The run can't fit in the pools, even when they are empty. |
| `install_failed` | 422 | | The app's archive failed the checks, or the device refused the app. |
| `internal` | 500 | | A server bug. |
| `bad_gateway` | 502 | | `/cdp`, `/pw`, `/wda` and `/adb`: the screen's browser, WebDriverAgent or adb couldn't be reached. The app upload: the device host couldn't be reached. |
| `recording_unavailable` | 503 | | The server has no `ffmpeg`, so it records nothing. |

`screen_in_use` has an HTTP status for completeness; only `/ws` sends it.

### `/ws` messages

Client to server:

- `{type: "auth", token}`: must be the first message, within 5 s. Only a `screen:control` token; any other gets `4401`. A token has one authenticated socket: a newer one replaces it, and the older one is closed with `4409` before the newer one gets `hello`. If another link has the screen open ([§7](#leases)), the socket gets only `{type: "error", code: "screen_in_use", name?}` and is closed with `4423`. `name` is the display name of the link that has the screen, if it has one.
- `{type: "input", screenId, event}`, where `event` is one of:
  - `{kind: "mouse", type: "mousePressed" | "mouseReleased" | "mouseMoved", x, y, button, clickCount, modifiers}`
  - `{kind: "wheel", x, y, deltaX, deltaY}`
  - `{kind: "key", type: "keyDown" | "keyUp", key, code, text?, modifiers}`
  - `{kind: "text", text}`
  - `{kind: "composition", text}`: the text an IME is composing, shown on the screen in place of the previous composition. A `text` input commits it; `""` removes it. `text` is at most 256 UTF-16 code units, else `bad_message` ([ADR 0031](../adr/0031-the-screen-shows-the-letter-being-composed.md)).

The first input switches the screen to the person ([§7](#leases)). A `mouseMoved` while the agent has the screen is dropped: a pointer passing over it isn't touching it. Input before the run is `running` or `needs_human` gets `invalid_state`. Mouse coordinates are in the page's CSS pixels. The server clamps them to the size of the screen's latest frame, so mouse and wheel input before the first frame gets `invalid_state`. A screen has at most 32 inputs in flight, from when the server hands one to the browser until the browser answers it or 30 s pass. An input past that is dropped and gets `input_busy`. So does input the browser has stopped taking, with at most one `input_busy` a second ([ADR 0021](../adr/0021-at-most-32-inputs-in-flight-per-screen.md)).

Server to client:

- `{type: "hello", scope, runId, screenIds}`: after a successful auth. `screenIds` is the link's one screen.
- `{type: "run", run: RunView}`: right after `hello`, then on every change, lease changes included.
- `{type: "frame", screenId, data, metadata: {deviceWidth, deviceHeight, offsetTop, pageScaleFactor}}`: `data` is a base64 JPEG.
- `{type: "error", code}`: one of the codes marked `/ws` above. `screen_in_use` also carries `name?`.

| Close code | When |
|---|---|
| `4401` | Auth fails or doesn't arrive within 5 s, or the token expired while connected (checked at each ping). |
| `4409` | A newer socket authenticated with the same token and replaced this one. It has the screen now. Don't reconnect: that would take the session back. |
| `4410` | The run ended. Sent after the final `run` message. |
| `4411` | The script freed the screen for another link (`POST /runs/:id/screens/:screenId/release`). Don't reconnect on your own. |
| `4423` | Another control link has the screen open. Sent after the `screen_in_use` error. Don't reconnect on your own: try again when the person asks to. |

Limits: at most 1000 authenticated sockets; an auth past that is terminated without a close code. At most 100 sockets waiting for `auth`; when another one opens, the one that has waited longest is terminated to make room ([ADR 0019](../adr/0019-unauthenticated-sockets-have-their-own-cap.md)). A socket waits until it authenticates or its connection is gone. Sockets still closing count against the authenticated cap, except the one an auth replaces, and a token with a socket still closing can't authenticate another. A socket more than 4 MiB behind on non-frame messages is terminated. When a viewer falls behind on frames (more than 1 MiB buffered), the server skips frames for it and later sends only the newest one. Frames always arrive in order.

## 9. Configuration

Environment variables only. There is no config file.

| Variable | Default | Meaning |
|---|---|---|
| `PUBLIC_URL` | unset: the address each request came in on (`http://` + `Host`) | Base of every returned URL. Behind a reverse proxy, set the external URL. `X-Forwarded-*` and `Forwarded` never set the base; while it is unset, they make the request fail with `400`. `ws` or `wss` follows the scheme. |
| `PORT` | `8080` | Port to listen on. |
| `SCREENFARM_API_KEY` | the key in `~/.screenfarm/api-key`, generated on first start | Bearer key for `POST /runs`, at least 32 characters. Unset, the server uses `~/.screenfarm/api-key` (image: `/home/screenfarm/.screenfarm/api-key`, on the compose file's `api-key` volume), creating it with a random key (mode `0600`) if it doesn't exist. The key is never logged; the log says where it is. ([ADR 0024](../adr/0024-a-generated-api-key-is-kept-in-a-file-and-never-logged.md)) |
| `SCREENFARM_API_KEY_FILE` | unset | Path of a file holding the key, such as a Docker secret. Surrounding whitespace is dropped. Setting it together with `SCREENFARM_API_KEY` is an error. |
| `TOKEN_SECRET` | random at each start | HMAC key for tokens. Rarely needed: state is in memory, so a restart invalidates links anyway. |
| `MAX_WEB_SCREENS` | `4` | Capacity of the default pool `web: {web_slot: N}`. |
| `MAX_WEBKIT_SCREENS` | `0` | Capacity of the `webkit` pool `webkit: {webkit_slot: N}`. `0` leaves the pool out, so WebKit screens are off. |
| `DEVICE_HOST_URL` | unset | Where the server finds the device host, a `ws://` or `wss://` URL; for Docker on the same Mac, `ws://host.docker.internal:<port>`. The server drives the host over one WebSocket authenticated with `DEVICE_HOST_KEY` ([ADR 0033](../adr/0033-ios-simulator-screens-through-a-mac-host.md)). Unset, there is no device host. |
| `DEVICE_HOST_KEY` | unset | The key the server and the device host share, at least 32 characters. Required with `DEVICE_HOST_URL`. Never logged. |
| `MAX_IOS_SCREENS` | `0` | Capacity of the `ios` pool `ios: {ios_slot: N}` on the device host. Above `0` it needs `DEVICE_HOST_URL`. `0` leaves the pool out. While the device host's newest hello says it can't run iOS screens, a run that needs one gets `422 unsatisfiable` with the host's reason, and the server logs each hello. Before the first hello, as when the host can't be reached at start, runs are taken ([ADR 0033](../adr/0033-ios-simulator-screens-through-a-mac-host.md), [ADR 0044](../adr/0044-the-device-host-checks-again-and-the-server-follows-its-newest-hello.md)). |
| `MAX_ANDROID_SCREENS` | `0` | Capacity of the `android` pool `android: {android_slot: N}`, the same way as `MAX_IOS_SCREENS`. Above `0` it needs `ANDROID_HOST` ([ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)). |
| `ANDROID_HOST` | unset | Where Android screens run: `device-host`, on the device host, or `container`, in the container on a Linux host with KVM. Required when `MAX_ANDROID_SCREENS` is above `0`, so a later default can't move anyone's screens. `container` is decided, not built yet: the server refuses to start with it. |
| `MAX_RECORDING_MIB` | `256` | The most each screen's recording keeps in memory, in MiB, from `0` to `4096`. Past it, the oldest 2 seconds go. `0` records nothing and keeps only each screen's newest frame. `GET /healthz` shows how much all recordings take ([ADR 0045](../adr/0045-settings-for-the-recording-cap-and-how-long-an-ended-run-is-kept.md)). |
| `RUN_RETENTION_MINUTES` | `60` | How long an ended run is kept, from `1` to `1440` minutes. Then it is removed with its state, log, screenshots and recordings ([ADR 0045](../adr/0045-settings-for-the-recording-cap-and-how-long-an-ended-run-is-kept.md)). |
| `CHROMIUM_PATH` | `chromium` (image: `/usr/bin/chromium`) | Chromium binary started for each screen. The image sets it. ([ADR 0010](../adr/0010-chromium-path-and-data-dir-are-image-level-settings.md)) |
| `DATA_DIR` | the OS temp directory (image: `/tmp/screenfarm`) | Each start creates its own directory under it for the screens' browser profiles and removes it on shutdown. The image sets it. |

Timeouts are constants in code, not settings: reservation 60 s, reconnect grace 10 s, idle reaping 10 minutes, open control page as activity 30 minutes after its last input, token lifetime 24 hours. How long an ended run is kept is `RUN_RETENTION_MINUTES`.

For iOS, the device host takes `IOS_DEVICE` (the device type each screen is cloned from) and `IOS_WDA_XCTESTRUN` (its WebDriverAgent build); see [its README](../../packages/device-host/README.md#ios) ([ADR 0033](../adr/0033-ios-simulator-screens-through-a-mac-host.md)).

Decided for Android, not built yet ([ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)): `ANDROID_HOST=container`, where emulators run in the container, which needs `/dev/kvm`; and `ANDROID_SDK_LICENSE`, which must be `accept` before the container downloads the Android emulator and a system image from Google. On the device host, the self-hoster installs the Android SDK and accepts its license themselves. `ANDROID_SDK_LICENSE` joins the table above and `.env.example` when the server reads it.

## 10. Limitations

- **One instance is a single trust domain.** Anyone holding a `connect_url` effectively has the container user's access: the server's environment (including the API key and `TOKEN_SECRET`), the generated API key file, other screens' browser profiles, and the container filesystem through `file://`. Treat `connect_url` like a password. A `connect_url` holder of a WebKit screen can also use Playwright's local-file features, reading and writing files as the container user: the same trust domain. Run separate instances for people who don't trust each other. ([ADR 0002](../adr/0002-per-screen-chromium-process-isolation-in-one-container.md), [ADR 0022](../adr/0022-webkit-screens-through-playwright.md))
- **Chromium runs without its sandbox (`--no-sandbox`).** A renderer exploit on any page a screen loads reaches the whole instance, the same as a `connect_url` holder: the server's environment, other screens' profiles and the container filesystem. Only browse sites you'd trust with the instance's secrets, or run one instance per trust domain. ([ADR 0011](../adr/0011-chromium-runs-without-its-sandbox.md))
- **Without an exploit, a page can still send blind requests to the host's loopback ports.** That includes the server: the request goes out, but the page can't read the answer, and gets nothing from the server without a token. It can tell open ports from closed ones. Screens serve DevTools on no port, so a page can't reach any screen's DevTools ([ADR 0020](../adr/0020-what-a-page-in-a-screen-can-reach-without-an-exploit.md), [ADR 0025](../adr/0025-web-screens-serve-devtools-over-a-pipe.md)).
- **A WebKit screen listens on no TCP port.** Its agent connection is a Unix socket behind `/pw`, so a page in another screen can't reach it. Its web process runs without a sandbox, like Chromium's. ([ADR 0022](../adr/0022-webkit-screens-through-playwright.md))
- **A WebKit agent's Playwright version is tied to the server's.** It must use the same Playwright major.minor as the server, so a Playwright upgrade in the image is a breaking change for WebKit agents. ([ADR 0022](../adr/0022-webkit-screens-through-playwright.md))
- **A restart loses everything.** All runs end and all links stop working. ([ADR 0003](../adr/0003-in-memory-single-process-state.md))
- **Pausing is cooperative.** While a person works on a screen the agent can still send input over `connect_url`. ScreenFarm doesn't block it; the agent has to check the run's state (the SDK's `waitUntilRunning()`) before each step. ([ADR 0004](../adr/0004-cooperative-pause-for-human-takeover.md), [ADR 0029](../adr/0029-one-person-per-screen-and-the-screen-switches-between-agent-and-person-by-itself.md))
- **`connect_url` carries its token in the query.** Proxies and access logs may record it. Configure your proxy not to log `/cdp`, `/pw` and `/adb` query strings. An iOS screen's `connect_url` carries its token in the path instead, so don't log `/wda` paths either. The token stops working for changes once the run ends.
- **iOS screens.** Pausing stays cooperative there too: WebDriverAgent keeps taking the agent's commands while a person works on the screen. The server and the device host trust each other fully through `DEVICE_HOST_KEY`, and anyone with a shell on the Mac can drive every Simulator on it. Text a US keyboard can't type reaches the app as a paste, not as typing. An iPhone 17 screen on iOS 26.5 takes about 4 GB of the Mac's memory. ([ADR 0033](../adr/0033-ios-simulator-screens-through-a-mac-host.md))
- **Android screens.** They need an Apple Silicon Mac running the device host. They don't run inside Docker Desktop, on Linux arm64 or on Intel Macs. Each takes about 2.3 GB of the Mac's memory with an Android 12 image, though `ps` shows 1.8 to 4.1 GB resident right after boot; with an Android 15 image, 4.9 to 5.3 GB. A screen boots a read-only snapshot of a template the device host makes, and is live about 12 seconds after start with an Android 12 image; nothing a person or agent did in one screen is in the next. The first start after an emulator or image change makes the template first, which takes a few minutes ([ADR 0046](../adr/0046-android-screens-start-from-a-read-only-snapshot-the-device-host-makes-at-start.md)). An emulator's networks, 10.0.2.0/24 and `fec0::/64`, lead to the Mac's loopback at 10.0.2.2, `fec0::2` and `fec0::3`, where every emulator's adb listens with no auth. So the device host adds firewall rules inside each emulator that reject both networks, all but the IPv4 DNS, and the Mac's own addresses, and the screen goes live only once a check from inside finds the Mac's loopback out of reach while a control connection the rules allow gets through. The check runs again every few seconds. A guard found open, two checks in a row without an answer, a reboot or a change in the Mac's addresses stop the screen: a rebooted guest's network is up before the host can set the rules again, so they can't be back before its apps run, and new Mac addresses aren't in the rules. The rules need `adb root`, so Google Play system images can't be used. Once anyone has root in the emulator, the rules and the check are best effort: root can remove the rules or answer the check, and the check finds a hole only after it opened. The boundary against a rooted guest is the Mac itself, so keep the Mac for ScreenFarm (ADR 0034). Root over adb is root inside the emulator, not on the Mac. Typing goes through the emulator's clipboard, which is emptied a second later, and Android shows a "pasted" notice ([ADR 0047](../adr/0047-android-text-is-still-pasted-and-the-clipboard-is-emptied-a-second-later.md)). The agent's adb through `/adb` gives the run's own agent root in its emulator, and keeps taking the agent's commands while a person works on the screen, so pausing stays cooperative. Decided, not built yet: Android screens in the container on a Linux x86-64 host with KVM, whose first start downloads about 1.1 to 2.3 GB from Google. ([ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md), [ADR 0043](../adr/0043-an-android-guest-is-kept-off-the-host-s-whole-slirp-network.md))
- **An installed iOS app runs on the Mac.** A Simulator app is a macOS process running as the device host's user. It can reach other screens' WebDriverAgent and idb, other Android screens' adb, the device host's environment with `DEVICE_HOST_KEY`, and that user's files. So the Mac is one trust domain for everyone with a run token, like the server. Such an app can also change things that outlast its run, such as the template Simulator; ending the run doesn't undo that. Use a Mac for nothing else. ([ADR 0037](../adr/0037-an-agent-installs-its-app-by-uploading-it-to-the-screen.md))
- **The live view shows the newest open page.** When a popup or a new tab opens, the live view and a person's input move to it; when it closes, they move back. On WebKit, pages in a browser context the agent creates itself are not shown. ([ADR 0028](../adr/0028-the-live-view-follows-the-newest-page.md))
- **A device is emulation, not the real phone.** A WebKit screen with an iPhone profile is not Safari on an iPhone, and a Chromium screen with a Pixel profile is not Chrome on Android. Pages in a browser context the agent creates itself are not emulated, though on Chromium they have the device's user agent unless the agent sets its own. On Chromium a popup or new tab gets the device's size and touch, and its client hints (`Sec-CH-UA-Mobile`, `Sec-CH-UA-Platform`), just after it opens, so its first request and script can still see desktop values; in a context the agent creates, the client hints stay desktop. On mobile WebKit the wheel scrolls by script, so the page sees scrolling but no `wheel` event. ([ADR 0023](../adr/0023-a-target-can-start-its-screen-as-a-device.md), [ADR 0036](../adr/0036-a-chromium-device-screen-sets-the-device-s-user-agent-for-the-whole-browser.md))
- **Downloads are denied in the default browser context only.** An agent can create a new context and allow them.
- **Every live screen is recorded, watched or not.** Each one has its own `ffmpeg`. Measured on an Apple M1 Pro over 10 s, a Chromium screen's encoder used 1.7% of a core on a static page and 23.7% on a canvas redrawn at 60 fps, on top of the stream itself (about a tenth of a core for Chromium, [ADR 0022](../adr/0022-webkit-screens-through-playwright.md)). A recording holds up to `MAX_RECORDING_MIB` (256 MiB by default) per screen in memory, kept until its run is removed; `GET /healthz` shows how much all of them take ([ADR 0045](../adr/0045-settings-for-the-recording-cap-and-how-long-an-ended-run-is-kept.md)). It shows whatever was on the screen, including what people typed, to anyone with the run's admin token. ([ADR 0040](../adr/0040-the-server-keeps-each-run-s-recording-and-log-in-memory-until-the-run-is-removed.md))
- **Idle runs are cancelled after 10 minutes, and ended runs are removed after `RUN_RETENTION_MINUTES`, 1 hour by default.** An open control page counts as activity for 30 minutes after its last input.
- **One person per screen.** Nobody else can watch while someone has a screen open. A link keeps its screen while its page is open, for as long as its token lasts (up to 24 hours), unless the script frees it with `POST /runs/:id/screens/:screenId/release`.

## 11. Technology

- TypeScript on Node 26 ([ADR 0006](../adr/0006-node-26.md)).
- npm workspaces, Biome, Vitest, `tsc -b`, and `node:http` with `ws` ([ADR 0007](../adr/0007-npm-workspaces-biome-vitest-node-http-ws.md)).
- Chromium, one process and profile per screen, in one container ([ADR 0002](../adr/0002-per-screen-chromium-process-isolation-in-one-container.md)).
- WebKit through Playwright (`playwright-core`, WebKit's WPE port on Linux), one process and profile per screen ([ADR 0022](../adr/0022-webkit-screens-through-playwright.md)).
- Live view: CDP screencast relayed over one WebSocket ([ADR 0001](../adr/0001-cdp-screencast-for-live-view.md)).
- State in memory, one process ([ADR 0003](../adr/0003-in-memory-single-process-state.md)).
- Distributed only as a multi-arch Docker image at `ghcr.io/seungdeok/screenfarm` ([ADR 0005](../adr/0005-self-hosted-docker-image-is-the-only-distribution.md)).
- iOS Simulator through `simctl`, `idb_companion` (live picture, a person's input) and WebDriverAgent (the agent), on a device host outside Docker, `packages/device-host` ([ADR 0033](../adr/0033-ios-simulator-screens-through-a-mac-host.md)).
- Android Emulator, one emulator per screen, each booting a read-only snapshot of one template AVD ([ADR 0046](../adr/0046-android-screens-start-from-a-read-only-snapshot-the-device-host-makes-at-start.md)), arm64 with Hypervisor.framework on the device host; x86_64 with KVM in the container is decided, not built yet. The live picture and a person's input go through the emulator's gRPC API (`@grpc/grpc-js`), with frames encoded to JPEG by `sharp` ([ADR 0048](../adr/0048-android-frames-are-encoded-with-sharp-and-the-emulator-s-gpu-mode-is-a-setting.md)); the agent goes through adb, decided and not built yet ([ADR 0034](../adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)).

Packages: `core` (pure logic), `server` (HTTP, WebSocket, runtime), `drivers/web` (Chromium), `drivers/webkit` (WebKit), `viewer` (browser pages, no dependencies), `sdk-js`, and `examples/playwright-byo`.

## 12. Versioning

- The product version is the `version` in the root `package.json`. Release tags are `v<version>`. Images are published as `:<version>` and `:latest`.
- This spec has its own version in the header. Any change to it goes through an ADR.
- Before 1.0, the API and this spec can change in any release.

## 13. Open questions

A question leaves this table only through an ADR.

| # | Question | Notes |
|---|---|---|
| 1 | The deadlock requirement says "two runs of three screens each, with `kvm` capacity 2". We read each run as `kvm × 2 + web × 1`. Is that the intended reading? | Read literally, with all three screens on `kvm`, the run could never fit in a `{kvm: 2}` pool and would be rejected as unsatisfiable. |
| 2 | Are the hardcoded timeouts right? | Reservation 60 s, grace 10 s, idle 10 minutes, open control page 30 minutes. They are not configurable. Retention is, through `RUN_RETENTION_MINUTES` ([ADR 0045](../adr/0045-settings-for-the-recording-cap-and-how-long-an-ended-run-is-kept.md)). |
