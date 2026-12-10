# ADR 0023: A target can start its screen as a device from Playwright's device list

- Status: Accepted
- Date: 2026-12-10
- Issue: #83

## Context

People want to watch one site in desktop and mobile form side by side: Chrome desktop, Chrome mobile, Safari desktop and Safari mobile, as four screens in one run.

Today every screen starts as a 1280×800 desktop. An agent can't fix that well on its own:

- **WebKit:** Playwright applies the mobile settings (viewport, scale, user agent, `isMobile`, touch) only when it creates a context. The driver creates the screen's context at start, and the live view streams only that context's first page ([SPEC §10](../spec/SPEC.md#10-limitations)). A mobile context the agent makes itself can't be watched.
- **Chromium:** an agent can emulate a phone on the first page through CDP, but every agent has to do it itself, and nothing tells the server or the viewer.

So the device has to be chosen when the run is created, and the driver has to start the screen as that device.

### What a spike found

The spike ran in the `screenfarm:dev` image (arm64, Playwright 1.65.2, WebKit 27.2, the image's Chromium), hardened like `docker-compose.yml`. It started a phone screen in each browser the way each driver would.

| # | Question | Result |
|---|---|---|
| 1 | WebKit with `devices["iPhone 15"]` on the screen's context | The page sees 393×659 CSS pixels, scale 3, an iPhone user agent, touch, and `pointer: coarse`. |
| 2 | Chromium through the web driver's raw CDP: `Emulation.setDeviceMetricsOverride` (with `mobile: true`), `setUserAgentOverride` and `setTouchEmulationEnabled` on the first page, with `devices["Pixel 7"]` | The page sees 412×839, scale 2.625, the Pixel 7 user agent, and touch. The browser window stays 1280×800; only the page is emulated. |
| 3 | Live view frames | Chromium's frame metadata gives the page size in CSS pixels (412×839). WebKit's `onFrame` reports **device pixels** (1179×1977 for 393×659 at scale 3). The driver's `Frame` must use the context's viewport, or the viewer's click mapping is off by the scale factor. |
| 4 | A tap | WebKit `page.touchscreen.tap` and Chromium `Input.dispatchTouchEvent` both fire `touchstart` and then `click`. |
| 5 | Scrolling with the mouse wheel | Chromium scrolls. WebKit refuses: `mouse.wheel` throws "Mouse wheel is not supported in mobile WebKit" whenever the context has `isMobile`. |
| 6 | WebKit with `isMobile: false` but the rest of the iPhone settings | The wheel works, but a page with no `<meta name=viewport>` lays out at 393 px instead of a phone's 980 px, zoomed out. Most older and desktop-only sites look different from a real phone. |

## Decision

- **A target may name a device:** `targets: [{driver, device?, pool?, start_url?}]`. `device` is a name from Playwright's device list, for the Playwright version the server ships, such as `"iPhone 15"`, `"Pixel 7"` or `"iPad Pro 11"`. Any device works with either driver; Chromium with an iPhone or WebKit with a Pixel is allowed. An unknown name gets `400 bad_request`. Without `device`, the screen starts as today's 1280×800 desktop.
- **The driver starts the screen as that device** before it opens `start_url`:
  - WebKit creates the screen's context with the device's settings: viewport, scale, user agent, `isMobile` and touch.
  - Chromium applies the same settings to the first page over CDP. The emulation covers that page only. Pages the agent opens later are desktop pages, like the live view covering only the first page.
- **The live view follows the device's viewport.** Each frame's `deviceWidth`/`deviceHeight` is the viewport in CSS pixels. The viewer already sizes its canvas to the frame and maps clicks by these numbers.
- **On a touch device, human input becomes touch:**
  - A press and release becomes a tap.
  - The wheel keeps scrolling. Chromium takes the wheel event as is. Mobile WebKit refuses wheel events (row 5), so its driver scrolls the scrollable element under the pointer by the wheel's distance with a script.
  - Keys and text are unchanged.
- **Docs say this is emulation.** A phone screen is a desktop browser told to act like that phone. WebKit on Linux with an iPhone profile is not Safari on an iPhone, and Chromium with a Pixel profile is not Chrome on Android.

### SPEC changes

They land with the PR that implements them, so the spec never promises what the server doesn't do yet.

- §5 Concepts: a screen may be started as a device from Playwright's device list. It then has that device's viewport, scale, user agent and touch.
- §8 API: the `POST /runs` target gets `device?`. The notes say an unknown device gets `400`, and the default is a 1280×800 desktop.
- §10 Limitations: a device is emulation, not the real phone. On Chromium only the first page is emulated. On mobile WebKit the wheel scrolls by script, so the page sees scrolling but no wheel event.

## Rationale

- **Playwright's list as is (owner's choice):** it already has about 200 devices with measured settings, it ships with the `playwright-core` the server has, and it costs no list of our own. The cost is that a Playwright upgrade can rename or drop a device, so a name that worked can start getting `400`. That is the same kind of coupling as the Playwright version rule for WebKit agents ([ADR 0022](0022-webkit-screens-through-playwright.md)), and the release notes already name the Playwright version.
- We rejected a short list of our own. It would never change, but every new device would need a release.
- **Taps (owner's choice):** pages built for phones often react only to touch events: menus, carousels, buttons. Sending mouse clicks to a phone screen would leave a person unable to use them. Playwright and CDP both turn a tap into the usual `click` as well, so mouse-only pages keep working.
- **Keep `isMobile` and scroll by script on WebKit:** the point of a phone screen is to see the page as a phone does. Turning `isMobile` off would let the wheel work, but it changes the layout of every page without a viewport tag (row 6). A scripted scroll moves the page the same way a person's swipe would. Only the wheel event itself is missing, and real phones don't have one either.
- **The device on the target, not on the run:** one run should hold desktop and mobile screens side by side, which is the request in #83.

## Consequences

- The four-screen run from #83 works: Chrome and WebKit, desktop and mobile, in one run, all watchable and controllable.
- `POST /runs` takes one more optional field. Existing callers are unaffected.
- Device names depend on the server's Playwright version, so upgrades can break names. Release notes should mention removed devices.
- A phone screen with a high scale factor sends frames sized by the viewport in CSS pixels, so the live view looks softer than the real phone's screen. That is fine for watching and clicking.
- On Chromium, emulation belongs to the first page. A page the agent opens later is a desktop page, and the live view doesn't show it anyway.
- Mobile WebKit scrolling is a script, so a page that listens for `wheel` events sees none.
