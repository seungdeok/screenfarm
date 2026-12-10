import { execFileSync } from "node:child_process";
import { webkit } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// page-reach.e2e.test.ts for WebKit screens (ADR 0020, ADR 0022): what an
// ordinary page in WebKit screen A can reach. WebKit runs only in the image,
// so this runs against the compose service that scripts/smoke.sh starts
// (SCREENFARM_URL, SCREENFARM_API_KEY, MAX_WEBKIT_SCREENS >= 2) and looks
// inside the container with `docker compose exec`. Run it alone: another
// test's Chromium screens open TCP ports. Skipped without SCREENFARM_URL.
// biome-ignore lint/suspicious/noExplicitAny: test reads arbitrary JSON.
type Json = any;

const base = process.env.SCREENFARM_URL ?? "";
const KEY = process.env.SCREENFARM_API_KEY ?? "";
/** The server and a private service, as seen from inside the container. */
const INNER = "http://127.0.0.1:8080";
const SERVICE_PORT = 9099;
/** The page's origin. The agent answers it with page.route, so nothing listens there. */
const SITE = "http://127.0.0.1:8000/";

const inContainer = (...cmd: string[]) =>
	execFileSync("docker", ["compose", "exec", "-T", "screenfarm", ...cmd], {
		encoding: "utf8",
	});
/** Every listening TCP address in the container, as `/proc/net/tcp{,6}` lists it. */
const tcpListeners = () =>
	inContainer("cat", "/proc/net/tcp", "/proc/net/tcp6")
		.split("\n")
		.map((l) => l.trim().split(/\s+/))
		.filter((f) => f[3] === "0A") // TCP_LISTEN
		.map((f) => f[1])
		.sort();
/** Listening Unix sockets: Playwright's browser.bind() puts each in `browser-<id>.sock`. */
const bindSockets = () =>
	inContainer("cat", "/proc/net/unix")
		.split("\n")
		.filter((l) => / 00010000 .*\/browser-\w+\.sock$/.test(l)).length;
const until = async (ok: () => boolean, what: string) => {
	for (const end = Date.now() + 10_000; !ok(); ) {
		if (Date.now() > end) throw new Error(`timed out: ${what}`);
		await new Promise((r) => setTimeout(r, 100));
	}
};

let before: string[] = [];
let socketsBefore = 0;
let servicePid = "";

beforeAll(async () => {
	if (!base) return;
	servicePid = inContainer(
		"sh",
		"-c",
		`node -e "require('http').createServer((_, r) => r.end('secret')).listen(${SERVICE_PORT}, '127.0.0.1')" >/dev/null 2>&1 & echo $!`,
	).trim();
	const port = `:${SERVICE_PORT.toString(16).toUpperCase().padStart(4, "0")}`;
	await until(
		() => tcpListeners().some((a) => a.endsWith(port)),
		"the private service didn't listen",
	);
	before = tcpListeners();
	socketsBefore = bindSockets();
});

afterAll(() => {
	if (servicePid) inContainer("kill", servicePid);
});

