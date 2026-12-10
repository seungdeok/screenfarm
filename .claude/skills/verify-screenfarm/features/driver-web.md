# Web driver

`packages/drivers/web` starts one headless Chromium per screen with its own 0700 profile, streams the newest open page over CDP screencast (ADR 0028), sends viewer input to it, and stops or reports crashes. `driver.e2e.test.ts` drives a real Chromium through all of that.

## Sub-features

- `driver-start-stop` start makes a private profile; stop kills Chromium, removes the profile and does not report an exit.
- `driver-stream` frames arrive only while someone subscribes; a throwing subscriber doesn't stop the others.
- `driver-input` text, Backspace and arrow keys edit a focused input.
- `driver-follow` a popup the page opens takes over the screencast and input; closing it brings back the first page.
- `driver-crash` a killed Chromium is reported through `onExit` and its profile is removed.
- `driver-stop-during-start` stopping a screen that is still starting leaves no process or profile.

## How to get to it (user POV)

- `CHROMIUM_PATH=/path/to/chrome-headless-shell npm run test:e2e`.
- Unit tests for the DevTools URL parsing run in `npm test`.

## Driving it with verify.sh

Preconditions:

- `verify.sh doctor` prints `chromium: <path>`. It uses `CHROMIUM_PATH`, else Playwright's cached `chrome-headless-shell`.

- **Driver works.** Run `verify.sh check`. `OK test-e2e` and `test-e2e.log` lists the 6 `web driver against a real Chromium` tests as passed.
- **No leftovers.** After the run, `pgrep -f sf-driver-` prints nothing.

## Gotchas

- Without a Chromium, `test-e2e` fails on `needs CHROMIUM_PATH` on purpose, instead of passing with nothing tested.
- Install one with `npx playwright install chromium-headless-shell`.
