# API

A Korean version is in [api.ko.md](api.ko.md).

The HTTP and WebSocket API of the server. The [spec](spec/SPEC.md#8-httpws-api) is the reference; this page adds what you need to call it. The JS SDK in [`packages/sdk-js`](../packages/sdk-js) wraps the REST part. See [concepts](concepts.md) for runs, tokens and leases.

## Basics

- JSON in, JSON out. Request bodies are limited to 64 KB. An empty body counts as `{}`.
- Every link the server returns starts with `PUBLIC_URL`.
- Authentication is `Authorization: Bearer <token>`. `POST /runs` takes the API key. Every other call takes a token for the run: the `token` that `POST /runs` returns (`run:admin`), or the token from one of the run's links.

## Errors

Every error is `{"error": {"code": "...", "message": "..."}}`. Branch on `code`; the message is for people.

| Status | `code` | When |
|---|---|---|
| 400 | `bad_request` | The body or query is malformed. |
| 401 | `unauthorized` | The key or token is missing, invalid or expired. |
| 403 | `forbidden` | The token is valid but doesn't allow this, or is for another run or screen. |
| 404 | `run_not_found` | No such run. Ended runs are removed after an hour. |
| 404 | `not_found` | No such route. |
| 409 | `invalid_state` | The run or screen isn't in a state that allows this, for example a change to a run that has ended. |
| 413 | `payload_too_large` | The body is over 64 KB. |
| 422 | `unsatisfiable` | A target fits in no pool. |
| 500 | `internal` | A bug. The server logs it. |
| 502 | `bad_gateway` | Only on `/cdp`: the screen's browser refused the connection. |

`lease_held` and `no_lease` exist too, but only arrive over the viewer WebSocket.

## REST

| Route | Auth | Success |
|---|---|---|
| `GET /healthz` | none | `200 {"ok": true}` |
| `POST /runs` | the API key | `202` run with links |
| `GET /runs/:id` | any token for the run | `200` RunView |
| `GET /runs/:id/wait?version=N&timeout_ms=T` | any token for the run | `200` RunView |
| `POST /runs/:id/needs-human` | `run:admin` | `200` RunView |
| `POST /runs/:id/resume` | `run:admin` or `screen:control` | `200` RunView |
| `POST /runs/:id/complete` | `run:admin` | `200` RunView |
| `DELETE /runs/:id` | `run:admin` | `200` RunView, now `cancelled` |
| `GET /b/:runId`, `/v/:screenId`, `/c/:screenId` | none; the page reads `#token=` | the viewer page |
| `GET /assets/:file` | none | the viewer's scripts and stylesheet |

Reads (`GET /runs/:id`, `/wait`) work until the run is removed, an hour after it ended. Changes need a run that hasn't ended, or they get `409 invalid_state`.

### RunView

```json
{
  "id": "…",
  "state": "running",
  "queue_position": null,
  "reason": null,
  "version": 3,
  "screens": [
    { "id": "…", "state": "live", "lease": { "holder": "agent" } }
  ]
}
```

- `state`: `queued`, `reserving`, `booting`, `running`, `needs_human`, `completed`, `failed` or `cancelled`.
- `queue_position`: 1-based while the run waits for room, otherwise `null`.
- `reason`: the reason given to `needs-human`, until the run goes back to `running`. A run that ends while it is `needs_human` keeps it. Otherwise `null`.
- `version`: goes up on every run state change. Use it with `/wait`.
- `screens[].state`: `pending`, `booting`, `live`, `released` or `failed`.
- `screens[].lease`: `{"holder": "agent"}`, or `{"holder": "human", "expires_at": <epoch ms>}`.

### `POST /runs`

```json
{
  "targets": [{ "driver": "web", "start_url": "https://example.com" }],
  "agent": { "type": "external" }
}
```

- `targets`: at least one. `driver` is `"web"`. `pool` is optional; the only pool is `"web"`. `start_url` is optional and must be an absolute URL.
- `agent` and `pause_policy` are optional. If given, they must be `{"type": "external"}` and `"run"`, the only values in v0.1.

The `202` response is a RunView plus the links, returned at once even while the run is queued:

- `token`: the `run:admin` token. Use it as the Bearer token for the run's other calls.
- `board_url`, `view_url`, `control_url`, `connect_url`: the links for the first screen (the board covers the whole run).
- `screens[]`: each screen also has its own `view_url`, `control_url` and `connect_url`.

### `GET /runs/:id/wait`

Long-polls for a change. `version` is required: pass the `version` you have. The call returns the RunView as soon as the run's `version` differs from it, or after `timeout_ms` (default and maximum 30000) with the unchanged RunView. Call it again in a loop. If `version` already differs, it returns at once.

### `POST /runs/:id/needs-human`

Body `{"reason": "..."}`, where `reason` is a string. Moves a `running` run to `needs_human`; from any other state it is `409 invalid_state`. The run goes back to `running` when the human's lease returns to the agent, or on `resume`.

### `POST /runs/:id/resume`, `complete`, `DELETE /runs/:id`

`resume` moves a `needs_human` run back to `running`; on a `running` run it does nothing. `complete` ends a `running` or `needs_human` run as `completed`. `DELETE` cancels a run in any state that hasn't ended. Ending a run stops its screens.

## `WS /cdp/:screenId?token=`

The `connect_url`. A raw CDP WebSocket piped to the screen's Chromium, for `chromium.connectOverCDP(connectUrl)`. It needs the `run:admin` token, a run that hasn't ended and a `live` screen. A refused upgrade gets a plain HTTP error response with the JSON body above. The connection closes when the run ends. While it is open, the run counts as active.

## `WS /ws`: the viewer socket

The viewer pages use this socket for run state, frames, the lease and input. It takes its token only in the first message, never in the URL.

### Client to server

| Message | |
|---|---|
| `{"type": "auth", "token": "..."}` | Must be the first message, within 5 seconds. Any token for the run. |
| `{"type": "lease.acquire", "screenId": "..."}` | Take control of a screen. Needs `screen:control` (or `run:admin`). |
| `{"type": "lease.release", "screenId": "...", "leaseId": "..."}` | Give control back to the agent. |
| `{"type": "input", "screenId": "...", "leaseId": "...", "event": {...}}` | Input to the screen. Only from the socket that holds the lease. |

`event` is one of:

- `{"kind": "mouse", "type": "mousePressed" | "mouseReleased" | "mouseMoved", "x", "y", "button", "clickCount", "modifiers"}`. `button` is `none`, `left`, `middle`, `right`, `back` or `forward`.
- `{"kind": "wheel", "x", "y", "deltaX", "deltaY"}`. Deltas are at most 10000.
- `{"kind": "key", "type": "keyDown" | "keyUp", "key", "code", "text"?, "modifiers"}`
- `{"kind": "text", "text"}`

Coordinates are in the page's CSS pixels and are clamped to the frame. Mouse and wheel input is refused with `invalid_state` until the screen has sent a frame.

### Server to client

| Message | When |
|---|---|
| `{"type": "hello", "scope", "runId", "screenIds", "lease"?}` | After a good `auth`. `lease` is `{screenId, leaseId}` when this token already held a lease and the socket took it over. |
| `{"type": "run", "run": RunView}` | Right after `hello`, then on every change, including lease changes. |
| `{"type": "lease", "screenId", "leaseId"}` | After an acquire, or when this socket takes over its token's lease. |
| `{"type": "frame", "screenId", "data", "metadata": {"deviceWidth", "deviceHeight", "offsetTop", "pageScaleFactor"}}` | A base64 JPEG of a `live` screen. A new viewer gets the latest frame at once. |
| `{"type": "error", "code"}` | A message was refused. The socket stays open, except after `lease_moved`. |

Error `code`s: `unauthorized`, `forbidden`, `lease_held` (someone else holds it), `no_lease` (this socket doesn't hold it), `lease_moved` (a newer tab with the same link took it; this socket is then closed), `bad_message`, `invalid_state`.

A viewer that falls behind (over 1 MiB buffered) skips frames and later gets only the newest one. Frames always arrive in order.

### Close codes

| Code | Meaning |
|---|---|
| `4401` | No valid `auth` within 5 seconds, a token that doesn't work, more than 8 sockets with the same token, or the token expired while connected. |
| `4410` | The run ended. Sent after the final `run` message. |

The server pings every 15 seconds and drops a socket that misses a ping. If that socket held a lease, the lease waits 10 seconds for the same link to reconnect ([concepts](concepts.md#leases)).
