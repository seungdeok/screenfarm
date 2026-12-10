# ADR 0026: Android screens run one emulator per screen on a Linux x86-64 host with KVM, reached over adb through the server

- Status: Proposed
- Date: 2026-12-10
- Issue: #90

## Context

Issue #90 adds a second kind of screen: an Android emulator that an agent drives and a person can watch and take over, like a browser screen today. Three things have to be decided before any code:

- **Where the emulator runs.** The emulator is a virtual machine. It needs hardware virtualization: KVM on Linux, Hypervisor.framework on macOS. Principle 5 says "Docker only, no VMs" ([SPEC §3](../spec/SPEC.md#3-principles)), and we ship one Docker image ([ADR 0005](0005-self-hosted-docker-image-is-the-only-distribution.md)).
- **How the agent connects.** ScreenFarm passes the agent's connection through without understanding it ([ADR 0004](0004-cooperative-pause-for-human-takeover.md)). Appium, Maestro and similar tools all run on the agent's side and talk to the device over adb.
- **Where the live picture comes from, and how a person's input gets in.** The browser uses the CDP screencast and `Input.dispatch*` ([ADR 0001](0001-cdp-screencast-for-live-view.md)). The viewer expects JPEG frames and our `InputEvent`.

### What the spike found

The spike ran on a Mac (Apple M1 Pro, macOS 14.3, 16 GB) with Android Emulator 35.2.10, platform-tools 35.0.2, an Android 12 (API 32) `google_apis` arm64 image at 1080×2400, 1536 MB guest RAM, and scrcpy 3.1. It used the emulator's gRPC API on port 8554 (with its token) from a Node client (`@grpc/grpc-js`), and a second, headless emulator from the same image (`-no-window -no-snapshot`) for the keyboard and memory rows. CPU is `ps` CPU time over wall time, where 100% is one core. "Animated" is a full-width CSS animation in the WebView shell. **Nothing was measured on Linux or KVM**: this Mac has no Linux host, and Docker Desktop here has no `/dev/kvm` (row 1). Rows marked "docs" come from documentation, not measurement.

| # | Question | What we tried | Result |
|---|---|---|---|
| 1 | Can the emulator run in Docker on a Mac? | `docker run --device /dev/kvm alpine` on Docker Desktop 27.4 (Apple Silicon) | **No.** "error gathering device information while adding custom device /dev/kvm: no such file or directory". Docker Desktop's VM has no KVM. |
| 1 | Which Linux hosts can run it? | Google's SDK repository manifest (`repository2-3.xml`), emulator 37.4.3 | docs: the emulator is published for `linux_x64`, `darwin_aarch64`, `darwin_x64` and `windows_x64`. **There is no Linux arm64 build.** On Linux, acceleration needs KVM and a system image of the host's architecture, so an Android screen needs a **Linux x86-64 host with KVM** and an `x86_64` system image. |
| 1 | Can we ship the emulator in our image? | Android SDK License Agreement, §3.4 | docs: "you may not copy (except for backup purposes), modify, adapt, redistribute ... the SDK or any part of the SDK". The emulator and the system images are part of the SDK. They can't go in the published image. |
| 1 | How big is the download? | Sizes in the SDK manifests | docs: emulator `linux_x64` 354 MB. x86_64 system images: AOSP `default` 721 MB (API 34) to 844 MB (API 36), `google_apis` 1.56 GB (API 34) to 1.90 GB (API 36). On disk here: the API 32 arm64 `google_apis` image is 4.2 GB, the emulator 960 MB. |
| 2 | Live view: emulator gRPC `streamScreenshot` | RGB888, 10 s each | Static screen: **1 frame in 10 s** (frames only on change), emulator CPU unchanged (~12%). Animated, emulator alone: 65%. Animated at 540×1200: **59.6 fps**, latency from the emulator's frame timestamp to the client p50 6.7 ms, p95 10.2 ms, emulator 111%, client 18%, 116 MB/s of raw pixels. At full 1080×2400: 26 fps, p95 118 ms, 130%. PNG at 540×1200: 36.8 fps, 166%. The image is scaled only when both `width` and `height` are given. |
| 2 | Encoding those frames as JPEG for our viewer | `jpeg-js` (pure JavaScript) on the client, quality 60 | 540×1200: 25.5 ms a frame, 21.7 fps with the client at 109%. 360×800: 12.8 ms, 48.6 fps at 154%. A native encoder would be faster; not measured. |
| 2 | Live view: `adb exec-out screencap` loop | 10 frames each | `-p` (PNG, 71 KB): 356 ms a frame (2.8 fps). Raw (10 MB): 708 ms. |
| 2 | Live view: `screenrecord --output-format=h264 -` | 540×1200, 10 s, animated | 598 frames (about 60 fps), 1.8 Mbit/s, emulator 118%. docs: one recording stops after at most 180 s. |
| 2 | Live view: scrcpy 3.1 | `--no-window --no-playback --max-size=1200 --record`, 10 s, animated | H.264 544×1200, 221 frames (about 22 fps), 0.6 Mbit/s, emulator 117%. Pushes its own server to the device over adb. Apache-2.0. |
| 3 | Tap | gRPC `sendTouch` (pressure 1, then 0) vs `adb shell input tap`, on a page that changes colour on `touchstart`, 10 taps each | `sendTouch` call: p50 2.5 ms, p95 121 ms. **Tap to the first changed frame: gRPC p50 86 ms** (71–264), adb p50 115 ms (91–189). An `adb shell input tap` call takes 54–118 ms on its own. |
| 3 | Keys and text | gRPC `sendKey` with `text` and `key`; `adb shell input text`; gRPC `setClipboard` + `adb shell input keyevent KEYCODE_PASTE` (279), read back from the page | With the AVD's default `hw.keyboard = no`, gRPC keys do nothing. With `hw.keyboard = yes`: `"abc"`, `"x"`, `Backspace` and `"!"` land; **`"가"` and `"é"` are dropped**. `adb shell input text "hello"` works (172 ms); with Hangul it fails (`NullPointerException`). **Clipboard + paste puts `"안녕"` and `"세계"` in the field** (175 ms), and Android shows a "pasted from your clipboard" toast. A gRPC paste key (`Paste`, evdev `KEY_PASTE`) does not paste. |
| 4 | Agent connection: adb through one authenticated socket | A WebSocket relay that checks `?token=` and pipes bytes to the emulator's adb port (5555), plus an agent-side helper that listens on a local TCP port and opens that WebSocket; then `adb connect 127.0.0.1:<port>` | **Works.** The device shows as `127.0.0.1:15560 device`. `adb shell echo`: 40–110 ms through the tunnel, 38–79 ms direct. `adb push` of 20 MB: 54.7 MB/s tunnelled, 84.4 MB/s direct. A wrong token gets `401` at the upgrade and the device stays `offline`. Only that one device is reachable through it. |
| 4 | Is adb itself authenticated? | `getprop` | `ro.adb.secure=0`, `ro.build.type=userdebug`: adbd accepts any connection, and `adb root` is available. Our token is the only gate. |
| 4 | gRPC's own auth | The running emulator's discovery file; a second emulator started with `-grpc 8556` | Started normally, gRPC listens on `127.0.0.1:8554` and refuses calls without the token in the discovery file (`UNAUTHENTICATED`). **Started with `-grpc <port>`, it listens on `[::]` with no auth** ("security: Insecure, auth: none"). |
| 5 | What code inside the emulator can reach | `nc 10.0.2.2 <port>` from `adb shell` (uid `shell`, no root) to the host's `127.0.0.1` | **Connected and read the answers.** 10.0.2.2 is the host's loopback. A test listener answered. The emulator console port answered "Authentication required". **The emulator's adb port answered an adb `CNXN` handshake** with `device::ro.product.name=…`: adb has no auth (next row), so code in one emulator can get a shell on any emulator whose adb port is on the same loopback. Any app with network access can do the same as this shell. |
| 5 | Can the driver close it? | As root (`adb root`), `iptables -I OUTPUT -d 10.0.2.2 -j REJECT` in the guest; then, as uid `shell`, the same connections | **Yes.** The test listener and the adb port: "Connection refused". Internet (`ping 8.8.8.8`, TCP to `www.google.com:80`, so DNS too) still works, and the driver's own `adb shell` still works (35 ms): adb reaches the guest through the emulator's pipe, not the guest network. The rule lives in the guest, so it is gone after a guest reboot and must be set again. `adb root` needs a `userdebug` image (`google_apis` or AOSP `default`); Google Play images don't allow it. |
| 6 | Memory | `footprint` and `ps` | Headless emulator right after boot: **2.34 GB footprint** (1.68 GB of it guest RAM, 1536 MB configured), 2.1 GB RSS. The long-running windowed one: 434 MB RSS, because macOS had compressed most of it. On Linux the number to budget is RSS; not measured. |
| 6 | Boot and idle cost | Fresh AVD, `-no-snapshot`, until `sys.boot_completed=1` | Cold boot about **45 s**. First minute after boot: 77% CPU at the home screen; long-running and idle: about 12%. New AVD data directory: 819 MB. |

## Decision

Add an `android` driver, `packages/drivers/android`, that runs one Android Emulator per screen inside the ScreenFarm container, on a Linux x86-64 host with KVM.

- **Host.** Android screens need a Linux x86-64 host with KVM, and the container gets `/dev/kvm` (`devices: ["/dev/kvm"]` in compose, plus the `kvm` group). Nothing else changes about how ScreenFarm runs: one container, one port, no `docker.sock`. Docker Desktop on a Mac, and Linux arm64 hosts, can't run Android screens; on them the driver stays off.
- **The image doesn't contain the emulator or a system image.** The SDK license forbids redistributing them. When `MAX_ANDROID_SCREENS` is above 0 and the self-hoster has set `ANDROID_SDK_LICENSE=accept`, the server downloads the emulator and one x86_64 system image at start, with Google's `sdkmanager`, into a volume (`/data/android`), and reuses them on the next start. Without that variable it refuses to start the pool and logs why.
- **One emulator per screen, fresh each time.** `start` creates a new AVD under `DATA_DIR` from the shared, read-only system image, with `hw.keyboard = yes`, and boots it with `-no-window -no-audio -no-boot-anim -no-snapshot -read-only` on its own console/adb port pair. The screen is `live` when `sys.boot_completed` is 1. `stop` kills the emulator and removes its AVD directory. Nothing carries over between runs.
- **The guest can't reach the container's loopback.** Once the screen has booted, and before it is `live`, the driver runs `adb root` and adds `iptables -I OUTPUT -d 10.0.2.2 -j REJECT` in the guest (row 5), then `adb unroot`. Apps in the screen keep the internet but can't reach the server through loopback, other emulators' adb or console ports, or anything else listening on the container's `127.0.0.1`. This rules out Google Play system images, which have no `adb root`.
- **gRPC stays private.** The driver leaves gRPC at the emulator's default, loopback with a token from the discovery file (row 4), and never passes `-grpc <port>`, which listens on every interface with no auth. `-read-only` (several emulators sharing one system image) is from the docs and not measured.
- **The agent connects with adb through `WS /adb/:screenId?token=`**, with the rules of `/cdp`: a `run:admin` token, a run that hasn't ended, a live screen. The server pipes the WebSocket's bytes to that emulator's adb port without reading them. `connect_url` of an Android screen is this URL. adb can't open a WebSocket, so the JS SDK gets `adbTunnel(connect_url)`, which listens on a local port and returns `127.0.0.1:<port>` for `adb connect`. Appium, Maestro and other adb-based tools then use the device as any other.
- **The live view uses the emulator's gRPC `streamScreenshot`**, RGB888 scaled to 540 px wide. The driver encodes frames to JPEG and maps them onto our `Frame`: `deviceWidth`/`deviceHeight` are the frame's pixel size, `offsetTop` 0, `pageScaleFactor` 1. While an encode is running, newer frames replace the waiting one, so a slow encoder lowers the frame rate instead of building a queue. The viewer is unchanged; it already sizes its canvas to the frame.
- **Input goes through gRPC, except text.**
  - Mouse press, move and release become `sendTouch` with pressure 1 and 0: a click is a tap, a drag is a swipe. Coordinates are scaled from the frame to the device's pixels.
  - The wheel becomes a short touch swipe by the wheel's distance. Not measured.
  - Keys become `sendKey` with the key name.
  - `{kind: "text"}` becomes `setClipboard` with the text, then `KEYCODE_PASTE` over adb. This is the only way the spike got Hangul in.
- **A pool `android: {kvm: MAX_ANDROID_SCREENS}`**, default 0, so the driver is off until a self-hoster turns it on. An `android` screen's demand is `{kvm: 1}`.
- **A target asks for it with `{driver: "android"}`.** `start_url` and `device` ([ADR 0023](0023-a-target-can-start-its-screen-as-a-device.md)) are not allowed on it (`400`).

### SPEC changes

They land with the PRs that implement them, so the spec never promises what the server doesn't do yet.

- §3 Principle 5: add that Android screens are the one exception to "no VMs": they need a Linux x86-64 host with KVM, and `/dev/kvm` passed into the container. Everything else still needs only Docker.
- §4 Scope: move "Android" from Later to v0.1: "Android screens: one Android Emulator per screen, on a Linux x86-64 host with KVM."
- §5 Concepts: a third default pool, `android: {kvm: N}`, for the `android` driver, which exists only when `MAX_ANDROID_SCREENS` is above 0. An `android` screen's demand is `{kvm: 1}`.
- §8 API: the target's `driver` gets `"android"`; `start_url` and `device` are refused on it. A new route `WS /adb/:screenId?token=` | `run:admin`, run not terminal, screen live | the adb protocol, piped unfiltered to the screen's emulator. `connect_url` of an Android screen is this URL; `/cdp` and `/pw` on it get `404`, and `/adb` on other screens too.
- §9 Configuration: `MAX_ANDROID_SCREENS` (default `0`), and `ANDROID_SDK_LICENSE` (must be `accept` to download the emulator and system image; the self-hoster accepts Google's license, not us). Which system image is downloaded is an image-level setting with a default, like `CHROMIUM_PATH`.
- §10 Limitations:
  - Android screens need a Linux x86-64 host with KVM. They don't run on Docker Desktop for Mac or on arm64 hosts.
  - The first start downloads about 1.1 to 2.3 GB from Google, depending on the system image.
  - The emulator's guest network reaches the container's loopback at 10.0.2.2. The driver blocks that with a firewall rule inside the guest, so an app in an Android screen can't reach the server through loopback, other screens' adb or console ports, or other loopback services. The rule is set when the screen boots. Code with root in the guest can remove it: the agent can (`adb root`), an ordinary app can't. Without the rule, an app could reach other emulators' adb, which has no auth, and get a shell on another run's screen. Web screens listen on no TCP port ([ADR 0025](0025-web-screens-serve-devtools-over-a-pipe.md)), so there is nothing of theirs to reach either way. The server is reachable from a screen's apps through the container's network address like from any client, and needs a token.
  - adb on the emulator has no auth of its own and offers `adb root`. Root is inside the emulator, not the container.
  - Typing text replaces the emulator's clipboard, and Android shows a "pasted" notice.
- §11 Technology: "Android Emulator (x86_64, KVM), one emulator and AVD per screen; live view and input through the emulator's gRPC API."

## Rationale

- **Linux and KVM, not a helper on a Mac.** A helper that runs emulators on a Mac and talks to the server would be a second program to ship, version and support, outside Docker, against ADR 0005 and principle 5. The x86-64 Linux route keeps one image and one container; the cost is that the host needs KVM, which most Linux servers and cloud VMs with nested virtualization have. iOS needs Apple hardware anyway (issue #91); if that work ends up with a Mac helper, running Android emulators there too can be a later ADR.
- **Download at start, not shipped and not a second image.** Shipping is ruled out by the license (row 1). A Dockerfile that self-hosters build themselves would also work, but it adds a build step that principle 5 is meant to avoid. Downloading into a volume, after the self-hoster sets one variable, keeps `docker compose up` as the only step.
- **adb over a WebSocket, not:**
  - a TCP port per screen: adb has nowhere to carry our token, so the port would have no auth, and a port range per screen is what principle 5 rules out;
  - forwarding the adb *server* protocol (port 5037): it carries `host:` commands that list and reach every device the server knows, so we'd have to parse and filter it, which ADR 0004 says we don't do;
  - an Appium server inside the image: it interprets the agent's commands, pins an Appium version for everyone, and leaves out Maestro and plain adb users. Appium on the agent's side works over the adb tunnel.
  The tunnel adds little (row 4) and exposes exactly one device.
- **gRPC `streamScreenshot` for the picture, not:**
  - scrcpy or `screenrecord`: both give H.264, which the viewer can't show without a decoder and a new frame type, and `screenrecord` stops after 180 s. scrcpy also measured 22 fps against gRPC's 60 at the same size;
  - a `screencap` loop: 2.8 fps.
  gRPC sends nothing for a static screen, keeps the viewer and `/ws` as they are, and lets us choose the frame size.
- **A firewall rule in the guest, not:**
  - a network namespace or firewall per emulator in the container: needs privileges the container doesn't have;
  - nothing, with a limitation in the spec: row 5 shows an app in one screen getting an adb handshake from the loopback, and adb has no auth, so it would be a shell on another run's screen, a step beyond what one trust domain was meant to cover;
  - moving adb off TCP: the emulator's documented options (`-port`, `-ports`) give adb and the console TCP ports only.
- **gRPC for touch and keys:** faster to the screen than `adb shell input` (86 vs 115 ms to the first changed frame) because it doesn't start a process in the guest for each event. **Clipboard and paste for text**, because nothing else got Hangul in.

## Consequences

- Android works only for self-hosters with a Linux x86-64 host and KVM. Mac users, the people most likely to try ScreenFarm first, can't use it. The docs must say so on the first line about Android.
- The arm64 image has the driver but can never turn it on.
- **Memory:** about 2.3 GB per screen with 1536 MB guest RAM (macOS measurement). A 16 GB host holds a handful of Android screens next to the server. `scripts/` capacity guidance (#130) needs an Android line.
- **Start time:** a screen stays `booting` for about 45 s on a cold boot. Snapshots could shorten it; not measured, and they would carry state between runs.
- **Network at start:** the first start downloads the emulator and a system image, and must reach Google's servers. An offline host needs the volume filled some other way.
- **CPU:** an idle Android screen costs about 12% of a core, an animated one more than a core, and the server spends CPU on JPEG encoding while someone watches.
- **Trust:** each emulator's adb and console listen on the container's loopback, and adb has no auth. Today only the guest firewall rule keeps one screen's apps away from another screen's adb. An agent with `adb root` can drop the rule in its own screen and then reach other screens' adb. That fits SPEC §10's "one instance is a single trust domain" for `connect_url` holders. Apps the agent installs can't drop it. A network namespace per emulator would close it without relying on the guest, but needs privileges the container doesn't have ([ADR 0025](0025-web-screens-serve-devtools-over-a-pipe.md) rejected it for the same reason).
- The `userdebug` requirement limits the system image to `google_apis` or AOSP `default`. Google Play images (with the Play Store) can't be used.
- **Agents need a helper:** `connect_url` isn't something `adb` can use directly. Agents in other languages need their own small WebSocket-to-TCP bridge, or `websocat`.
- Pausing stays cooperative: during a takeover the agent can still send adb commands.
- What is still unmeasured, and must be measured on a Linux KVM host before the driver PR: boot time, memory (RSS), CPU per screen, the gRPC stream rate, and whether the emulator runs with `cap_drop: ALL` and a non-root user.
