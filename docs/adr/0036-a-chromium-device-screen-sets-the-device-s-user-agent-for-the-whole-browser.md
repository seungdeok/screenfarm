# ADR 0036: A Chromium device screen sets the device's user agent for the whole browser

- Status: Accepted
- Date: 2026-12-11
- Issue: #158

## Context

On a Chromium screen started as a device ([ADR 0023](0023-a-target-can-start-its-screen-as-a-device.md)), the driver emulates each popup or new tab after it opens: it sees `Target.targetCreated`, attaches, then sets the size, user agent and touch ([ADR 0028](0028-the-live-view-follows-the-newest-page.md)). Nothing holds the page meanwhile, so its first request can go out with the desktop user agent, and a site that picks its mobile or desktop page by user agent serves the desktop one.

## Decision

**A Chromium device screen starts Chromium with `--user-agent=<the device's user agent>`.** Every request from every page carries it from the first one. The driver still emulates each page in the screen's context after it opens, as before. A desktop screen starts as before.

## Rationale

- **Holding new pages until they are emulated** (the driver's own `Target.attachToBrowserTarget` session with `Target.setAutoAttach` and `waitForDebuggerOnStart`, then `Runtime.runIfWaitingForDebugger`) was built and measured on Chrome for Testing 159. It needed a multiplexer change, since the browser session's attach event names no target. Worse, a page held by both the driver and a Playwright agent starts at the first `runIfWaitingForDebugger` from either: when the driver resumed a popup first, the agent's `context.route` missed the popup's first request. With the agent resuming first, the driver's emulation can come too late, as today. Holding pages can't be made safe for both sides on one connection.
- **`Emulation.setUserAgentOverride` on the browser target** isn't supported: emulation is per page.
- The flag covers the user agent, which is what a request carries. A popup's page size and touch still come just after it opens, as before.

## Consequences

- A popup or new tab on a Chromium device screen makes its first request with the device's user agent.
- A page in a browser context the agent creates itself has the device's user agent too, unless the agent sets its own. It still isn't emulated otherwise.
- A popup's first script can still see the window's size instead of the device's, and touch arrives just after it opens too.
- The flag sets only the user agent. Chromium's client hints still describe the desktop it runs on: `Sec-CH-UA-Mobile: ?0`, `Sec-CH-UA-Platform` and `navigator.userAgentData` don't match the device. On a page the driver emulates they are corrected just after it opens, so a popup's first request can still carry the desktop hints. In a context the agent creates, they stay desktop unless the agent overrides them.
