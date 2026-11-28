# ADR 0001: The live view is a CDP screencast relayed by the server over one WebSocket

- Status: Accepted
- Date: 2026-11-26
- Issue: #2

## Context

People need to watch a screen and sometimes take control of it. The screen is a headless Chromium inside the ScreenFarm container. Viewers reach the instance through one HTTP port, often behind a reverse proxy. Running it should need nothing beyond Docker.

## Decision

The server starts `Page.startScreencast` on the screen's Chromium and relays the JPEG frames to viewers over the viewer WebSocket (`/ws`). Input goes back the same way and the server forwards it with `Input.dispatch*`. Frames and input share that one socket. The server streams only while someone is watching.

## Rationale

- WebRTC (for example neko) gives better video, but it needs STUN/TURN, UDP port ranges and a heavier container. That breaks the "Docker only, one TCP port" rule.
- noVNC needs an X server and a VNC server per screen. That is more processes and more moving parts for the same result.
- Exposing CDP directly to viewers would give anyone who can watch full control of the browser. Viewers must not get that.
- MJPEG over HTTP needs a second channel for input, so two connections per viewer instead of one.

A relayed screencast uses what Chromium already has, fits through any proxy that supports WebSocket upgrade, and keeps auth in one place.

## Consequences

- Frame rate and quality are lower than real video. That is fine for watching and for short takeovers.
- The server holds a per-viewer buffer, so it needs backpressure: when a socket falls behind, it skips frames and later sends only the newest one.
- The screencast follows the first page target only. Tabs the agent opens later are not shown.
- Reverse proxies must allow WebSocket upgrade.
