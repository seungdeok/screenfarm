# ADR 0002: Each screen is its own Chromium process in one container, and one instance is a single trust domain

- Status: Accepted
- Date: 2026-11-26
- Issue: #2

## Context

A web screen is a Chromium browser. Several screens run at once on one host. The agent that drives a screen gets raw CDP access through `connect_url`. With CDP, a browser can read local files and do most things the user it runs as can do. We had to pick how far apart screens should be, without making self-hosting harder.

## Decision

Every screen gets its own Chromium process and its own `--user-data-dir`, deleted when the screen stops. All of them run in the ScreenFarm container as the same non-root user as the server.

One ScreenFarm instance is a single trust domain. Anyone holding a `connect_url` effectively has the container user's access: the server's environment (API key, `TOKEN_SECRET`), other screens' profiles, and the container filesystem through `file://`. We say this plainly in the spec, the security policy and the self-hosting guide. Teams that don't trust each other run separate instances.

## Rationale

- A separate uid per screen with a privilege drop would isolate profiles. But the container would have to start as root, manage capabilities and drop privileges per process. That adds concepts and attack surface for self-hosters.
- Scrubbing the environment alone does nothing: the same uid can read `/proc/<pid>/environ`. Blocking `file://` has the same problem. Half measures would suggest a boundary that doesn't exist.
- A container per screen needs `docker.sock`, which gives root on the host. That breaks the "Docker only" rule.
- A VM per screen needs a hypervisor and is far heavier.

Separate processes and profiles keep screens from stepping on each other by accident. They are not a security boundary, and we don't pretend otherwise.

## Consequences

- No extra concepts for self-hosters.
- `connect_url` is a credential. Leaking it leaks the instance.
- ScreenFarm is not fit for multi-tenant use. Per-screen uids or a container-per-screen driver can come later, through a new ADR.
