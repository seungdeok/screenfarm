# ADR 0029: One person per screen, no watch links, and the screen switches between the agent and a person by itself

- Status: Accepted
- Date: 2026-12-10
- Issue: #119

## Context

The control page asks people to press Take control, then Done, and has a Send field. There are view links and a board, and several people can be on one screen, with a count of who is watching ([ADR 0017](0017-presence-is-a-count-per-screen.md)). People found this more than they need. What they want to know is one thing: is the agent working on the screen, or a person?

Constraints that stay:

- The agent's `/cdp` and `/pw` connections are passed through untouched, so ScreenFarm can't stop an agent ([ADR 0004](0004-cooperative-pause-for-human-takeover.md)). Pausing stays cooperative: the run's state changes and the agent's program notices.
- A link is one session with one socket, and the newest socket of a link wins ([ADR 0015](0015-one-link-is-one-session-with-one-socket.md)).
- Tokens are signed and short-lived. core stays pure.

## Decision

**One link kind.** Every link is a control link for one screen (`screen:control`). `POST /runs` returns `control_url` and `connect_url` (the top-level ones are the first screen's), and each item of `screens` has its own `control_url` and `connect_url`. `board_url`, `view_url`, the `/b/:runId` and `/v/:screenId` pages, and the `run:view` and `screen:view` scopes are removed. A token with a removed scope no longer decodes, so it gets `unauthorized`. `POST /runs/:id/links` still issues more control links, one per person, with the body `{screen_id, name?}`. A `scope` other than `screen:control` gets `400`, so an old caller asking for a view link never gets a control link by mistake.

**Only control links open `/ws`.** A `run:admin` token or any other token is refused with `4401`. There is no way left to watch a screen without being the one person on it.

**One person per screen.** The first control socket that authenticates for a screen has the screen. While it is open, an auth with a different link (a different `jti`) for that screen gets `{type: "error", code: "screen_in_use", name?}` and is closed with the new close code `4423`. It gets no `hello`, no run state and no frames. `name` is the display name of the link that has the screen, when it has one. The page shows "<name> is using this screen" (or "Someone else is using this screen") and doesn't reconnect; reloading tries again.

**Closing the page frees the screen, after the reconnect grace.** When the socket that has the screen closes (or stops answering pings), the screen stays reserved for the same link for 10 s, so a reload or a network blip gets it back. After that, anyone with a control link for the screen can open it. Another socket of the same link replaces the old one at once, as before ([ADR 0015](0015-one-link-is-one-session-with-one-socket.md)).

**The agent and a person switch by themselves.**

- A person's input on the screen (click, key, wheel, text) switches it to the person. If the screen's lease is the agent's, it becomes the person's, and a `running` run goes to `needs_human` with no `reason`. There are no lease messages: `lease.acquire`, `lease.release` and the `lease` message are removed, and `input` no longer carries a `leaseId`. Input before the run is `running` or `needs_human` gets `invalid_state`.
- `POST /runs/:id/resume`, called by the program that drives the agent (for example when someone gives the agent a new instruction in a chat thread), switches it back. The run goes to `running` and every screen's lease goes back to the agent. The person's page stays open and shows that the agent is working; touching the screen again switches it back to the person.
- Only `run:admin` can resume. A control link can't: the person tells the agent to carry on through the program, which is the one that knows what to do next.
- A page closing does not resume the run. The lease stays with the person until `resume`. A person who closes the tab halfway through a login didn't mean "carry on".

**How the agent learns to pause.** From the run's state, as before. The SDK's `waitUntilRunning()` now waits for `running` only (not `needs_human`), so an agent loop calls it before each step and waits while a person works. `needsHuman()` asks for a person and waits the same way. The SDK gets `resume()`.

**`needsHuman` waits for `resume`.** There is no Done button. `needs_human` goes back to `running` only through `resume`. The rule of [ADR 0016](0016-a-run-resumes-when-no-screen-is-held.md) (the run resumes when its last held screen is released, and resume is refused while a person holds a screen) is gone, and `resume` no longer answers `lease_held`.

**No time limit on a person.** The 10-minute lease cap is dropped. It existed so that a person couldn't hold a run up forever, since a held screen blocked `resume`. Now `resume` always takes the screen back, so the program decides when the agent carries on, and a cap would only cut people off in the middle of a task. `expires_at` leaves the RunView's lease.

**Names.** `POST /runs` takes an optional `label` and `POST /runs/:id/links` an optional `name`: a string of at most 64 characters, chosen by the caller. `label` becomes the name of the control links `POST /runs` returns. The name is a claim (`name`) of the link's signed token, so the server stores nothing else for it and keeps it in memory only while the link has the screen. It is shown to the person who is refused from that screen, as text, never as HTML. This replaces #110.

**Presence goes.** The `presence` message and its 250 ms timer are removed. With one person per screen there is nothing to count. The RunView's `lease.holder` says whether the agent or a person is working.

**No Send field, except on phones.** The control page has no Take control, Give back, Done or Send. Typing goes straight to the screen, IME included (#104). A touch device (`pointer: coarse`) has no keyboard that reaches the screen, so it keeps a text field. Its text goes out as `text` input, which switches the screen to the person like any input.

**Errors.** `lease_held` and `no_lease` are removed, since no route or message can return them any more. `screen_in_use` is added (`409` for completeness; only `/ws` sends it).

## Rationale

- One person per screen answers "who is on this screen" without presence, names in a list or a lease button. Two people typing into one screen was never useful, and a watcher was a second person who couldn't help.
- Refusing the second person, rather than replacing the first, keeps the person who is working. Replacing stays only for the same link (ADR 0015): that is the same person reloading or moving to another device.
- The reconnect grace keeps a reload from handing the screen to someone else. 10 s is the grace the lease already had.
- Switching on input, not on a button, is what people do anyway: they just start clicking. Switching back on `resume` puts the decision with the program, which knows whether the agent has something new to do. A page closing is not that signal.
- Rejected: resuming when the page closes. A tab closed by mistake would set the agent loose on a half-done form.
- Rejected: keeping view links next to the one-person rule. They are a second way onto the screen that the rule exists to remove.
- Rejected: storing names on the server per link. The signed token already carries them, and the server would have one more map to clean up.
- Rejected: dropping typing on phones. Phones are a common way to answer a request for help, and a login needs typing. A hidden text box that opens the phone keyboard on every tap would get in the way of tapping; a field is plain and already works (#113).

## Consequences

- A run has one kind of link. A script that shared a view link with several people now hands each person their own control link, and only one of them is on a screen at a time.
- An agent that doesn't check the run's state keeps going while a person works, as before (ADR 0004). The SDK's `waitUntilRunning()` before each step is the documented way to pause.
- A run in `needs_human` with nobody on its screen waits until the program calls `resume`, or is cancelled. The SDK long-polls while it waits, so it isn't reaped as idle.
- The `/ws` protocol loses `lease.acquire`, `lease.release`, `lease`, `presence`, `hello.lease` and `input.leaseId`, and gains close code `4423` and error `screen_in_use`. Old pages and clients break; before 1.0 that is allowed.
- [ADR 0016](0016-a-run-resumes-when-no-screen-is-held.md) and [ADR 0017](0017-presence-is-a-count-per-screen.md) are superseded. From [ADR 0009](0009-human-lease-bound-to-viewer-websocket.md), the ping and the 10 s grace still hold, now for the screen rather than the lease; lease messages and the 10-minute cap no longer apply. From [ADR 0015](0015-one-link-is-one-session-with-one-socket.md), the view and board scopes of `POST /runs/:id/links` no longer apply; one socket per link still holds. Their status lines stay as they are, because the rest of each still holds.
- Ending the run from a control link ([ADR 0027](0027-a-person-with-the-control-link-can-end-the-run.md), issue #111) fits this model and stays: it is something a person does to the run, not a handover like Take control or Done, and it doesn't change who has a screen open. `screen:control` keeps the `end` grant and `POST /runs/:id/end`. Whether the page shows an End control is left to that decision; this ADR doesn't add one.
- `end` from a control link now also needs the link to have its screen open, the same check as input. Otherwise any person link of the run, a link turned away with `screen_in_use` or one for another screen, could end the run under the person working on it.
- Nothing frees a screen whose page stays open: an idle tab, a forgotten phone or a leaked link keeps it for as long as its token lasts (up to 24 hours). So the script can free it with `POST /runs/:id/screens/:screenId/release` (admin token): the page that had it closes with `4411`, and the screen is free for another link; the lease doesn't change. There is no idle timeout, because an open control page should keep its screen (issue #125). A link keeps its screen until its page closes, its token expires, or the script frees it.
- Which page of a screen a person sees and types into is [ADR 0028](0028-the-live-view-follows-the-newest-page.md): the newest open page. This ADR only decides who may send that input and what it does to the lease; it goes to whatever page the driver shows.
