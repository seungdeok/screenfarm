# Docker image and compose

The `Dockerfile` builds the repo on `node:26-trixie-slim` (pinned by digest) and runs the server as the non-root `screenfarm` user with Debian's Chromium, CJK and emoji fonts, `CHROMIUM_PATH=/usr/bin/chromium` and `DATA_DIR=/tmp/screenfarm`. `docker-compose.yml` runs the published image (or `SCREENFARM_IMAGE`) with config from an optional `.env`, on `127.0.0.1:8080`, with `init: true`, `restart: unless-stopped`, `no-new-privileges`, no capabilities, `/tmp` on tmpfs and a `/healthz` healthcheck. The CI `smoke` job runs the SDK e2e test and the example against it.

## Sub-features

- `docker-build` the image builds natively on amd64 and arm64.
- `docker-non-root` the server and its Chromiums run as `screenfarm`, not root.
- `docker-profiles` each screen's Chromium gets a 0700 profile under `$DATA_DIR/screenfarm-*/`.
- `compose-hardening` with `cap_drop: ALL` and `no-new-privileges`, `/proc/1/status` shows `CapEff: 0` and `NoNewPrivs: 1`, `/tmp` is a tmpfs, and Chromium still starts.
- `compose-standalone` `docker-compose.yml` and `.env.example` copied alone into an empty directory start a healthy instance.
- `compose-smoke` the SDK e2e test and `SF_AUTO_HUMAN=1` example pass against the container, inside `timeout 300`.

## How to get to it (user POV)

- `docker build -t screenfarm:dev .` from the repo root.
- In an empty directory with only `docker-compose.yml` and `.env.example`: `cp .env.example .env`, set `SCREENFARM_API_KEY` (`openssl rand -hex 32`), then `SCREENFARM_IMAGE=screenfarm:dev docker compose up -d --wait`.

## Driving it with verify.sh

`verify.sh` has no Docker step. Run these by hand with the sandbox off and record command, output and exit code.

Preconditions:

- `docker info` works and `docker compose version` is v2.24 or later.
- `npm run build` has run (the smoke test runs the built example on the host).

- **Builds.** `docker build -t screenfarm:dev .` exits 0. `docker image ls screenfarm:dev` gives the size.
- **Smoke, as CI.** `SCREENFARM_IMAGE=screenfarm:dev scripts/smoke.sh`, the script CI and `release.yml` run. `Tests  2 passed`, then the example prints `the human typed:` and `completed`. Then `docker compose down`.
- **Standalone compose.** Copy only the two files into an empty directory and start as above. `curl -s localhost:8080/healthz` is `{"ok":true}`; `POST /runs` with `Authorization: Bearer $KEY` and body `{"targets":[{"driver":"web"}],"agent":{"type":"external"}}`, then `GET /runs/<id>` with the returned `token` as Bearer, shows `"state":"running"` within a few seconds.
- **Non-root and private profiles.** While that run is running: `docker compose exec screenfarm sh -c 'id -un; ps -o user=,args= -C chromium | head -1; ls -ld $DATA_DIR/screenfarm-*/*'` shows `screenfarm` everywhere and `drwx------` profiles.

## Gotchas

- `.env` is optional (`required: false`). Without it the server generates an API key once, keeps it in the `api-key` volume and never logs it: `docker compose exec screenfarm cat /home/screenfarm/.screenfarm/api-key`.
- The healthcheck uses `node -e` with `fetch`; the image has no `curl`.
- Set `SCREENFARM_IMAGE=screenfarm:dev` to check a local build instead of the published image.
- `npm run test:e2e` as a whole also runs the driver and viewer e2e tests, which need a host Chromium. Against the container, run only `packages/server/test/sdk.e2e.test.ts`.
