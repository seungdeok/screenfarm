import { once } from "node:events";
import { connect } from "node:net";
import type { Screen, ScreenDriver } from "@screenfarm/core";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { startServer } from "../src/http.js";

const MIN = 60_000;
const KEY = "test-api-key-0123456789abcdef0123456789";
const PUBLIC = "https://farm.example";

/** Stands in for Chromium's DevTools socket: echoes every message. */
const upstream = new WebSocketServer({ host: "127.0.0.1", port: 0 });
upstream.on("connection", (ws) =>
	ws.on("message", (data, isBinary) => ws.send(data, { binary: isBinary })),
);
await once(upstream, "listening");
const { port: upstreamPort } = upstream.address() as { port: number };
afterAll(() => new Promise((r) => upstream.close(r)));

class FakeDriver implements ScreenDriver {
	readonly started: string[] = [];
	readonly exits = new Map<string, (code: number | null) => void>();
	readonly stopped: string[] = [];
	/** start() rejects. */
	failStart = false;
	/** start() waits until stop() is called, then rejects, like WebDriver. */
	holdStart = false;
	/** stop() never resolves. */
	hangStop = false;
	private readonly starting = new Map<string, () => void>();
	async start(screen: Screen, onExit: (code: number | null) => void) {
		this.started.push(screen.id);
		this.exits.set(screen.id, onExit);
		if (this.failStart) throw new Error("no chromium");
		if (this.holdStart) {
			await new Promise<void>((_, reject) =>
				this.starting.set(screen.id, () =>
					reject(new Error("stopped while starting")),
				),
			);
		}
	}
	async stop(screenId: string) {
		this.stopped.push(screenId);
		this.starting.get(screenId)?.();
		if (this.hangStop) await new Promise(() => {});
	}
	connectUrl() {
		return `ws://127.0.0.1:${upstreamPort}/devtools/browser/x`;
	}
	stream() {
		return () => {};
	}
	async input() {}
}

interface Reply {
	status: number;
	// biome-ignore lint/suspicious/noExplicitAny: test reads arbitrary JSON.
	body: any;
}

const apps: { shutdown(): Promise<void> }[] = [];
afterEach(async () => {
	await Promise.all(apps.splice(0).map((a) => a.shutdown()));
});

async function setup(maxWebScreens = 4, stopCapMs?: number) {
	let t = 1_000_000;
	const driver = new FakeDriver();
	const app = await startServer({
		stopCapMs,
		config: {
			port: 0,
			publicUrl: PUBLIC,
			apiKey: KEY,
			tokenSecret: "s".repeat(32),
			maxWebScreens,
		},
		drivers: { web: driver },
		now: () => t,
		host: "127.0.0.1",
	});
	apps.push(app);

	const api = async (
		method: string,
		path: string,
		opts: { token?: string; body?: unknown } = {},
	): Promise<Reply> => {
		const res = await fetch(app.url + path, {
			method,
			headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {},
			body:
				opts.body === undefined || typeof opts.body === "string"
					? (opts.body as string | undefined)
					: JSON.stringify(opts.body),
		});
		return { status: res.status, body: await res.json() };
	};
	const submit = (body: unknown = { targets: [{ driver: "web" }] }) =>
		api("POST", "/runs", { token: KEY, body });
	const state = async (id: string, token: string) =>
		(await api("GET", `/runs/${id}`, { token })).body.state;
	const becomes = (id: string, token: string, want: string) =>
		vi.waitFor(async () => expect(await state(id, token)).toBe(want));
	/** Submits a one-screen run and waits until it is `running`. */
	const running = async () => {
		const { body } = await submit();
		await becomes(body.id, body.token, "running");
		return body;
	};
	/** Opens `connect_url` against the real listener instead of PUBLIC_URL. */
	const cdp = (connectUrl: string) =>
		new WebSocket(connectUrl.replace(PUBLIC.replace("http", "ws"), app.wsUrl));
	/** The HTTP status a refused /cdp upgrade got. */
	const cdpStatus = (connectUrl: string) =>
		new Promise<number>((resolve, reject) => {
			const ws = cdp(connectUrl);
			ws.on("unexpected-response", (req, res) => {
				resolve(res.statusCode ?? 0);
				req.destroy();
			});
			ws.on("open", () => {
				ws.close();
				reject(new Error("upgrade was accepted"));
			});
		});
	return {
		app,
		driver,
		api,
		submit,
		state,
		becomes,
		running,
		cdp,
		cdpStatus,
		advance: (ms: number) => {
			t += ms;
		},
	};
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
			body: { ok: true },
		});
	});

	it("POST /runs answers 202 at once with the token and all four URLs", async () => {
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
		expect(body.board_url).toMatch(`${PUBLIC}/b/${body.id}#token=`);
		expect(body.view_url).toMatch(`${PUBLIC}/v/${screen.id}#token=`);
		expect(body.control_url).toMatch(`${PUBLIC}/c/${screen.id}#token=`);
		expect(body.connect_url).toBe(
			`wss://farm.example/cdp/${screen.id}?token=${encodeURIComponent(body.token)}`,
		);
		expect(screen).toMatchObject({
			view_url: body.view_url,
			control_url: body.control_url,
			connect_url: body.connect_url,
		});

		// Every link's token can read the run, and only the admin token can end it.
		const id = body.id;
		for (const url of [body.board_url, body.view_url, body.control_url]) {
			const token = tokenOf(url);
			expect((await api("GET", `/runs/${id}`, { token })).status).toBe(200);
			expect((await api("DELETE", `/runs/${id}`, { token })).body).toEqual({
				error: { code: "forbidden", message: expect.any(String) },
			});
		}
		const del = await api("DELETE", `/runs/${id}`, { token: body.token });
		expect(del).toMatchObject({ status: 200, body: { state: "cancelled" } });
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
			{ targets: [{}] },
			{ targets: [{ driver: "web", start_url: "--remote-debugging-port=1" }] },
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
	});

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
			body: { state: "needs_human", reason: "captcha", version: 4 },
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
		for (const path of [
			`/b/${queued.id}`,
			`/v/${queued.screens[0].id}`,
			`/c/${queued.screens[0].id}`,
		]) {
			const res = await fetch(app.url + path);
			expect(res.status, path).toBe(200);
			expect(res.headers.get("content-type")).toMatch(/^text\/html/);
		}
	});
});

describe("WS /cdp/:screenId", () => {
	it("pipes raw CDP to the screen's DevTools socket", async () => {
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
		const viewToken = encodeURIComponent(screen.view_url.split("#token=")[1]);
		const url = (token: string) =>
			`${PUBLIC.replace("http", "ws")}/cdp/${screen.id}?token=${token}`;

		expect(await cdpStatus(url(""))).toBe(401);
		expect(await cdpStatus(url(viewToken))).toBe(403);
		const queued = (await submit()).body;
		expect(await cdpStatus(queued.connect_url)).toBe(409);

		await api("POST", `/runs/${run.id}/complete`, { token: run.token });
		expect(await cdpStatus(run.connect_url)).toBe(409);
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

	it("waits at most the cap for a screen that won't stop", async () => {
		const { app, driver, running } = await setup(4, 20);
		await running();
		driver.hangStop = true;
		await app.shutdown();
		expect(driver.stopped).toHaveLength(1);
	});
});
