# ScreenFarm spec

- Status: Draft
- Version: 0.1
- Last updated: 2026-12-09

This is the normative spec. It changes only through an ADR (see [docs/adr/README.md](../adr/README.md)).

A Korean translation is in [SPEC.ko.md](SPEC.ko.md). If the two differ, this file wins.

## 1. Summary

ScreenFarm is a self-hosted service that runs screens for automation agents. A screen is a browser (in v0.1, a headless Chromium) that an agent drives. People can watch any screen live and take control when the agent asks for help.

You start it with `docker compose up`. A script creates a run with one HTTP call and gets four links right away: a board, a view link, a control link, and a `connect_url` for Playwright. The run may wait in a queue until there is room. When the agent gets stuck, it asks for a human, waits, and continues once the human hands control back.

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
2. **A token is the right to *ask* for control. A lease is who holds it *right now*.** Holding a control token does not mean you are in control.
3. **core is pure and deterministic. Clock, ids and signing are injected.** See [Core purity](#core-purity).
4. **Links work before the screen is ready.** `POST /runs` returns every link at once, even when the run is still queued.
5. **Low learning curve: Docker only.** No `docker.sock`, VMs, UDP port ranges or external database. A self-hoster needs to know Docker, a `.env` file and URLs.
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

core methods are synchronous. They change state and return a list of effects (`start_screen`, `stop_screen`, `run_changed`, `run_dropped`, `lease_changed`). The server applies the effects in order. Driver results come back in a later event-loop turn as new core calls. core is never called from inside itself.

## 4. Scope

### v0.1

- Web screens: one headless Chromium per screen, or one headless WebKit (the Safari engine, Playwright's build) per screen.
- An external agent (for example a Playwright script) creates a run, waits until it is `running`, and drives it through `connect_url`.
- Live view and human takeover in the browser: board, view and control pages.
- Runs with several screens across several pools, scheduled by resource demand.
- A JavaScript SDK used from inside this repo, and one example project.
- More view and control links for a run, one per person ([ADR 0015](../adr/0015-one-link-is-one-session-with-one-socket.md)).
- One multi-arch Docker image, configured with environment variables.

### Later

- Android and iOS drivers.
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
- Recording.
- Pausing one screen of a multi-screen run.
- A proxy that blocks agent input during takeover ([ADR 0004](../adr/0004-cooperative-pause-for-human-takeover.md)).
- npm packages, config files and an admin UI ([ADR 0005](../adr/0005-self-hosted-docker-image-is-the-only-distribution.md)).

## 5. Concepts

- A **run** is one job for one agent. It owns one or more screens.
- A **screen** is one browser, started by a driver in a pool. In v0.1 each screen belongs to exactly one run. The model allows a screen to be shared later.
- A **pool** has a capacity, a resource vector such as `{web_slot: 4}` or `{kvm: 2}`, and the drivers it can run. Each screen has a demand (default `{web_slot: 1}`). There are two default pools: `web: {web_slot: N}` for the `web` driver, and `webkit: {webkit_slot: N}` for the `webkit` driver, which exists only when `MAX_WEBKIT_SCREENS` is above 0. A `webkit` screen's demand is `{webkit_slot: 1}` ([ADR 0022](../adr/0022-webkit-screens-through-playwright.md)).
- A **lease** says who controls a screen right now: the agent, or one human.

### Run states

| From | Event | To |
|---|---|---|
| — | submit | `queued` |
| `queued` | the scheduler reserves part of what the run needs | `reserving` |
| `queued`, `reserving` | the scheduler reserves everything | `booting` (screens start) |
| `reserving` | reservation timeout (60 s) | `queued`, at the tail, all reservations returned |
| `booting` | every screen is live | `running` |
| `booting`, `running`, `needs_human` | a screen fails to start or its process exits | `failed` |
| `running` | the agent asks for a human | `needs_human` |
| `needs_human` | a screen's lease returns to the agent (release, expiry, grace over) and no other screen of the run is held by a human, or someone calls resume while no screen is held ([ADR 0016](../adr/0016-a-run-resumes-when-no-screen-is-held.md)) | `running` |
| `running`, `needs_human` | complete | `completed` |
| any non-terminal | cancel | `cancelled` |
| any non-terminal | a person ends it from a control link ([ADR 0027](../adr/0027-a-person-with-the-control-link-can-end-the-run.md)) | `ended_by_human` |
| any non-terminal | no activity for 10 minutes (idle reaping) | `cancelled` |
| terminal | 1 hour after it ended | removed |

`completed`, `failed`, `cancelled` and `ended_by_human` are terminal. Any move to a terminal state stops the run's screens and returns all its resources.

Activity means an API call made with the run's admin token, or an open `/cdp` or `/pw` connection. The SDK long-polls while it waits, so a run that is waiting for a slot or for a human is not reaped.

### Screen states

`pending → booting → live → released`, or `failed` if it can't start or its process exits. When a screen is stopped it is marked `released` first, so its exit is not counted as a failure.

### Lease states

See [Tokens & leases](#7-tokens--leases) for how a lease is bound to a socket ([ADR 0009](../adr/0009-human-lease-bound-to-viewer-websocket.md)).

| From | Event | To |
|---|---|---|
| agent | a human acquires it | human, expires in 10 minutes |
| human (connected) | anyone else acquires it | refused: `lease_held` |
| human (in grace) | a different control token acquires it | refused: `lease_held` |
| human | the bound socket closes or stops answering pings | human, in a 10 s grace |
| human (in grace) | the same control token reconnects | human, same lease, grace cleared |
| human | release, expiry, or grace over | agent |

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

A token looks like `sf1.<base64url(claims JSON)>.<signature>`. The claims are `{v: 1, scp, run, scr?, exp, jti}`. Tokens live 24 hours. core checks the signature and expiry through the injected `verify`. The server signs with HMAC-SHA256 and `TOKEN_SECRET`.

| Scope | Grants |
|---|---|
| `run:admin` (run R) | everything on R |
| `run:view` (run R) | R's state, and viewing every screen of R |
| `screen:control` (screen S) | viewing S, input to S, the lease on S, its run's state, resume, ending its run |
| `screen:view` (screen S) | frames of S, its run's state |

- Reads (run state, `/wait`, frames) work as long as the run exists, including terminal runs during the 1 hour retention.
- Changes (needs-human, resume, complete, cancel, end, lease, input, `/cdp`, `/pw`) need a non-terminal run.
- A token for a run that has been removed gets `run_not_found`.
- Input needs a control or admin token and the current lease bound to the same socket.

Links returned by `POST /runs`:

| Link | Token scope | Where the token goes |
|---|---|---|
| `board_url` (`/b/:runId`) | `run:view` | `#token=` fragment |
| `view_url` (`/v/:screenId`) | `screen:view` | `#token=` fragment |
| `control_url` (`/c/:screenId`) | `screen:control` | `#token=` fragment |
| `connect_url` (`/cdp/:screenId`, or `/pw/:screenId` for a WebKit screen) | `run:admin` | `?token=` query |

Page tokens stay in the fragment so they are not sent to the server or logged. The viewer WebSocket takes its token only in its first message, never in the query. `connect_url` keeps the token in the query so `chromium.connectOverCDP(connect_url)` and `webkit.connect(connect_url)` work with no extra headers.

### Leases

- A human acquires and releases the lease with `/ws` messages. The lease is bound to that socket.
- The server pings every 15 s and terminates a socket that hasn't answered by the next ping.
- If the bound socket closes, the lease enters a 10 s grace.
- A token has one socket ([`/ws` messages](#ws-messages)). A new socket with the same `jti` replaces the old one and takes the binding over at once. The last tab wins.
- A different `jti` can't take over, connected or in grace.
- A lease lasts at most 10 minutes. On expiry, control returns to the agent. A `needs_human` run goes back to `running` once none of its screens is held by a human, so in a run with several screens it waits for every person who took one. A script that is still blocked calls `needsHuman()` again.

## 8. HTTP/WS API

Errors are `{error: {code, message}}`, with the codes in [Error codes](#error-codes). Request bodies are limited to 64 KB; an empty body counts as `{}`. Returned URLs are built from `PUBLIC_URL`, or, when it is unset, from `http://` and the request's `Host` header; a malformed `Host`, or a request carrying `X-Forwarded-Proto`, `X-Forwarded-Host` or `Forwarded`, then gets `400 bad_request` ([ADR 0026](../adr/0026-links-follow-the-request-host-when-public-url-is-unset.md)).

| Method and path | Auth | Request | Response |
|---|---|---|---|
| `GET /healthz` | none | | `200 {ok: true}` |
| `POST /runs` | `Bearer <SCREENFARM_API_KEY>` | `{targets: [{driver: "web" \| "webkit", pool?, start_url?}], agent?: {type: "external"}, pause_policy?: "run"}` | `202` RunView plus `{token, board_url, view_url, control_url, connect_url}`, or `400`, `401`, `422 unsatisfiable` |
| `GET /runs/:id` | Bearer, any token for the run (terminal OK) | | `200 RunView`, or `404 run_not_found` |
| `GET /runs/:id/wait?version=&timeout_ms=` | Bearer, any token for the run (terminal OK) | | `200 RunView`, see below |
| `POST /runs/:id/needs-human` | `run:admin` | `{reason}` | `200 RunView`, or `409 invalid_state` unless `running` |
| `POST /runs/:id/resume` | `run:admin` or `screen:control` | | `200 RunView`. No change if `running`. `409 lease_held` while a human holds a screen of the run. `409 invalid_state` unless `running` or `needs_human` |
| `POST /runs/:id/complete` | `run:admin` | | `200 RunView` |
| `DELETE /runs/:id` | `run:admin` | | `200 RunView` (cancelled) |
| `POST /runs/:id/end` | `run:admin` or `screen:control` | | `200 RunView` (`ended_by_human`). The whole run ends, every screen stops ([ADR 0027](../adr/0027-a-person-with-the-control-link-can-end-the-run.md)) |
| `POST /runs/:id/links` | `run:admin` | `{scope, screen_id?}` | `201 {url, scope, screen_id?}`, see below |
| `GET /b/:runId`, `/v/:screenId`, `/c/:screenId`, `/assets/*` | none (token in the fragment) | | viewer pages |
| `WS /ws` | first message | see below | see below |
| `WS /cdp/:screenId?token=` | `run:admin`, run not terminal, screen live | raw CDP | raw CDP, bridged to the screen's Chromium over its DevTools pipe. A call on a session the connection didn't attach is refused. A refused upgrade gets an HTTP error response. |
| `WS /pw/:screenId?token=` | `run:admin`, run not terminal, screen live | the Playwright protocol | the Playwright protocol, bridged unfiltered to the screen's WebKit. A refused upgrade gets an HTTP error response. |

- `POST /runs`: `agent` and `pause_policy` may be left out. If present, they must have the values shown, the only ones in v0.1. `targets` has 1 to 16 items. `start_url` must be an absolute URL. The top-level links are the first screen's (the board covers the run), and each item of `screens` also has its own `view_url`, `control_url` and `connect_url`.
- `WS /cdp`: the agent attaches with Playwright's `chromium.connectOverCDP(connect_url)` or any CDP client. Messages are passed through one for one, and a message that holds a NUL byte closes the socket. A screen takes one `/cdp` connection at a time: a new one replaces the one before it, which is closed. When the connection closes, its sessions are detached, the browser contexts it created are disposed, auto-attach, target discovery, request interception, permission grants and ignored certificate errors are turned off, and downloads are denied again ([ADR 0025](../adr/0025-web-screens-serve-devtools-over-a-pipe.md)).
- `WS /pw`: the agent attaches with `webkit.connect(connect_url)`, using the same Playwright major.minor version as the server. Messages are passed through one for one; a message that holds a NUL byte closes the socket. `/pw` on a screen of another driver, and `/cdp` on a WebKit screen, get `404 not_found`.
- `POST /runs/:id/links` issues one more link with a new token (a fresh `jti`). `scope` is `run:view`, `screen:view` or `screen:control`. The link is built like the links of `POST /runs`: `/b/:runId` for `run:view`, `/v/:screenId` and `/c/:screenId` for the screen scopes. `screen_id` is required for the screen scopes and not allowed for `run:view` (`400`). A screen of another run gets `403 forbidden`, and a terminal run `409 invalid_state`. The new token expires no later than the admin token that asked for it. Give each person their own link: a link is one session ([`/ws` messages](#ws-messages)).
- `/wait`: `version` is required. The call returns as soon as the run's `version` differs from it, at once if it already does, or after `timeout_ms` (default and maximum 30000) with the unchanged RunView.

`RunView` is `{id, state, queue_position, reason, version, screens: [{id, state, lease: {holder, expires_at?}}]}`.

- `queue_position` is set while the run is `queued` or `reserving`, otherwise `null`.
- `reason` is the one given to needs-human. It is cleared when the run goes back to `running`, and stays on a run that ended while `needs_human`. Otherwise `null`.
- `version` goes up on every change of the run's state.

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
| `invalid_state` | 409 | yes | The run or screen isn't in a state that allows this. |
| `lease_held` | 409 | yes | Someone else holds the lease. |
| `no_lease` | 409 | yes | The caller doesn't hold the lease, or not on this socket. |
| `input_busy` | | yes | The screen already has 32 inputs in flight, or its browser has stopped taking them. Input was dropped. |
| `payload_too_large` | 413 | | The body is over 64 KB. |
| `unsatisfiable` | 422 | | The run can't fit in the pools, even when they are empty. |
| `internal` | 500 | | A server bug. |
| `bad_gateway` | 502 | | `/cdp` and `/pw` only: the screen's browser refused the connection. |

`POST /runs/:id/resume` returns `lease_held`. `no_lease` has an HTTP status for completeness; no REST route returns it.

### `/ws` messages

Client to server:

- `{type: "auth", token}`: must be the first message, within 5 s. Any token for the run. A token has one authenticated socket: a newer one replaces it, and the older one is closed with `4409` before the newer one gets `hello`.
- `{type: "lease.acquire", screenId}`
- `{type: "lease.release", screenId, leaseId}`
- `{type: "input", screenId, leaseId, event}`, where `event` is one of:
  - `{kind: "mouse", type: "mousePressed" | "mouseReleased" | "mouseMoved", x, y, button, clickCount, modifiers}`
  - `{kind: "wheel", x, y, deltaX, deltaY}`
  - `{kind: "key", type: "keyDown" | "keyUp", key, code, text?, modifiers}`
  - `{kind: "text", text}`

Mouse coordinates are in the page's CSS pixels. The server clamps them to the size of the screen's latest frame, so mouse and wheel input before the first frame gets `invalid_state`. A screen has at most 32 inputs in flight, from when the server hands one to the browser until the browser answers it or 30 s pass. An input past that is dropped and gets `input_busy`. So does input the browser has stopped taking, with at most one `input_busy` a second ([ADR 0021](../adr/0021-at-most-32-inputs-in-flight-per-screen.md)).

Server to client:

- `{type: "hello", scope, runId, screenIds}`: after a successful auth. Includes `lease: {screenId, leaseId}` when this socket took over its token's lease: one in grace, or one held by the socket it replaced ([§7](#leases)).
- `{type: "run", run: RunView}`: right after `hello`, then on every change, lease changes included.
- `{type: "presence", screens: [{screenId, watching}]}`: right after the first `run`, then when the counts change, at most once every 250 ms per run ([ADR 0017](../adr/0017-presence-is-a-count-per-screen.md)). `watching` is the number of authenticated sockets that can see the screen, this one included: a run-scoped socket counts for every screen of the run, a screen-scoped socket for its own screen. Only the screens this socket can see are listed. Counts only, no identities. Presence doesn't change the run's `version` and doesn't wake `/wait`. Whether a person is in control is the `run` message's `lease.holder`.
- `{type: "lease", screenId, leaseId}`: after an acquire or a takeover.
- `{type: "frame", screenId, data, metadata: {deviceWidth, deviceHeight, offsetTop, pageScaleFactor}}`: `data` is a base64 JPEG.
- `{type: "error", code}`: one of the codes marked `/ws` above.

| Close code | When |
|---|---|
| `4401` | Auth fails or doesn't arrive within 5 s, or the token expired while connected (checked at each ping). |
| `4409` | A newer socket authenticated with the same token and replaced this one. It took over the token's lease, if any. Don't reconnect: that would take the session back. |
| `4410` | The run ended. Sent after the final `run` message. |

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
| `CHROMIUM_PATH` | `chromium` (image: `/usr/bin/chromium`) | Chromium binary started for each screen. The image sets it. ([ADR 0010](../adr/0010-chromium-path-and-data-dir-are-image-level-settings.md)) |
| `DATA_DIR` | the OS temp directory (image: `/tmp/screenfarm`) | Each start creates its own directory under it for the screens' browser profiles and removes it on shutdown. The image sets it. |

Timeouts are constants in code, not settings: reservation 60 s, lease 10 minutes, reconnect grace 10 s, idle reaping 10 minutes, terminal retention 1 hour, token lifetime 24 hours.

## 10. Limitations

- **One instance is a single trust domain.** Anyone holding a `connect_url` effectively has the container user's access: the server's environment (including the API key and `TOKEN_SECRET`), the generated API key file, other screens' browser profiles, and the container filesystem through `file://`. Treat `connect_url` like a password. A `connect_url` holder of a WebKit screen can also use Playwright's local-file features, reading and writing files as the container user: the same trust domain. Run separate instances for people who don't trust each other. ([ADR 0002](../adr/0002-per-screen-chromium-process-isolation-in-one-container.md), [ADR 0022](../adr/0022-webkit-screens-through-playwright.md))
- **Chromium runs without its sandbox (`--no-sandbox`).** A renderer exploit on any page a screen loads reaches the whole instance, the same as a `connect_url` holder: the server's environment, other screens' profiles and the container filesystem. Only browse sites you'd trust with the instance's secrets, or run one instance per trust domain. ([ADR 0011](../adr/0011-chromium-runs-without-its-sandbox.md))
- **Without an exploit, a page can still send blind requests to the host's loopback ports.** That includes the server: the request goes out, but the page can't read the answer, and gets nothing from the server without a token. It can tell open ports from closed ones. Screens serve DevTools on no port, so a page can't reach any screen's DevTools ([ADR 0020](../adr/0020-what-a-page-in-a-screen-can-reach-without-an-exploit.md), [ADR 0025](../adr/0025-web-screens-serve-devtools-over-a-pipe.md)).
- **A WebKit screen listens on no TCP port.** Its agent connection is a Unix socket behind `/pw`, so a page in another screen can't reach it. Its web process runs without a sandbox, like Chromium's. ([ADR 0022](../adr/0022-webkit-screens-through-playwright.md))
- **A WebKit agent's Playwright version is tied to the server's.** It must use the same Playwright major.minor as the server, so a Playwright upgrade in the image is a breaking change for WebKit agents. ([ADR 0022](../adr/0022-webkit-screens-through-playwright.md))
- **A restart loses everything.** All runs end and all links stop working. ([ADR 0003](../adr/0003-in-memory-single-process-state.md))
- **Pausing is cooperative.** During a takeover the agent can still send input over `connect_url`. ScreenFarm doesn't block it. ([ADR 0004](../adr/0004-cooperative-pause-for-human-takeover.md))
- **`connect_url` carries its token in the query.** Proxies and access logs may record it. Configure your proxy not to log `/cdp` and `/pw` query strings. The token stops working for changes once the run ends.
- **The live view shows the newest open page.** When a popup or a new tab opens, the live view and a person's input move to it; when it closes, they move back. On WebKit, pages in a browser context the agent creates itself are not shown. ([ADR 0028](../adr/0028-the-live-view-follows-the-newest-page.md))
- **Downloads are denied in the default browser context only.** An agent can create a new context and allow them.
- **Idle runs are cancelled after 10 minutes, and ended runs are removed after 1 hour.**
- **A human lease lasts at most 10 minutes.** After that the agent gets control back, even if the human isn't done.

## 11. Technology

- TypeScript on Node 26 ([ADR 0006](../adr/0006-node-26.md)).
- npm workspaces, Biome, Vitest, `tsc -b`, and `node:http` with `ws` ([ADR 0007](../adr/0007-npm-workspaces-biome-vitest-node-http-ws.md)).
- Chromium, one process and profile per screen, in one container ([ADR 0002](../adr/0002-per-screen-chromium-process-isolation-in-one-container.md)).
- WebKit through Playwright (`playwright-core`, WebKit's WPE port on Linux), one process and profile per screen ([ADR 0022](../adr/0022-webkit-screens-through-playwright.md)).
- Live view: CDP screencast relayed over one WebSocket ([ADR 0001](../adr/0001-cdp-screencast-for-live-view.md)).
- State in memory, one process ([ADR 0003](../adr/0003-in-memory-single-process-state.md)).
- Distributed only as a multi-arch Docker image at `ghcr.io/seungdeok/screenfarm` ([ADR 0005](../adr/0005-self-hosted-docker-image-is-the-only-distribution.md)).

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
| 2 | Are the hardcoded timeouts right? | Reservation 60 s, lease 10 minutes, grace 10 s, idle 10 minutes, retention 1 hour. They are not configurable. |
