# Device host

The program that runs iOS and Android screens on a Mac, outside Docker. The ScreenFarm server drives it over one WebSocket ([ADR 0033](../../docs/adr/0033-ios-simulator-screens-through-a-mac-host.md), [ADR 0034](../../docs/adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)).

```sh
DEVICE_HOST_KEY=<the server's DEVICE_HOST_KEY> npm run device-host
```

| Variable | Default | Meaning |
|---|---|---|
| `DEVICE_HOST_KEY` | none, required | The key the server sends, at least 32 characters. |
| `DEVICE_HOST_PORT` | `8090` | The port it listens on, on `127.0.0.1` only. |
| `DEVICE_HOST_TEST_SCREENS` | unset | `1` makes every screen a test screen: it shows a test pattern and answers each input with a new frame, and no Simulator or emulator starts. Without `1`, iOS screens are Simulators ([iOS](#ios)), and Android screens can't run yet. |
| `IOS_WDA_XCTESTRUN` | unset, required for iOS | The `.xctestrun` file of a WebDriverAgent build ([WebDriverAgent](#webdriveragent)). |
| `IOS_DEVICE` | the newest iPhone | The Simulator device type every iOS screen is, such as `iPhone 15`. It always runs the newest iOS runtime installed. |

## iOS

Each iOS screen is a clone of a template Simulator. On its first start, the host makes the template for the device type and runtime, named `ScreenFarm template <type> iOS <version>`, and boots it once; that takes a few minutes. Its keyboard is a US one, so the person's keys type what they say on any Mac. A start then clones it, boots the clone, starts `idb_companion` and WebDriverAgent for it, and opens `startUrl` in Safari. A start takes about 15 to 30 seconds. A stop deletes the clone. Clones a host left behind, named `ScreenFarm screen <id>`, are deleted when it starts.

The live picture is idb's h264 stream, decoded to JPEG by `ffmpeg` at the screen's size in points. A person's clicks are taps, drags are swipes, and the wheel is a swipe of the same distance. Text a US keyboard has is typed; other text, Hangul for one, is pasted through the Simulator's pasteboard.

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

## Messages

The server connects with `Authorization: Bearer <DEVICE_HOST_KEY>`. A wrong key gets `401`. Every message is one JSON text frame, except the bytes of a [channel](#channels). The types are `Hello`, `HostRequest` and `HostMessage` in [`packages/core/src/types.ts`](../core/src/types.ts).

The host sends first:

- `{type: "hello", ios, android, test?}`: whether it can run each kind of screen, each `{available: true}` or `{available: false, reason}`, and `test: true` if its screens are test screens. The server leaves out the `ios` or `android` pool of a kind that isn't available, and logs the reason. A host that hasn't said hello 10 seconds after the WebSocket opened is dropped.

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

The agent's connection to a screen, `/wda` for iOS, runs through a channel: a stream of bytes between the server and one port of one screen, on the Mac's loopback.

- `{type: "open", id, screen, channel, port}`: the server picks `channel`, a whole number from 1 to 4294967295 that no open channel of the connection has. `port` names the port, `"wda"` for an iOS screen's WebDriverAgent; the host never takes a port number. The host connects to that screen's own port on `127.0.0.1` and answers `ok` once it is connected. It answers `error` for a screen it doesn't have, a port the screen doesn't have right now, a channel number in use, or a screen that already has 16 open channels. A server that gets no answer in time sends `close`.
- The bytes go both ways in binary frames of at most 1 MiB: the channel number as 4 bytes, big-endian, then the bytes.
- `{type: "close", channel}` from either side closes the channel both ways. The host closes a screen's channels when the screen stops, and every channel when the connection closes.
- A side holding more than 1 MiB of a channel's bytes that it can't pass on yet sends `{type: "pause", channel}`, and `{type: "resume", channel}` once it has passed them on. The other side stops sending that channel's bytes in between. The host also stops reading its ports while more than 1 MiB waits to go out on the WebSocket. A side holding more than 8 MiB of a channel's bytes closes the channel.
