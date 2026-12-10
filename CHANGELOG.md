# Changelog

Notable changes to ScreenFarm. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow the root `package.json` (see the spec's [versioning](docs/spec/SPEC.md#12-versioning)).

## Unreleased

## 0.1.0 - 2026-12-11

The first release. The image is `ghcr.io/seungdeok/screenfarm:0.1.0`, for linux/amd64 and linux/arm64.

WebKit agents must use Playwright 1.65 (`playwright-core` 1.65.x), the same major.minor as the server.

### Added

- One Docker image and a compose file, configured with environment variables. No database and no `docker.sock`.
- Web screens: one headless Chromium per screen, with a 1280x800 page.
- WebKit screens, the engine inside Safari, one Playwright-launched WebKit per screen. Off until you set `MAX_WEBKIT_SCREENS`.
- An HTTP API to create a run, wait for it, ask for a human, resume, complete, cancel and end it.
- An agent drives a screen through `connect_url`: `chromium.connectOverCDP()` for Chromium, `webkit.connect()` for WebKit.
- Runs with up to 16 screens across pools. A run that can't fit as a whole is rejected at once; the others wait in line, and the oldest gets the next free screens.
- A control page per screen, live in the browser. It works as soon as the run is created, even while the run waits in line.
- A person's first click or key on a screen switches it to them, and the run waits for them. `resume` gives the screen back to the agent.
- One person per screen at a time. More control links, one per person, each with an optional display name.
- A person with the control link can end the run from the page, after confirming.
- The live view follows the newest open tab or popup, and goes back when it closes.
- Typing in Korean, Japanese or Chinese: the screen shows the letter being composed.
- The control page in English and Korean, following the browser's language.
- An open control page keeps its run from being cancelled as idle, for up to 30 minutes after its last input.
- A warning at start when the machine's CPUs or memory look short for the configured screens.
- A JavaScript SDK in this repo (`packages/sdk-js`), a Playwright example, and a Slack bot example that hands a screen to people in a thread.

### Security

- The port is published on the loopback interface only, unless you open it.
- The generated API key is made once, kept in the `api-key` volume with mode `0600`, and never logged. You can also set it, or pass it as a file.
- Page links carry their token in the URL fragment, so it never reaches the server's or a proxy's logs, and the page removes it from the address bar.
- Pages send a strict CSP, `Referrer-Policy: no-referrer` and `nosniff`.
- Screens listen on no TCP port (Chromium serves DevTools over a pipe, WebKit over a Unix socket), so a page in one screen can't reach another screen's browser.
- An agent's CDP connection can only use the sessions it attached itself. When it leaves, its contexts are closed and downloads are denied again.
- Caps on sockets still waiting to log in, and on inputs in flight per screen.
- The container runs as a non-root user, and browser profiles live in memory.

### Known limitations

- One instance is a single trust domain: anyone with a `connect_url`, and a renderer exploit on any page a screen loads, can reach the instance's secrets and the other screens. Chromium runs without its sandbox.
- State lives in memory. A restart ends every run and every link.
- Pausing is cooperative. While a person has a screen, the agent can still send input.

The full list is in the [spec](docs/spec/SPEC.md#10-limitations).
