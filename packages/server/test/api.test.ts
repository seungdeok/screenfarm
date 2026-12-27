import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { setup as baseSetup, KEY, MIN, PUBLIC, type Reply } from "./harness.js";

/** Stands in for a web screen's DevTools socket: echoes every byte. */
const dir = await mkdtemp(join(tmpdir(), "sf-cdp-"));
const socketPath = join(dir, "cdp.sock");
const upstream = createServer((socket) => socket.pipe(socket));
upstream.listen(socketPath);
await once(upstream, "listening");
afterAll(async () => {
	await new Promise((r) => upstream.close(r));
	await rm(dir, { recursive: true, force: true });
});

async function setup(maxWebScreens = 4, stopCapMs?: number) {
	const env = await baseSetup(maxWebScreens, stopCapMs);
	env.driver.cdpUrl = socketPath;
	return { ...env, cdp: env.open, cdpStatus: env.upgradeStatus };
}

/** Resolves once `ws` has echoed a CDP call back. */
async function roundTrip(ws: WebSocket) {
	if (ws.readyState !== WebSocket.OPEN) await once(ws, "open");
	const msg = JSON.stringify({ id: 1, method: "Browser.getVersion" });
	ws.send(msg);
	const [data] = await once(ws, "message");
	expect(String(data)).toBe(msg);
}

