# ADR 0033: iOS Simulator screens run on a Mac host that the server drives, with idb for the picture and taps and WebDriverAgent for the agent

- Status: Accepted
- Date: 2026-12-11
- Issue: #91

## Context

Issue #91 adds an iOS Simulator screen: an agent drives it, people watch it live and take over with taps, swipes and typing, like a browser screen today. The Simulator ships with Xcode, and Xcode runs only on macOS. So it can't run in the Linux Docker image, which is the only thing we ship ([ADR 0005](0005-self-hosted-docker-image-is-the-only-distribution.md), [SPEC §3 principle 5](../spec/SPEC.md#3-principles)).

The questions:

- Where the Simulator runs, and what a self-hoster installs on the Mac.
- How many fit on one Mac.
- How the agent connects. ScreenFarm passes the connection through and doesn't interpret it ([ADR 0004](0004-cooperative-pause-for-human-takeover.md)).
- How a person's taps and typing get in. `simctl` has no tap or key command.
- Where the live picture comes from. Today it is Chromium's screencast ([ADR 0001](0001-cdp-screencast-for-live-view.md)), and the viewer expects JPEG `Frame`s.
- How the agent's connection stays limited to its run's credentials.

### What the spike found

The spike ran on a MacBook (Apple Silicon, 10 cores, 16 GB, macOS 14.3, Xcode 15.4) against an iPhone 15 on iOS 17.5, with a small page in Safari that reported its own touch, key, input and scroll events. The Mac was busy at the time: Docker and an Android emulator were running, and memory was under pressure (about 5 GB in the compressor). CPU figures are the sum over the Simulator's own processes, sampled from `ps` over 10 s; "100%" is one core.

idb: the current `idb_companion` (1.7.x and 1.8.0, November 2026) needs macOS 15 and Xcode 26, so the spike used `idb_companion` 1.1.8 (August 2022) with the `fb-idb` 1.1.7 Python client. WebDriverAgent and Appium were not installed (below).

