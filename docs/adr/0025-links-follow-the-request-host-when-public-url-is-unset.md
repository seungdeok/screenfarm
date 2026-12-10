# ADR 0025: When `PUBLIC_URL` is unset, links use the address the request came in on

- Status: Accepted
- Date: 2026-12-10
- Issue: #117

## Context

Every link the server returns (`board_url`, `view_url`, `control_url`, `connect_url`, and the `url` of `POST /runs/:id/links`) starts with `PUBLIC_URL`. Its default was `http://localhost:${PORT}`. On a shared server those links are posted to other people, who then open their own machine and fail. To get working links you had to know the server's address and set it, even when every caller already reaches the server at that address.

Links are built in exactly three places, all inside a request: `POST /runs`, `POST /runs/:id/links`, and the `connect-src` of the viewer pages' Content-Security-Policy. Nothing builds a link outside a request. The startup log line names the base, but it is not a link.

## Decision

- **`PUBLIC_URL` has no default.** When it is set, it is used as before, whatever the request says.
- **When it is unset, the base is `http://` plus the request's `Host` header**, normalized by the WHATWG URL parser (lowercase name, compressed IPv6, default port dropped). `ws://` links follow it. A caller that reaches the server at `http://10.0.0.5:8080` gets links on `http://10.0.0.5:8080`.
- **The scheme is always `http`.** The server only speaks plain HTTP. TLS needs a reverse proxy, and behind a proxy `PUBLIC_URL` must be set.
- **`X-Forwarded-Proto` and `X-Forwarded-Host` are ignored.** The server can't tell a proxy from a client that sets them, and a proxy deployment already has one external URL to put in `PUBLIC_URL`. This matches how the server treats forwarded headers elsewhere ([ADR 0019](0019-unauthenticated-sockets-have-their-own-cap.md)).
- **A request that came through a proxy is refused while `PUBLIC_URL` is unset.** If it carries `X-Forwarded-Proto`, `X-Forwarded-Host` or `Forwarded`, the routes that build links answer `400 bad_request`: "This request came through a proxy. Set PUBLIC_URL to its external URL." Behind a TLS proxy the links would otherwise be `http://` and `ws://`, and a script following `connect_url` would send its token in cleartext before any HTTPS redirect. The headers only trigger the refusal; their values are never used.
- **A malformed `Host` gets `400 bad_request`** on the three routes that build links, and nothing is created. Valid is dot-separated labels of `[A-Za-z0-9-]` that don't start or end with `-`, or a bracketed IPv6 address, then an optional `:port` from 0 to 65535. No userinfo, path, query, spaces, second colon or empty label. A name the URL parser would rewrite into another address, such as `0x7f.1` or `127.1`, is refused too. Other routes don't read `Host`.
- **The startup log says** `links use the address each request came in on` instead of a URL.

## Rationale

- Whoever calls `POST /runs` reached the server at some address, and that is the address most likely to work for the people they share links with. On a LAN or a VPN it is exactly right. It replaces a default that was right only for someone on the server itself.
- **Host spoofing.** `POST /runs` takes the API key and `POST /runs/:id/links` a `run:admin` token. The links go back only in the response to that caller. A caller who sends a false `Host` gets links to a host of their choosing, which they could have written themselves. They gain nothing they didn't already hold. Someone who can rewrite a caller's `Host` in transit can also read the response and its tokens, so plain HTTP on an untrusted network was already the problem; that is why the checklist asks for TLS. The responses are `POST` JSON and the pages are `no-store`, so a shared cache can't hand one caller's spoofed links to another.
- **DNS rebinding against the viewer pages.** A page on an attacker's domain that rebinds to the server sends `Host: attacker.example`. When `PUBLIC_URL` is unset, the viewer page it gets has `ws://attacker.example` in `connect-src`. That origin is the page's own, which `'self'` already allows, so nothing new is allowed. The page holds no token: tokens travel in the link's fragment, and the attacker has none. The API needs the API key or a token too, so a rebinding page can read only `/healthz`, the static viewer page and its assets, as it already could. The rebinding page can't read the links `POST /runs` returns either: it would need the API key to make the call.
- **Validating `Host`** keeps the base a plain origin. Without it, `Host: a@b` or `Host: a/b` would put userinfo or a path into every link, and a bad value would show up as broken links instead of a clear error.
- Rejected: trusting `X-Forwarded-*`. It saves one line of configuration behind a proxy and opens a spoofing path for every direct deployment. A `TRUST_PROXY` switch would be a second setting to explain for the same result as `PUBLIC_URL`.
- Rejected: keeping `localhost` and detecting the machine's address at startup. A machine has several interfaces (Docker bridge, LAN, VPN), and inside a container it sees only its own. The request already says which one the caller used.
- Rejected: rejecting `Host` on every route. Health checks and asset requests don't build links, and refusing them for a header they don't use adds nothing.

## Consequences

- A local `docker compose up` still gives `http://localhost:8080` links when called at `localhost:8080`, and a teammate calling the same server by its LAN address gets links that work for them.
- Links follow whatever address the caller used. A caller that uses `127.0.0.1` on the server gets `127.0.0.1` links, which only work there. A script that calls through an internal name gets links with that name.
- Behind a proxy that sets `X-Forwarded-*` or `Forwarded`, leaving `PUBLIC_URL` unset fails with a message that says to set it. A proxy that sets none of them still gets `http://` links with whatever `Host` it passes on, so the self-hosting checklist still says to set `PUBLIC_URL`.
- Two calls to the same run can return links on different bases if they come in on different addresses. Each is valid; the tokens don't depend on the base.
- [SPEC §8 and §9](../spec/SPEC.md#9-configuration) state the rule.
