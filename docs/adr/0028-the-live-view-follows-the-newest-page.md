# ADR 0028: The live view follows the newest open page of a screen

- Status: Accepted
- Date: 2026-12-10
- Issue: #123

## Context

[ADR 0001](0001-cdp-screencast-for-live-view.md) streams the screen's first page only. When the agent clicks a link that opens a new tab or a popup (a login window, an identity check, a payment page), the person watching sees nothing change and can't step in on the page that needs them. Agent tools that handle popups make this common. [ADR 0022](0022-webkit-screens-through-playwright.md) has the same limit for WebKit.

The agent shares the browser with the driver. Following a page must not change which pages, sessions and contexts the agent has, or what it can do with them.

## Decision

**The page in front is the newest page that is still open.** When a page opens, the screencast and viewer input move to it. When it closes, they move to the newest one still open, down to the screen's first page.

- **Chromium.** The driver turns on `Target.setDiscoverTargets` on its own client of the DevTools pipe multiplexer. On `Target.targetCreated` for a `page` target (not a prerender, which has a `subtype`), it attaches its own flat session to it. Once attached, the page is in front: the driver stops the screencast on the old page's session and starts it on the new one, and input goes to the new session. `Target.targetDestroyed` and `Target.targetCrashed` take a page out of the list. This covers popups, new tabs, and tabs the agent makes, in any browser context. The multiplexer turns discovery off when an agent leaves, so the driver lists it with the settings to send again after that, like download denial.
- **WebKit.** The driver listens to `page` on the screen's context (the one it created at start) and to `close` on each page, and starts from the context's pages, so a popup that opened while the screen started is not missed. Popups, and tabs the agent opens in that context over its `webkit.connect()` connection, are followed. Pages in a context the agent creates itself are not, because the driver's Playwright client doesn't see them.
- **On Chromium the screen is still its first page.** Closing or crashing the first page ends the screen, as before, even if a popup is open. WebKit keeps its current behaviour: closing the first page doesn't end the screen, and the live view moves to the newest page still open.
- **The agent keeps its own pages and sessions.** The driver's sessions are owned by the driver's multiplexer client, so the agent can't name them and doesn't get their messages. Two things the agent can notice: a page the driver attached to shows `attached: true` in `Target.getTargets` (already true of the first page), and the agent also gets the browser-level `Target.targetCreated`, `targetInfoChanged` and `targetDestroyed` events, because the multiplexer sends browser-level events to every client. Playwright ignores them.

The question of following the page the agent last brought to front was left open: CDP sends no event to other clients when a page calls `Page.bringToFront`, and Playwright has none either. The newest page is what both drivers can see.

This replaces the "first page only" statements in ADR 0001 (Consequences), ADR 0022 (Consequences) and ADR 0023 ("the live view doesn't show it anyway").

### SPEC changes

- §4 Scope: drop "Following new tabs in the live view" from Later.
- §10 Limitations: replace "The live view shows only the first tab" with: the live view shows the newest open page; on WebKit, not pages in a context the agent creates itself.

## Rationale

- **Newest page** is what a person expects after a click opens a window, and the driver sees it without guessing. Following focus or `bringToFront` would need events neither protocol gives to a second client.
- **Showing every page at once** (one screencast per page) would need the viewer, the frame protocol and backpressure to know about several streams per screen. One stream that moves keeps the viewer and the server as they are.
- **Leaving it to the agent** (an API call to pick the page to show) would mean every agent has to do it, and the person watching would still see the wrong page when it doesn't.
- **Auto-attach** (`Target.setAutoAttach`) is the agent's on the shared pipe: the multiplexer gives auto-attached sessions to the agent, and turning it on would pause new targets until someone resumes them. Discovery plus an explicit attach is enough, and doesn't change when or how the agent's pages start.

## Consequences

- A person watching sees a popup as soon as it opens, and can type into it during a takeover.
- When the agent opens a background tab it doesn't look at, the live view moves to it anyway. The person sees the newest page, not necessarily the one the agent is working on.
- The viewer gets frames of a different size when the popup's window is smaller. It already scales each frame by its `deviceWidth` and `deviceHeight`.
- A page can move the live view, and a person's typing, by opening a popup. It could already show anything it liked by navigating itself, so it gets nothing new. Discovery and the driver's sessions are on the driver's own client of the pipe, which no page can reach.
- A mouse button pressed on one page and released after the view moved is released on the new page; the old page may see the button held.
- A page that crashed leaves the list for good, even if it is reloaded.
- On a Chromium screen started as a device ([ADR 0023](0023-a-target-can-start-its-screen-as-a-device.md)), a popup is a desktop page, and the live view now shows it as one.
- On WebKit, a context the agent makes itself still can't be watched.
