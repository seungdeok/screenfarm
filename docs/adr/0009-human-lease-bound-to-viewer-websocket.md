# ADR 0009: The human lease is bound to the viewer WebSocket that acquired it

- Status: Accepted
- Date: 2026-11-26
- Issue: #2

## Context

When a human takes control of a screen, ScreenFarm needs to know when they are gone: tab closed, network dropped, laptop asleep. Otherwise the run stays stuck in `needs_human`. It also needs to stop two people from typing into the same screen.

## Decision

- A human acquires and releases the lease with messages on the viewer WebSocket. The lease is bound to that socket.
- The server pings every socket every 15 s. A socket that hasn't answered by the next ping is terminated.
- When the bound socket closes, the lease enters a 10 s reconnect grace. A reconnect with the same control token (same `jti`) within the grace gets the same lease back. A refresh doesn't lose control.
- A new socket authenticated with the same control token takes the binding over right away, even if the old socket still looks alive. The old socket gets `lease_moved` and is closed. The last tab wins.
- A different control token can't acquire or take over the lease while it is held, including during the grace (`lease_held`).
- A lease lasts at most 10 minutes. When it expires, control returns to the agent even mid-task, the run goes from `needs_human` to `running`, and the SDK's `needsHuman()` resolves.

## Rationale

- An HTTP heartbeat (a request every 20 s) is plain REST, but browsers throttle JS timers in background tabs, so a human who switches tabs would lose the lease. It also adds an endpoint and a timer.
- WebSocket pongs are answered by the browser's network stack, not by page JS, so they keep working in background tabs. Closing the tab is detected immediately. The client needs no timers.

## Consequences

- Taking and releasing control are WebSocket messages, so tests need a WebSocket client, not just HTTP calls.
- The core only knows `expiresAt` and `graceUntil`. The server owns the socket binding.
- After 10 minutes the agent gets control back even if the human isn't done. If the script is still blocked, it must call `needsHuman()` again. The SDK docs and the example say so.
