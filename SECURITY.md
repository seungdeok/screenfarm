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
- getting around viewer WebSocket auth, `/cdp` auth or `/pw` auth
- XSS in the viewer
- bypassing the API key, or leaking it through timing
- predictable generated keys
- changing a run after it has ended

## By design

These are not vulnerabilities. The spec's [limitations](docs/spec/SPEC.md#10-limitations) explain each one:

- a `connect_url` holder has the container user's access, including other screens' profiles
- the `connect_url` query token shows up in proxy logs
- script input arrives while a human holds the lease (pausing is cooperative)
- a page a screen loads can reach the whole instance, because Chromium runs with `--no-sandbox` ([ADR 0011](docs/adr/0011-chromium-runs-without-its-sandbox.md)), and WebKit's web process runs without a sandbox too ([ADR 0022](docs/adr/0022-webkit-screens-through-playwright.md))

## Running it safely

Don't expose the server without an API key and TLS, treat `connect_url` like a password, and run one instance per trust boundary.
