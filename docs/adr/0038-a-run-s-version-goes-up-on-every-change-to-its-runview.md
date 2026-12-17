# ADR 0038: A run's version goes up on every change to its RunView

- Status: Accepted
- Date: 2026-12-17
- Issue: #165

## Context

`/wait` returns when the run's `version` changes, and `version` went up only when the run's state changed. Some parts of a `RunView` change without a change of state:

- A person's first input on a run that is already `needs_human` (the agent asked for help) gives the screen to them. Only `screens[].lease.holder` changes. A program that asked for a person couldn't tell when someone started, because its `/wait` kept waiting.
- On a run with several screens, one screen goes `live` while the run is still `booting`.
- A queued run's `queue_position` changes when a run ahead of it leaves the queue.

Core had a `lease_changed` effect for the first case, so viewers heard about it, and the server notified viewers by hand when a screen went live. Neither changed `version`.

## Decision

**`version` goes up on every change to what the run's `RunView` shows:** `state`, `queue_position`, `reason`, and each screen's `state` and `lease.holder`. It goes up once per core call that changed it, and not when a call changed nothing it shows.

Core does this in one place. Core builds the `RunView`, and the server serves it as it is, so what core compares is what a client sees. Each call that can change a run compares every run's `RunView`, less its version, before and after. It bumps the version of each run that changed and adds a `run_changed` effect for it. That is the only place a `run_changed` comes from, so it always means the version moved. The `lease_changed` effect is gone. A new run starts at version 1, which is what `POST /runs` returns, even if it moves on during the same call.

## Rationale

- **A separate lease version or a new event** would make every client watch two things. The `RunView` already holds the lease; `/wait` waking on any change to it is what a client expects.
- **Bumping the version only on lease changes** fixes the issue but leaves the same gap for screen state and queue position, and the next field added to `RunView` would have the gap again.
- **Bumping at each place that changes a field** spreads the rule over every core method, and a missed one is a silent bug. Comparing what the `RunView` shows can't miss one.

## Consequences

- An agent that asked for a person sees the lease move to `human` on its `/wait` as soon as they start.
- A client that waits for a particular state may wake up more often, for changes it doesn't care about, and waits again. The SDK already loops this way.
- Numbers of `version` differ from before: a run that boots during `POST /runs` is still at version 1 afterwards. Clients only compare versions for equality, so nothing depends on the numbers.
- Every core call that changes a run looks at every run twice. Runs are kept for at most an hour after they end, so that stays small.