| # | Question | What we tried | Result |
|---|---|---|---|
| 1 | Does `simctl` take input? | `xcrun simctl help`, `simctl io help` | **No.** No tap, swipe or key command. `simctl io` only records and takes screenshots. `simctl openurl` opens a URL; `simctl pbcopy` sets the pasteboard. |
| 2 | Taps through idb | `idb_companion --udid <udid>`; one long-lived gRPC client calls `tap(x, y)` in points | Works. The page sees `touchstart`, `touchend` and `click` at the right place. Tap call to the page's `touchstart` (including the page's beacon back to the Mac): **p50 13 ms**, max 352 ms (n=15; the max was the first call). Through the `idb ui tap` CLI, which starts Python each time: p50 315 ms. |
| 3 | Swipes | `swipe((196,600), (196,200), 0.3 s)` | The page scrolls (`scrollY` 816). |
| 4 | Typing | `idb ui text "abc"` | Arrives as real key events (`keydown`, `input`). The iOS keyboard applies its own rules: the first letter was capitalized ("Abc"). |
| 4 | Non-ASCII text | `idb ui text "é한글"` | **Fails**: "No keycode found for é". idb types only what maps to a US keyboard key. |
| 4 | Non-ASCII through the pasteboard | `simctl pbcopy` with "é 한글 붙여넣기", then Cmd down, V, Cmd up as raw HID key events through idb | Works: one `input` event with the whole string. The four HID events took 26 ms. `simctl pbpaste` timed out (60 s) here, so reading the pasteboard back is not reliable. |
| 5 | Picture: `simctl io screenshot` loop | One `simctl` process per frame, JPEG, 1179×2556 | 4–5.5 fps when the Mac was quieter, 1.4 fps under load. The loop itself costs 58% of a core in `simctl` processes, plus about 10% in the Simulator. Tap to the first screenshot that shows the change: **p50 435 ms** (273–465, n=8). |
| 5 | Picture: `simctl io recordVideo` to a pipe | To stdout (`-`), and to a FIFO with and without `--force` | **Doesn't stream.** Stdout: "rendering to standard out is no longer supported". FIFO: refused because the file exists; with `--force` it replaces the FIFO with a QuickTime file, written when recording stops. It also writes frames only when the screen changes. |
| 5 | Picture: idb `video-stream` | `--format h264 --fps 30`, a page animating at 60 fps | **24.5 fps** at full size (1178×2556, 245 frames in 10 s), 3–4% of a core in `idb_companion` and 1–3% in the client. The Simulator encodes in hardware. `--format mjpeg` and `minicap` gave no bytes with this old idb. |
| 5 | h264 to our JPEG `Frame` | idb h264 piped into `ffmpeg -vf scale=393:-2 -f mjpeg` | About 24 fps of 393×852 JPEGs, 12 KB each, at 18% of a core for ffmpeg. |
| 5 | Picture latency through h264 + ffmpeg | Tap, then watch decoded frames for a page that flips black and white on `touchstart` | **p50 0.9–1.4 s, min 97 ms, max 2.6 s** (two runs, n=10 and 9). The delay grows over a run: frames queue up in the decoder. ffmpeg's low-delay flags (`-flags low_delay`, `-fflags nobuffer`) stopped it from decoding at all. A tuned decoder (VideoToolbox, no frame reordering) was not tried. |
| 6 | Memory per Simulator | Booted a second iPhone 15 Pro (iOS 17.5) headless; summed `footprint` over each device's `launchd_sim` process tree (about 150–190 processes) | **About 2.4 GB** per idle device, 2.5 GB with Safari open. Both devices measured the same. The sum of RSS swung from 0.16 to 5 GB between runs because of compression, so it is not usable. |
| 6 | CPU per Simulator | Same sampling | A device showing a 60 fps page: 64–80%. A device on a static page: 14–55% (noisy on this Mac). A second idle device added nothing measurable. |
| 7 | Starting a screen | `simctl clone` of a device that has booted once, then `simctl bootstatus -b`, `erase`, `delete` | Clone 5.8 s; boot of the clone **5 s**; erase under 1 s. The first boot of a never-booted device took 34 s. A clone's disk use was not measured exactly; the template devices here take 0.9–1.7 GB each. |
| 8 | Isolation of idb | `idb_companion --help`, startup log | One companion serves one UDID. By default it listens on **all interfaces, TCP 10882, with no authentication** (`[IPv6]::`). `--grpc-domain-sock PATH` serves on a Unix socket instead. |
| 9 | WebDriverAgent | Looked for Appium, WDA and `xcodebuild` products | Not installed. Not built here: Appium plus its XCUITest driver is a Node install, and WDA has to be built with `xcodebuild` or taken from a prebuilt release, which is more than this spike set out to install. WDA itself was not measured. |

Facts from outside the spike:

- idb (`meta/idb`, MIT) is maintained again. It had no release from August 2022 to October 2026, then about 20 releases up to 1.8.0 on 2026-11-30. Current releases need macOS 15 and Xcode 26.
- WebDriverAgent (`appium/WebDriverAgent`) is BSD-licensed and maintained by the Appium project. It runs as an XCTest bundle inside the Simulator and serves WebDriver over HTTP on a port of the Mac. Appium's XCUITest driver builds and starts it.
- Apple's macOS license allows up to two more copies of macOS in virtual machines on each Mac, and the Virtualization framework refuses a third. The Simulator is not a macOS VM: a Mac can boot several Simulators, limited only by memory and CPU. The two-VM limit matters only if someone runs the Mac host inside macOS VMs.

## Decision

**iOS screens run on a Mac host, a small Node program from this repo that runs on the Mac outside Docker. The ScreenFarm server, still in Docker, drives it over one authenticated WebSocket. The host uses `simctl` for the device, `idb_companion` for the picture and human input, and WebDriverAgent for the agent's connection.**

