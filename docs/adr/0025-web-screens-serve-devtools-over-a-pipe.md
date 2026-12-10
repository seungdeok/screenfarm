# ADR 0025: Web screens serve DevTools over a pipe, shared by the driver and one agent

- Status: Accepted
- Date: 2026-12-10
- Issue: #65

## Context

[ADR 0020](0020-what-a-page-in-a-screen-can-reach-without-an-exploit.md) found that every web screen's Chromium serves DevTools on a `127.0.0.1` TCP port. A page with no exploit can't read it or open its WebSocket, but it can send blind requests to it, and `GET /json/close/<id>` and `/json/activate/<id>` act on such a request if the page knows a target id. A page can also find the port by scanning loopback. ADR 0020 named the fix and left it for later: take DevTools off TCP with `--remote-debugging-pipe`.

A pipe has one end. The driver needs DevTools for its screencast and input, and the agent's `/cdp` connection needs it for Playwright's `connectOverCDP`. Over TCP each had its own connection, and Chromium undid everything a connection had set up when it closed. On one pipe, both share a connection, and nothing is undone on its own.

## Decision

- Chromium runs with `--remote-debugging-pipe` and no `--remote-debugging-port`. It listens on no TCP port.
- The web driver owns the pipe and shares its one connection through a multiplexer:
  - Each client speaks CDP as if it had the browser to itself. Calls get pipe-wide ids, and each reply goes back to its caller with the caller's own id.
  - A session's messages go only to the client that attached it. `Target.attachedToTarget` for an `attachToTarget` call goes to that caller (Chromium sends the event before the reply). A session the multiplexer didn't see attached is the agent's, since only an agent turns on auto-attach.
  - An agent may name only sessions it attached, as a message's `sessionId` or in a `Target` call's params. Anything else gets Chromium's "Session with given id not found" error and never reaches the browser. `Target.detachFromTarget` by target id goes to the agent's own session on that target, so an agent can't detach the driver's.
  - Browser-level events go to every client.
- Agents reach the multiplexer through a Unix socket in a `0700` directory the driver creates under `/tmp` (a socket path is capped near 104 bytes, so it can't sit in the profile). Messages on it are NUL-ended JSON, the same framing as WebKit's socket, so the server's `/cdp` bridges to it the same way as `/pw` ([ADR 0022](0022-webkit-screens-through-playwright.md)): one WebSocket text message for one CDP message, a message that holds a NUL byte closes the socket.
- One agent connection per screen at a time. A new `/cdp` connection replaces the one before it, which is closed. A reconnect is then never locked out by a connection that hasn't noticed it is dead.
- When an agent leaves, the multiplexer undoes what a closed TCP connection used to: it detaches the agent's sessions, disposes the browser contexts it created, turns auto-attach and target discovery off, turns browser-wide request interception off, resets permissions, stops ignoring certificate errors, and denies downloads again. Replies and auto-attached sessions still on their way from the agent that left are cleaned up when they arrive, and never reach the next agent.
- Limits: an agent is cut off once 64 MiB is waiting for it, so it can't stall the driver's screencast and input on the shared pipe, and once it has 10,000 calls without a reply.

This supersedes the first two bullets of ADR 0020's decision. Its findings about the server (blind requests, `/ws`, CORS, tokens) still hold.

## Rationale

- With no TCP listener, there is nothing a page can send a request to, so the blind-request gap is closed instead of argued about. The Unix socket is out of a page's reach: browsers can't open one, and its directory is `0700`.
- The agent shares the pipe's connection instead of getting its own browser session (`Target.attachToBrowserTarget`). Detaching such a session would undo everything by itself, but Chromium doesn't auto-attach existing pages to it, and Playwright's `connectOverCDP` needs that. So the multiplexer undoes a known list instead.
- One agent at a time keeps routing exact. With two agents on one connection, an auto-attached session could belong to either. No supported flow uses two `/cdp` connections to one screen, and the newest one wins so that a reconnect always works.
- Reusing the `/pw` bridge removes the raw HTTP upgrade forwarding from the server, so there's one way to bridge an agent instead of two.
- Rejected: a network namespace or a firewall rule per screen. They need privileges the container doesn't have and don't work outside Linux.
- Rejected: a filtering proxy in front of TCP DevTools. The port would still be there to scan and send requests to.

## Consequences

- `page-reach.e2e.test.ts` checks that a screen has no `DevToolsActivePort`, which Chromium writes only when it listens on TCP. The driver's e2e checks that Chromium's processes listen on no TCP port.
- SPEC §8 says `/cdp` is bridged message by message and takes one connection per screen. SPEC §10 no longer lists other screens' DevTools among what a page can reach.
- The multiplexer is new code on a trust boundary between the driver and the agent. Its routing and cleanup have unit tests, and an e2e test shows that an agent that leaves with request interception on (on the page and browser-wide) and a permission granted leaves neither behind.
- Browser-wide state outside that list, such as a running trace or `Target.exposeDevToolsProtocol` on a page, outlives an agent until the screen ends. The run's own next agent or its humans may meet it, never another run.
- The server now parses each CDP message on its way through (it used to pipe bytes). A very large message, up to the bridge's 72 MiB cap from an agent, costs the server's main thread time. Only the run's own agent can send one.
- A second agent on the same screen closes the first, where TCP allowed both.
