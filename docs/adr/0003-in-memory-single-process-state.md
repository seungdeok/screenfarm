# ADR 0003: All state lives in memory in a single process

- Status: Accepted
- Date: 2026-11-26
- Issue: #2

## Context

ScreenFarm tracks runs, screens, leases and the queue. The screens themselves are processes inside the same container, so they die with it. A run can't outlive its browsers anyway.

## Decision

All state is held in memory by one server process. There is no database and no second instance. A restart loses every run, and every link issued before it stops working.

## Rationale

- Postgres plus Redis would let state survive restarts and allow more than one instance. But the browsers don't survive a restart, so the saved state would point at screens that no longer exist. It would also add two services to run, back up and upgrade, which breaks the "no external database" rule.
- One process means no locks and no distributed scheduling. The core is synchronous and runs on one thread.

## Consequences

- Restarting the server ends all runs.
- Scaling means running more independent instances, not a cluster.
- If we add persistence later, the core needs a snapshot of its state. That change needs a new ADR.
