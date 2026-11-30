# ADR 0021: At most 32 inputs are in flight per screen, and more get `input_busy`

- Status: Accepted
- Date: 2026-11-30
- Issue: #61

## Context

A viewer that holds a screen's lease can send `input` messages as fast as its network allows, up to 64 KB each. The server passes each one to the driver without waiting for the one before. The driver sends one CDP command per input, and the CDP client keeps every command it is waiting on, with no limit and no timeout. When the page is busy (a script stuck in a loop, say), Chromium stops answering `Input.*` commands, and these commands build up in the one Node process that serves every run.

The page already sends few inputs: mouse moves are coalesced to one per animation frame, and Chromium normally answers an input in a few milliseconds. So a normal page has only a handful of inputs in flight at once.

## Decision

- **At most 32 inputs in flight per screen.** An input is in flight from when the server hands it to the driver until the driver settles it: answered, failed or timed out.
- **An input over the limit is refused, not queued.** The socket gets `{type: "error", code: "input_busy"}`, one per refused input. The viewer page shows "The screen isn't keeping up; some input was dropped."
- **Every CDP call times out after 30 s.** The pending entry is removed and the call fails. An input that times out stops counting as in flight.
- **A backed-up DevTools socket refuses calls at once.** While more than 4 MiB sent to the browser hasn't been handed to the network yet, every CDP call on that socket fails with "cdp backed up" without being sent. A timed-out call frees its slot, but its bytes were already queued. So this limit is what bounds memory when the browser stops reading.
  - An input refused this way also tells the lease holder `input_busy`, at most once a second per socket. The refusal comes back from the driver after the message was handled, one per input, so a holder sending fast would otherwise get one error back for every input.
- **Failed inputs are logged at most once every 10 s.** The line has only counts: how many inputs failed and how many of those because the socket was backed up. While the browser is backed up, every input fails, so one line per input would let the holder's input rate flood the log.

## Rationale

- 32 is far above what a person produces. Typing and clicking keep one or two inputs in flight, and even a fast drag stays near one per frame. The limit holds back only a flood, or a page that has stopped answering. The audit suggested about 32.
- The bound: per screen, Node holds at most 32 pending inputs, and at most about 4 MiB queued on the DevTools socket (the limit plus the one call that crosses it). That holds even if Chromium stops reading forever. Pending entries are released within 30 s.
- **Why refuse, not drop silently:** a person whose keystrokes vanish with no sign would think the page is broken. A refusal tells the page, which says so. The error is small and goes through the same 4 MiB send guard as every other message, so the refusals can't build up either.
- **Why not queue in the server:** a queue only moves the backlog somewhere else in the same process.
- **Why 30 s:** long enough for any command the driver sends when Chromium is just slow, such as starting a screencast or closing the browser. Short enough that a stuck page frees its inputs.
- **Why limit the send buffer, and not also close the connection on a timeout:** a page that is only slow catches up, and the screen keeps working. Closing the DevTools socket would end the screen's stream and input for good, for the same symptom. Neither limit alone is enough:
  - The in-flight cap alone isn't: its slots come back after 30 s while the bytes stay queued.
  - The send-buffer limit alone isn't: below 4 MiB it doesn't stop a flood of tiny inputs from piling up pending entries.
- Rejected: one limit for all screens together. One stuck page would then block input to every other screen.

## Consequences

- SPEC §8 lists `input_busy` as a `/ws` error code. `test/spec.test.ts` pins it to `WS_ERROR_CODES`.
- The count is per screen, not per lease. A previous holder's inputs that are still in flight count against the next holder until they settle, for at most 30 s. A new holder of a stuck page sees `input_busy` sooner, which is what the page is doing anyway.
- While the DevTools socket is backed up, everything else on it fails at once too: starting the stream and acknowledging frames. The screen stops streaming until the browser reads again, which is also what a browser that stopped reading looks like.
- A refused `keyUp` can leave a key held down in the page until the next key event. This needs a page that has stopped answering for 32 inputs in a row, and the person can press the key again.
- The CDP client now needs a timeout for every call, so a command that can legitimately take longer than 30 s would fail. The driver sends none today.