- **The Mac host (`packages/device-host`)** runs on a Mac with Xcode, `idb_companion` and WebDriverAgent. The self-hoster clones the repo on the Mac and starts it with one command. It listens on one port and accepts the server only with a shared key, `DEVICE_HOST_KEY`. The server finds it at `DEVICE_HOST_URL` (for Docker on the same Mac, `ws://host.docker.internal:<port>`). There is one host per server in this version.
- **The same host also runs Android emulators.** The Mac host is one program for both device kinds: iOS Simulators as decided here, and Android emulators as the Android ADR (#139) decides. Each kind has its own pool on the host, `ios: {ios_slot: MAX_IOS_SCREENS}` and `android: {android_slot: MAX_ANDROID_SCREENS}`, but both count against the same Mac's memory: about 2.4 GB per Simulator (measured here) and about 2.3 GB per emulator (measured in #139).
- **A new `ios` driver** in the server implements `ScreenDriver` by sending commands to the host. The host:
  - `start`: clones a template device (`IOS_DEVICE`, default an iPhone on the newest installed runtime) that the host boots once at startup, boots the clone, opens `start_url` with `simctl openurl` if there is one, starts one `idb_companion` for the clone on a Unix socket, and starts WebDriverAgent on that clone on a port bound to `127.0.0.1`.
  - `stop`: stops both, shuts the clone down and deletes it. `onExit` fires when the clone stops booted without being asked.
- **Live picture:** the host reads the companion's h264 stream (`--fps 30`), decodes it to JPEG at the device's size in points (393×852 for an iPhone 15) and sends `Frame`s to the server, with `deviceWidth/Height` in points, `offsetTop` 0 and `pageScaleFactor` 1. The viewer is unchanged. Before it ships, the host's decoder must show a tap within 300 ms p50 on the spike's flip page. If it can't, the host falls back to a `simctl io screenshot` loop (about 4 fps, under 0.5 s).
- **Human input** goes through the companion's HID calls:
  - A mouse press and release becomes a tap. A press, move and release becomes a swipe.
  - The wheel becomes a swipe of the same distance.
  - Keys map to HID key codes, with modifiers held.
  - `text` that is all US-keyboard characters is typed. Any other text goes to the pasteboard with `simctl pbcopy` and is pasted with Cmd+V.
- **The agent's connection** is WebDriverAgent's HTTP API for that one Simulator, passed through unchanged by a new route, `/wda/:screenId/:token/*`. The token is in the path because WebDriver clients append their own paths to the base URL and drop a query. `connect_url` is that base URL. Agents use a WebDriver client pointed at it (for example Appium's `webDriverAgentUrl`, or any WDA client).
- **An `ios` pool on the Mac host, `ios: {ios_slot: MAX_IOS_SCREENS}`**, default 0, so iOS is off until a self-hoster turns it on. A target asks for it with `{driver: "ios"}`. The docs suggest one screen per 3 GB of memory the Mac has left after its other work, and no more than one per two cores, counting iOS and Android screens together.
- **Docs say plainly what the Mac needs:** Apple Silicon, Xcode with an iOS runtime, `idb_companion` and WebDriverAgent at versions that match that Xcode, Node 26, and enough memory.

### SPEC changes

The spec takes them with this ADR, each marked as not built yet. Rows of the tables that tests pin to the server (§8's routes, §9's variables) join those tables in the PR that builds them.

- §3 Principles, 5: "Docker only" gets one exception: device screens on a Mac (iOS Simulators, and Android emulators per #139) need the Mac host running outside Docker.
- §4 Scope: move iOS (Simulator) from "Later" to v0.1. Real iPhones stay later.
- §5 Concepts: an `ios` pool, `ios: {ios_slot: N}`, for the `ios` driver, there only when `MAX_IOS_SCREENS` is above 0. A screen of the `ios` driver is a Simulator on the Mac host, which also serves the `android` pool.
- §8 API:
  - `POST /runs`: `driver` may be `"ios"`.
  - New row: `/wda/:screenId/:token/*` | `run:admin` in the path, run not terminal, screen live | WebDriverAgent's HTTP API for that screen's Simulator, passed through unfiltered. `connect_url` of an iOS screen is its base URL. `/cdp` and `/pw` on an iOS screen, and `/wda` on another driver's screen, get `404 not_found`. `bad_gateway` covers `/wda`.
  - `/ws` input notes: on an iOS screen, coordinates are in points; a press and release is a tap; the wheel scrolls by a swipe.
- §9 Configuration: `MAX_IOS_SCREENS` (default `0`), `DEVICE_HOST_URL`, `DEVICE_HOST_KEY` (required when the host serves any pool; shared with Android), `IOS_DEVICE` (on the host).
- §10 Limitations:
  - An iOS screen's `connect_url` has its token in the path. Proxies log paths, so configure the proxy not to log `/wda`.
  - Pausing stays cooperative: WebDriverAgent keeps taking the agent's commands during a takeover.
  - The Mac host and the server trust each other fully through `DEVICE_HOST_KEY`. Anyone with a shell on the Mac can drive every Simulator and emulator on it.
  - Text that isn't on a US keyboard goes through the Simulator's pasteboard, so the app sees a paste, not typing.
- §11 Technology: "iOS Simulator through `simctl`, `idb_companion` (picture, input) and WebDriverAgent (agent), on a Mac host outside Docker."

## Rationale

- **One host for iOS and Android (owner's choice):** one program to install, one key and one URL, and one place that knows the Mac's memory, instead of two hosts competing for it.
- **A Mac host, not the whole server on the Mac:** running the Node server natively on macOS would also work, but it would replace the Docker image as the way to run ScreenFarm for anyone with iOS screens. A host keeps everything else in the image and limits the native part to the few hundred lines that have to touch `simctl`.
- **The server talks to the host, not the host to the server:** the pool and its capacity stay static configuration, like today's pools. The other direction (the host dials out and registers its capacity) would suit a Mac behind NAT and several Macs per server, and is the natural next step.
- **Rejected: the server in Docker talks to `idb_companion` directly.** Booting, cloning and deleting devices still needs `simctl` on the Mac. The companion also listens on every interface without authentication by default, so exposing it to the container exposes it to the network.
- **idb for the picture:** its h264 stream is the only source measured that is both live and cheap: 24 fps at 3–4% of a core, against 4–5 fps at about 70% for a screenshot loop. `recordVideo` can't stream at all. Its latency through ffmpeg is still too high, which is why the Decision sets a target and a fallback. Capturing the Simulator window with ScreenCaptureKit was not tried: it needs the Simulator app's window on screen and the Screen Recording permission, and a headless boot has no window.
- **idb for human input:** measured at 13 ms p50 for a tap through a kept-open connection, with swipes and HID keys working. WebDriverAgent can also tap, but it goes through XCTest and the agent's own session, and the human's input should not depend on the agent's connection. Posting `CGEvent`s or AppleScript to the Simulator window was rejected: it needs a visible window, the Accessibility permission, and it moves the Mac's own pointer.
- **WebDriverAgent for the agent, not idb:** WebDriver over HTTP goes through our server like `/cdp`, with the token in the path, and the Appium ecosystem already speaks it. idb's gRPC client can't send a token and would need a local forwarder on the agent's machine. An Appium server on the Mac was rejected for `connect_url`: one Appium server can open a session on any Simulator it can see, so keeping an agent on its own screen would mean reading the new-session request, which [ADR 0004](0004-cooperative-pause-for-human-takeover.md) says we don't do. One WebDriverAgent per Simulator can only drive that Simulator.
- **Maestro and agent-device** drive Simulators through their own runners on the same Mac. They can't use a remote `connect_url` and are left to a later issue.
- **Clone a booted-once template:** a clone boots in 5 s, against 34 s for a fresh device, and starts every screen from the same clean state. `erase` would be faster still but would make screens share one device.
- **Pasteboard for non-ASCII text:** idb can type only keys on a US keyboard, and Hangul is part of the user's own testing. `simctl pbcopy` plus Cmd+V delivered "é 한글" in one input event.

## Consequences

- iOS needs a second thing to install and run, outside Docker. Principle 5 gets an exception, and the docs must say which Mac, Xcode, idb and WDA versions work together. A Mac that can't run the current idb (macOS 14, Xcode 15) needs idb 1.1.8, as in this spike.
- Each iOS screen costs about 2.4 GB of memory and up to most of a core, plus about 25% of a core for the picture (companion and decoder). Android emulators on the same Mac take about 2.3 GB each from the same memory. A 16 GB Mac doing nothing else fits about three devices in total; a 64 GB Mac mini fits more, limited by cores.
- Two tools on the Mac (idb and WebDriverAgent) instead of one. If WebDriverAgent's own MJPEG stream and taps turn out good enough, a later ADR can drop idb.
- The live view may be slower than a browser's until the decoder meets the 300 ms target.
- `connect_url` for iOS carries its token in the path, unlike `/cdp` and `/pw`.
- Real iPhones, several Macs per server, and Maestro-style local runners are not covered.
- WebDriverAgent was not measured in this spike: build or download time, start time per Simulator, and its memory are still unknown. The first implementation PR measures them before the driver is merged.
