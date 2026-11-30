# ADR 0011: Chromium runs without its sandbox, so the sites a screen visits are inside the trust domain

- Status: Accepted
- Date: 2026-11-30
- Issue: #16

## Context

The web driver starts Chromium with `--no-sandbox`. Chromium's sandbox needs either user namespaces or a setuid helper. Docker's default seccomp profile blocks creating user namespaces, and the compose file drops every capability and sets `no-new-privileges`, which also rules out a setuid helper. [ADR 0002](0002-per-screen-chromium-process-isolation-in-one-container.md) already makes one instance a single trust domain for people holding a `connect_url`. It says nothing about the web pages the screens load.

## Decision

Keep `--no-sandbox`, and say what it means in the spec's limitations: a renderer exploit on any page a screen loads runs as the container user, with the same reach as a `connect_url` holder (the server's environment, other screens' profiles, the container filesystem). Only browse sites you would trust with the instance's secrets, or run one instance per trust domain.

## Rationale

- Turning the sandbox on would need `cap_add: SYS_ADMIN`, `seccomp:unconfined` or a custom seccomp profile. The first two weaken the container far more than the sandbox protects it. A custom profile is a file self-hosters have to keep with the compose file and update with Chromium, which breaks the "Docker only" rule ([ADR 0005](0005-self-hosted-docker-image-is-the-only-distribution.md)).
- Agents already get raw CDP, which reaches as far as a sandbox escape would. The sandbox would only protect against the pages, not the agent.

## Consequences

- One more line in the limitations, the security policy and the self-hosting guide.
- Pointing a screen at untrusted sites needs its own instance, with nothing worth stealing in its environment.
- If a later driver runs Chromium with its sandbox (for example a container per screen), it needs a new ADR that supersedes this one.
