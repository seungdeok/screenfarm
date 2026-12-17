# ADR 0037: An agent installs its app on an iOS or Android screen by uploading it to the screen

- Status: Accepted
- Date: 2026-12-17
- Issue: #91

## Context

iOS and Android screens start empty: an iOS screen is a fresh clone of a template Simulator ([ADR 0033](0033-ios-simulator-screens-through-a-mac-host.md)), and an Android screen is a fresh AVD from a system image without Google Play ([ADR 0034](0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)). The point of #90 and #91 is to test a team's own app, so the agent has to put that app on the screen, on every run.

- **iOS: the agent can't.** Its only connection is WebDriverAgent's HTTP API. WebDriverAgent launches and stops installed apps but can't install one. Installing takes `simctl install` with a path on the Mac, and the agent has neither a shell nor files there. Appium's `installApp` doesn't help: the XCUITest driver runs only on a Mac with Xcode and calls its own local `simctl`.
- **Android: the agent can, but each integration repeats the same steps.** `adb install` works through the adb tunnel. An integration that tried it found that starting the app afterwards needs its launcher activity and `am start -W`; `monkey` left the app in the background.

An `.app` for the Simulator (built with `-sdk iphonesimulator`) is a directory, so it travels as an archive. An `.apk` is one file.

## Decision

**One route, `PUT /runs/:id/screens/:screenId/app`, takes the app as the request body. The process that runs the screen's device (the device host, or the server for Android in the container) installs it. The route returns when the app is installed.**

### The route

- **Auth:** `run:admin`. Checks, in this order, before any byte of the body is read: the run exists (`404 run_not_found`); the screen belongs to the run (`403 forbidden`, as `release` does); the screen is an `ios` or `android` screen (`404 not_found`); the run isn't terminal and the screen is live (`409 invalid_state`).
- **Body:** for iOS, a zip of one `.app` (`Content-Type: application/zip`), made with `ditto -c -k --keepParent My.app My.zip`. For Android, the `.apk` (`Content-Type: application/vnd.android.package-archive`). Another content type gets `400 bad_request`. `Content-Length` is required (`400` without it) and at most 1 GiB (`413 payload_too_large`, answered before reading). This route is the one exception to the 64 KB body limit.
- **Response:** `204` once the app is installed. The agent knows its own bundle id or package, and starts the app itself: `activateApp` through WebDriverAgent, or `am start -W` over adb (the docs show both). Installing over an app that is running stops it, also while a person works on the screen; pausing stays cooperative ([ADR 0004](0004-cooperative-pause-for-human-takeover.md)).
- **Failures:** the archive fails the checks below, or the device refuses the app: `422 install_failed`, with a fixed message saying which. The tool's own output goes to the host's log only, since it holds paths on the Mac. The device host not answering: `502 bad_gateway`. An app that installs but can't run (for example a `.app` built for a device, or an x86_64-only Simulator build on Apple Silicon) is not caught here: the agent's own launch fails, and the docs say why.
- **Time:** the request has 10 minutes from its first byte to the response. Past that, whatever is running (the upload or the install) is stopped, everything is cleaned up, and the answer is `408 install_timeout`. Within it, the install step itself (`simctl install` or `adb install`) gets at most 2 minutes. An upload that receives less than 1 MiB in any 30 s is stopped the same way, so a slow upload can't hold a screen's slot and its disk for the full 10 minutes. The upload counts as activity for the idle timeout while it runs. Node's own request timeout (300 s by default) is raised to match, on the server and on the host.
- **Cancelling:** the client disconnecting, the run ending or the screen stopping all abort the upload or kill the install, and the temporary files are removed.
- **One at a time per screen.** A second upload to a screen that has one running gets `409 invalid_state`. Screens don't wait for each other: a slow upload on one run doesn't hold up another's.

### Getting the bytes to the device