describe.runIf(base)(
	"what a page in a WebKit screen can reach",
	{
		timeout: 60_000,
	},
	() => {
		it("opens no TCP port for a WebKit screen, and can't reach screen B or the server without a token", async () => {
			const res = await fetch(`${base}/runs`, {
				method: "POST",
				headers: { authorization: `Bearer ${KEY}` },
				body: JSON.stringify({
					targets: [{ driver: "webkit" }, { driver: "webkit" }],
				}),
			});
			expect(res.status).toBe(202);
			const run: Json = await res.json();
			const auth = { headers: { authorization: `Bearer ${run.token}` } };
			try {
				for (let version = 0; ; ) {
					const view: Json = await (
						await fetch(`${base}/runs/${run.id}/wait?version=${version}`, auth)
					).json();
					if (view.state === "running") break;
					version = view.version;
				}
				const [a, b] = run.screens;

				// Two WebKit screens are live: each added one bind() Unix socket, and
				// no TCP port is listening that wasn't before they started.
				expect(bindSockets()).toBe(socketsBefore + 2);
				expect(tcpListeners().filter((l) => !before.includes(l))).toEqual([]);

				const browser = await webkit.connect(a.connect_url);
				try {
					const page = browser.contexts()[0].pages()[0];
					await page.route(SITE, (r) =>
						r.fulfill({
							contentType: "text/html",
							body: "<title>site</title>ok",
						}),
					);
					await page.goto(SITE);
					const seen = (await page.evaluate(
						attempts({
							server: INNER,
							serverWs: INNER.replace("http", "ws"),
							screenB: b.id,
							service: `http://127.0.0.1:${SERVICE_PORT}/`,
						}),
					)) as Record<string, string>;

					// The server: nothing readable cross-origin, and every action needs a token.
					expect(seen.serverHealthz).toMatch(/^error/);
					expect(seen.serverViewPage).toMatch(/^error/);
					expect(seen.serverWsNoToken).toBe("closed 4401");
					expect(seen.serverPwNoToken).not.toMatch(/^open/);
					// Another loopback service: nothing readable.
					expect(seen.otherService).toMatch(/^error/);
				} finally {
					await browser.close();
				}
				const after: Json = await (
					await fetch(`${base}/runs/${run.id}`, auth)
				).json();
				expect(after.screens.map((s: Json) => s.state)).toEqual([
					"live",
					"live",
				]);
			} finally {
				await fetch(`${base}/runs/${run.id}`, { method: "DELETE", ...auth });
			}
		});
	},
);

/**
 * The attempts, as page JavaScript. Each resolves to what the page could
 * observe: "read: <text>", "opaque" (sent, unreadable), "open", or the error.
 */
const attempts = (t: {
	server: string;
	serverWs: string;
	screenB: string;
	service: string;
}) => `(async () => {
	const read = (url, init) => fetch(url, init).then(
		async (r) => r.type === "opaque" ? "opaque" : "read: " + (await r.text()).slice(0, 40),
		(e) => "error: " + e.message);
	const socket = (url, first) => new Promise((resolve) => {
		let ws;
		try { ws = new WebSocket(url); } catch (e) { return resolve("error: " + e.message); }
		const done = (v) => { clearTimeout(timer); resolve(v); };
		const timer = setTimeout(() => done("timeout"), 3000);
		ws.onopen = () => {
			if (!first) { ws.close(); return done("open"); }
			ws.send(first);
		};
		ws.onmessage = (e) => { ws.close(); done("open, got: " + String(e.data).slice(0, 40)); };
		ws.onclose = (e) => done(e.code === 1006 && !first ? "error: refused" : "closed " + e.code);
		ws.onerror = () => {};
	});
	return {
		serverHealthz: await read(${JSON.stringify(t.server)} + "/healthz"),
		serverHealthzNoCors: await read(${JSON.stringify(t.server)} + "/healthz", { mode: "no-cors" }),
		serverViewPage: await read(${JSON.stringify(t.server)} + "/c/" + ${JSON.stringify(t.screenB)}),
		serverCreateRunNoKey: await read(${JSON.stringify(t.server)} + "/runs", { method: "POST", mode: "no-cors", body: '{"targets":[{"driver":"webkit"}]}' }),
		serverWsNoToken: await socket(${JSON.stringify(t.serverWs)} + "/ws", JSON.stringify({ type: "auth", token: "guess" })),
		serverPwNoToken: await socket(${JSON.stringify(t.serverWs)} + "/pw/" + ${JSON.stringify(t.screenB)}),
		otherService: await read(${JSON.stringify(t.service)}),
		otherServiceNoCors: await read(${JSON.stringify(t.service)}, { mode: "no-cors" }),
	};
})()`;
