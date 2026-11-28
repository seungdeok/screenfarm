# ADR 0005: The self-hosted Docker image is the only thing we distribute

- Status: Accepted
- Date: 2026-11-26
- Issue: #2

## Context

ScreenFarm is meant to run on the user's own machine or server. It needs Node, Chromium and fonts that match each other. Every artifact we publish is something we have to version, document and support.

## Decision

We publish one multi-arch (linux/amd64, linux/arm64) Docker image to `ghcr.io/seungdeok/screenfarm`. All packages in the repo are private. Nothing goes to npm. A `docker-compose.yml` and an `.env.example` that work when copied outside the repo are the supported way to run it.

## Rationale

- Publishing the core, server and SDK as npm libraries would let people embed ScreenFarm, but every package then becomes a public API with its own versioning and support. Users would also have to install the right Chromium themselves. Nobody has asked for that yet.
- One image pins Node, Chromium and fonts together, and we test exactly what we ship.

## Consequences

- The SDK is used from inside this repo (for example by the example project), not installed from npm.
- Configuration is environment variables only, because that is what Docker users already know.
- The only npm package we may publish later is a scaffold (`npx create-screenfarm`) that copies the compose file and `.env.example` and generates keys.
