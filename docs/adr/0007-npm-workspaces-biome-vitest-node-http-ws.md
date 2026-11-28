# ADR 0007: We build with npm workspaces, Biome, Vitest, and `node:http` with `ws`

- Status: Accepted
- Date: 2026-11-26
- Issue: #2

## Context

The repo holds several packages (core, server, web driver, viewer, SDK) and an example. We want few tools and few dependencies, so new contributors have less to learn.

## Decision

- npm workspaces for the monorepo.
- Biome for linting and formatting.
- Vitest for tests.
- `tsc -b` for type checking and builds.
- `node:http` plus the `ws` package for the HTTP and WebSocket server.

## Rationale

- pnpm handles dependencies more strictly, but it adds corepack and another tool to learn. We don't publish packages, so the benefit is small. Biome's `noUndeclaredDependencies` covers phantom dependencies.
- ESLint plus Prettier is two tools and many plugins. Biome is one binary, and it can express the core purity rule.
- `node:test` has no dependency, but Vitest gives better output, watch mode and mocking at little cost.
- Hono or Fastify would help with routing, but the hard parts of the server are WebSockets and the CDP pipe, which they don't simplify. The REST surface is a handful of routes.

## Consequences

- Request bodies are validated by hand (64 KB limit), and routing is ours to maintain.
- Every package depends only on what it declares.
