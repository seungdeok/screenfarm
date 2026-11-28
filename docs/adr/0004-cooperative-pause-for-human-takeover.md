# ADR 0004: Human takeover relies on the agent pausing itself

- Status: Accepted
- Date: 2026-11-26
- Issue: #2

## Context

An agent gets stuck (a captcha, a login, a judgment call) and asks a human for help. While the human works, the agent should not also click and type. The agent talks to Chromium over raw CDP through `connect_url`, so ScreenFarm sits in the middle of that connection but doesn't parse it.

## Decision

Pausing is cooperative. The agent calls `needs-human` and waits until the run is `running` again. ScreenFarm does not block the agent's CDP traffic while a human holds the lease. The pause covers the whole run.

## Rationale

- A CDP filtering proxy could drop input commands while a human holds the lease. But CDP has many ways to change a page (`Runtime.evaluate`, `Input.*`, DOM methods). A filter that is actually safe would have to understand all of them and keep up with every Chromium release. A leaky filter would be worse than none, because people would trust it.
- The agent is the user's own code. It already chose to ask for help, so asking it to wait is a small requirement.

## Consequences

- A buggy or hostile agent can keep sending input during a takeover. This is a documented limitation, not a vulnerability.
- The SDK's `needsHuman()` waits for the human, so well-behaved agents pause without extra work.
- Pausing a single screen inside a multi-screen run is not supported.
