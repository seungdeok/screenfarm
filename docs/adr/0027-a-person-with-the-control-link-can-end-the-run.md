# ADR 0027: A person with the control link can end the run

- Status: Accepted
- Date: 2026-12-10
- Issue: #111

## Context

A person on the control page can't end a run. `complete` and `DELETE` need `run:admin`, so they have to go back to whatever started the run (a script, a chat bot). Until then the screen holds its slot, up to the 10-minute idle cancel.

## Decision

- **`POST /runs/:id/end`** ends the run. It takes `run:admin` or `screen:control` for a screen of that run, and needs a run that hasn't ended.
- **The run moves to a new terminal state, `ended_by_human`.** Any non-terminal state can move there. Like every terminal move, it stops all of the run's screens and returns their resources.
- **It ends the whole run**, also when the run has several screens and the person controls only one of them. A run is the unit the agent waits on, and a run with some of its screens stopped is a state nothing else produces.
- `screen:view` and `run:view` can't end a run.

## Rationale

- A separate state lets the agent tell "a person ended it" from "it failed" and from its own `complete` or `cancel`. `/wait` already returns on any change, so the agent learns about it with no new mechanism.
- Rejected: reusing `cancelled`. It also means idle reaping and `DELETE`, so the agent couldn't tell who stopped the run.
- Rejected: reusing `completed`. A person may stop a run because it went wrong, so "the work is done" would be a guess.
- Rejected: stopping only the person's screen. The run would keep going without the screen the agent was using, and the agent would have to handle a screen disappearing mid-run.
- A control link is handed to a person to act on the screen. Ending the run is less than what it already allows: typing into the page can do anything the page can.

## Consequences

- Clients that list terminal states need the new one. The SDK treats it as an end (`RunEndedError`), and the viewer shows "Ended by a person".
- The viewer has no button for it yet. #119 is reworking the control page, and the button follows it.
