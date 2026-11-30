# ADR 0018: A named pool must also run the screen's driver

- Status: Accepted
- Date: 2026-11-30
- Issue: #62

## Context

[SPEC §6](../spec/SPEC.md#6-scheduling) let a screen go "to its named pool, or else to any pool that runs its driver". A screen that named a pool skipped the driver check. `POST /runs` with `{targets: [{driver: "constructor", pool: "web"}]}` was accepted, and the server then looked the driver up on a plain object, found `Object.prototype.constructor`, and threw from the tick timer, which stopped the process. Only the API key holder could send it, but one bad request took the instance down.

## Decision

- A screen may go to a pool only if the pool runs its driver. If the screen names a pool, that pool is the only candidate, and it still has to run the driver. Otherwise `POST /runs` answers `422 unsatisfiable`, like any other target that fits in no pool.
- The server looks a driver up by its own name only (`Object.hasOwn`), so no name can reach an inherited member. A screen whose driver the server doesn't have fails, as before.

## Rationale

- `422 unsatisfiable` and not `400`: the request is well formed, and "no pool runs this driver" is the same answer an unknown driver such as `android` already gets ([ADR 0013](0013-reject-a-run-that-cannot-fit-as-a-whole.md)). The server's request parser doesn't know which drivers exist, and teaching it would put the same check in two places.
- Fixing both places: the pool rule keeps bad runs out at submit, and the own-name lookup means a pool configured with an odd driver name still can't reach `Object.prototype`.

## Consequences

- A target that names a pool for a driver the pool doesn't run is refused instead of accepted.
