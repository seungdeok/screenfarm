# Viewer pages

`packages/viewer` is one static `index.html` plus compiled TypeScript, served by the server at `/c/:screenId` (the control page; there are no board or watch pages since ADR 0029), with its scripts and stylesheet under `/assets/*`. The page reads its token from the URL fragment, talks to `/ws`, draws frames on a canvas and, on `/c`, sends input while it has the screen open; the first input switches the screen to the person. `board.e2e.test.ts` drives it in real Chromium against the built server.

## Sub-features

- `viewer-queued-link` a queued run's control link works at once and goes "Waiting for a free screen (1st in line)" → "Starting the screen" → "The agent is working" by itself, with a frame on the canvas.
- `viewer-token-hidden` the token leaves the address bar after load and never goes into a query string.
- `viewer-control` a person's first input switches the screen to them, a click is scaled from canvas to page pixels, typed text lands in the screen, and `resume` gives the screen back to the agent.
- `viewer-assets` `/assets/*` serves only flat `.js` and `.css` names with the right content types; anything else is 404. Pages carry the CSP, `Referrer-Policy: no-referrer` and `nosniff`.
- `viewer-state` the pure `viewState(runView)` and its status text, unit tested.

## How to get to it (user POV)

- `npm run build`, then `CHROMIUM_PATH=/path/to/chrome-headless-shell npm run test:e2e`.
- By hand: start the server, `POST /runs`, and open the returned `control_url` in a browser.
- Unit tests (`view-state.test.ts`, and the `/assets` and header checks in `packages/server/test/api.test.ts`) run in `npm test`.

## Driving it with verify.sh

Preconditions:

- `verify.sh doctor` prints `chromium: <path>`.

- **Pages work.** Run `verify.sh check`. `OK test-e2e`, and `test-e2e.log` lists the 8 `viewer pages against the real server` tests as passed.
- **No leftovers.** After the run, `pgrep -f sf-viewer-` prints nothing.

## Gotchas

- The e2e runs `packages/server/dist/index.js`, so it needs a build first. Without one, `needs CHROMIUM_PATH and a built server` fails on purpose. `verify.sh check` builds before `test-e2e`.
- A screen whose page doesn't repaint sends no screencast frames. The server keeps each screen's last frame for viewers that join later; the control test depends on that.
