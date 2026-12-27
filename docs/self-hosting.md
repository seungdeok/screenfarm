# Self-hosting

A Korean version is in [self-hosting.ko.md](self-hosting.ko.md).

ScreenFarm is one container. You run it with the compose file from this repo, plus a `.env` file if you want to change a default. There is no database and no `docker.sock`. The only volume holds the generated API key ([API key](#api-key)).

## Requirements

- Docker with Compose v2.24 or later. The compose file uses `env_file` with `required: false`, which older versions reject.
- linux/amd64 or linux/arm64. The image is built for both.
- CPUs and memory for the screens. Each screen is a browser. At start the server compares the CPUs and memory it sees with what `MAX_WEB_SCREENS` and `MAX_WEBKIT_SCREENS` need, and if they look short it logs a warning with the numbers (`docker compose logs`). With Docker Desktop or Colima that is the VM. Colima starts it with 2 CPUs and 2 GB, enough for about 3 screens. Give the VM more, or lower `MAX_WEB_SCREENS`. To work out how many fit, see [how many screens fit](#how-many-screens-fit).
- One TCP port. The compose file publishes `127.0.0.1:8080` (see [Compose](#compose)).

## The image

The image is published at `ghcr.io/seungdeok/screenfarm`, for linux/amd64 and linux/arm64. Pin it with `SCREENFARM_IMAGE` (in your shell, or in a `.env` file next to the compose file; compose reads both) instead of using `:latest`:

```sh
SCREENFARM_IMAGE=ghcr.io/seungdeok/screenfarm:0.1.0
# or, to pin the exact bytes:
SCREENFARM_IMAGE=ghcr.io/seungdeok/screenfarm@sha256:<digest>
```

With `:latest`, a `docker compose pull` can move you to a new version (and, before 1.0, a changed API) without you noticing.

To run your own build instead, build it from a checkout of this repo with `docker build -t screenfarm:dev .` and set `SCREENFARM_IMAGE=screenfarm:dev`.

## Compose

[`docker-compose.yml`](../docker-compose.yml) works on its own. Copy it into an empty directory and run:

```sh
docker compose up -d --wait
```

A `.env` file next to it is optional. Add one only to change a default, one line per setting, such as `PUBLIC_URL`. [`.env.example`](../.env.example) lists every setting except `SCREENFARM_IMAGE` ([The image](#the-image)).

What it sets up:

- `${SCREENFARM_BIND:-127.0.0.1}:8080:8080`: by default only this host can reach the server. To expose it, put a reverse proxy with TLS in front. `SCREENFARM_BIND=0.0.0.0` in `.env` opens the port to the network, for a proxy on another host or a network you trust. It is plain HTTP, and Docker's published ports skip host firewalls such as ufw. Go through [the checklist](#before-exposing-it-publicly) first.
- `env_file: .env` (optional): the only way configuration gets in.
- `init: true`: a small init process reaps the browsers' child processes and forwards signals.
- `restart: unless-stopped`: if the server exits on its own, for example after a crash or running out of memory, Docker starts it again. Every run ends either way ([ADR 0003](adr/0003-in-memory-single-process-state.md)), but new runs can start. `docker compose stop` still stops it.
- `no-new-privileges`, `cap_drop: ALL`: the server and its browsers need no capabilities.
- `tmpfs: /tmp`: browser profiles live in memory and never survive a restart.
- The `api-key` volume on `/home/screenfarm/.screenfarm`: holds only the generated API key, so a restart keeps it.
- A healthcheck on `/healthz`, so `docker compose up --wait` returns once the server answers.

The container runs as the non-root user `screenfarm`.

## API key

`POST /runs` needs the API key. If you don't set one, the server generates it on first start and keeps it in the `api-key` volume. The log never shows the key, only where it is. Read it with:

```sh
docker compose exec screenfarm cat /home/screenfarm/.screenfarm/api-key
```

The key stays the same across `docker compose restart`, `down` and `up`, and image updates. `docker compose down -v` deletes the volume, and the next start generates a new key.

Because the key survives restarts, a leaked key stays valid until you replace it. To get a new one, delete the key file and restart:

```sh
docker compose exec screenfarm rm /home/screenfarm/.screenfarm/api-key
docker compose restart
```

`docker compose down -v` followed by `docker compose up -d --wait` does the same.

To choose the key yourself, set `SCREENFARM_API_KEY` in `.env`, or point `SCREENFARM_API_KEY_FILE` at a file that holds it, such as a [Docker secret](https://docs.docker.com/compose/how-tos/use-secrets/). Setting both is an error. Outside Docker, the generated key is in `~/.screenfarm/api-key` of the user running the server. The reasons are in [ADR 0024](adr/0024-a-generated-api-key-is-kept-in-a-file-and-never-logged.md).

## Configuration

Environment variables only. The [spec](spec/SPEC.md#9-configuration) is the reference.

| Variable | Default | |
|---|---|---|
| `SCREENFARM_API_KEY` | generated once and kept | Key for `POST /runs`, at least 32 characters. `openssl rand -hex 32` makes one. If unset, see [API key](#api-key). |
| `SCREENFARM_API_KEY_FILE` | unset | A file that holds the key, instead of `SCREENFARM_API_KEY`. |
| `PUBLIC_URL` | the address you called | Base of every link the server returns. If unset, links use the address the request came in on: call `http://10.0.0.5:8080` and the links start with it. Behind a proxy, set the external URL, such as `https://farm.example.com`; while it is unset, a request with `X-Forwarded-*` or `Forwarded` headers gets `400`. An `https` URL gives `wss` links. |
| `PORT` | `8080` | Port inside the container. If you change it, change the port mapping too. |
| `TOKEN_SECRET` | random at start | Token signing key, at least 32 bytes. Rarely needed: a restart ends every run anyway. |
| `MAX_WEB_SCREENS` | `4` | How many browser screens run at once. More runs wait in a queue. |
| `MAX_WEBKIT_SCREENS` | `0` | How many WebKit screens run at once, apart from `MAX_WEB_SCREENS`. `0` turns WebKit off, so a run that asks for one gets `422 unsatisfiable`. |
| `DEVICE_HOST_URL` | unset | Where the server reaches the device host, the program that runs iOS and Android screens on a Mac. For Docker on the same Mac, `ws://host.docker.internal:8090`. On another machine use `wss://` (TLS): with `ws://` the key travels in the clear. The server connects at start, logs which device screens the host can run and why not, and reconnects if the host goes away. Unset, there is no device host. |
| `DEVICE_HOST_KEY` | unset | The key the device host was started with, at least 32 characters. Needed with `DEVICE_HOST_URL`. Never logged. |
| `MAX_IOS_SCREENS` | `0` | How many iOS screens run at once on the device host. Above `0` it needs `DEVICE_HOST_URL`. `0` turns iOS off, and so does a device host that says at start it can't run them: the server logs the host's reason. Either way a run that asks for one gets `422 unsatisfiable`. |
| `MAX_ANDROID_SCREENS` | `0` | How many Android screens run at once on the device host, the same way as `MAX_IOS_SCREENS`. Above `0` it also needs `ANDROID_HOST`. |
| `ANDROID_HOST` | unset | Where Android screens run, required with `MAX_ANDROID_SCREENS` above `0`. `device-host` runs them on the device host. `container`, in the container on a Linux host with KVM, isn't built yet: the server refuses to start with it. |
| `MAX_RECORDING_MIB` | `256` | The most each screen's recording keeps in memory, in MiB, from `0` to `4096`. Past it, the oldest seconds go. `0` records nothing: only each screen's newest frame is kept, and recordings and screenshots at a time get `503`. See [recordings and memory](#recordings-and-memory). |
| `RUN_RETENTION_MINUTES` | `60` | How long an ended run is kept, from `1` to `1440` minutes. Then it is removed with its recordings and log, and its links and token get `404`. |
| `CHROMIUM_PATH` | set by the image | Chromium binary. Leave it unset with Docker. |
| `DATA_DIR` | set by the image | Parent directory of the browser profiles. Leave it unset with Docker. |

An empty value counts as unset.

## WebKit screens

A WebKit screen runs WebKit, the engine inside Safari, instead of Chromium. Use it to see how a site behaves in Safari's engine.

WebKit screens are off by default. To turn them on, set `MAX_WEBKIT_SCREENS` in `.env` to how many may run at once. They have their own slots and don't use any of the `MAX_WEB_SCREENS` ones. A run asks for one with `{"driver": "webkit"}`.

What they cost:

- **Memory:** about 200 MB per WebKit screen, a little more than a Chromium screen.
- **CPU:** WebKit draws pages without a GPU in the container. A page that doesn't move costs almost nothing. Animation is expensive: a page animating at 60 frames per second used about 2.2 CPU cores in WebKit, against half a core in Chromium.
- **Disk:** the image always includes WebKit, which adds about 750 MB, even with `MAX_WEBKIT_SCREENS=0`.

Your script attaches with Playwright's `webkit.connect(connect_url)`, not `connectOverCDP`. Its Playwright must have the same major.minor version as the server's, which is the `playwright-core` version in [`packages/drivers/webkit/package.json`](../packages/drivers/webkit/package.json). With another version, Playwright can't connect. So when you update the image, check whether its Playwright version changed.

It is not Safari. It is WebKit's Linux build with Playwright's changes, and it tells sites it is Safari on macOS. Pages render close to Safari, but platform features such as Apple Pay, some audio and video formats, and fonts differ. The reasons and measurements are in [ADR 0022](adr/0022-webkit-screens-through-playwright.md).

## How many screens fit

From a checkout of this repo, `node scripts/capacity.ts` prints how many screens this machine holds. It reads Docker's CPUs and memory (on macOS and Windows, the VM's) and `MAX_WEB_SCREENS` from your shell.

- Each row is a case: every screen watched, half of them, or 1 in 10. Watching costs CPU, so fewer watched screens fit more.
- The number is the smallest of what CPU allows (80% of the CPUs), what memory allows (85%) and `MAX_WEB_SCREENS`. `limit` says which one it was. `live view` is the outgoing bandwidth for that many watchers.
- `Suggested MAX_WEB_SCREENS` is what the machine holds with half the screens watched. If it is below your setting, lower `MAX_WEB_SCREENS` or give the VM the CPUs and memory on the `VM for` line.

Until you measure, it uses numbers from one Apple M1 Pro with a 6-CPU, 8 GB VM. CPU use depends on the machine and the pages, so measure yours: with a local ScreenFarm that has no runs and `MAX_WEB_SCREENS` of 2 or more, run `npm run build`, then `SCREENFARM_API_KEY=<key> node scripts/capacity.ts --measure`. It opens two screens on an animated page and one viewer, reads `docker stats` and saves the numbers to `capacity.json`, which the next plain run uses. The script's header lists its other settings.

### Recordings and memory

The server records every live screen and keeps the recordings in memory until each run is removed ([ADR 0040](adr/0040-the-server-keeps-each-run-s-recording-and-log-in-memory-until-the-run-is-removed.md)). That memory is on top of the screens': up to `MAX_RECORDING_MIB` per screen, kept for `RUN_RETENTION_MINUTES` after its run ends. A still page takes almost nothing; a page that keeps moving fills the cap in minutes.

`curl http://127.0.0.1:8080/healthz` shows how much they take now, as `recording_bytes`. On a small host, an 8 GB VM with 6 web screens say, lower `MAX_RECORDING_MIB`, shorten `RUN_RETENTION_MINUTES`, or set `MAX_RECORDING_MIB=0` to record nothing ([ADR 0045](adr/0045-settings-for-the-recording-cap-and-how-long-an-ended-run-is-kept.md)).

## Before exposing it publicly

- [ ] Keep the API key secret. Anyone with it can start runs. A generated key survives restarts, so if it leaks, replace it ([API key](#api-key)).
- [ ] Serve it over TLS (`https://`, `wss://`) through a reverse proxy. Links carry tokens.
- [ ] Set `PUBLIC_URL` to the external URL. Unset, links use `http://` and whatever host the proxy passes on, so they miss `https`.
- [ ] Treat `connect_url` as a credential. It gives full control of a browser inside the instance, and through it the instance's secrets ([limitations](spec/SPEC.md#10-limitations)).
- [ ] Keep `/cdp?token=` and `/pw?token=` out of access logs. `connect_url` carries its token in the query string. The examples below do this.
- [ ] Only point screens at sites you'd trust with the instance's secrets. Chromium runs without its sandbox ([ADR 0011](adr/0011-chromium-runs-without-its-sandbox.md)), and so does WebKit's page process.
- [ ] One instance per group of people who trust each other.

## Reverse proxy

The proxy must pass WebSocket upgrades: the live view uses `/ws`, and Playwright uses `/cdp/<screen>` (`/pw/<screen>` for a WebKit screen). It must also allow long requests: `GET /runs/:id/wait` holds a request for up to 30 seconds.

### Caddy

`reverse_proxy` passes WebSocket upgrades on its own. Caddy writes no access log unless you add `log`. If you do, drop the token from the logged query:

```caddyfile
farm.example.com {
	reverse_proxy 127.0.0.1:8080
	log {
		format filter {
			request>uri query {
				delete token
			}
		}
	}
}
```

### nginx

nginx needs the two `Upgrade` and `Connection` lines, or `/ws`, `/cdp` and `/pw` fail:

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
}
```

To keep tokens out of the access log, log `$uri` (the path without the query string) instead of `$request`:

```nginx
log_format no_query '$remote_addr [$time_local] "$request_method $uri" $status';
access_log /var/log/nginx/access.log no_query;
```

The server pings each viewer socket every 15 seconds, so nginx's default 60-second `proxy_read_timeout` doesn't close idle viewers. A Playwright `/cdp` or `/pw` connection that stays silent for longer can be closed; raise `proxy_read_timeout` if your scripts pause for minutes.

## Updating

Change `SCREENFARM_IMAGE` to the new version and run `docker compose up -d --wait`. A restart ends every run ([ADR 0003](adr/0003-in-memory-single-process-state.md)), so update when no run is active.
