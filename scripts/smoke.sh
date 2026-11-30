#!/bin/sh
# Smoke-test an image the way users run it: docker-compose.yml + .env, then the
# SDK e2e test and the Playwright example against it. Needs `npm run build`.
# Usage: SCREENFARM_IMAGE=<image> scripts/smoke.sh   (CI and release.yml)
set -eu
: "${SCREENFARM_IMAGE:?set SCREENFARM_IMAGE}"
SCREENFARM_URL=http://localhost:8080
SCREENFARM_API_KEY=$(openssl rand -hex 32)
export SCREENFARM_IMAGE SCREENFARM_URL SCREENFARM_API_KEY
printf 'SCREENFARM_API_KEY=%s\n' "$SCREENFARM_API_KEY" > .env
timeout 300 sh -c 'docker compose up -d --wait \
	&& npx vitest run --config vitest.e2e.config.ts packages/server/test/sdk.e2e.test.ts \
	&& SF_AUTO_HUMAN=1 npm start -w examples/playwright-byo' || {
	docker compose logs
	exit 1
}
