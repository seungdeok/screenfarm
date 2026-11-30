# ADR 0015: One link is one session with one socket, and the run's admin can issue more links

- Status: Accepted
- Date: 2026-11-30
- Issue: #49

## Context

[ADR 0012](0012-the-spec-follows-the-api-as-built.md) item 7 recorded the `/ws` limit of up to 8 authenticated sockets per token. More were closed with `4401`. A `board_url` or `view_url` is one token, so a link shared in a team channel worked for 8 people. The 9th got `4401`, and the page said the link was invalid or expired. That was the wrong reason.

Raising the limit for view links would keep a link shared by an unknown number of people. Nobody could tell who is watching, or take one person's access away. The lease already works per person: [ADR 0009](0009-human-lease-bound-to-viewer-websocket.md) binds it to one socket, and the last tab wins. [SPEC §4](../spec/SPEC.md#later) listed "an API to issue more view and control links" as later work, so there was no way to give each person their own link.

## Decision

- **One token, one socket.** A token (its `jti`) has at most one authenticated `/ws` socket, for every scope. When a socket authenticates with a token that already has one, the newer socket wins. The older socket is closed with the new close code `4409` before the newer one gets `hello`. This is ADR 0009's "last tab wins", now for every socket and not only for the lease.
- **The lease follows the newest socket.** A control token's lease moves to the new socket, which gets `hello.lease`. If the replaced socket held it outside its grace, the binding just moves. Nothing changes for the other viewers, so they get no `run` message. The replaced socket gets only the `4409` close. The `lease_moved` error is removed, because no other socket of the same token can be open to receive it. For the same reason, the server no longer looks for another open socket of the same token when the bound one closes. The lease goes straight into its 10 s grace.
- **The viewer page stops on `4409`.** It shows "This link was opened somewhere else. Reload to take it back." and doesn't reconnect, so two tabs don't keep taking the session from each other. A reload takes it back on purpose.
- **The page retries a lost connection only within 10 s.** It retries for the 10 s from when the connection dropped, which is the server's lease grace. After that it stops and shows "Connection lost. Reload to reconnect.", so a stale tab never takes the link back from a newer one.
- **More links.** `POST /runs/:id/links` with `run:admin` and the body `{scope: "run:view" | "screen:view" | "screen:control", screen_id?}`:
  - `screen_id` is required for the screen scopes and not allowed for `run:view` (`400 bad_request`). A screen that isn't the run's gets `403 forbidden`, as it would in a token.
  - Other tokens get `403 forbidden`, and a terminal run gets `409 invalid_state`, as with the other changes to a run.
  - The new token expires 24 hours after issue, or when the admin token that asked for it expires, whichever is sooner. A link never outlives the token that made it.
  - It answers `201 {url, scope, screen_id?}`. The URL is built like the links of `POST /runs` (`/b/:runId`, `/v/:screenId` or `/c/:screenId`, with the token in the `#token=` fragment). Every call issues a new token with a fresh `jti`, so every link is its own session.
  - The SDK gets `createLink(run, {scope, screenId?})`, which returns the URL.
- SPEC §4 moves "an API to issue more view and control links" from Later into v0.1.
- The global limit of 1000 open sockets stays. `4401` stays for failed auth and expired tokens.

## Rationale

- One link per person makes each viewer accountable to a link the script handed out. The question "who is watching" (#50) gets a meaningful answer, and closing a run still ends every link.
- The abuse bound gets tighter: a leaked link costs one socket, not 8. The cost of many viewers is now spent only on links the run's admin issued on purpose.
- The newer socket wins, not the older, because the person reloading or moving to another device is the one present. That is the rule the lease already follows. Refusing the newer socket would lock a person out of their own link after a network change, until the old socket's ping timed out.
- One close code, without `lease_moved` before it, gives the page one reason to show and one rule: don't come back. Sending both would tell the same page twice that it lost the session, and its two handlers would race.
- Rejected: raising the per-token limit for view links. It keeps one unaccountable link for a crowd, and the "too many" error comes back at whatever number we pick.
- Rejected: links that the server mints on its own for each visitor of a shared link. That makes a shared link a credential that creates credentials.

## Consequences

- A script that wants to share a run with several people issues one link per person. `board_url`, `view_url` and `control_url` from `POST /runs` are still one link each.
- Opening your own link in a second tab moves the session there, and the first tab says so and stays put.
- A tab that loses its connection gets 10 s to come back. Within those 10 s it is the newest socket of the link when it reconnects, so it wins, even over a tab opened meanwhile. That is by design: it is the person getting their session back through a blip. After 10 s the tab gives up, and only a reload, a deliberate act, takes the link back.
- `lease_moved` is gone from the `/ws` error codes. A client that handled it sees `4409` instead.
- ADR 0009's "the old socket gets `lease_moved`" and ADR 0012 items 6 and 7 (another open tab of the same token, the limit of 8 per token) no longer apply. Their status lines stay as they are, because the rest of each still holds.
