#!/bin/sh
# Smoke-test an image the way users run it: docker-compose.yml + .env, then the
# SDK e2e test, the Slack bot's test, and the Playwright example against it, on
# Chromium and on WebKit, what a page in a WebKit screen can reach (two WebKit
# screens), and a four-screen run of desktop and phone screens.
# Needs `npm run build`.
# Usage: SCREENFARM_IMAGE=<image> scripts/smoke.sh   (CI and release.yml)
set -eu
: "${SCREENFARM_IMAGE:?set SCREENFARM_IMAGE}"
SCREENFARM_URL=http://localhost:8080
SCREENFARM_API_KEY=$(openssl rand -hex 32)
export SCREENFARM_IMAGE SCREENFARM_URL SCREENFARM_API_KEY
# The port is local-only unless SCREENFARM_BIND says otherwise.
SCREENFARM_BIND= docker compose config | grep -q 'host_ip: 127.0.0.1'
SCREENFARM_BIND=0.0.0.0 docker compose config | grep -q 'host_ip: 0.0.0.0'
printf 'SCREENFARM_API_KEY=%s\nMAX_WEBKIT_SCREENS=2\n' "$SCREENFARM_API_KEY" > .env
timeout 300 sh -c 'docker compose up -d --wait \
	&& npx vitest run --config vitest.e2e.config.ts packages/server/test/sdk.e2e.test.ts \
	&& npx vitest run --config vitest.e2e.config.ts packages/server/test/page-reach-webkit.e2e.test.ts \
	&& npx vitest run --config vitest.e2e.config.ts examples/slack-bot \
	&& SF_AUTO_HUMAN=1 npm start -w examples/playwright-byo \
	&& SF_AUTO_HUMAN=1 SF_DRIVER=webkit npm start -w examples/playwright-byo \
	&& npm run devices -w examples/playwright-byo' || {
	docker compose logs
	exit 1
}
# WebKit trusts only the system's CA bundle: without it, every https page fails.
docker compose exec -T screenfarm test -s /etc/ssl/certs/ca-certificates.crt || {
	echo "The image has no CA bundle, so WebKit screens refuse every https page." >&2
	exit 1
}
# Docker starts the server again when it exits on its own.
docker compose exec -d screenfarm node -e '
const fs = require("node:fs");
for (const p of fs.readdirSync("/proc").filter((p) => /^\d+$/.test(p) && +p !== process.pid))
	try { if (fs.readFileSync(`/proc/${p}/cmdline`, "utf8").includes("server/dist")) process.kill(+p, "SIGKILL"); } catch {}'
timeout 60 sh -c 'until [ "$(docker inspect -f "{{.RestartCount}} {{.State.Health.Status}}" "$(docker compose ps -q screenfarm)")" = "1 healthy" ]; do sleep 1; done' || {
	docker compose logs
	exit 1
}
