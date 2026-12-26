# node:26-trixie-slim, multi-arch index digest. Dependabot updates it.
FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS build
WORKDIR /app
COPY . .
# --ignore-scripts skips `prepare` (lefthook needs a git checkout).
RUN npm ci --ignore-scripts --no-audit --no-fund \
	&& npm run build \
	&& npm prune --omit=dev --ignore-scripts

FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates chromium ffmpeg fonts-noto-cjk fonts-noto-color-emoji \
	&& rm -rf /var/lib/apt/lists/* \
	&& useradd --system --create-home --shell /usr/sbin/nologin screenfarm \
	&& install -d -m 0700 -o screenfarm -g screenfarm /home/screenfarm/.screenfarm
# The generated API key's directory (ADR 0024). A new named volume mounted here
# copies this owner and mode, so the non-root user can write it.
WORKDIR /app
# Only what the server needs at runtime: no sources, tests, SDK or example.
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
# WebKit for the webkit driver, from the locked playwright-core's own CLI so
# the browser always matches it. Outside /tmp, which compose mounts as tmpfs.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN node node_modules/playwright-core/cli.js install --with-deps webkit \
	&& rm -rf /var/lib/apt/lists/* \
	&& chmod -R a+rX /ms-playwright
COPY --from=build /app/packages/core/package.json packages/core/
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/packages/drivers/web/package.json packages/drivers/web/
COPY --from=build /app/packages/drivers/web/dist packages/drivers/web/dist
COPY --from=build /app/packages/drivers/webkit/package.json packages/drivers/webkit/
COPY --from=build /app/packages/drivers/webkit/dist packages/drivers/webkit/dist
COPY --from=build /app/packages/viewer/package.json packages/viewer/
COPY --from=build /app/packages/viewer/dist packages/viewer/dist
COPY --from=build /app/packages/viewer/public packages/viewer/public
COPY --from=build /app/packages/server/package.json packages/server/
COPY --from=build /app/packages/server/dist packages/server/dist
ENV CHROMIUM_PATH=/usr/bin/chromium \
	DATA_DIR=/tmp/screenfarm
USER screenfarm
EXPOSE 8080
CMD ["node", "packages/server/dist/index.js"]
