# ADR 0016: A run waiting for humans resumes when no screen is held, and an explicit resume can't take a screen from a human

- Status: Superseded by 0029
- Date: 2026-11-30
- Issue: #48

## Context

[SPEC §5](../spec/SPEC.md#5-concepts) says a `needs_human` run goes back to `running` when "the lease returns to the agent". Leases are per screen ([ADR 0009](0009-human-lease-bound-to-viewer-websocket.md)), and the pause covers the whole run ([ADR 0004](0004-cooperative-pause-for-human-takeover.md)). In a run with several screens, a person releasing screen A resumed the run while another person still held screen B. The script then carried on while B was in use, which is what the pause is there to prevent.

An explicit `resume` (`POST /runs/:id/resume`) had the same gap: it moved the run to `running` whatever the screens' leases were.

## Decision

- A `needs_human` run goes back to `running` when a screen's lease returns to the agent (release, expiry or the end of the grace) and no other screen of the run is still held by a human.
- An explicit `resume` of a `needs_human` run is refused with `409 lease_held` while a human holds any of its screens. It still works when no screen is held, and it is still a no-op on a `running` run ([ADR 0012](0012-the-spec-follows-the-api-as-built.md)).
- A lease that has expired or whose grace has ended counts as not held, even before the next tick hands it back. If a person takes such a screen before that tick, the new lease replaces the old one directly. The screen never passes through the agent, so the run doesn't resume for an instant in between.

## Rationale

- The run is paused as a whole, so it should stay paused while any part of it is in a person's hands. For a run with one screen nothing changes: its only lease returning is the last one.
- For an explicit resume while someone holds a screen, there were three choices:
  - Resume and leave the leases: the person keeps typing into a screen the script is now driving, which is the bug this ADR fixes.
  - Resume and take the screens back: one person's Done button would cut off another person mid-task, since any control link of the run may call resume.
  - Refuse: nobody loses control they hold. The run resumes by itself when the last person releases, and no lease lasts more than 10 minutes, so the script is never stuck for longer. A script that can't wait can still cancel. This is the choice.
- `lease_held` is the code that already means "someone else holds the lease", so callers need nothing new.

## Consequences

- A script that asks for help on a multi-screen run waits for every person who took a screen.
- `POST /runs/:id/resume` can now answer `409 lease_held`, also for a single-screen run whose screen a person holds. Before, that call resumed the run and left the person holding the screen.
- The viewer's Take control, Release and Done buttons are disabled while its socket is reconnecting, since a lease message sent then would be lost. Done releases the page's own leases and calls `resume` only if it held none. Releasing the last lease resumes the run by itself, and calling `resume` at the same time could reach the server before the release did.
