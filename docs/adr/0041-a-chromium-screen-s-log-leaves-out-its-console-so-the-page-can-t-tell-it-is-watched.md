# ADR 0041: A Chromium screen's log leaves out its console, so the page can't tell it is watched

- Status: Accepted
- Date: 2026-12-17
- Issue: #198

## Context

[ADR 0040](0040-the-server-keeps-each-run-s-recording-and-log-in-memory-until-the-run-is-removed.md) puts the page's console errors, uncaught exceptions and crashes in each run's log, on `web` and `webkit` screens.

On a Chromium screen, the driver gets console messages and exceptions only through the CDP `Runtime` domain. Turning it on is one of the best-known signs of an automated browser: a page can see it, for example from how `console.log` serializes an object it is given, and bot checks look for it. Agents that care pick tools that keep `Runtime` off. Turned on by the driver's own session, it shows on every page of the screen, also when the agent never asked for it.

Chromium's `Log` domain doesn't touch the page. It reports what Chromium itself logs about the page: failed loads, blocked requests and other browser errors. Tried on Chromium 159, a page that called `console.error`, threw and loaded an image from a closed port gave one `Log` entry, the failed load.

A page crash comes as a CDP target event, with no domain on the page.

WebKit screens run through Playwright ([ADR 0022](0022-webkit-screens-through-playwright.md)), whose `console`, `pageerror` and `crash` events are always on for every page.

## Decision

- The server gives `ScreenDriver.start` a third callback, and the driver calls it with each of the screen's page events from the start, so errors on the start page count too. An event is `{kind, message}`. The server puts it in the log of each run of the screen, as `screen <id>: <message>`, until the screen stops.
- **Chromium screens** report what `Log` gives at level `error`, as kind `network` for failed loads and `browser` for the rest, and page crashes, as `crash`. The driver doesn't turn on `Runtime`: console messages and uncaught exceptions are not in their log.
- **WebKit screens** report `console.error` messages as `console`, uncaught exceptions as `exception` and page crashes as `crash`, for pages of the screen's own context. A context the agent makes over `/pw` is the agent's: the driver doesn't see its pages.
- Screens on the device host report nothing; they have no web page.
- This replaces "on `web` and `webkit` screens, the page's console errors and uncaught exceptions, and page crashes" in ADR 0040.

## Rationale

- ScreenFarm is for agents on real sites, which often check for bots. A log for debugging must not make the screen easier to catch than the same Chromium without ScreenFarm.
- Failed loads and crashes are still the errors that most often explain a broken page.
- Rejected: turning on `Runtime` for every Chromium screen. The log would be complete, and every site would see an automated browser.
- Rejected: an option on `POST /runs` to turn it on. It adds API for a log that the agent can already read from its own `/cdp` connection, where it chooses for itself whether to turn `Runtime` on.

## Consequences

- A Chromium screen's log has no console messages or uncaught exceptions. An agent that wants them reads them over its own `/cdp` connection.
- The two browser drivers log different things. The spec says which logs which.
- `ScreenDriver.start` takes one more callback.
