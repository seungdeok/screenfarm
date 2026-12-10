# ADR 0017: Presence is a count of watchers per screen, sent on its own `/ws` message

- Status: Superseded by 0029
- Date: 2026-11-30
- Issue: #50

## Context

The viewer pages don't show who else is on a screen. The RunView says only whether the agent or a human holds the lease, so a person opening a control link can't tell that someone else is there until they take over.

Tokens are anonymous by design. Since [ADR 0015](0015-one-link-is-one-session-with-one-socket.md) a link is one session with one socket, so the number of open sockets on a screen is the number of people on it.

## Decision

- **What is counted.** For each screen, `watching` is the number of authenticated `/ws` sockets that can see that screen. A run-scoped socket (`run:view`, `run:admin`) counts for every screen of the run. A screen-scoped socket (`screen:view`, `screen:control`) counts for its own screen only. The count includes the socket that receives it. A socket replaced under ADR 0015 stops counting at once.
- **No identities.** Presence is counts only: no tokens, scopes or names.
- **A new message, not a RunView field.** The server sends `{type: "presence", screens: [{screenId, watching}]}`, with only the screens the socket can see, so a `screen:*` token learns nothing about the run's other screens.
- **When.** Right after the `run` snapshot that follows `hello`. Then, when the counts of the socket's run changed, at most once every 250 ms per run. A storm of joins and leaves becomes one message per socket per 250 ms. If the counts are back where they were when last sent, nothing is sent.
- **Whether a person is in control** stays where it already is: `screens[].lease.holder` of the `run` message. The `run` message is sent on every lease change. The viewer shows both:
  - "N watching" for each screen;
  - "A person is in control" when a human holds the lease. On a control page it says "Someone else is in control" when the holder isn't this page, before anyone presses Take control, and "You are in control" when it is.

## Rationale

- A separate message keeps the RunView what it is: the run's state, the same over REST, `/wait` and `/ws`. Viewer counts are a `/ws` concern, and they change much more often than the run.
  - Putting them in the RunView would bump nothing in `version`, but it would make every join resend the whole run to every viewer.
  - It would also put counts into REST answers, where they mean nothing to a script.
  - It would make the one `run` message, serialized once per run today, differ by token scope.
- `/wait` is not woken by presence: presence never goes through the runtime's run watchers, which drive `/wait` and `run` messages.
- Sending the lease holder again in `presence` would make two sources for one fact, which could disagree for up to 250 ms.
- 250 ms is short enough to feel live to a person, and it caps the cost of a crowd joining at once. Sending on every join would send N² messages for N viewers joining together.
- Rejected: counting distinct tokens instead of sockets. Since ADR 0015 the two are the same.

## Consequences

- Clients get one more `/ws` message type. Old clients ignore it.
- A count can be up to 250 ms stale.
- People can see that someone is there but not who. Naming viewers would need identities, which tokens don't carry.
