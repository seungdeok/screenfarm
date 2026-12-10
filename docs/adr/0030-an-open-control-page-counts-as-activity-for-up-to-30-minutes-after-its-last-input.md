# ADR 0030: An open control page counts as activity for its run, for up to 30 minutes after its last input

- Status: Accepted
- Date: 2026-12-10
- Issue: #125

## Context

A run with no activity for 10 minutes is cancelled. Activity was an API call with the run's admin token or an open `/cdp` or `/pw` connection. A person with the control page open, reading the screen or about to type, didn't count. So a screen could close under someone using it, and a program that hands a screen to a person (a chat bot, say) had to keep the run alive itself.

With [ADR 0029](0029-one-person-per-screen-and-the-screen-switches-between-agent-and-person-by-itself.md) there is one person per screen, so "someone has the page open" is a clear signal. But a tab left open on a desk shouldn't keep a run, and its browser, forever.

## Decision

- While a control link has its screen's page open, that page counts as activity for every run of the screen, like an open `/cdp` connection.
- It counts for up to **30 minutes after the person's last input** on the screen (click, key, wheel, text, and mouse moves once the person has the screen), or after the page opened if there was no input. After that the page no longer counts, and the usual 10 minutes of idle reaping follow. So a run kept only by an open page with nobody typing is cancelled 40 minutes after the last input.
- The page reconnecting by itself (a network blip or a reload within the 10 s grace) is not input and doesn't restart the 30 minutes.
- A page that closed, including one in its 10 s reconnect grace, doesn't count. Neither does a page the script freed with `POST /runs/:id/screens/:screenId/release`: it closes with `4411`.
- This changes only what counts as run activity. Who has a screen is unchanged: there is still no idle timeout on a screen, and the release route is still how the script frees one (ADR 0029).

## Rationale

- An open page is a person who may act at any moment; cancelling under them is the bug the issue describes. Counting it in ScreenFarm means every program that hands screens to people gets it right without a keepalive of its own.
- Input, not the open socket, is what proves a person is there. The socket stays open on a forgotten tab, and the page reconnects by itself, so neither can extend the limit.
- 30 minutes covers reading a long page or fetching a code from another device without typing, and still cancels a run left with only an abandoned tab within the hour, which stops its screens.
- Rejected: closing the page or freeing the screen at the limit. ADR 0029 decided an open page keeps its screen; the release route already lets the script free it. The limit only stops the page from holding up the whole run.
- Rejected: counting the page with no limit. One forgotten tab would keep a browser running for the token's 24 hours.
- Rejected: counting only input. A person reading for 11 minutes would lose the run, which is the case the issue is about.

## Consequences

- A run with a person on its screen isn't cancelled while they work, and a program that hands screens to people no longer needs to keep the run alive.
- A forgotten tab keeps its run for at most 40 minutes after its last input, instead of 10.
- The 30 minutes is a constant in code, like the other timeouts.