describe("REST API", () => {
	it("GET /healthz", async () => {
		const { api } = await setup();
		expect(await api("GET", "/healthz")).toEqual({
			status: 200,
			body: { ok: true, recording_bytes: 0 },
		});
	});

	it("POST /runs answers 202 at once with the token, a control link and connect_url per screen", async () => {
		const { submit, api } = await setup();
		const { status, body } = await submit({
			targets: [{ driver: "web", start_url: "https://example.com/" }],
			agent: { type: "external" },
		});
		expect(status).toBe(202);
		const [screen] = body.screens;
		expect(body).toMatchObject({
			state: "booting",
			queue_position: null,
			token: expect.stringMatching(/^sf1\./),
		});
		const tokenOf = (url: string) =>
			decodeURIComponent(url.split(/[#?]token=/)[1]);
		expect(body).not.toHaveProperty("board_url");
		expect(body).not.toHaveProperty("view_url");
		expect(body.control_url).toMatch(`${PUBLIC}/c/${screen.id}#token=`);
		expect(body.connect_url).toBe(
			`wss://farm.example/cdp/${screen.id}?token=${encodeURIComponent(body.token)}`,
		);
		expect(screen).toMatchObject({
			control_url: body.control_url,
			connect_url: body.connect_url,
		});
		expect(screen).not.toHaveProperty("view_url");

		// The control link's token can read the run, and only the admin token
		// can end or resume it.
		const id = body.id;
		const token = tokenOf(body.control_url);
		expect((await api("GET", `/runs/${id}`, { token })).status).toBe(200);
		for (const [method, path] of [
			["DELETE", ""],
			["POST", "/resume"],
		]) {
			expect((await api(method, `/runs/${id}${path}`, { token })).body).toEqual(
				{ error: { code: "forbidden", message: expect.any(String) } },
			);
		}
		const del = await api("DELETE", `/runs/${id}`, { token: body.token });
		expect(del).toMatchObject({ status: 200, body: { state: "cancelled" } });
	});

	it("starts a target with a device as that device, and one without as a desktop", async () => {
		const { submit, driver, webkit } = await baseSetup(4, undefined, {
			maxWebkitScreens: 1,
		});
		const { body } = await submit({
			targets: [
				{ driver: "web", device: "Pixel 7" },
				{ driver: "webkit", device: "iPhone 15" },
				{ driver: "web" },
			],
		});
		expect(body.screens).toHaveLength(3);
		const [pixel, iphone, desktop] = body.screens.map(
			(s: { id: string }) =>
				driver.screens.get(s.id)?.device ?? webkit.screens.get(s.id)?.device,
		);
		expect(pixel).toEqual({
			viewport: { width: 412, height: 839 },
			screen: { width: 412, height: 915 },
			deviceScaleFactor: 2.625,
			userAgent: expect.stringContaining("Pixel 7"),
			isMobile: true,
			hasTouch: true,
		});
		expect(iphone).toMatchObject({
			viewport: { width: 393, height: 659 },
			deviceScaleFactor: 3,
		});
		expect(desktop).toBeUndefined();
	});

	it("reports queue_position, and a queued run boots by itself when a slot frees", async () => {
		const { submit, api, running, becomes } = await setup(1);
		const a = await running();
		const b = (await submit()).body;
		const c = (await submit()).body;
		expect(b).toMatchObject({ state: "queued", queue_position: 1 });
		expect(c).toMatchObject({ state: "queued", queue_position: 2 });

		await api("POST", `/runs/${a.id}/complete`, { token: a.token });
		await becomes(b.id, b.token, "running");
		const view = await api("GET", `/runs/${c.id}`, { token: c.token });
		expect(view.body).toMatchObject({ state: "queued", queue_position: 1 });
	});

	it("refuses a missing or wrong key with 401, bad bodies with 400 or 413, and impossible runs with 422", async () => {
		const { api, submit, running } = await setup();
		const run = await running();
		const targets = [{ driver: "web" }];
		const post = (token: string | undefined, body: unknown) =>
			api("POST", "/runs", { token, body });

		expect((await post(undefined, { targets })).status).toBe(401);
		expect((await post("wrong", { targets })).body.error.code).toBe(
			"unauthorized",
		);
		expect((await post(run.token, { targets })).status).toBe(401);

		for (const bad of [
			"{not json",
			{},
			{ targets: [] },
			{ targets: Array(17).fill({ driver: "web" }) },
			{ targets: [{}] },
			{ targets: [{ driver: "web", start_url: "--remote-debugging-port=1" }] },
			{ targets: [{ driver: "web", device: "Nokia 3310" }] },
			{ targets: [{ driver: "web", device: "toString" }] },
			{ targets: [{ driver: "web", device: 1 }] },
			{ targets, agent: { type: "internal" } },
			{ targets, pause_policy: "screen" },
		]) {
			const res = await submit(bad);
			expect(res, JSON.stringify(bad)).toEqual({
				status: 400,
				body: { error: { code: "bad_request", message: expect.any(String) } },
			});
		}
		const huge = await submit({ targets, pad: "x".repeat(64 * 1024) });
		expect(huge).toMatchObject({
			status: 413,
			body: { error: { code: "payload_too_large" } },
		});
		expect(await submit({ targets: [{ driver: "android" }] })).toMatchObject({
			status: 422,
			body: { error: { code: "unsatisfiable" } },
		});
		expect(
			await submit({ targets: [{ driver: "web", pool: "gpu" }] }),
		).toMatchObject({ status: 422 });
		// Each screen fits on its own, but 5 don't fit in 4 web slots at once.
		expect(
			await submit({ targets: Array(5).fill({ driver: "web" }) }),
		).toMatchObject({
			status: 422,
			body: { error: { code: "unsatisfiable" } },
		});
		expect(
			(await submit({ targets: Array(4).fill({ driver: "web" }) })).status,
		).toBe(202);
	});

	it.each(["constructor", "toString", "__proto__", "hasOwnProperty"])(
		"refuses driver %j with 422, named pool or not, and keeps serving",
		async (driver) => {
			const { submit, api, running, app } = await setup();
			for (const target of [{ driver }, { driver, pool: "web" }]) {
				expect(await submit({ targets: [target] })).toMatchObject({
					status: 422,
					body: { error: { code: "unsatisfiable" } },
				});
			}
			app.runtime.tick();
			expect((await api("GET", "/healthz")).status).toBe(200);
			expect((await running()).state).toBe("booting");
		},
	);

	it("checks run tokens: 401 without or with a bad one, 403 for another run, 404 for unknown routes", async () => {
		const { api, running } = await setup();
		const a = await running();
		const b = await running();
		expect((await api("GET", `/runs/${a.id}`)).status).toBe(401);
		expect(
			(await api("GET", `/runs/${a.id}`, { token: "sf1.x.y" })).status,
		).toBe(401);
		expect((await api("GET", `/runs/${a.id}`, { token: b.token })).status).toBe(
			403,
		);
		expect(await api("GET", "/nope")).toMatchObject({
			status: 404,
			body: { error: { code: "not_found" } },
		});
	});

	it("answers a malformed request target with 400, or 404 for an upgrade", async () => {
		const { app } = await setup();
		const error = vi.spyOn(console, "error");
		const raw = (request: string) =>
			new Promise<string>((resolve, reject) => {
				const { port } = new URL(app.url);
				const socket = connect(Number(port), "127.0.0.1", () =>
					socket.end(request),
				);
				let reply = "";
				socket.on("data", (d) => {
					reply += d;
				});
				socket.on("close", () => resolve(reply));
				socket.on("error", reject);
			});
		expect(await raw("GET http://[ HTTP/1.1\r\nHost: x\r\n\r\n")).toMatch(
			/^HTTP\/1\.1 400 /,
		);
		const upgrade =
			"GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
			"Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n";
		expect(await raw(upgrade)).toMatch(/^HTTP\/1\.1 404 /);
		expect(error).not.toHaveBeenCalled();
		error.mockRestore();
	});

	it("closes a refused upgrade even when the client keeps its side open", async () => {
		const { app } = await setup();
		const { port } = new URL(app.url);
		const socket = connect({
			port: Number(port),
			host: "127.0.0.1",
			allowHalfOpen: true,
		});
		socket.write(
			`GET /ws/nope HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
		);
		socket.on("error", () => {});
		await once(socket, "data");
		socket.resume();
		// Writing to a socket the server has closed gets a reset; to a half-open one it doesn't.
		const poke = setInterval(() => socket.write("x"), 100);
		await vi.waitFor(() => expect(socket.destroyed).toBe(true), {
			timeout: 2000,
		});
		clearInterval(poke);
	});

	it("needs-human, resume and complete move the run, and refuse the wrong state", async () => {
		const { api, running } = await setup();
		const run = await running();
		const post = (action: string, body?: unknown) =>
			api("POST", `/runs/${run.id}/${action}`, { token: run.token, body });

		for (const bad of [{}, null, 5, "captcha", [], { reason: 1 }]) {
			const res = await post("needs-human", JSON.stringify(bad));
			expect(res.status, JSON.stringify(bad)).toBe(400);
		}
		expect(await post("needs-human", { reason: "captcha" })).toMatchObject({
			status: 200,
			body: { state: "needs_human", reason: "captcha", version: 3 },
		});
		expect(await post("resume")).toMatchObject({
			status: 200,
			body: { state: "running", reason: null },
		});
		expect((await post("complete")).body.state).toBe("completed");
		expect(await post("complete")).toMatchObject({
			status: 409,
			body: { error: { code: "invalid_state" } },
		});
		expect((await post("resume")).status).toBe(409);
	});

	it("POST /runs/:id/links issues a fresh control link per call", async () => {
		const { api, running } = await setup();
		const run = await running();
		const [screen] = run.screens;
		const link = (body: unknown, token = run.token) =>
			api("POST", `/runs/${run.id}/links`, { token, body });
		const tokenOf = (url: string) => url.split("#token=")[1];
		const prefix = `${PUBLIC}/c/${screen.id}#token=`;

		for (const body of [
			{ screen_id: screen.id },
			{ scope: "screen:control", screen_id: screen.id },
		]) {
			const res = await link(body);
			expect(res.status).toBe(201);
			expect(res.body).toEqual({
				screen_id: screen.id,
				url: expect.any(String),
			});
			expect(res.body.url.startsWith(prefix)).toBe(true);
			// The new token reads the run, and isn't any token handed out before.
			const token = tokenOf(res.body.url);
			expect((await api("GET", `/runs/${run.id}`, { token })).status).toBe(200);
			expect(token).not.toBe(tokenOf((await link(body)).body.url));
			expect(token).not.toBe(tokenOf(screen.control_url));
		}
	});

	it("names links: label on POST /runs, name on POST /runs/:id/links", async () => {
		const { api, app, submit } = await setup();
		const { farm } = app.runtime;
		const nameOf = (url: string) => farm.claims(url.split("#token=")[1])?.name;
		const { body: run } = await submit({
			targets: [{ driver: "web" }],
			label: "@alice · sign-up",
		});
		expect(nameOf(run.control_url)).toBe("@alice · sign-up");
		const { body } = await api("POST", `/runs/${run.id}/links`, {
			token: run.token,
			body: { screen_id: run.screens[0].id, name: "밥 <b>" },
		});
		expect(nameOf(body.url)).toBe("밥 <b>");
		const unnamed = await submit();
		expect(nameOf(unnamed.body.control_url)).toBeUndefined();

		for (const label of [5, "x".repeat(65)]) {
			expect(
				(await submit({ targets: [{ driver: "web" }], label })).status,
			).toBe(400);
		}
	});

	it("POST /runs/:id/links issues links that expire no later than the admin token", async () => {
		const { api, running, app } = await setup();
		const run = await running();
		const { farm } = app.runtime;
		const adminExp = farm.claims(run.token)?.exp ?? 0;
		// An admin token with an hour left, as one issued 23 hours ago would have.
		const late = farm.issueToken("run:admin", run.id, undefined, {
			notAfter: adminExp - 23 * 60 * MIN,
		});
		const { body } = await api("POST", `/runs/${run.id}/links`, {
			token: late,
			body: { screen_id: run.screens[0].id },
		});
		const exp = farm.claims(body.url.split("#token=")[1])?.exp;
		expect(exp).toBe(adminExp - 23 * 60 * MIN);
	});

	it("POST /runs/:id/links refuses bad bodies, non-admin tokens, other runs' screens and ended runs", async () => {
		const { api, running } = await setup();
		const run = await running();
		const other = await running();
		const [screen] = run.screens;
		const link = (body: unknown, token = run.token, id = run.id) =>
			api("POST", `/runs/${id}/links`, { token, body });
		const code = async (
			res: Promise<{ status: number; body: { error?: { code: string } } }>,
		) => {
			const { status, body } = await res;
			return `${status} ${body.error?.code}`;
		};

		for (const bad of [
			{},
			{ scope: "screen:control" },
			{ screen_id: 5 },
			// Removed scopes must not quietly get a control link (ADR 0029).
			{ scope: "screen:view", screen_id: screen.id },
			{ scope: "run:view" },
			{ scope: "run:admin", screen_id: screen.id },
			{ screen_id: screen.id, name: 5 },
			{ screen_id: screen.id, name: "x".repeat(65) },
		]) {
			expect(await code(link(bad)), JSON.stringify(bad)).toBe(
				"400 bad_request",
			);
		}
		const ok = { screen_id: screen.id };
		expect(await code(link(ok, screen.control_url.split("#token=")[1]))).toBe(
			"403 forbidden",
		);
		expect(await code(link(ok, other.token))).toBe("403 forbidden");
		expect(await code(link({ screen_id: other.screens[0].id }))).toBe(
			"403 forbidden",
		);

		await api("POST", `/runs/${run.id}/complete`, { token: run.token });
		expect(await code(link(ok))).toBe("409 invalid_state");
	});

	it("POST /runs/:id/end lets a person with the control link end the run", async () => {
		const { api, running, app } = await setup();
		const run = await running();
		const other = await running();
		const [screen] = run.screens;
		const tokenOf = (url: string) =>
			decodeURIComponent(url.split("#token=")[1]);
		const end = (id: string, token: string) =>
			api("POST", `/runs/${id}/end`, { token });
		const farm = app.runtime.farm;
		const control = tokenOf(screen.control_url);

		// A control link of one run can't end another.
		expect((await end(other.id, control)).status).toBe(403);
		// Nor can a link that doesn't have its screen open (ADR 0029): one turned
		// away, or one whose page isn't open.
		expect((await end(run.id, control)).status).toBe(403);
		const { jti } = farm.authorize(control, {
			action: "run:read",
			runId: run.id,
		});
		farm.openScreen(screen.id, { jti });
		const turnedAway = farm.issueToken("screen:control", run.id, screen.id);
		expect((await end(run.id, turnedAway)).status).toBe(403);

		const res = await end(run.id, tokenOf(screen.control_url));
		expect(res.status).toBe(200);
		expect(res.body.state).toBe("ended_by_human");
		expect(res.body.screens[0].state).toBe("released");
		expect((await end(run.id, tokenOf(screen.control_url))).status).toBe(409);
		expect((await end(other.id, other.token)).body.state).toBe(
			"ended_by_human",
		);
	});

	it("GET /runs/:id/wait returns on a change or after timeout_ms", async () => {
		const { api, app, running } = await setup();
		const run = await running();
		const { version } = (
			await api("GET", `/runs/${run.id}`, { token: run.token })
		).body;
		const wait = (query: string) =>
			api("GET", `/runs/${run.id}/wait?${query}`, { token: run.token });

		/** Resolves once `n` long-polls are parked on the run. */
		const parked = async (n: number) => {
			while (app.runtime.watchCount(run.id) !== n) {
				await new Promise(setImmediate);
			}
		};

		// timeout_ms is capped at 30s, and an idle wait answers with the same version.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const idle = wait(`version=${version}&timeout_ms=60000`);
			await parked(1);
			vi.advanceTimersByTime(30_000 - 1);
			await new Promise(setImmediate);
			expect(app.runtime.watchCount(run.id)).toBe(1);
			vi.advanceTimersByTime(1);
			await parked(0);
			expect((await idle).body.version).toBe(version);
		} finally {
			vi.useRealTimers();
		}

		const changed = wait(`version=${version}`);
		await parked(1);
		await api("POST", `/runs/${run.id}/needs-human`, {
			token: run.token,
			body: { reason: "login" },
		});
		expect((await changed).body).toMatchObject({
			state: "needs_human",
			version: version + 1,
		});

		expect((await wait(`version=${version}`)).body.version).toBe(version + 1);
		expect((await wait("version=x")).status).toBe(400);
		expect((await wait(`version=${version}&timeout_ms=-1`)).status).toBe(400);
	});

	it("fails the run when its driver process exits", async () => {
		const { driver, running, becomes } = await setup();
		const run = await running();
		driver.exits.get(run.screens[0].id)?.(1);
		await becomes(run.id, run.token, "failed");
	});

	it("fails the run when its driver can't start the screen", async () => {
		const { driver, submit, becomes } = await setup();
		driver.failStart = true;
		const run = (await submit()).body;
		await becomes(run.id, run.token, "failed");
	});

	it("cancels a run after 10 idle minutes", async () => {
		const { api, app, submit, running, advance } = await setup(1);
		const busy = await running();
		const queued = (await submit()).body;
		advance(10 * MIN - 1);
		app.runtime.tick();
		expect(app.runtime.farm.getRun(busy.id)?.state).toBe("running");
		advance(1);
		app.runtime.tick();
		for (const run of [busy, queued]) {
			const view = await api("GET", `/runs/${run.id}`, { token: run.token });
			expect(view.body.state).toBe("cancelled");
		}
	});

	it("keeps a terminal run for RUN_RETENTION_MINUTES", async () => {
		const { api, app, running, advance } = await baseSetup(4, undefined, {
			runRetentionMs: 5 * MIN,
		});
		const run = await running();
		await api("POST", `/runs/${run.id}/complete`, { token: run.token });
		advance(5 * MIN - 1);
		app.runtime.tick();
		expect(
			(await api("GET", `/runs/${run.id}`, { token: run.token })).status,
		).toBe(200);
		advance(1);
		app.runtime.tick();
		expect(
			(await api("GET", `/runs/${run.id}`, { token: run.token })).status,
		).toBe(404);
	});

	it("keeps a terminal run readable for an hour, then answers 404", async () => {
		const { api, app, running, advance } = await setup();
		const run = await running();
		await api("POST", `/runs/${run.id}/complete`, { token: run.token });
		advance(60 * MIN - 1);
		app.runtime.tick();
		const view = await api("GET", `/runs/${run.id}`, { token: run.token });
		expect(view).toMatchObject({ status: 200, body: { state: "completed" } });
		const wait = await api("GET", `/runs/${run.id}/wait?version=0`, {
			token: run.token,
		});
		expect(wait.body.state).toBe("completed");

		advance(1);
		app.runtime.tick();
		expect(
			await api("GET", `/runs/${run.id}`, { token: run.token }),
		).toMatchObject({
			status: 404,
			body: { error: { code: "run_not_found" } },
		});
	});

	it("serves the viewer pages, even while the run is queued", async () => {
		const { app, submit, running } = await setup(1);
		await running();
		const queued = (await submit()).body;
		// The board and view pages are gone: a control link is the only page (ADR 0029).
		for (const path of [`/b/${queued.id}`, `/v/${queued.screens[0].id}`]) {
			expect((await fetch(app.url + path)).status, path).toBe(404);
		}
		for (const path of [`/c/${queued.screens[0].id}`]) {
			const res = await fetch(app.url + path);
			expect(res.status, path).toBe(200);
			expect(res.headers.get("content-type")).toMatch(/^text\/html/);
			expect(await res.text()).toContain('src="../assets/main.js"');
			const csp = res.headers.get("content-security-policy") ?? "";
			expect(csp).toContain("default-src 'self'");
			expect(csp).toContain("connect-src 'self' wss://farm.example");
			expect(csp).toMatch(/img-src 'self'(;|$)/);
			expect(csp).not.toMatch(/blob:|data:|unsafe-inline/);
			expect(res.headers.get("x-frame-options")).toBe("DENY");
			expect(res.headers.get("referrer-policy")).toBe("no-referrer");
			expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		}
	});

	it("serves the viewer's built assets, and nothing else under /assets", async () => {
		const { app } = await setup();
		for (const [path, type] of [
			["/assets/main.js", "text/javascript"],
			["/assets/view-state.js", "text/javascript"],
			["/assets/viewer.css", "text/css"],
		]) {
			const res = await fetch(app.url + path);
			expect(res.status, path).toBe(200);
			expect(res.headers.get("content-type")).toMatch(type);
			expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		}
		for (const path of [
			"/assets/nope.js",
			"/assets/main.d.ts",
			"/assets/index.html",
			"/assets/..%2Fpackage.json",
			"/assets/%2e%2e%2f%2e%2e%2fpackage.json",
			"/assets/main.js/x",
			"/assets/",
		]) {
			const res = await fetch(app.url + path);
			expect(res.status, path).toBe(404);
		}
	});
});

describe("links when PUBLIC_URL is unset (ADR 0026)", () => {
	/** Sends `POST path` to the server with `host` as the Host header. */
	const post = (
		url: string,
		path: string,
		host: string,
		token = KEY,
		body: unknown = { targets: [{ driver: "web" }] },
		headers: Record<string, string> = {},
	) =>
		new Promise<Reply>((resolve, reject) => {
			const req = request(`${url}${path}`, {
				method: "POST",
				headers: { ...headers, host, authorization: `Bearer ${token}` },
			});
			req.on("response", async (res) => {
				let text = "";
				for await (const chunk of res) text += chunk;
				resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) });
			});
			req.on("error", reject);
			req.end(JSON.stringify(body));
		});

	it.each([
		["10.0.0.5:8080", "http://10.0.0.5:8080"],
		["Farm.Local", "http://farm.local"],
		["[::1]:8080", "http://[::1]:8080"],
		["[2001:DB8::1]", "http://[2001:db8::1]"],
	])("follows Host %s", async (host, base) => {
		const { app } = await baseSetup(4, undefined, { publicUrl: undefined });
		const { status, body } = await post(app.url, "/runs", host);
		expect(status).toBe(202);
		const [screen] = body.screens;
		expect(screen.control_url).toMatch(`${base}/c/${screen.id}#token=`);
		expect(screen.connect_url).toMatch(
			`${base.replace("http", "ws")}/cdp/${screen.id}?token=`,
		);

		const link = await post(
			app.url,
			`/runs/${body.id}/links`,
			host,
			body.token,
			{ screen_id: screen.id },
		);
		expect(link.status).toBe(201);
		expect(link.body.url).toMatch(`${base}/c/${screen.id}#token=`);
	});

	it("uses PUBLIC_URL when it is set, whatever the Host", async () => {
		const { app } = await baseSetup();
		const { body } = await post(app.url, "/runs", "10.0.0.5:8080");
		expect(body.control_url).toMatch(`${PUBLIC}/c/`);
	});

	it.each([
		"evil.example/x",
		"user@evil.example",
		"evil.example:8080:1",
		"evil.example:99999",
		"[::1",
		"a b",
		".",
		"..",
		"-",
		"a..b",
		"-a.example",
		"0x7f.1",
		"127.1",
	])("refuses Host %o with 400, and starts no run", async (host) => {
		const { app, driver } = await baseSetup(4, undefined, {
			publicUrl: undefined,
		});
		expect(await post(app.url, "/runs", host)).toMatchObject({
			status: 400,
			body: { error: { code: "bad_request" } },
		});
		expect(driver.started).toEqual([]);
	});

	it.each([
		{ "x-forwarded-proto": "https" },
		{ "x-forwarded-host": "farm.example.com" },
		{ forwarded: "proto=https;host=farm.example.com" },
	] as Record<string, string>[])(
		"refuses a request through a proxy (%o) with 400, and starts no run",
		async (headers) => {
			const { app, driver } = await baseSetup(4, undefined, {
				publicUrl: undefined,
			});
			const reply = await post(
				app.url,
				"/runs",
				"farm.example.com",
				KEY,
				undefined,
				headers,
			);
			expect(reply).toMatchObject({
				status: 400,
				body: { error: { code: "bad_request" } },
			});
			expect(reply.body.error.message).toContain("PUBLIC_URL");
			expect(driver.started).toEqual([]);
		},
	);

	it("ignores proxy headers when PUBLIC_URL is set", async () => {
		const { app } = await baseSetup();
		const { status, body } = await post(
			app.url,
			"/runs",
			"10.0.0.5",
			KEY,
			undefined,
			{
				"x-forwarded-host": "evil.example",
			},
		);
		expect(status).toBe(202);
		expect(body.control_url).toMatch(`${PUBLIC}/c/`);
	});
});

