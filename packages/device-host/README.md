# Device host

The program that runs iOS and Android screens on a Mac, outside Docker. The ScreenFarm server drives it over one WebSocket ([ADR 0033](../../docs/adr/0033-ios-simulator-screens-through-a-mac-host.md), [ADR 0034](../../docs/adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)).

```sh
DEVICE_HOST_KEY=<the server's DEVICE_HOST_KEY> npm run device-host
```

| Variable | Default | Meaning |
|---|---|---|
| `DEVICE_HOST_KEY` | none, required | The key the server sends, at least 32 characters. |
| `DEVICE_HOST_PORT` | `8090` | The port it listens on, on `127.0.0.1` only. |
| `DEVICE_HOST_TEST_SCREENS` | unset | `1` makes every screen a test screen: it shows a test pattern and answers each input with a new frame, and no Simulator or emulator starts. Without `1`, iOS screens are Simulators ([iOS](#ios)) and Android screens are emulators ([Android](#android)). |
| `IOS_WDA_XCTESTRUN` | unset, required for iOS | The `.xctestrun` file of a WebDriverAgent build ([WebDriverAgent](#webdriveragent)). |
| `IOS_DEVICE` | the newest iPhone | The Simulator device type every iOS screen is, such as `iPhone 15`. It always runs the newest iOS runtime installed. |
| `ANDROID_HOME` | `~/Library/Android/sdk` | The Android SDK. `ANDROID_SDK_ROOT` works too. |
| `ANDROID_GPU` | `software` | How Android emulators render: `software` (`-gpu swiftshader_indirect`) or `host` (`-gpu host`, the Mac's GPU). `host` is faster in animations, but the emulator deprecates it on macOS from API 35. Another value stops the device host at start. |

## iOS

Each iOS screen is a clone of a template Simulator. On its first start, the host makes the template for the device type and runtime, named `ScreenFarm template <type> iOS <version>`, and boots it once. It opens Safari on it and keeps it on until its CPU is quiet, at most 10 minutes, so each clone doesn't do the first boot's work again; that takes a few minutes. Its keyboard is a US one, so the person's keys type what they say on any Mac. A start then clones it, boots the clone, starts `idb_companion` and WebDriverAgent for it, and opens `startUrl` in Safari. A start takes about 15 to 30 seconds. A stop deletes the clone. Clones a host left behind, named `ScreenFarm screen <id>`, are deleted when it starts.

The live picture is idb's h264 stream, decoded to JPEG by `ffmpeg` at the screen's size in points. A person's clicks are taps, drags are swipes, and the wheel is a swipe of the same distance. Text a US keyboard has is typed; other text, Hangul for one, is pasted through the Simulator's pasteboard.

The e2e test starts a real iOS screen, so it runs only when asked, with the tools below: `IOS_E2E=1 IOS_WDA_XCTESTRUN=<path> npx vitest run --config vitest.e2e.config.ts packages/device-host/test/ios.e2e.test.ts`.

The Mac needs, on the `PATH` of the host:

- Xcode with an iOS Simulator runtime.
- `idb_companion` 1.1.8. Download `idb-companion.universal.tar.gz` from [its release](https://github.com/facebook/idb/releases/tag/v1.1.8) and put its `bin` folder on the `PATH`.
- `ffmpeg`, for example `brew install ffmpeg`.

### WebDriverAgent

The agent drives the screen through WebDriverAgent, which the host starts on `127.0.0.1` only, on ports of its own. Before v16.15.3, WebDriverAgent's MJPEG server listens on every address whatever it is told, so a build for Xcode 15 needs one line added. For Xcode 15.4, v16.9.3 is the newest that builds:

```sh
git clone --depth 1 --branch v16.9.3 https://github.com/appium/WebDriverAgent.git
cd WebDriverAgent
# The MJPEG server listens where the HTTP server does.
sed -i '' '/initWithPort:(uint16_t)FBConfiguration.sharedInstance.mjpegServerPort\];/a\
  self.screenshotsBroadcaster.interface = FBConfiguration.sharedInstance.bindingIPAddress;
' WebDriverAgentLib/Routing/FBWebServer.m
xcodebuild build-for-testing -project WebDriverAgent.xcodeproj \
  -scheme WebDriverAgentRunner -destination "generic/platform=iOS Simulator" \
  -derivedDataPath ../wda-build
export IOS_WDA_XCTESTRUN=$(ls "$PWD"/../wda-build/Build/Products/*.xctestrun)
```

With Xcode 16 or later, build v16.15.3 or later as it is.

## Android

The device host runs one Android Emulator per screen on an Apple Silicon Mac ([ADR 0034](../../docs/adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)). Install the SDK yourself and accept Google's license; nothing of Google's ships with ScreenFarm. With Android Studio, its SDK Manager does it. With only the command-line tools:

```sh
sdkmanager --sdk_root="$HOME/Library/Android/sdk" "emulator" "platform-tools" "system-images;android-32;google_apis;arm64-v8a"
```

Homebrew's `android-commandlinetools` puts the SDK in Homebrew's own folder unless you pass `--sdk_root`; the device host looks only at `ANDROID_HOME`, `ANDROID_SDK_ROOT` and `~/Library/Android/sdk`. At start it prints whether Android screens are ready, or what is missing.

The system image must be arm64 and `google_apis` or `default`: Google Play images don't allow `adb root`, which the firewall below needs. With several, the device host takes the highest API level, `google_apis` before `default`.

What happens for each screen:

- **Template** ([ADR 0046](../../docs/adr/0046-android-screens-start-from-a-read-only-snapshot-the-device-host-makes-at-start.md)). Before it says Android screens are ready, the host finds or makes the template AVD every screen boots from. It lives in a folder of its own in `~/Library/Caches/ScreenFarm/android`, whose name starts with a hash of the emulator's version (`emulator/source.properties`), the system image's target, tag and `source.properties` with its revision, the AVD's `config.ini`, the emulator flags every boot shares, and the setup commands below (the firewall without the Mac's addresses), so a device host whose setup changed makes a new template. The AVD is written directly (no `avdmanager`, so no Java): a 1080×2400 portrait phone, 2 GB of RAM, 4 cores, a hardware keyboard. Your own AVDs in `~/.android/avd` are never touched. To make it, the host cold boots it once, `-no-window -no-audio -no-boot-anim -no-snapshot`, and as root turns automatic time off, sets the firewall below and the clock, then unroots, saves the snapshot `screenfarm` through the emulator console (`adb emu avd snapshot save`) and records the guest's boot id; the host logs that it is making it. That took 28 to 35 seconds with Android 12 on an M1 Pro, and the folder is about 1.6 GB, 750 MB of it the snapshot. When the key changes, the host makes a new template and deletes the old one once no emulator uses it. If making one fails, it deletes what it made, and Android screens aren't available, with the reason; it doesn't try again until the key changes or the host restarts. That holds for a template made again after a screen didn't boot from the snapshot too: the server then hears Android screens aren't available, and the host checks again every 30 seconds. `SIGINT` or `SIGTERM` stops a template being made, and deletes it.
- **Start.** The emulator boots the template's snapshot headless, `-snapshot screenfarm -read-only -no-snapshot-save` with the flags above. It runs on its own console and adb ports from 5554 to 5584, with gRPC on the console port plus 3000 and `-grpc-use-token` ([ADR 0039](../../docs/adr/0039-an-android-emulator-starts-its-grpc-server-on-loopback-with-a-token.md)). Its `ANDROID_TMP` is a folder of its own in the system's temporary folder. Its writes go there, not to the template's disks or snapshot, so nothing one screen did is in the next. Its `netsimd`, which runs its Wi-Fi network, is its own too, so screens with the snapshot's one Wi-Fi MAC address don't share a network. `-wifi-mac-address` isn't used: emulator 35.2.10 sets it through `adb -e`, which fails while more than one emulator runs. It doesn't get `DEVICE_HOST_KEY` in its environment. The host reads the gRPC token from the emulator's discovery file and checks with `lsof` that gRPC listens on `127.0.0.1` only. Once `sys.boot_completed` is 1, the guest's boot id must be the template's: another one means the emulator cold booted, so the start fails and the next start makes a new template first, once for starts that come together. Screens starting or running from the old one keep it; it is deleted when the last of them stops. Then, as root, the host sets the firewall again and, once `wlan0` has an address, the clock to the Mac's, and the screen is live once the check below passes: 11 to 13 seconds over nine starts with Android 12 on an M1 Pro with 16 GB, six of them two at once. Right after start the emulator's resident memory (`ps` RSS) was 3.6 to 4.6 GB over eight starts; #171 found that stopping one gives back about 2.3 GB, as RSS counts the guest's memory more than once. A boot that hasn't finished after 100 seconds fails the start, and a `stop` during a start ends it and every adb call it waits on.
- **Firewall** ([ADR 0043](../../docs/adr/0043-an-android-guest-is-kept-off-the-host-s-whole-slirp-network.md)). As root in the guest (`adb root`, then `adb unroot`), one `iptables-restore --noflush` per table replaces its own `screenfarm` chain at once and puts the jump to it first in `OUTPUT`. The chain rejects the emulator's networks, `10.0.2.0/24` and `fec0::/64`, where `10.0.2.2`, `fec0::2` and `fec0::3` lead to the Mac's loopback, all but the IPv4 DNS, and each of the Mac's own addresses, IPv4 and IPv6. Apps in the screen keep the internet, names and the rest of the LAN. Then, without root, the guest tries the Mac's loopback, and, as a control, the emulator's DNS over TCP, which the rules let through; the screen goes live only if the control connects and the loopback doesn't. Right after boot the control can take a few seconds, so this runs again for up to 20 seconds. Every 3 seconds the host does that again and reads the guest's boot id. A reboot, a guard found open, two checks in a row without an answer (a check whose control doesn't connect counts as one), or a change in the Mac's addresses stop the screen. Anyone with root in the guest can undo the rules: the check finds that only afterwards, so the boundary against a rooted guest is the Mac itself (ADR 0034).
- **Frames.** gRPC `streamScreenshot`, RGB888 at 540×1200, encoded to JPEG (quality 60) with `sharp`, one frame at a time per screen, at least 16 ms apart. On a screen that changes all the time, on an M1 Pro with the Android 12 image, that came to 35.6 and 35.8 frames a second with `ANDROID_GPU=software`, and 57.6 and 59.4 with `host`. The emulator sends a frame only when the screen changes. A frame that arrives while one is encoded or waits replaces it. While the connection to the server has more than 1 MB unsent, each screen's newest frame waits and goes once it drains. If the stream ends or fails, or encoding a frame fails, the screen stops; what happened goes to the device host's log. The phone stays portrait: an app that turns to landscape shows sideways in the same 540×1200 frame. The frames come from the emulator, not from inside the guest, so an app that sets `FLAG_SECURE` still shows; a capture inside the guest (`screencap`, scrcpy) is black there.
- **Input**, one event after the other per screen. Coordinates are in the frame's pixels and doubled to the device's. Mouse press, move and release are gRPC touches: a click is a tap, a drag a swipe. Wheel steps add up until they pass 48 device pixels, then become one swipe of that distance, spread over about 200 ms so it scrolls without a fling; steps that come during a swipe add up into the next one. A swipe starts far enough in that its touches stay 72 device pixels from the screen's edges, away from Android's edge gestures. A press that waited for a swipe isn't sent if the screen stopped meanwhile. Keys are gRPC keys by their name. Text is put on the emulator's clipboard and pasted with `KEYCODE_PASTE` over adb, so Hangul and every other language work; Android shows a "pasted" notice. The app reads the clipboard after `input` returns, so the clipboard is emptied 1 second after the paste, unless more text comes first and its own paste takes over.
- **Stop.** The emulator gets `SIGTERM`, then `SIGKILL` after 5 seconds, and its temporary folder and discovery file are removed. An emulator that exits on its own is reported with `exit`. The server gets a short reason, for an input error too; what the emulator printed and what failed go to the device host's own log. On `SIGINT` or `SIGTERM` the device host stops listening and taking starts, then stops every screen before it exits. Before each start it removes the temporary folders of emulators that aren't running, and folders without an emulator once they are 2 minutes old: one that was killed leaves its writes there, about 340 MB, and `netsimd` writes its logs into a stopped one's.

The e2e test boots a real emulator, so it runs only on such a Mac and only when asked: `ANDROID_E2E=1 npx vitest run --config vitest.e2e.config.ts packages/device-host`.

## Messages

The server connects with `Authorization: Bearer <DEVICE_HOST_KEY>`. A wrong key gets `401`. Every message is one JSON text frame, except the bytes of a [channel](#channels). The types are `Hello`, `HostRequest` and `HostMessage` in [`packages/core/src/types.ts`](../core/src/types.ts).

The host sends first:

- `{type: "hello", ios, android, test?}`: whether it can run each kind of screen, each `{available: true}` or `{available: false, reason}`, and `test: true` if its screens are test screens. The server refuses a run that needs a kind that isn't available, and logs the reason. A host that hasn't said hello 10 seconds after the WebSocket opened is dropped. While a kind isn't available, the host checks the Mac again every 30 seconds; when what it can run changes, it sends a new `hello` on every connection, and the server goes by the newest one ([ADR 0044](../../docs/adr/0044-the-device-host-checks-again-and-the-server-follows-its-newest-hello.md)).

Then the server sends requests. Each request but `stream` carries an `id`, a number, and gets exactly one answer with the same `id`: `{type: "ok", id}`, or `{type: "error", id, message}` with a reason a person can read. A request the host doesn't know gets an `error`. The server waits 120 seconds for the answer to a `start` and 10 seconds for the others; a start that gets no answer in time fails, and the server sends a `stop` for it.

| Request | What the host does |
|---|---|
| `{type: "start", id, screen, kind, startUrl?}` | Starts screen `screen` (the server's screen id) as `kind`, `"ios"` or `"android"`, and answers once it is ready. |
| `{type: "stop", id, screen}` | Stops the screen. A screen it doesn't have is already stopped: `ok`. |
| `{type: "stream", screen, on}` | `on: true` starts sending the screen's frames, `on: false` stops. No answer. |
| `{type: "input", id, screen, event}` | Sends a person's input, an `InputEvent` as on `/ws`, to the screen. A screen it doesn't have gets an error. |
| `{type: "open", id, screen, channel, port}` | Opens a [channel](#channels) to the screen's port. |
| `{type: "close", channel}`, `{type: "pause", channel}`, `{type: "resume", channel}` | Closes the channel, or stops and starts reading its port. No answer. |

And the host sends, unasked:

- `{type: "frame", screen, frame}`: a picture of a streaming screen, a `Frame` as on `/ws`: a base64 JPEG with `deviceWidth` and `deviceHeight` in the input's coordinates, `offsetTop` 0 and `pageScaleFactor` 1.
- `{type: "exit", screen, reason}`: the screen stopped without a `stop`. The server ends it and logs the reason.
- `{type: "close", channel}`, `{type: "pause", channel}`, `{type: "resume", channel}`: the channel closed on the host's side, or the host asks the server to stop and start sending its bytes.

The server takes only these fields: a message that lacks one or has one of the wrong type is dropped and logged, and fields it doesn't know are dropped.

Screens belong to the connection. When it closes, the host stops them, and the server ends them and fails every request still waiting for an answer. Starting a screen while the server has no connection fails at once.

## Channels

The agent's connection to a screen, `/wda` for iOS and `/adb` for Android, runs through a channel: a stream of bytes between the server and one port of one screen, on the Mac's loopback.

- `{type: "open", id, screen, channel, port}`: the server picks `channel`, a whole number from 1 to 4294967295 that no open channel of the connection has. `port` names the port, `"wda"` for an iOS screen's WebDriverAgent or `"adb"` for a live Android screen's emulator; the host never takes a port number. The host connects to that screen's own port on `127.0.0.1` and answers `ok` once it is connected. It answers `error` for a screen it doesn't have, a port the screen doesn't have right now, a channel number in use, or a screen that already has 16 open channels. A server that gets no answer in time sends `close`.
- The bytes go both ways in binary frames of at most 1 MiB: the channel number as 4 bytes, big-endian, then the bytes.
- `{type: "close", channel}` from either side closes the channel both ways. The host closes a screen's channels when the screen stops, and every channel when the connection closes.
- A side holding more than 1 MiB of a channel's bytes that it can't pass on yet sends `{type: "pause", channel}`, and `{type: "resume", channel}` once it has passed them on. The other side stops sending that channel's bytes in between. The host also stops reading its ports while more than 1 MiB waits to go out on the WebSocket. A side holding more than 8 MiB of a channel's bytes closes the channel.

## App uploads

The agent's app comes over a second HTTP request on the same port, not over the WebSocket, so an upload doesn't hold up any screen's frames ([ADR 0037](../../docs/adr/0037-an-agent-installs-its-app-by-uploading-it-to-the-screen.md)). The server sends `PUT /screens/:screenId/app` with `Authorization: Bearer <DEVICE_HOST_KEY>` and the agent's body, and the host checks the rules of [SPEC §8](../../docs/spec/SPEC.md#8-httpws-api) itself, the key first. It refuses an upload unless 5 GiB stay free beyond what the uploads in progress reserve: a zip's length plus twice the 2 GiB it may unpack to (`simctl` copies the app once more), or four times an `.apk`'s length plus 1 GiB ([ADR 0049](../../docs/adr/0049-an-app-upload-reserves-disk-for-what-its-zip-can-unpack-to.md)). It keeps the upload in a folder of its own under the system's temporary folder, mode `0700`, and removes it whatever happens. Node's own request time limit is off: every other request is answered before its body is read, and an upload has its own limits. A zip is unpacked by the host's own reader, which refuses the whole archive on any entry that fails a check; then `xcrun simctl install <udid> <app>` installs the `.app`. An `.apk` goes in with `adb -s emulator-<port> install -r -t <file>`, into the screen's own writes, which go when it stops. Both run with an argument list, never a shell. Their output goes to the host's log, and the server hears a fixed message.
