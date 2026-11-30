# ADR 0013: Reject at submit a run that can't fit as a whole, and cap a run at 16 screens

- Status: Accepted
- Date: 2026-11-30
- Issue: #46

## Context

At submit, [SPEC §6](../spec/SPEC.md#6-scheduling) only checks that each screen fits in at least one allowed pool on its own. A run that can never fit as a whole is accepted anyway. With `MAX_WEB_SCREENS=4`, a run of 5 web screens becomes the head of the queue, reserves 4 slots, times out after 60 s, goes to the tail, and does it again forever. While it is the head, it also blocks backfill on its contested keys ([ADR 0008](0008-head-of-line-gang-reservation-scheduling.md)).

Deciding whether a run fits as a whole is bin packing: each screen needs a vector of resources, and can go to one of its allowed pools. That is NP-hard in general, so an exact answer needs a bound on the input.

## Decision

- At submit, the run is rejected with `422 unsatisfiable` unless all its screens can be placed at once in the pools as they are when empty. Each screen goes to one of its allowed pools (its named pool, or a pool that runs its driver), and no pool may go over any key of its capacity.
- The check is exact. It is a depth-first search over each screen's allowed pools, heaviest screens first, that remembers the free capacity states that already failed at each depth, so it never explores the same state twice. Pools that are interchangeable for the run (same drivers and capacity, named by no screen) count as one when comparing states.
- A run has at most 16 targets. `POST /runs` answers `400 bad_request` for more.
- The search is a core function that takes the screens and the free capacity, so the scheduler can use the same function to place the head of the queue later (#47).

## Rationale

- Rejecting at submit is the only point where the answer is certain and cheap to act on: the caller gets an error at once instead of a run that never starts.
- The rule "fits when every pool is empty" is the weakest one that is still exact. Anything stricter (for example "fits now") would reject runs that only have to wait.
- A greedy check (first allowed pool with room) can reject a run that fits with a different placement, once there are several pools. An exact search is small enough at these sizes.
- The cost of the search is at most screens × reachable free states × pools: each state tried at a depth can try one placement per allowed pool, and the failed states are remembered so none is tried twice. Which states are reachable depends on the capacities and on the (fixed) screen order. With the 16-target cap the measured worst case is about 20 ms. Pools with the same drivers and capacity that no screen names are treated as interchangeable, so identical pools don't multiply the states. Today there is one pool (`web`), so the search is linear in the screens.
- Measured on an arm64 laptop (Node 26, median of 7) with 16 screens: one `web` pool that fits them 0.1 ms. With no fit, so the search has to rule out every placement: four identical pools 1.2 ms; eight pools, seven of them alike, 1.1 ms; four different pools 3.8 ms; eight different pools (kvm 2 to 9, 16 screens of kvm 3) 19 ms, 34 ms at most. A core test runs that last case with a 500 ms limit.
- 16 screens is far more than a run of browser screens needs in v0.1, and the cap keeps one request from costing more. More pools or keys raise the number of states; a driver that adds many pools revisits the cap.
- `400` for more than 16 targets, not `422`: the request is malformed for this server, whatever its pools.

## Consequences

- A run that could never start is refused, so it can't block the queue.
- Callers with more than 16 screens per run have to split them. The cap can go up through a new ADR if a driver needs it.
- The scheduler's placement at the head is still greedy until #47; a run can pass this check and still miss a placement that exists among the current free capacity.
