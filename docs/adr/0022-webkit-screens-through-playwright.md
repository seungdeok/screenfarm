# ADR 0022: WebKit screens run a Playwright-launched WebKit per screen, shared with the agent through `browser.bind()`

- Status: Accepted
- Date: 2026-12-06
- Issue: #74, #77

## Context

The user wants Safari as well as Chrome. Real Safari runs only on macOS, with one `safaridriver` session at a time, and can't run in the Docker image ([ADR 0005](0005-self-hosted-docker-image-is-the-only-distribution.md)). The decision is to add **WebKit**, the Safari engine, through Playwright's WebKit build, as a second screen driver next to the Chromium one.

Everything above the driver stays: scheduler, pools, leases, links, viewer, SDK. But today's live view, input and agent connection are all CDP, which WebKit doesn't speak. Spike #74 ran the questions below on this machine (macOS 14.3, Apple Silicon) and in the `screenfarm:dev` image with WebKit added (arm64 natively, amd64 under QEMU), hardened like `docker-compose.yml` (non-root, `cap_drop: ALL`, `no-new-privileges`, tmpfs `/tmp`). Playwright and `playwright-core` 1.65.1, WebKit 27.2 (`webkit-2388`, the WPE port on Linux).

### What the spike found

| # | Question | What we tried | Result |
|---|---|---|---|
| 1 | Can the agent and the driver use the same page? | `webkit.launchServer()` + two `webkit.connect()` clients | **No, by default.** The second client sees 0 contexts: contexts are per connection. |
| 1 | | `launchServer({ _sharedBrowser: true })` | Shared: the second client sees the page, reads and types into it. But `_sharedBrowser` is a private option, and the server listens on a TCP port (below). |
| 1 | | Driver launches WebKit in-process (`webkit.launch()`), creates the page, then exposes it with the public `browser.bind()` (a Unix socket). Our server bridges the agent's WebSocket to that socket. | **Works end to end.** The agent (`webkit.connect("ws://…/pw/s1?token=…")`) sees the driver's page, navigates and fills an input; the screencast keeps streaming the same page; a human's click, `End` and text land in it (`"agent+human"` read back by the agent); a bad token is refused; the page survives the agent disconnecting, even after `browser.close()`; the agent can reconnect; the socket is removed when the browser closes. |
| 2 | Live view | `page.screencast.start({ onFrame, size: 1280×800, quality: 60 })` (public API, JPEG frames, both engines) vs a `page.screenshot()` loop, 10 s each, `--cpus 4` | WebKit, static page: 0.1 fps, ~1% CPU (frames only on change). Animated 60 fps canvas: 48.8 fps, 225% of a core, the same as with no frame source (224%): the cost is WebKit's software rendering of the page, not the screencast. Screenshot loop: 113–158 fps but 104% (static) to 311% (animated). Chromium for comparison: our raw CDP screencast 60 fps at 58% (48% with none). Frames continue across navigations and while typing. |
| 3 | Input | Our `InputEvent` mapped onto `page.mouse` / `page.keyboard`, checked against the DOM events | Click, double click (`detail` 2, `dblclick`), right click (`contextmenu`), Shift+click and Shift+A (modifiers synced as held keys), Backspace, ArrowLeft, wheel (scrolled 300), `insertText` with `é` and Hangul: all as expected. `back`/`forward` buttons have no Playwright equivalent. `code` is ignored (Playwright derives it from `key`). Latency from the dispatch call to the page's event: p50 0–1 ms, p95 1 ms (Chromium the same). |
| 4 | Agent connection | A `/pw/:screenId?token=` WebSocket that bridges to the `bind()` socket (messages ↔ NUL-delimited JSON) | Works with `webkit.connect()`, same auth rule as `/cdp`. The agent's Playwright must have the **same major.minor** version as the server's (Playwright's documented rule for `connect`). |
| 5 | Docker | `npx playwright@1.65.1 install --with-deps webkit` on `node:26-trixie-slim` (the screenfarm image) | Builds and runs on both. arm64 natively: 1:17 to build, image 1.10 GB → 1.86 GB (+753 MB, +68%). amd64 under QEMU: 2:21 to build, 1.09 GB → 1.86 GB (+773 MB), and the end-to-end `bind()` prototype passes there too. 240 Debian packages (GTK4, GStreamer, WPE) plus 269 MB of WebKit. Runs as `screenfarm` with every capability dropped. |
| 5 | Memory | 3 screens, each its own WebKit, on a simple page, `docker stats` | Idle 73 MiB; 1 screen 277; 2 → 472; 3 → 666: **about 195 MiB per WebKit screen**. Chromium in the same container and setup: 248, 413, 579 (about 165 MiB). |
| 6 | Isolation | Process list and `/tmp` while two browsers run, and after `close()` | One process tree per screen (`MiniBrowser`, `WPEWebProcess`, `WPENetworkProcess`). Each has its own profile, `playwright_webkitdev_profile-*`, mode 0700 under `os.tmpdir()`, removed on close. No `bwrap`: the web process runs without a sandbox, like Chromium with `--no-sandbox` ([ADR 0011](0011-chromium-runs-without-its-sandbox.md)). |
| 6 | What a page can reach | The [ADR 0020](0020-what-a-page-in-a-screen-can-reach-without-an-exploit.md) table, from a page in WebKit screen A | With `bind()`, **a WebKit screen listens on no TCP port** (inspector on a pipe, agent on a Unix socket): there is nothing of screen B for a page to reach. Server, other loopback services and `file://` behave as in ADR 0020 (CORS, `4401`, token required; blind sends and port scanning possible). With `launchServer`, by contrast, a page whose origin is `127.0.0.1` or `localhost` **can open screen B's Playwright WebSocket if it knows the path**: Playwright's Origin check allows loopback origins (`101`), refuses others (`403`), and `/json` (which returns the path) is unreadable cross-origin. |

## Decision

Add a `webkit` driver, `packages/drivers/webkit`, built on Playwright's public API:

- **One WebKit per screen.** `start` calls `webkit.launch({ headless: true })` in the server process, creates one context (1280×800) and one page, and opens `start_url`. `stop` closes that browser; its profile directory is removed with it. `onExit` fires on the browser's `disconnected` event when the driver didn't ask for it.
- **The agent shares the page through `browser.bind()`.** The driver binds each screen's browser to a Unix socket. `connectUrl(screenId)` returns that socket path. Nothing listens on TCP.
- **The server adds `WS /pw/:screenId?token=`**, with exactly the rules of `/cdp`: a `run:admin` token, a run that hasn't ended, a live screen. It bridges WebSocket messages to the socket's NUL-delimited JSON. `connect_url` for a WebKit screen points there, and the agent connects with `webkit.connect(connect_url)` using the server's Playwright major.minor version.
- **The live view uses `page.screencast.start({ onFrame })`** with JPEG frames at 1280×800, mapped onto our `Frame` (`viewportWidth/Height` as `deviceWidth/Height`, `offsetTop` 0, `pageScaleFactor` 1). The viewer is unchanged.
- **Input maps `InputEvent` onto `page.mouse` and `page.keyboard`**, syncing modifier bits as held keys. `back` and `forward` buttons are not supported.
- **A `webkit` pool** with capacity `{webkit_slot: MAX_WEBKIT_SCREENS}`, default 0, so the driver is off until a self-hoster turns it on.
- **One image ships WebKit for everyone.** There is no separate `:webkit` tag. The owner chose one artifact to publish and test over a smaller image for people who don't use WebKit.

### SPEC changes

Each change lands in the PR that implements it, so the spec never promises what the server doesn't do yet: §5, §8 and §9 with the server (#78), §4, §10 and §11 with the driver and the image (#79, #80).

- §4 Scope v0.1: "Web screens: one headless Chromium per screen, or one headless WebKit (the Safari engine, Playwright's build) per screen."
- §5 Concepts: a second default pool, `webkit: {webkit_slot: N}`, for the `webkit` driver; a target asks for it with `{driver: "webkit"}`.
- §8 API: `WS /pw/:screenId?token=` | `run:admin`, run not terminal, screen live | the Playwright protocol, bridged unfiltered to the screen's WebKit. `connect_url` of a WebKit screen is this URL; use `webkit.connect(connect_url)` with the server's Playwright major.minor version.
- §9 Configuration: `MAX_WEBKIT_SCREENS`, default `0`, the capacity of the `webkit` pool.
- §10 Limitations: a WebKit screen listens on no TCP port, so a page in another screen can't reach it; its web process runs without a sandbox like Chromium's; the agent's Playwright version is tied to the server's.
- §11 Technology: "WebKit through Playwright (`playwright-core`, WebKit's WPE port on Linux), one process and profile per screen."

## Rationale

- `launchServer` with the default (public) behaviour can't share a page: measured, the second client sees no context. Its private `_sharedBrowser` option can, but it is undocumented, and it opens a TCP port that a loopback-origin page can drive if it learns the path. `browser.bind()` is public, shares the browser by design, and uses a Unix socket, which no web page can open.
- `page.screencast` is public and costs nothing beyond the page's own rendering; a screenshot loop costs a full core on a static page.
- Having the agent drive through our own API instead (no Playwright on the agent side) would drop the main reason to offer WebKit: running existing Playwright scripts against the Safari engine.
- Real Safari was ruled out by ADR 0005 and by its one-session limit.
- A `/pw` passthrough at the WebSocket level (like `/cdp`) doesn't work with `bind()`, whose socket isn't a WebSocket; bridging messages is a few lines and keeps the agent's view the standard `webkit.connect()`.

## Consequences

- **Image size:** +753 MB on arm64 and +773 MB on amd64 (to 1.86 GB) for everyone, even with `MAX_WEBKIT_SCREENS=0`. A separate `:webkit` tag would have avoided that at the cost of a second artifact to publish and test; we chose one image.
- **Version lock:** agents must use the same Playwright major.minor as the server. Every Playwright upgrade in the image is a breaking change for WebKit users, and the release notes must say which version to use. Chromium agents are unaffected (CDP).
- **CPU:** WebKit renders in software in the container. Animated pages cost several times more CPU than in Chromium (224% vs 48% of a core for a 60 fps full-screen canvas). Static pages cost nothing.
- **Memory:** about 195 MiB per WebKit screen.
- **Fidelity:** this is WebKit's Linux (WPE) port with Playwright's patches, and it reports a macOS Safari user agent. It is close to Safari, not Safari: platform features (Apple Pay, some media codecs, fonts) differ.
- **Same limits as Chromium:** only the first page is streamed; contexts the agent creates stay until the screen stops; pausing is cooperative.
- The WebKit browser runs inside the server process tree through Playwright (`playwright-core` becomes a server dependency).
