# ADR 0014: The head boots on any full fit, and otherwise reserves toward one fixed target placement

- Status: Accepted
- Date: 2026-11-30
- Issue: #47

## Context

[ADR 0008](0008-head-of-line-gang-reservation-scheduling.md) lets the head of the queue reserve part of what it needs. [SPEC §6](../spec/SPEC.md#6-scheduling) placed each screen "in the first pool that runs its driver and has room", and the head kept that choice until its reservation timed out. That misses placements that exist. With pools `a{kvm: 2}` and `b{kvm: 1}` and an empty farm, a run `[{kvm: 1}, {kvm: 2}]` puts the first screen in `a`, and the second then fits nowhere. The run times out, requeues, makes the same choice again, and never boots. A partial reservation can also block a fit that would exist once capacity frees: if `b` is busy, holding `{kvm: 1}` in `a` means `{kvm: 2}` can never join it.

[ADR 0013](0013-reject-a-run-that-cannot-fit-as-a-whole.md) added an exact search, `place(screens, free)`, and checks at submit that every run fits when all pools are empty.

## Decision

On every scheduler pass, the head's reservation is worked out again from scratch, against the free capacity plus what the head itself holds:

1. If `place` finds a full fit for the head in that capacity, the head gets it and moves to `booting`.
2. Otherwise the head uses its **target placement**: `place` against the pools as they are when empty. It always exists, because of the submit check, and depends only on the run and the pools, so it is the same on every pass. The head reserves each screen whose target pool has room for it now, in that pool, and nothing else. If that is some but not all of its screens, it is `reserving`.
3. As before, the demand keys of the screens still waiting are contested in every pool those screens may use. Runs behind the head start only if `place` finds a full fit for them that touches no contested key.

Everything else in ADR 0008 holds: only the head holds a partial reservation, a head that can't finish within 60 s returns everything and goes to the tail, and a run gets resources once, when it moves to `booting`.

## Rationale

- Rule 1 means the head boots as soon as any full fit exists, not only the one its earlier choices allow. Recomputing from scratch costs nothing real: a reservation starts nothing, it only holds capacity.
- Rule 2 can't block a future fit. Every reserved screen sits where the target placement puts it, and the target fits the whole run in empty pools. The screens still waiting need capacity only in their target pools, whose keys are contested, so backfill can't take it and it only grows as allocated runs end. Once the runs holding it end, the target fits, and rule 1 boots the head (possibly on a different full fit, which is fine).
- Fixing the target, rather than choosing a new partial placement each pass, keeps the reservation stable, so the 60 s timeout measures progress toward one goal.
- Alternatives rejected:
  - Reserving the largest part that fits now, by any placement: it can hold capacity in a pool that the rest of the run needs, which is the bug.
  - Reserving nothing until a full fit exists: also safe, but every key the run needs stays contested, which blocks more backfill, and it drops ADR 0008's `reserving` state and its timeout.
  - Searching for the target placement that reserves the most now: more cost for no change in the guarantee.
- Backfill used first fit too, so it could skip a run that fits. Using `place` with the contested keys blocked fixes that for the same price.

## Consequences

- A run that fits the current free capacity boots, whatever order its screens and pools are in.
- The scheduler calls `place` for the head (up to twice) and once for each run behind it, on every pass. Measured per pass on an arm64 laptop (Node 26, median of 21), with every queued run at the 16-target cap:
  - one `web` pool of 16 slots, one slot held: 0.4 ms with 10 queued runs, 0.8 ms with 100, 3.9 ms with 1000;
  - eight different `kvm` pools (6 to 13), 4 held in each, runs of 16 × `kvm: 3`: 15.6 ms with 10 queued runs, 16.9 ms with 100, 31.9 ms with 1000. Most of it is the head's search for a full fit that doesn't exist.
- The target placement is a fixed choice. It can be one that frees later than another full placement would. Rule 1 still boots the head on the other one as soon as it fits.