- **Not over the host's WebSocket.** That one socket carries every screen's frames, input and commands ([ADR 0033](0033-ios-simulator-screens-through-a-mac-host.md)); an upload on it would stall them all. The device host also serves `PUT /screens/:screenId/app` on its port. It checks `Authorization: Bearer <DEVICE_HOST_KEY>` with the same `timingSafeEqual` comparison as its WebSocket, and applies the same `Content-Length`, 1 GiB and 10-minute rules itself rather than trusting the server. The server opens one such request per upload and pipes the agent's body into it with stream backpressure, so neither side buffers it in memory.
- **Disk.** One install can use up to 5 GiB: 1 GiB of upload, up to 2 GiB unpacked, and `simctl`'s own copy of the app. The process doing the install (the device host, or the server under `DATA_DIR` for Android in the container) counts each install in progress as four times its `Content-Length`, plus 1 GiB and refuses a new one with `409 invalid_state` unless the disk still has 5 GiB free beyond that. The host checks the key before it reserves disk or reads a byte.
- **iOS archive checks.** The host extracts the zip with its own reader, one entry at a time, so the code that checks an entry is the code that writes it. Entries under a top-level `__MACOSX/` are skipped, not written. It refuses the whole archive on: an absolute path or a `..` segment; any symlink (an iOS `.app` has none that it needs); a Zip64 archive; more than 20,000 entries; more than 2 GiB written; or a top level that isn't exactly one `*.app` directory. Then it runs `simctl install <udid> <dir>/<name>.app`.
- **Android** gets `adb -s <serial> install -r -t <file>`: on the Mac by the device host, in the container by the server. `-t` lets in debug builds that Android Studio marks test-only. Only a single `.apk` is taken: split APKs and `.aab` bundles aren't, and a body that isn't an APK gets `422 install_failed`.
- The temporary directory comes from `mkdtemp` with mode `0700`, and is deleted whatever the outcome. Stored setuid and setgid bits are dropped. `simctl` and `adb` are started with an argument list, never through a shell, since the app's name comes from the upload.

### SDK

`installApp(screen, path)`: a `.app` directory is zipped with `ditto` (macOS only), a `.zip` or `.apk` is sent as is.

### SPEC changes

In this PR, marked "decided, not built yet" like the rest of iOS and Android:

- §5 activity: an upload to the app route counts while it runs.
- §7: the app route joins the changes that need a non-terminal run.
- §8: the route, its 1 GiB exception to the 64 KB limit, `bad_gateway` covering it, and two new error codes, `install_failed` (422) and `install_timeout` (408). The error-code table is checked against the server, so its rows (the two new codes, and the wider meanings of `payload_too_large` and `bad_gateway`) change in the PR that builds the route.
- §10: the trust note below.

## Rationale

- **The server installs, not each agent.** Every integration otherwise repeats the iOS gap it can't close and the Android steps it learns by trial. One route covers both drivers the same way.
- **Upload, not a URL the device host downloads.** A URL would let anyone with a run token make the Mac fetch any address on its network. CI artifacts also sit behind auth the host doesn't have.
- **An install route, not a field on `POST /runs`.** The app would have to be held while the run waits in the queue. A route on a live screen also lets the agent install another build within a run.
- **A second HTTP request to the host, not chunks on the WebSocket.** Chunking with priorities on the shared socket is more code and still competes with the frames. A plain request gets backpressure from Node streams for free.
- **Our own extractor, not `ditto -x` or `unzip` followed by a check.** Checking with one tool and extracting with another lets a hostile zip pass the check and still write elsewhere. Refusing symlinks outright removes the chains of links that a per-entry check misses.
- **`204`, not the bundle id.** Reading it means parsing `Info.plist`, and for Android the APK's binary manifest. The agent already knows it.
- **Rejected: Appium on the Mac.** It installs apps, but one Appium server reaches every Simulator on the Mac ([ADR 0033](0033-ios-simulator-screens-through-a-mac-host.md)).

## Consequences

- **An installed iOS app is the agent's code running on the Mac.** A Simulator app is a macOS process running as the user of the device host, not isolated like an app on an iPhone. It can reach what that user can: other screens' WebDriverAgent and idb sockets on the Mac's loopback, other Android screens' adb (no auth), the device host's environment with `DEVICE_HOST_KEY`, and that user's files. So the Mac, like the server ([SPEC §10](../spec/SPEC.md#10-limitations)), is one trust domain for everyone with a run token. Such an app can also outlast its run: it can change the template every screen is cloned from, the device host's files, or the user's login items. Ending the run doesn't undo that; after a hostile app, rebuild the Mac. §10 says so, and the docs advise a Mac used for nothing else. Running the device host as its own macOS user may narrow it; it isn't measured, since the Simulator may need that user's own login session.
- An Android app runs inside its emulator, behind the guest firewall of [ADR 0034](0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md). It gains nothing the agent didn't already have through adb.
- Several screens can install at once, each with its own upload; disk is the limit, not a queue.
- Each run uploads its app again: the app is removed with its screen.
- Not measured: `simctl install` and `adb install` time for a large app, and whether an upload slows the host's picture through shared disk and CPU. The PR that builds this measures them.
