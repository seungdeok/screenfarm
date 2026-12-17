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
- getting around one person per screen: two control links with the same screen open, a control link getting frames of a screen it doesn't have open, or input from a link that doesn't have the screen open
- getting around viewer WebSocket auth, `/cdp` auth or `/pw` auth
- XSS in the viewer
- bypassing the API key, or leaking it through timing
- predictable generated keys
- changing a run after it has ended

## By design

These are not vulnerabilities. The spec's [limitations](docs/spec/SPEC.md#10-limitations) explain each one:

- a `connect_url` holder has the container user's access, including other screens' profiles
- the `connect_url` token shows up in proxy logs: in the query, or in the `/wda` path of an iOS screen
- script input arrives while a person works on a screen (pausing is cooperative)
- a control link keeps its screen while its page is open, until the token expires (up to 24 hours), unless the script frees it with `POST /runs/:id/screens/:screenId/release`
- the run's admin token gets every screen's recording and screenshots, including what people typed, until the run is removed, an hour after it ends ([ADR 0040](docs/adr/0040-the-server-keeps-each-run-s-recording-and-log-in-memory-until-the-run-is-removed.md))
- a page a screen loads can reach the whole instance, because Chromium runs with `--no-sandbox` ([ADR 0011](docs/adr/0011-chromium-runs-without-its-sandbox.md)), and WebKit's web process runs without a sandbox too ([ADR 0022](docs/adr/0022-webkit-screens-through-playwright.md))

## Running it safely

Don't expose the server without an API key and TLS, treat `connect_url` like a password, and run one instance per trust boundary.
