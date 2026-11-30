# ADR 0012: The spec follows the HTTP/WS API as built, and tests pin its tables to the code

- Status: Accepted
- Date: 2026-11-30
- Issue: #40

## Context

Writing the API docs (#39) turned up ten places where the server and [SPEC §5, §7 and §8](../spec/SPEC.md#8-httpws-api) disagree. In each case the code does something the spec doesn't mention, or says differently. The spec is the contract, so each gap needs a decision: the spec follows the code, or the code changes. Nothing stopped the gaps from appearing, so something has to stop the next ones.

## Decision

The spec follows the code in all ten cases. In item 9 the code also changes, for one state it got wrong:

1. `POST /runs`: `agent` and `pause_policy` are optional, and only checked when present. Both have exactly one allowed value in v0.1, so requiring them would only add noise to every call.
2. The `POST /runs` 202 body is a full RunView plus `token` and the links, and every item of `screens[]` carries its own `view_url`, `control_url` and `connect_url`. A multi-screen run needs a link set per screen; the top-level links are the first screen's.
3. needs-human, resume, complete and `DELETE` answer `200` with the RunView, so a caller sees the new state without another request.
4. `/wait`: `version` is required (`400` without it), the call returns at once if the run's version already differs, and `timeout_ms` defaults to and is capped at 30000. Without a version there is nothing to wait for a change from.
5. The HTTP error codes `bad_request` (400), `not_found` (404), `payload_too_large` (413), `internal` (500) and `bad_gateway` (502, a `/cdp` upgrade the screen's browser refused) join the spec. The spec gets one table of every error code, its HTTP status and whether `/ws` sends it.
6. `hello.lease` is sent whenever the new socket takes over its token's lease: during the grace, and also when another open tab of the same token holds it. This is the "last tab wins" rule of [ADR 0009](0009-human-lease-bound-to-viewer-websocket.md) applied at auth time.
7. `/ws` limits: at most 8 authenticated sockets per token (more are closed with `4401`), 1000 sockets in total (more are terminated), a token that expires while connected is closed with `4401` at the next ping, and a socket more than 4 MiB behind on control messages is terminated. These cap what one leaked link can cost the server.
8. Mouse and wheel input before the screen's first frame gets `invalid_state`. Coordinates are clamped to the frame size, so without a frame there is nothing to clamp to.
9. `resume` on a `running` run is a no-op `200`, because a lease returning to the agent may already have resumed it, and a script's own `resume` shouldn't fail. On any state other than `running` and `needs_human` it is `409 invalid_state`. **This one changes the code:** `resume` used to move a `booting` run to `running` before its screens were live, because the transition table allows `booting → running` for the screens going live. Core now only resumes a `needs_human` run.
10. `reason` stays on a run that ends while `needs_human`, and is cleared only when the run goes back to `running`. It records why the run was waiting when it ended.

To keep them together:

- `test/spec.test.ts` reads the spec's error code table, close code table and route table, and checks them against `ERROR_STATUS` (`packages/server/src/http.ts`), `WS_ERROR_CODES` and `CLOSE_CODES` (`packages/server/src/viewer.ts`), and a running server. HTTP error replies are typed against `ERROR_STATUS`, so a new HTTP code can't be sent without being listed. On `/ws` the typed path is `sendError`; a raw message or close code can still bypass it, so the test is what catches drift there.
- `AGENTS.md` gets a working rule: read the spec section first, and a PR that finds code and spec disagreeing fixes one of them.

## Rationale

- Changing the behaviour the spec now records would break the SDK, the viewer or scripts already written against the server, for no gain we could name. The booting case of item 9 is different: it reported a run as `running` while its screens were still starting, so `connect_url` failed, and nothing can rely on that.
- Pinning the facts that are already structured (codes, statuses, routes) in a test is cheap and catches the most common drift. Prose such as state rules stays a review concern; a test that matched sentences would break on every rewording.

## Consequences

- The spec's §8 is longer, and `docs/api.md` links to it instead of restating the tables.
- Adding an error code, a close code or a route means updating the spec table in the same PR, or CI fails.
- The route check is one-way: it catches a spec route the server doesn't handle, not a server route missing from the spec.
