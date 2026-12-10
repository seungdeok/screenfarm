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
  "version": 2,
  "screens": [
    { "id": "…", "state": "booting", "lease": { "holder": "agent" },
      "view_url": "…", "control_url": "…", "connect_url": "…" }
  ],
  "token": "sf1.…",
  "board_url": "http://localhost:8080/b/…#token=…",
  "view_url": "…",
  "control_url": "…",
  "connect_url": "ws://localhost:8080/cdp/…?token=…"
}
```

To wait for `running`, long-poll `/wait` with the `version` you have, and loop until the state is the one you want:

```sh
curl -s "http://localhost:8080/runs/$ID/wait?version=2" -H "Authorization: Bearer $TOKEN"
```

Each call returns as soon as the version changes, or after 30 seconds with the same RunView. A call made with the `run:admin` token also counts as activity, so a run you are waiting on isn't cancelled for being idle.

Then attach Playwright with `chromium.connectOverCDP(connect_url)`. For a WebKit screen (`"driver": "webkit"`), use `webkit.connect(connect_url)` with the server's Playwright major.minor version ([§8](spec/SPEC.md#8-httpws-api)). End the run with `POST /runs/:id/complete` or `DELETE /runs/:id`. A person with `control_url` can end it too (`POST /runs/:id/end`), and the run becomes `ended_by_human`.

## Ask for a person

1. `POST /runs/:id/needs-human` with `{"reason": "..."}`. The run becomes `needs_human`.
2. Give a person `control_url`. The page takes the lease, sends their input, and releases the lease when they press **Done**.
3. Releasing the lease, or its 10-minute expiry, moves the run back to `running`. In a run with several screens, that happens when the last person lets go. Wait for it with `/wait`.

`POST /runs/:id/resume` moves it back too, if nobody took a screen. While someone holds one, it answers `409 lease_held`. The SDK's `needsHuman` does steps 1 and 3.

## Give each person their own link

A link is one session with one socket. If the same link is opened again, the newer tab takes over and the older one closes with `4409` and says so. To share a run with several people, issue one link per person with the run's admin token:

```sh
curl -s -X POST "http://localhost:8080/runs/$ID/links" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"scope": "screen:control", "screen_id": "'"$SCREEN_ID"'"}'
```

The `201` answer is `{"url": "http://localhost:8080/c/…#token=…", "scope": "screen:control", "screen_id": "…"}`. `scope` can also be `screen:view` (with `screen_id`) or `run:view` (without it, for a board link). The SDK's `createLink` does the same. The rules are in [SPEC §8](spec/SPEC.md#8-httpws-api).

## The viewer WebSocket

The viewer pages use `WS /ws`. You only need it to build your own viewer, or to play the human in a test, as [`examples/playwright-byo/src/human.ts`](../examples/playwright-byo/src/human.ts) does. A session looks like this:

```text
→ {"type": "auth", "token": "<control token>"}
← {"type": "hello", "scope": "screen:control", "runId": "…", "screenIds": ["…"]}
← {"type": "run", "run": {…}}
← {"type": "frame", "screenId": "…", "data": "<base64 JPEG>", "metadata": {…}}
→ {"type": "lease.acquire", "screenId": "…"}
← {"type": "lease", "screenId": "…", "leaseId": "…"}
→ {"type": "input", "screenId": "…", "leaseId": "…", "event": {"kind": "text", "text": "123456"}}
→ {"type": "lease.release", "screenId": "…", "leaseId": "…"}
← {"type": "run", "run": {…}}
```

The token goes in the first message, never in the URL. Every message, error code, close code and limit is in [`/ws` messages](spec/SPEC.md#ws-messages).
