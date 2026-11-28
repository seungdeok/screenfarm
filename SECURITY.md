# Security policy

## Supported versions

Before 1.0, only the latest release gets security fixes.

## Reporting a vulnerability

Don't open a public issue. Report it privately through [GitHub security advisories](https://github.com/seungdeok/screenfarm/security/advisories/new).

Include the version, the steps to reproduce, and what an attacker gains. You'll get a reply within 7 days.

## In scope

The [principles](docs/spec/SPEC.md#3-principles) and [tokens & leases](docs/spec/SPEC.md#7-tokens--leases) sections of the spec define what ScreenFarm guarantees. Breaking any of these counts:

- forging tokens or escalating a token's scope
- using one run's token against another run
- bypassing a lease: two holders at once, or input from a socket that isn't bound to the lease
- getting around viewer WebSocket auth or `/cdp` auth
- XSS in the viewer
- bypassing the API key, or leaking it through timing
- predictable generated keys
- changing a run after it has ended

## By design

These are known [limitations](docs/spec/SPEC.md#10-limitations), not vulnerabilities:

- Anyone holding a `connect_url` has the container user's access. That includes reading other screens' browser profiles.
- The `connect_url` token is in the query string, so proxy and access logs may record it.
- Script input can still arrive while a human holds the lease. Pausing is cooperative.

## Running it safely

- Don't expose the server without an API key and TLS.
- Treat `connect_url` like a password.
- Run one instance per trust boundary. People who don't trust each other get separate instances.
