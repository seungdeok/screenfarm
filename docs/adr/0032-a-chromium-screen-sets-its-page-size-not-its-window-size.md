# ADR 0032: A Chromium screen sets its page size, not its window size

- Status: Accepted
- Date: 2026-12-11
- Issue: #151

## Context

A screen is meant to be a 1280×800 desktop ([ADR 0023](0023-a-target-can-start-its-screen-as-a-device.md)). The web driver starts Chromium with `--window-size=1280,800`, which sizes the window. How much of the window is page depends on the Chromium build: headless Chromium reports an 800×600 screen and leaves room for browser UI it doesn't draw. Measured `innerWidth`×`innerHeight` of the first page:

| Chromium | First page | Tab (`window.open`) | Popup (`width=600,height=400`) |
| --- | --- | --- | --- |
| Chrome for Testing 159 (macOS) | 1280×600 | 1280×657 | 800×481 |
| Chromium 156 (the Docker image) | 1280×657 | 1280×713 | 800×565 |

So the bottom of a page an agent expects to see can be cut off, and what people see differs between machines. Popups and tabs, which the live view follows ([ADR 0028](0028-the-live-view-follows-the-newest-page.md)), differ again.

## Decision

**The driver sets each page's size with `Emulation.setDeviceMetricsOverride` (1280×800, device scale factor unchanged, not mobile) on its own session.**

- The first page gets it before agents are let in.
- A new page in the screen's own browser context (popups, tabs, tabs the agent opens there) gets it right after the driver attaches, and the live view moves to it only after that.
- A page in a browser context the agent created is left alone: the agent picks its viewport there, and Playwright's `newContext()` sets one.
- In the screen's context the agent can still set its own size on its own session (Puppeteer's default viewport, Playwright's `setViewportSize`). The newest override wins while the agent is connected. When the agent leaves, Chromium drops the page's override along with the agent's session, so the multiplexer tells the driver, and the driver sets 1280×800 again on its pages in the screen's context.
- `--window-size=1280,800` stays.
- 1280×800 is the desktop screen. Device screens from [ADR 0023](0023-a-target-can-start-its-screen-as-a-device.md) are not built yet; when they are, that work decides what size a device screen's popups get (ADR 0028 has them as desktop pages).

This replaces the ADR 0028 consequence that the viewer gets smaller frames when a popup's window is smaller: on Chromium a popup in the screen's context is 1280×800 like the rest.

## Rationale

- **Sizing the window so the page comes out 1280×800** (measure the page, then `Browser.setWindowBounds` with the difference) depends on how each build splits the window, needs a second pass per popup, and the window is still clamped to the 800×600 screen headless reports (the popup above got 800 wide).
- **`--screen-info` for a bigger headless screen** changes what a popup gets but not the first page (still 1280×600 on 159), and it is a headless-only switch.
- The override is what [ADR 0023](0023-a-target-can-start-its-screen-as-a-device.md) uses for devices, it gives the same page on every build we measured, and the driver already attaches to every page it follows.

## Consequences

- Both builds above give a 1280×800 page for the first page, popups and tabs in the screen's context. Screencast frames are 1280×800.
- A popup asks for `width=600,height=400` and gets 1280×800. Its window is still the size Chromium chose; only the page is emulated.
- A popup's script that reads its size as soon as it opens can see the window's size, before the driver's override lands.
- Pages in a context the agent creates keep whatever size the agent gives them, as before.
- An agent that sizes a page in the screen's context sees its own size until it disconnects, and then the page is 1280×800 again. If it detaches that session but stays connected, the page falls back to the window size until it disconnects.
