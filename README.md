# ScreenFarm

Isolated browser screens for AI agents, with a live link a human can take over.

A Korean version is in [README.ko.md](README.ko.md).

![A control page opened while its run waits in line says "Waiting for a free screen (1st in line)", then shows the screen and "The agent is working" by itself. The script asks for a human to enter a code, and the status turns to "The agent needs help". The person clicks the code field and types 123456, and the status turns to "A person is working". The program resumes the run, and the status goes back to "The agent is working".](docs/images/demo.gif)

## Architecture

![ScreenFarm architecture: external agents and human viewers connect to the service layer. The pure core manages scheduling, runs, leases and tokens; the runtime applies its effects through a screen driver. Agent automation reaches the screen pool through the attachment proxy.](docs/images/architecture.png)

These are logical components. The core makes decisions and returns effects; the runtime applies them. Screen traffic bypasses the core. A person's first input on a screen switches it to them, and the agent pauses cooperatively until the program resumes it.

## Host requirements

- Docker with **Compose v2.24 or later**
- linux/amd64 or linux/arm64
- CPUs and memory for the screens; the server warns at start when they look short ([details](docs/self-hosting.md#requirements))
- One TCP port

Behind a reverse proxy? Enable WebSocket upgrades. See [docs/self-hosting.md](docs/self-hosting.md#reverse-proxy).

## Quick start

Copy [`docker-compose.yml`](docker-compose.yml) into an empty directory, then:

```sh
docker compose up -d --wait
curl http://localhost:8080/healthz
```

The server listens on `http://localhost:8080`, on the loopback interface only. It generates an API key once and keeps it in the `api-key` volume; the log never shows it. Read it as shown in [API key](docs/self-hosting.md#api-key). To choose your own key, open the port to the network, or change any other default, add a line to a `.env` file next to the compose file ([self-hosting](docs/self-hosting.md#compose)).

The compose file runs `ghcr.io/seungdeok/screenfarm:latest`. Pin `SCREENFARM_IMAGE` in `.env` to a version (`ghcr.io/seungdeok/screenfarm:0.1.0`) or a digest (`...@sha256:...`) instead, so an update happens only when you choose ([the image](docs/self-hosting.md#the-image)).

## Use it from a script

With the JS SDK in this repo ([`packages/sdk-js`](packages/sdk-js)) and Playwright:

```ts
const sf = new ScreenFarm({ baseUrl: "http://localhost:8080", apiKey: process.env.SCREENFARM_API_KEY });
const run = await sf.createRun({ targets: [{ driver: "web", startUrl: "https://example.com" }] });
await sf.waitUntilRunning(run);
const browser = await chromium.connectOverCDP(run.connectUrl);
await sf.needsHuman(run, { reason: "log in for me" }); // a person opens run.controlUrl and takes over
```

`createRun` returns every link at once, even while the run waits in the queue. [`examples/playwright-byo`](examples/playwright-byo) is the full example, and [`examples/slack-bot`](examples/slack-bot) hands a screen to people in a Slack thread.

To test in WebKit, the engine inside Safari, ask for `driver: "webkit"` and attach with `webkit.connect(run.connectUrl)`. Your Playwright must have the same major.minor version as the server's. WebKit screens are off until you set `MAX_WEBKIT_SCREENS`. See [WebKit screens](docs/self-hosting.md#webkit-screens).

## Configuration

Environment variables in an optional `.env`, nothing else. The full meaning of each is in the [spec](docs/spec/SPEC.md#9-configuration).

| Variable | Default | |
|---|---|---|
| `SCREENFARM_API_KEY` | generated once and kept | Key for `POST /runs`, at least 32 characters. Unset, read the generated one with `docker compose exec screenfarm cat /home/screenfarm/.screenfarm/api-key`. |
| `SCREENFARM_API_KEY_FILE` | unset | A file that holds the key, instead of `SCREENFARM_API_KEY`. |
| `PUBLIC_URL` | the address you called | Base of the links the server returns. Set it behind a proxy. |
| `PORT` | `8080` | Port inside the container. |
| `TOKEN_SECRET` | random at start | Token signing key, at least 32 bytes. Rarely needed. |
| `MAX_WEB_SCREENS` | `4` | How many browser screens run at once. |
| `MAX_WEBKIT_SCREENS` | `0` | How many WebKit screens run at once. `0` turns WebKit off. |
| `DEVICE_HOST_URL` | unset | Where the server reaches the device host on a Mac, such as `ws://host.docker.internal:8090`. Unset, there is no device host. |
| `DEVICE_HOST_KEY` | unset | The key the device host was started with. Needed with `DEVICE_HOST_URL`. |
| `MAX_IOS_SCREENS` | `0` | How many iOS screens run at once on the device host. `0` turns iOS off. |
| `MAX_ANDROID_SCREENS` | `0` | How many Android screens run at once on the device host. `0` turns Android off. |
| `ANDROID_HOST` | unset | Where Android screens run. Set `device-host` with `MAX_ANDROID_SCREENS`; `container` isn't built yet. |
| `MAX_RECORDING_MIB` | `256` | The most each screen's recording keeps in memory, in MiB. `0` records nothing. |
| `RUN_RETENTION_MINUTES` | `60` | How long an ended run, with its recordings and log, is kept. |
| `CHROMIUM_PATH` | set by the image | Chromium binary. Only outside Docker. |
| `DATA_DIR` | set by the image | Where browser profiles go. Only outside Docker. |

## Limitations

- State lives in memory. A restart ends every run and every link.
- Pausing is cooperative. While a person has control, the agent can still send input.
- One instance is a single trust domain. Anyone with a `connect_url`, and any page a screen loads, can reach the instance's secrets and the other screens. Run one instance per group of people (and sites) that trust each other.
- The live view shows the newest open tab or popup, and goes back when it closes.

The full list is in the [spec](docs/spec/SPEC.md#10-limitations).

## Docs

- [Self-hosting](docs/self-hosting.md): requirements, compose, configuration, going public, reverse proxies
- [Concepts](docs/concepts.md): runs, screens, leases and tokens
- [API](docs/api.md): REST routes, the viewer WebSocket, errors
- [Spec](docs/spec/SPEC.md) and [decisions](docs/adr/README.md)
- [Contributing](CONTRIBUTING.md), [security](SECURITY.md), [releasing](docs/releasing.md)

## License

[Apache-2.0](LICENSE)
