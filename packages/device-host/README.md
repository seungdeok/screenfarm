# Device host

The program that runs iOS and Android screens on a Mac, outside Docker. The ScreenFarm server drives it over one WebSocket ([ADR 0033](../../docs/adr/0033-ios-simulator-screens-through-a-mac-host.md), [ADR 0034](../../docs/adr/0034-android-screens-run-an-emulator-each-on-linux-kvm-or-a-mac-device-host.md)).

```sh
DEVICE_HOST_KEY=<the server's DEVICE_HOST_KEY> npm run device-host
```

| Variable | Default | Meaning |
|---|---|---|
| `DEVICE_HOST_KEY` | none, required | The key the server sends, at least 32 characters. |
| `DEVICE_HOST_PORT` | `8090` | The port it listens on, on `127.0.0.1` only. |
| `DEVICE_HOST_TEST_SCREENS` | unset | `1` makes every screen a test screen: it shows a test pattern and answers each input with a new frame, and no Simulator or emulator starts. This version of the device host runs only test screens; without `1`, its hello says neither kind can run, so the server leaves both pools out. |

## Messages

The server connects with `Authorization: Bearer <DEVICE_HOST_KEY>`. A wrong key gets `401`. Every message is one JSON text frame. The types are `Hello`, `HostRequest` and `HostMessage` in [`packages/core/src/types.ts`](../core/src/types.ts).

The host sends first:

- `{type: "hello", ios, android, test?}`: whether it can run each kind of screen, each `{available: true}` or `{available: false, reason}`, and `test: true` if its screens are test screens. The server leaves out the `ios` or `android` pool of a kind that isn't available, and logs the reason. A host that hasn't said hello 10 seconds after the WebSocket opened is dropped.

Then the server sends requests. Each request but `stream` carries an `id`, a number, and gets exactly one answer with the same `id`: `{type: "ok", id}`, or `{type: "error", id, message}` with a reason a person can read. A request the host doesn't know gets an `error`. The server waits 120 seconds for the answer to a `start` and 10 seconds for the others; a start that gets no answer in time fails, and the server sends a `stop` for it.

| Request | What the host does |
|---|---|
| `{type: "start", id, screen, kind, startUrl?}` | Starts screen `screen` (the server's screen id) as `kind`, `"ios"` or `"android"`, and answers once it is ready. |
| `{type: "stop", id, screen}` | Stops the screen. A screen it doesn't have is already stopped: `ok`. |
| `{type: "stream", screen, on}` | `on: true` starts sending the screen's frames, `on: false` stops. No answer. |
| `{type: "input", id, screen, event}` | Sends a person's input, an `InputEvent` as on `/ws`, to the screen. A screen it doesn't have gets an error. |

And the host sends, unasked:

- `{type: "frame", screen, frame}`: a picture of a streaming screen, a `Frame` as on `/ws`: a base64 JPEG with `deviceWidth` and `deviceHeight` in the input's coordinates, `offsetTop` 0 and `pageScaleFactor` 1.
- `{type: "exit", screen, reason}`: the screen stopped without a `stop`. The server ends it and logs the reason.

The server takes only these fields: a message that lacks one or has one of the wrong type is dropped and logged, and fields it doesn't know are dropped.

Screens belong to the connection. When it closes, the host stops them, and the server ends them and fails every request still waiting for an answer. Starting a screen while the server has no connection fails at once.
