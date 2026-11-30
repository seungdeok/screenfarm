# ADR 0019: Sockets waiting for auth have their own small cap, and the oldest one makes room

- Status: Accepted
- Date: 2026-11-30
- Issue: #60

## Context

[SPEC §8](../spec/SPEC.md#ws-messages) caps `/ws` at 1000 open sockets in all, and a socket counts from the moment it is upgraded, before it authenticates. A socket that never sends `auth` holds its slot for about 6 s: the 5 s auth deadline plus the 1 s the server waits for the close handshake. A client with no credentials could keep 1000 idle sockets open by reopening them as they expire. Every viewer of every run would then be terminated on connect, before it can send its token.

The token can't be checked any earlier. It is in the first message, never in the URL ([§7](../spec/SPEC.md#tokens)), so before that message the server can't tell a viewer from an attacker.

## Decision

- **Two caps instead of one.**
  - At most 1000 authenticated sockets. Only a valid token can take one of these slots. Since [ADR 0015](0015-one-link-is-one-session-with-one-socket.md) each token has at most one open socket.
    - Sockets still closing count against the cap too. An old socket gets up to 1 s to finish closing after `4409` or a failed auth.
    - The one exception: the open socket that this auth replaces. A link reconnecting doesn't count twice.
    - A token may have at most one socket still closing. While it does, another auth with that token is refused. Otherwise a link that reconnects faster than its closes finish would pile up closing sockets and crowd out every other link.
    - A refused auth is terminated without a close code.
  - At most 100 sockets waiting for `auth` (`ViewerLimits.maxPending`, injectable like `maxSockets`).
- **The oldest waiting socket makes room.** When a socket opens while 100 are waiting, the one that has waited longest is terminated, and the new one is accepted. A socket counts as waiting until it authenticates or its connection is gone, including the second it may spend closing after a failed auth.
- The 5 s auth deadline stays.
- When the authenticated cap refuses an auth or the waiting room evicts a socket, the server logs it, at most once every 10 s. The line has only counts: how many auths were refused and how many waiting sockets were evicted since the last line. So an operator can tell a flood from ordinary churn.

## Rationale

- With a separate authenticated pool, idle sockets can no longer take a slot a viewer needs after auth. They can only compete for the waiting room.
- Making the oldest waiting socket go, instead of refusing the newest, means a crowd of idle sockets can't keep a viewer out. A real viewer sends `auth` as soon as its socket opens, so it waits one round trip. To evict it, an attacker would have to open 100 new sockets within that round trip, again and again. Refusing new sockets instead would let 100 idle ones, each refreshed every 6 s, lock everyone out at about 17 connections a second.
- 100 is far more than viewers need at once, since each waits only one round trip. It also bounds what unauthenticated clients can hold to 100 sockets with no run state, against 1000 authenticated ones.
- After a server restart, many pages may reconnect at once. If more than 100 open within one round trip, the oldest are evicted before they authenticate. The page retries a lost connection for 10 s (ADR 0015), so they come back within a few seconds.
- Rejected: a shorter auth deadline alone. It shortens how long an idle socket holds a slot, but the attacker just reopens faster. It would also hurt slow networks, and it adds nothing once the oldest socket is evicted.
- Rejected: reserving part of the one cap for authenticated sockets. Only authenticated sockets can be told apart, and only after auth. So the reservation would be exactly the two caps above, with more arithmetic.
- Rejected: a cap per client IP. Behind a reverse proxy every client has the proxy's address, and the server doesn't trust forwarded headers.

## Consequences

- The server holds at most about 1100 `/ws` sockets: 1000 authenticated (counting closing ones) and 100 waiting. Each auth can add one replaced socket that is still closing, for at most 1 s.
- A page reloaded twice within the second its old socket takes to close is refused once, and its retry gets in.
- An attacker with enough bandwidth to open 100 sockets per round trip can still delay a viewer's connect. The viewer page retries, and that kind of flood belongs at the reverse proxy or firewall.
- [SPEC §8](../spec/SPEC.md#ws-messages) states both caps and the eviction.
