# ADR 0008: The scheduler gang-reserves for the head of the queue with a timeout, and backfill never takes what the head is waiting for

- Status: Accepted
- Date: 2026-11-26
- Issue: #2

## Context

A run can need several screens at once, from different pools, each with a resource demand (for example `{kvm: 2, web_slot: 1}`). A run is useless until all of its screens are up. If each screen grabs resources on its own, two runs can each hold half of what they need and wait for each other forever.

## Decision

- Only the head of the FIFO queue may hold a partial reservation. Its run is `reserving` while it does.
- When every screen of the head is reserved, the run gets all of it at once and moves to `booting`.
- If the head can't complete its reservation within `reservationTimeoutMs` (60 s), it gives everything back and goes to the tail of the queue as `queued`.
- Runs behind the head may start only if they can get all their resources at once (backfill). They are skipped if they would consume any resource key, per pool, that the head still needs.
- A run gets resources once, when it moves to `booting`. A running run never gets more. Terminal runs give back everything.
- A run whose screens can't fit in any single allowed pool is rejected at submit with `422 unsatisfiable`.

## Rationale

- Naive per-screen allocation is simpler, but it deadlocks as soon as two multi-screen runs compete for the same scarce resource.
- With one partial holder there can be no cycle of waiting runs, so there is no deadlock.
- Because backfill never takes the head's keys, those keys only shrink when an allocated run returns them, and what is returned goes to the head. If an allocated run returns them within the timeout, the head is guaranteed to start.

## Consequences

- Starvation is not fully ruled out. A head that keeps timing out goes back to the tail each time. The bound is a long-running run holding the contested key, which idle reaping caps at 10 minutes of inactivity. Keeping the queue position on timeout, or aging, can fix this later.
- `queue_position` is the 1-based index among `queued` and `reserving` runs, ordered by when they were queued.