describe("WS /cdp/:screenId", () => {
	it("bridges CDP messages to the screen's DevTools socket", async () => {
		const { cdp, running } = await setup();
		const run = await running();
		const ws = cdp(run.connect_url);
		await roundTrip(ws);
		ws.close();
	});

	it.each(["complete", "cancel"])("closes the pipe on %s", async (action) => {
		const { api, cdp, running } = await setup();
		const run = await running();
		const ws = cdp(run.connect_url);
		await roundTrip(ws);
		const closed = once(ws, "close");
		const res =
			action === "cancel"
				? await api("DELETE", `/runs/${run.id}`, { token: run.token })
				: await api("POST", `/runs/${run.id}/complete`, { token: run.token });
		expect(res.status).toBe(200);
		await closed;
	});

	it("needs a run:admin token, a run that hasn't ended and a live screen", async () => {
		const { api, submit, running, cdpStatus } = await setup(1);
		const run = await running();
		const [screen] = run.screens;
		const controlToken = encodeURIComponent(
			screen.control_url.split("#token=")[1],
		);
		const url = (token: string) =>
			`${PUBLIC.replace("http", "ws")}/cdp/${screen.id}?token=${token}`;

		expect(await cdpStatus(url(""))).toBe(401);
		expect(await cdpStatus(url(controlToken))).toBe(403);
		const queued = (await submit()).body;
		expect(await cdpStatus(queued.connect_url)).toBe(409);

		await api("POST", `/runs/${run.id}/complete`, { token: run.token });
		expect(await cdpStatus(run.connect_url)).toBe(409);
	});

	it("survives a malformed frame from an agent", async () => {
		const { app, running } = await setup();
		const run = await running();
		const { pathname, search } = new URL(run.connect_url);
		const { port } = new URL(app.wsUrl);
		const raw = connect(Number(port), "127.0.0.1");
		raw.write(
			`GET ${pathname}${search} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
		);
		const [head] = await once(raw, "data");
		expect(String(head)).toMatch(/^HTTP\/1\.1 101/);
		// A client must mask its frames; this one doesn't.
		raw.write(Buffer.from([0x81, 0x02, 0x68, 0x69]));
		await once(raw, "close");
		expect((await fetch(`${app.url}/healthz`)).status).toBe(200);
	});

	it("an open pipe counts as activity, so the run isn't reaped", async () => {
		const { app, cdp, running, advance } = await setup();
		const run = await running();
		const ws = cdp(run.connect_url);
		await roundTrip(ws);
		advance(10 * MIN);
		app.runtime.tick();
		expect(app.runtime.farm.getRun(run.id)?.state).toBe("running");

		const closed = once(ws, "close");
		ws.close();
		await closed;
		await vi.waitFor(() => {
			advance(10 * MIN);
			app.runtime.tick();
			expect(app.runtime.farm.getRun(run.id)?.state).toBe("cancelled");
		});
	});
});

describe("shutdown()", () => {
	it("stops every driver screen, closes pipes and stops listening", async () => {
		const { app, driver, cdp, running } = await setup();
		const a = await running();
		const b = await running();
		const ws = cdp(a.connect_url);
		await roundTrip(ws);
		const closed = once(ws, "close");

		await app.shutdown();
		await closed;
		expect(driver.stopped.sort()).toEqual(
			[a.screens[0].id, b.screens[0].id].sort(),
		);
		await expect(fetch(`${app.url}/healthz`)).rejects.toThrow();
	});

	it("doesn't start queued runs once it has begun", async () => {
		const { app, driver, submit } = await setup(1);
		driver.holdStart = true;
		await submit();
		await submit();
		expect(driver.started).toHaveLength(1);
		await app.shutdown();
		for (let i = 0; i < 5; i++) await new Promise(setImmediate);
		expect(driver.started).toHaveLength(1);
	});

	it("waits for a screen that a run's end is still stopping", async () => {
		const { app, api, driver, running } = await setup();
		const run = await running();
		driver.holdStop = true;
		await api("DELETE", `/runs/${run.id}`, { token: run.token });
		expect(driver.stopped).toEqual([run.screens[0].id]);
		let done = false;
		const shutdown = app.shutdown().then(() => {
			done = true;
		});
		for (let i = 0; i < 5; i++) await new Promise(setImmediate);
		expect(done).toBe(false);
		driver.finishStop(run.screens[0].id);
		await shutdown;
	});

	it("waits at most the cap for a screen that won't stop", async () => {
		const { app, driver, running } = await setup(4, 20);
		await running();
		driver.hangStop = true;
		await app.shutdown();
		expect(driver.stopped).toHaveLength(1);
	});
});
