# ADR 0049: An app upload reserves disk for what its zip can unpack to, and only the upload gets a longer time limit

- Status: Accepted
- Date: 2026-12-27
- Issue: #177

## Context

[ADR 0037](0037-an-agent-installs-its-app-by-uploading-it-to-the-screen.md) has the process doing an install count it as "four times its `Content-Length`, plus 1 GiB", and refuse a new one unless 5 GiB stay free beyond that. It also has "Node's own request timeout (300 s by default) raised to match, on the server and on the host".

A security review of the PR that builds the route found two problems:

- **The disk count is wrong for a small zip that unpacks to a lot.** The unpacked app is capped at 2 GiB whatever the upload's size, and `simctl install` copies it once more. A 2 MB zip of 2 GiB of zeros is counted as about 1 GiB but takes about 4 GiB, so two of them can eat into the 5 GiB spare.
- **Node's `requestTimeout` is one setting for the whole server.** Raising it to 11 minutes for the upload gives every other route 11 minutes to receive a body that arrives a byte at a time. Node has no per-request setting.

## Decision

- **A zip reserves its length plus twice the unpacked cap**: the upload, the unpacked app (at most 2 GiB) and `simctl`'s copy of it. **An `.apk` keeps four times its length plus 1 GiB.** A new install is still refused with `409 invalid_state` unless 5 GiB stay free beyond what the installs in progress reserve.
- **Node's `requestTimeout` is turned off (0) on both, and each limits the time itself.** On the server, every request gets 5 minutes, Node's default, for its whole body to arrive, also after it has been answered; past that its connection is closed. An answer sent before the request's body has all arrived closes the connection rather than reading the rest. The app upload's route, once its checks pass, replaces that limit with its own 10 minutes and the slow-upload stop of ADR 0037; a URL that only looks like the upload's but goes to another route keeps the 5 minutes. The device host answers every request but an accepted upload before it reads a byte of the body and closes the connection, so it needs no other limit. Node's `headersTimeout` stays at its default on both.
- The archive reader also refuses a central directory over 64 MiB before reading it (a 20,000-entry `.app`'s is a few MB), and drops the group and others write bits of stored modes.

This replaces, in ADR 0037's bullet "Disk", "counts each install in progress as four times its `Content-Length`, plus 1 GiB" for a zip; and in ADR 0037's bullet "Time", "Node's own request timeout (300 s by default) is raised to match, on the server and on the host". The rest of ADR 0037 stands. The SDK function it names `installApp(screen, path)` is `installApp(sf, run, screenId, path)` in `@screenfarm/sdk/app`, as SPEC §8 says.

## Rationale

- The zip's count follows the cap the reader enforces, not its compressed size, which says nothing about what it unpacks to. The extra reservation is at most 4 GiB per install in progress, and refusing with `409` is cheap for the agent to retry.
- Rejected: counting the unpacked size as entries are written. It would let the reservation grow during an install past what the disk check at the start allowed.
- Rejected: a second HTTP server or port for uploads. It needs a second port to configure and open on both sides for one route.
- Rejected: keeping the server-wide 11 minutes. It widens a slow-body attack on every route to protect one.

## Consequences

- A Mac needs about 9 GiB free to take one iOS upload, whatever its size, and 4 GiB more for each further one in progress.
- The server's request time limit is its own code. Its tests: a request whose body never finishes is closed at the limit; one answered at once (a `401`, or a `404` for an `.../app` path the router sends elsewhere) whose body keeps coming a byte at a time is closed too; the upload isn't closed at that limit. Node's `headersTimeout` still closes a request whose headers never finish, after 60 to 90 seconds.
- Tests: unit tests at the boundary of each reservation (one byte less free is refused), a 64 MiB-plus directory refused, a world-writable entry written `0755`, and the time limits above.
