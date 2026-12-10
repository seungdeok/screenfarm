# ADR 0035: The multiplexer tells an attach from an auto-attach to the same target by the reply's session

- Status: Accepted
- Date: 2026-12-11
- Issue: #153

## Context

[ADR 0025](0025-web-screens-serve-devtools-over-a-pipe.md) routes `Target.attachedToTarget` for an `attachToTarget` call to that caller, since Chromium sends the event before the reply, and gives any other new session to the agent, since only an agent turns on auto-attach. The multiplexer matched the event to the call by target id.

Since [ADR 0028](0028-the-live-view-follows-the-newest-page.md) the driver attaches to every new page. With a Playwright agent (`connectOverCDP` turns on auto-attach with `waitForDebuggerOnStart`), a popup gets two sessions while the driver's attach is pending: the agent's auto-attach and the driver's own. Measured on Chrome for Testing 159, both events came before the driver's reply, the agent's first. Both matched the driver's call by target id, so Playwright never saw its session for the popup, the popup stayed paused, and `window.open` in the page never returned. ADR 0028 says the driver's discovery and attach don't change when or how the agent's pages start; this broke that.

## Decision

**A new session on a target that an `attachToTarget` call is attaching to is held, with every message on it, until the reply.**

- The session the reply names goes to the caller, ahead of the reply, as Chromium sent it.
- Once no attach to that target is pending, any other held session is an auto-attach. It goes to the agent that was connected when its event arrived; if that agent has left, it is detached, as in ADR 0025.
- Two clients attaching to the same target at once each get their own session.

This replaces the ADR 0025 rule that the event for an `attachToTarget` call is the first one for its target.

## Rationale

- **`waitingForDebugger` in the event** tells a paused auto-attach from an explicit attach, but not an auto-attach without `waitForDebuggerOnStart`, which a plain CDP client may use.
- **The driver auto-attaching instead of attaching** would pause new pages on the driver's side too, and the multiplexer still couldn't tell whose an auto-attached session is (ADR 0028).
- The reply's `sessionId` is the one exact link between a call and its session.

## Consequences

- A Playwright agent gets popups the page opens, and the live view follows them as before.
- The agent's auto-attach for a page the driver attaches to arrives after the driver's attach reply instead of right away: one round trip on the pipe. The page is paused until the agent resumes it either way.
- Messages on a child session of a held session, sent before the held one is released, are dropped like any message on a session no one owns. A paused new target sends none in practice.
