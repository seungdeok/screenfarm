# ADR 0010: CHROMIUM_PATH and DATA_DIR are image-level settings

- Status: Accepted
- Date: 2026-11-30
- Issue: #14

## Context

The spec lists five environment variables. The server also needs to know where Chromium is and where to put each screen's browser profile. Until now it read `CHROMIUM_PATH` straight from the environment, outside the config module, and always put profiles under the OS temp directory. The Docker image sets both, and contributors running the server outside Docker need to set at least `CHROMIUM_PATH`.

## Decision

Add two variables to the spec, read in the same config module as the other five:

- `CHROMIUM_PATH`, default `chromium`: the Chromium binary to start for each screen.
- `DATA_DIR`, default the OS temp directory: the parent of the server's profile directory. Each start creates its own `screenfarm-*` directory under it, mode 0700, and removes it on shutdown.

The image sets `CHROMIUM_PATH=/usr/bin/chromium` and `DATA_DIR=/tmp/screenfarm`. They are image-level settings: users of the image don't need to set them, and `.env.example` lists them only as commented-out reference.

## Rationale

- Leaving them undocumented would hide settings that already change behavior. The spec's "environment variables only" rule means every variable the server reads belongs in its table.
- Making `DATA_DIR` the profile directory itself, removed on shutdown, would let a mistaken value such as a home directory be deleted. A fresh subdirectory per start keeps the server's cleanup to what it created.
- A volume for `DATA_DIR` isn't needed: state is in memory ([ADR 0003](0003-in-memory-single-process-state.md)), so profiles are worthless after a restart.

## Consequences

- The spec's configuration table has seven variables, two of them normally left to the image.
- An empty value counts as unset, so a blank line in `.env` doesn't break the server.
