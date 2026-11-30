import { once } from "node:events";
import type { Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { ServerOptions } from "../src/http.js";
import { MIN, setup } from "./harness.js";

// biome-ignore lint/suspicious/noExplicitAny: test reads arbitrary JSON.
type Msg = any;

const tokenOf = (url: string) => url.split("#token=")[1];

/** Polls with setImmediate, so it works under fake timers too. */
async function until<T>(found: () => T | undefined, what: () => string) {
	const end = performance.now() + 5000;
	for (;;) {
		const value = found();
		if (value !== undefined) return value;
		if (performance.now() > end) throw new Error(`timed out: ${what()}`);
		await new Promise(setImmediate);
	}
}

/** The client's TCP socket, to stop or resume reading. */
const tcp = (ws: WebSocket) => (ws as unknown as { _socket: Socket })._socket;

const matches = (m: Msg, want: object) => {
	try {
		expect(m).toMatchObject(want);
		return true;
	} catch {
		return false;
	}
};

/** Opens a viewer socket, and authenticates it when given a token. */
async function connect(
	wsUrl: string,
	opts: { token?: string; query?: string; autoPong?: boolean } = {},
) {
	const ws = new WebSocket(`${wsUrl}/ws${opts.query ?? ""}`, {
		autoPong: opts.autoPong ?? true,
	});
	const inbox: Msg[] = [];
	ws.on("message", (data) => inbox.push(JSON.parse(String(data))));
	const closed = new Promise<number>((r) => ws.once("close", r));
	await once(ws, "open");
	const send = (m: unknown) =>
		ws.send(typeof m === "string" ? m : JSON.stringify(m));
	/** Waits for the first message that matches `want`, and takes it. */
	const next = (want: object): Promise<Msg> =>
		until(
			() => {
				const i = inbox.findIndex((m) => matches(m, want));
				return i < 0 ? undefined : inbox.splice(i, 1)[0];
			},
			() => `no ${JSON.stringify(want)} in ${JSON.stringify(inbox)}`,
		);
	/** Sends `m` and returns the error code it got. */
	const error = async (m: unknown) => {
		send(m);
		return (await next({ type: "error" })).code;
	};
	let hello: Msg;
	if (opts.token) {
		send({ type: "auth", token: opts.token });
		hello = await next({ type: "hello" });
	}
	return { ws, inbox, send, next, error, closed, hello };
}

/** A running one-screen run, and helpers for its viewers. */
async function scene(maxWebScreens = 4, options: Partial<ServerOptions> = {}) {
	const env = await setup(maxWebScreens, undefined, options);
	const run = await env.running();
	const [screen] = run.screens;
	const farm = env.app.runtime.farm;
	const tokens = {
		admin: run.token as string,
		board: tokenOf(run.board_url),
		view: tokenOf(screen.view_url),
		control: tokenOf(screen.control_url),
		/** Another control link for the same screen: a different `jti`. */
		other: farm.issueToken("screen:control", run.id, screen.id),
	};
	const viewer = (token?: string, opts: { autoPong?: boolean } = {}) =>
		connect(env.app.wsUrl, { token, ...opts });
	/** Acquires the lease and returns its id. */
	const acquire = async (v: Awaited<ReturnType<typeof viewer>>) => {
		v.send({ type: "lease.acquire", screenId: screen.id });
		return (await v.next({ type: "lease", screenId: screen.id })).leaseId;
	};
	const lease = () => farm.getScreen(screen.id)?.lease;
	/** When the lease's reconnect grace ends, if it is in one. */
	const grace = () =>
		(lease() as { graceUntil?: number } | undefined)?.graceUntil;
	const mouse = (x: number, y: number) => ({
		kind: "mouse",
		type: "mousePressed",
		x,
		y,
		button: "left",
		clickCount: 1,
		modifiers: 0,
	});
	const text = (t: string) => ({ kind: "text", text: t });
	const tick = (ms: number) => {
		env.advance(ms);
		env.app.runtime.tick();
	};
	return {
		...env,
		run,
		screen,
		farm,
		tokens,
		viewer,
		acquire,
		lease,
		grace,
		mouse,
		text,
		tick,
	};
}

describe("WS /ws auth", () => {
	it("closes with 4401 when no auth arrives within 5s, and ignores a query token", async () => {
		const { app, tokens } = await scene();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const v = await connect(app.wsUrl, { query: `?token=${tokens.admin}` });
			vi.advanceTimersByTime(4999);
			await new Promise(setImmediate);
			expect(v.ws.readyState).toBe(WebSocket.OPEN);
			vi.advanceTimersByTime(1);
			expect(await v.closed).toBe(4401);
			expect(v.inbox).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		{ type: "auth", token: "sf1.e30.x" },
		{ type: "auth" },
		{ type: "lease.acquire", screenId: "s" },
		"not json",
	])("closes with 4401 when the first message is %o", async (first) => {
		const { viewer } = await scene();
		const v = await viewer();
		v.send(first);
		expect(await v.closed).toBe(4401);
	});

	it("says hello, sends a run snapshot, then every change", async () => {
		const { api, run, screen, tokens, viewer } = await scene();
		const board = await viewer(tokens.board);
		expect(board.hello).toEqual({
			type: "hello",
			scope: "run:view",
			runId: run.id,
			screenIds: [screen.id],
		});
		await board.next({ type: "run", run: { id: run.id, state: "running" } });

		const view = await viewer(tokens.view);
		expect(view.hello).toMatchObject({
			scope: "screen:view",
			screenIds: [screen.id],
		});

		await api("POST", `/runs/${run.id}/needs-human`, {
			token: tokens.admin,
			body: { reason: "captcha" },
		});
		for (const v of [board, view]) {
			await v.next({
				type: "run",
				run: { state: "needs_human", reason: "captcha" },
			});
		}
	});

	it("doesn't count as activity, and sends the final run before closing with 4410", async () => {
		const { run, tokens, viewer, tick } = await scene();
		const v = await viewer(tokens.board);
		await v.next({ type: "run" });
		tick(10 * MIN);
		expect(await v.closed).toBe(4410);
		expect(v.inbox.at(-1)).toMatchObject({
			type: "run",
			run: { id: run.id, state: "cancelled" },
		});
	});
});

describe("WS /ws frames", () => {
	it("streams each live screen once, and stops when its last viewer leaves", async () => {
		const { driver, screen, tokens, viewer } = await scene();
		const a = await viewer(tokens.view);
		const b = await viewer(tokens.board);
		expect(driver.streams.get(screen.id)?.size).toBe(1);

		driver.emit(screen.id);
		for (const v of [a, b]) {
			expect(await v.next({ type: "frame" })).toEqual({
				type: "frame",
				screenId: screen.id,
				data: "anBlZw==",
				metadata: {
					deviceWidth: 800,
					deviceHeight: 600,
					offsetTop: 0,
					pageScaleFactor: 1,
				},
			});
		}

		a.ws.close();
		await a.closed;
		await vi.waitFor(() => expect(driver.streams.get(screen.id)?.size).toBe(1));
		b.ws.close();
		await vi.waitFor(() => expect(driver.streams.has(screen.id)).toBe(false));
	});

	it("sends a viewer that joins later the screen's latest frame at once", async () => {
		const { driver, screen, tokens, viewer } = await scene();
		const first = await viewer(tokens.view);
		driver.emit(screen.id, { data: "b2xk" });
		driver.emit(screen.id, { data: "bmV3" });
		await first.next({ type: "frame", data: "bmV3" });

		// A static page sends no more frames, so the late viewer gets the cached one.
		const late = await viewer(tokens.control);
		expect(await late.next({ type: "frame" })).toMatchObject({
			screenId: screen.id,
			data: "bmV3",
		});
	});

	it("starts streaming a queued run's screen once it is live", async () => {
		const { app, api, driver, submit, run, tokens } = await scene(1);
		const queued = (await submit()).body;
		const [qs] = queued.screens;
		const v = await connect(app.wsUrl, { token: tokenOf(qs.view_url) });
		await v.next({ type: "run", run: { state: "queued" } });
		expect(driver.streams.has(qs.id)).toBe(false);

		await api("POST", `/runs/${run.id}/complete`, { token: tokens.admin });
		await v.next({ type: "run", run: { state: "running" } });
		await vi.waitFor(() => expect(driver.streams.has(qs.id)).toBe(true));
	});
});

describe("WS /ws input and leases", () => {
	it("POST /resume answers 409 lease_held while a human holds a screen, and the release resumes the run", async () => {
		const { api, run, tokens, viewer, acquire, state } = await scene();
		await api("POST", `/runs/${run.id}/needs-human`, {
			token: tokens.admin,
			body: { reason: "captcha" },
		});
		const v = await viewer(tokens.control);
		const leaseId = await acquire(v);
		for (const token of [tokens.admin, tokens.control]) {
			expect(
				await api("POST", `/runs/${run.id}/resume`, { token }),
			).toMatchObject({ status: 409, body: { error: { code: "lease_held" } } });
		}
		expect(await state(run.id, tokens.admin)).toBe("needs_human");
		v.send({ type: "lease.release", screenId: run.screens[0].id, leaseId });
		await v.next({ type: "run", run: { state: "running" } });
	});

	it("refuses lease messages and input from view tokens", async () => {
		const { screen, tokens, viewer, mouse } = await scene();
		for (const token of [tokens.view, tokens.board]) {
			const v = await viewer(token);
			const screenId = screen.id;
			expect(await v.error({ type: "lease.acquire", screenId })).toBe(
				"forbidden",
			);
			expect(
				await v.error({ type: "lease.release", screenId, leaseId: "x" }),
			).toBe("forbidden");
			expect(
				await v.error({
					type: "input",
					screenId,
					leaseId: "x",
					event: mouse(1, 1),
				}),
			).toBe("forbidden");
		}
	});

	it("keeps at most 32 inputs in flight per screen, and refuses the rest with input_busy", async () => {
		const { driver, screen, tokens, viewer, acquire, text } = await scene();
		const v = await viewer(tokens.control);
		const leaseId = await acquire(v);
		driver.holdInput = true;
		for (let i = 0; i < 50; i++) {
			v.send({
				type: "input",
				screenId: screen.id,
				leaseId,
				event: text("x".repeat(60 * 1024)),
			});
		}
		const busy = () => v.inbox.filter((m) => m.code === "input_busy").length;
		await until(
			() => (busy() === 18 ? true : undefined),
			() => `${busy()} input_busy, ${driver.inputs.length} started`,
		);
		expect(driver.inputs).toHaveLength(32);

		// Once Chromium catches up, input flows again.
		driver.settleInputs();
		await new Promise(setImmediate);
		v.send({ type: "input", screenId: screen.id, leaseId, event: text("y") });
		await vi.waitFor(() => expect(driver.inputs).toHaveLength(33));
	});

	it("doesn't count an input whose driver call threw at once", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const { driver, screen, tokens, viewer, acquire, text } = await scene();
			const v = await viewer(tokens.control);
			const leaseId = await acquire(v);
			driver.throwInput = true;
			// As many as the cap: if they stayed counted, the next would be refused.
			for (let i = 0; i < 32; i++) {
				v.send({
					type: "input",
					screenId: screen.id,
					leaseId,
					event: text("x"),
				});
			}
			await vi.waitFor(() => expect(error).toHaveBeenCalled());
			driver.throwInput = false;
			v.send({ type: "input", screenId: screen.id, leaseId, event: text("y") });
			await vi.waitFor(() => expect(driver.inputs).toHaveLength(1));
			expect(v.inbox.filter((m) => m.type === "error")).toEqual([]);
		} finally {
			error.mockRestore();
		}
	});

	it("logs failed inputs at most once every 10s, and tells the holder when the browser is backed up", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const { driver, screen, tokens, viewer, acquire, text, advance } =
				await scene();
			const v = await viewer(tokens.control);
			const leaseId = await acquire(v);
			driver.failInput = new Error("cdp backed up");
			const send = () =>
				v.send({
					type: "input",
					screenId: screen.id,
					leaseId,
					event: text("x"),
				});
			for (let i = 0; i < 20; i++) send();
			await v.next({ type: "error", code: "input_busy" });
			// A round trip: every rejection has been handled by now.
			expect(await v.error("x")).toBe("bad_message");
			expect(error).toHaveBeenCalledTimes(1);
			expect(v.inbox.filter((m) => m.code === "input_busy")).toEqual([]);

			advance(10_000);
			send();
			await v.next({ type: "error", code: "input_busy" });
			expect(error).toHaveBeenCalledTimes(2);
			const lines = error.mock.calls.map((c) => String(c[0]));
			expect(lines[1]).toMatch(
				/20 input\(s\) to a screen's browser failed, 20 of them because its DevTools socket was backed up/,
			);
			for (const line of lines) {
				expect(line).not.toContain(screen.id);
				expect(line).not.toContain(tokens.control);
			}
		} finally {
			error.mockRestore();
		}
	});

	it("forwards input from the lease holder, clamped to the frame size", async () => {
		const { driver, screen, tokens, viewer, acquire, mouse } = await scene();
		const v = await viewer(tokens.control);
		const leaseId = await acquire(v);
		driver.emit(screen.id);
		await v.next({ type: "frame" });

		const input = (event: unknown) =>
			v.send({ type: "input", screenId: screen.id, leaseId, event });
		input({ ...mouse(5000, -5), extra: "dropped" });
		input({ kind: "text", text: "hello" });
		await vi.waitFor(() => expect(driver.inputs).toHaveLength(2));
		expect(driver.inputs).toEqual([
			{ screenId: screen.id, event: mouse(799, 0) },
			{ screenId: screen.id, event: { kind: "text", text: "hello" } },
		]);

		expect(
			await v.error({
				type: "input",
				screenId: screen.id,
				leaseId: "nope",
				event: mouse(1, 1),
			}),
		).toBe("no_lease");
	});

	it("releases the lease back to the agent, only from the bound socket", async () => {
		const { screen, tokens, viewer, acquire, lease, mouse } = await scene();
		const v = await viewer(tokens.control);
		const leaseId = await acquire(v);
		const release = { type: "lease.release", screenId: screen.id, leaseId };
		const other = await viewer(tokens.other);
		expect(await other.error(release)).toBe("no_lease");

		v.inbox.length = 0;
		v.send(release);
		await v.next({
			type: "run",
			run: { screens: [{ lease: { holder: "agent" } }] },
		});
		expect(lease()).toEqual({ holder: "agent" });
		expect(
			await v.error({
				type: "input",
				screenId: screen.id,
				leaseId,
				event: mouse(1, 1),
			}),
		).toBe("no_lease");
	});

	it.each([
		"{",
		{ type: "nope" },
		{ type: "lease.acquire" },
		{
			type: "input",
			screenId: "s",
			leaseId: "l",
			event: { kind: "mouse", x: "1" },
		},
	])("answers bad_message to %o", async (msg) => {
		const { tokens, viewer } = await scene();
		const v = await viewer(tokens.control);
		expect(await v.error(msg)).toBe("bad_message");
	});

	it("refuses another token with lease_held, while the holder is connected and during the grace", async () => {
		const { screen, tokens, viewer, acquire, lease, tick, grace } =
			await scene();
		const holder = await viewer(tokens.control);
		await acquire(holder);
		const acquireMsg = { type: "lease.acquire", screenId: screen.id };

		const other = await viewer(tokens.other);
		expect(await other.error(acquireMsg)).toBe("lease_held");

		holder.ws.close();
		await vi.waitFor(() => expect(grace()).toBeDefined());
		const again = await viewer(tokens.other);
		expect(again.hello).not.toHaveProperty("lease");
		expect(await again.error(acquireMsg)).toBe("lease_held");

		tick(10_000);
		expect(lease()).toEqual({ holder: "agent" });
		await acquire(again);
	});

	it("moves a control token's lease to its newest socket, and closes the old one with 4409 only", async () => {
		const { driver, screen, tokens, viewer, acquire, lease, grace, text } =
			await scene();
		const first = await viewer(tokens.control);
		const leaseId = await acquire(first);

		const second = await viewer(tokens.control);
		expect(second.hello.lease).toEqual({ screenId: screen.id, leaseId });
		expect(await first.closed).toBe(4409);
		expect(first.inbox).not.toContainEqual(
			expect.objectContaining({ type: "error" }),
		);

		// The old socket closing doesn't start a grace: the new one holds the lease.
		await new Promise(setImmediate);
		expect(lease()).toMatchObject({ holder: "human", leaseId });
		expect(grace()).toBeUndefined();
		second.send({
			type: "input",
			screenId: screen.id,
			leaseId,
			event: text("x"),
		});
		await vi.waitFor(() => expect(driver.inputs).toHaveLength(1));
	});

	it("rebinds a held lease to its token's new socket without telling every viewer", async () => {
		const { screen, tokens, viewer, acquire } = await scene();
		const board = await viewer(tokens.board);
		const first = await viewer(tokens.control);
		const leaseId = await acquire(first);
		await board.next({
			type: "run",
			run: { screens: [{ lease: { holder: "human" } }] },
		});
		board.inbox.length = 0;

		const second = await viewer(tokens.control);
		expect(second.hello.lease).toEqual({ screenId: screen.id, leaseId });
		expect(await first.closed).toBe(4409);
		// A reply to the board's own message: anything sent before it has arrived.
		expect(await board.error("x")).toBe("bad_message");
		expect(board.inbox).toEqual([]);
	});

	it("keeps the lease for a reconnect within the grace; past it, control returns to the agent", async () => {
		const { screen, tokens, viewer, acquire, lease, tick, grace } =
			await scene();
		const board = await viewer(tokens.board);
		const tab = await viewer(tokens.control);
		const leaseId = await acquire(tab);
		tab.ws.close();
		await vi.waitFor(() => expect(grace()).toBeDefined());

		tick(9_999);
		const back = await viewer(tokens.control);
		expect(back.hello.lease).toEqual({ screenId: screen.id, leaseId });
		await back.next({ type: "lease", screenId: screen.id, leaseId });
		expect(lease()).toMatchObject({ holder: "human", leaseId });

		back.ws.close();
		await vi.waitFor(() => expect(grace()).toBeDefined());
		board.inbox.length = 0;
		tick(10_000);
		expect(lease()).toEqual({ holder: "agent" });
		await board.next({
			type: "run",
			run: { screens: [{ id: screen.id, lease: { holder: "agent" } }] },
		});
		const late = await viewer(tokens.control);
		expect(late.hello).not.toHaveProperty("lease");
	});

	it("on lease expiry tells the viewer, and a needs_human run goes back to running", async () => {
		const { api, run, screen, tokens, viewer, acquire, mouse, tick } =
			await scene();
		await api("POST", `/runs/${run.id}/needs-human`, {
			token: tokens.admin,
			body: { reason: "login" },
		});
		const v = await viewer(tokens.control);
		const leaseId = await acquire(v);
		await v.next({
			type: "run",
			run: { screens: [{ lease: { holder: "human" } }] },
		});

		tick(5 * MIN);
		// An admin call, so the run isn't reaped as idle first.
		await api("GET", `/runs/${run.id}`, { token: tokens.admin });
		tick(5 * MIN);
		await v.next({
			type: "run",
			run: { state: "running", screens: [{ lease: { holder: "agent" } }] },
		});
		expect(
			await v.error({
				type: "input",
				screenId: screen.id,
				leaseId,
				event: mouse(1, 1),
			}),
		).toBe("no_lease");
	});

	it("terminates a socket that stops answering pings, then the grace applies", async () => {
		const { app, tokens, viewer, acquire, lease, tick, grace } = await scene();
		const mute = await viewer(tokens.control, { autoPong: false });
		const board = await viewer(tokens.board);
		await acquire(mute);

		app.viewers.ping();
		await once(board.ws, "ping");
		// The pong goes out before this message, so the server has it by the reply.
		expect(await board.error("x")).toBe("bad_message");
		app.viewers.ping();

		expect(await mute.closed).toBe(1006);
		expect(board.ws.readyState).toBe(WebSocket.OPEN);
		await vi.waitFor(() => expect(grace()).toBeDefined());
		tick(10_000);
		expect(lease()).toEqual({ holder: "agent" });
	});
});

describe("WS /ws hardening", () => {
	it("lets a different token take an expired lease without closing the old holder", async () => {
		const { tokens, viewer, acquire, advance } = await scene();
		const first = await viewer(tokens.control);
		await acquire(first);
		// Expired, and no tick has handed it back to the agent yet.
		advance(10 * MIN);
		const other = await viewer(tokens.other);
		await acquire(other);
		expect(await first.error("x")).toBe("bad_message");
		expect(first.inbox).not.toContainEqual(
			expect.objectContaining({ code: "lease_moved" }),
		);
	});

	it("ignores messages that arrive after a 4401 close", async () => {
		const { tokens, viewer, acquire } = await scene();
		const holder = await viewer(tokens.control);
		await acquire(holder);
		const late = await viewer();
		late.send("not auth");
		late.send({ type: "auth", token: tokens.control });
		expect(await late.closed).toBe(4401);
		// No reattach happened, so the holder kept its lease and socket.
		expect(await holder.error("x")).toBe("bad_message");
		expect(holder.inbox).not.toContainEqual(
			expect.objectContaining({ code: "lease_moved" }),
		);
	});

	it("lets a viewer authenticate while idle sockets hold every slot of the old cap", async () => {
		const { tokens, viewer } = await scene(4, {
			viewerLimits: { maxSockets: 2 },
		});
		await viewer();
		await viewer();
		const board = await viewer(tokens.board);
		expect(board.hello).toMatchObject({ type: "hello" });
	});

	it("terminates the socket that waited longest for auth when the waiting room is full", async () => {
		const { tokens, viewer } = await scene(4, {
			viewerLimits: { maxPending: 2 },
		});
		const oldest = await viewer();
		const next = await viewer();
		const board = await viewer(tokens.board);
		expect(board.hello).toMatchObject({ type: "hello" });
		expect(await oldest.closed).toBe(1006);
		expect(next.ws.readyState).toBe(WebSocket.OPEN);
	});

	it("caps authenticated sockets, except a link replacing its own socket", async () => {
		const { tokens, viewer } = await scene(4, {
			viewerLimits: { maxSockets: 1 },
		});
		const first = await viewer(tokens.board);
		const over = await viewer();
		over.send({ type: "auth", token: tokens.view });
		expect(await over.closed).toBe(1006);
		expect(over.inbox).toEqual([]);
		const again = await viewer(tokens.board);
		expect(again.hello).toMatchObject({ type: "hello" });
		expect(await first.closed).toBe(4409);
	});

	it("doesn't let a link that reconnects fast, never finishing its closes, fill the cap", async () => {
		const { tokens, viewer } = await scene(4, {
			viewerLimits: { maxSockets: 3 },
		});
		const results: (string | number)[] = [];
		let last: Awaited<ReturnType<typeof viewer>> | undefined;
		for (let i = 0; i < 5; i++) {
			// The replaced socket never reads its close frame, so it stays closing.
			if (last) tcp(last.ws).pause();
			const v = await viewer();
			v.send({ type: "auth", token: tokens.view });
			const result = await Promise.race([
				v.next({ type: "hello" }).then(() => "hello"),
				v.closed,
			]);
			results.push(result);
			if (result === "hello") last = v;
		}
		// One open socket and one still closing: the third reconnect waits.
		expect(results).toEqual(["hello", "hello", 1006, 1006, 1006]);
		const board = await viewer(tokens.board);
		expect(board.hello).toMatchObject({ type: "hello" });
	});

	it("doesn't evict an authenticated socket to make room for waiting ones", async () => {
		const { tokens, viewer } = await scene(4, {
			viewerLimits: { maxPending: 1 },
		});
		const board = await viewer(tokens.board);
		for (let i = 0; i < 3; i++) await viewer();
		expect(await board.error("x")).toBe("bad_message");
		expect(board.ws.readyState).toBe(WebSocket.OPEN);
	});

	it("logs refusals and evictions at most once every 10s, with counts only", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const { tokens, viewer, advance } = await scene(4, {
				viewerLimits: { maxSockets: 1, maxPending: 1 },
			});
			await viewer(tokens.board);
			for (let i = 0; i < 3; i++) await viewer();
			const over = await viewer();
			over.send({ type: "auth", token: tokens.view });
			await over.closed;
			advance(10_000);
			// The second of these evicts the first: a new event after 10s logs.
			await viewer();
			await viewer();
			const lines = warn.mock.calls.map((c) => String(c[0]));
			expect(lines).toHaveLength(2);
			for (const line of lines) {
				expect(line).not.toContain(tokens.view);
				expect(line).not.toContain(tokens.board);
			}
			expect(lines[1]).toMatch(
				/1 auth\(s\) refused at the 1-socket cap or with a link still closing, 3 waiting socket\(s\) evicted/,
			);
		} finally {
			warn.mockRestore();
		}
	});

	it.each(["board", "view", "control", "admin"] as const)(
		"keeps one socket per %s token: a second one closes the first with 4409",
		async (scope) => {
			const { driver, screen, tokens, viewer } = await scene();
			const first = await viewer(tokens[scope]);
			const second = await viewer(tokens[scope]);
			expect(await first.closed).toBe(4409);
			driver.emit(screen.id);
			await second.next({ type: "frame" });
		},
	);

	it("lets different tokens for the same run watch side by side", async () => {
		const { driver, farm, run, screen, tokens, viewer } = await scene();
		const links = [
			tokens.board,
			farm.issueToken("run:view", run.id),
			tokens.view,
			farm.issueToken("screen:view", run.id, screen.id),
			tokens.control,
			tokens.other,
		];
		const viewers = [];
		for (const token of links) viewers.push(await viewer(token));
		driver.emit(screen.id);
		for (const v of viewers) {
			await v.next({ type: "frame" });
			expect(v.ws.readyState).toBe(WebSocket.OPEN);
		}
	});

	it("terminates a socket that doesn't read its control messages", async () => {
		const { api, run, driver, screen, tokens, viewer } = await scene();
		const v = await viewer(tokens.view);
		await v.next({ type: "run" });
		tcp(v.ws).pause();
		// Far more than the kernel buffers, so the server's buffer fills up.
		driver.emit(screen.id, { data: "A".repeat(16 * 1024 * 1024) });
		await api("POST", `/runs/${run.id}/needs-human`, {
			token: tokens.admin,
			body: { reason: "x" },
		});
		tcp(v.ws).resume();
		expect(await v.closed).toBe(1006);
	});

	it("refuses pointer input before the first frame, and bad or out-of-range fields", async () => {
		const { driver, screen, tokens, viewer, acquire, mouse, text } =
			await scene();
		const v = await viewer(tokens.control);
		const leaseId = await acquire(v);
		const input = (event: unknown) => ({
			type: "input",
			screenId: screen.id,
			leaseId,
			event,
		});
		const wheel = (deltaX: number) => ({
			kind: "wheel",
			x: 1,
			y: 1,
			deltaX,
			deltaY: 0,
		});
		expect(await v.error(input(mouse(1, 1)))).toBe("invalid_state");
		expect(await v.error(input(wheel(1)))).toBe("invalid_state");
		v.send(input(text("before a frame is fine")));
		await vi.waitFor(() => expect(driver.inputs).toHaveLength(1));

		driver.emit(screen.id);
		await v.next({ type: "frame" });
		for (const bad of [
			{ ...mouse(1, 1), clickCount: 1.5 },
			{ ...mouse(1, 1), modifiers: -1 },
			{ ...mouse(1, 1), modifiers: 0x10000 },
			{ ...mouse(1, 1), button: "evil" },
			wheel(10_001),
			wheel(-10_001),
			{ kind: "key", type: "keyDown", key: "a", code: "KeyA", modifiers: 0.5 },
		]) {
			expect(await v.error(input(bad)), JSON.stringify(bad)).toBe(
				"bad_message",
			);
		}
		v.send(input(wheel(10_000)));
		v.send(input(mouse(-1, 600)));
		await vi.waitFor(() => expect(driver.inputs).toHaveLength(3));
		expect(driver.inputs.slice(1).map((i) => i.event)).toEqual([
			wheel(10_000),
			mouse(0, 599),
		]);
	});

	it("closes a socket whose token expired with 4401 at the next ping", async () => {
		const { app, run, farm, tokens, viewer, advance } = await scene();
		const old = await viewer(tokens.board);
		advance(24 * 60 * MIN);
		const fresh = await viewer(farm.issueToken("run:view", run.id));
		app.viewers.ping();
		expect(await old.closed).toBe(4401);
		expect(fresh.ws.readyState).toBe(WebSocket.OPEN);
	});

	it("tells viewers when one screen of a booting run goes live, and streams it", async () => {
		const { app, driver, submit, api } = await setup();
		driver.holdStart = true;
		const run = (
			await submit({ targets: [{ driver: "web" }, { driver: "web" }] })
		).body;
		const [s1, s2] = run.screens.map((s: { id: string }) => s.id);
		const v = await connect(app.wsUrl, { token: tokenOf(run.board_url) });
		await v.next({ type: "run", run: { state: "booting" } });

		driver.finishStart(s1);
		await v.next({
			type: "run",
			run: {
				state: "booting",
				screens: [
					{ id: s1, state: "live" },
					{ id: s2, state: "booting" },
				],
			},
		});
		await until(
			() => driver.streams.get(s1),
			() => "no stream for the live screen",
		);
		expect(driver.streams.has(s2)).toBe(false);

		driver.finishStart(s2);
		await v.next({ type: "run", run: { state: "running" } });
		const view = await api("GET", `/runs/${run.id}`, { token: run.token });
		expect(view.body.state).toBe("running");
	});

	it("/wait ignores a lease change, and returns once the version changes", async () => {
		const { app, api, run, tokens, viewer, acquire } = await scene();
		const v = await viewer(tokens.control);
		const { version } = (
			await api("GET", `/runs/${run.id}`, { token: tokens.admin })
		).body;
		const watching = app.runtime.watchCount(run.id);
		let returned = false;
		const wait = api("GET", `/runs/${run.id}/wait?version=${version}`, {
			token: tokens.admin,
		}).then((r) => {
			returned = true;
			return r;
		});
		await until(
			() =>
				app.runtime.watchCount(run.id) === watching + 1 ? true : undefined,
			() => "the long-poll never parked",
		);

		await acquire(v);
		await v.next({
			type: "run",
			run: { screens: [{ lease: { holder: "human" } }] },
		});
		await new Promise(setImmediate);
		expect(returned).toBe(false);
		expect(app.runtime.watchCount(run.id)).toBe(watching + 1);

		await api("POST", `/runs/${run.id}/needs-human`, {
			token: tokens.admin,
			body: { reason: "x" },
		});
		expect((await wait).body.version).toBe(version + 1);
	});

	it("flushes the newest skipped frame on the 100ms tick once a slow viewer drains", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			const { driver, screen, tokens, viewer } = await scene();
			const v = await viewer(tokens.view);
			const frames = () => v.inbox.filter((m) => m.type === "frame");
			const big = (c: string) => ({ data: c.repeat(16 * 1024 * 1024) });

			tcp(v.ws).pause();
			driver.emit(screen.id, big("A"));
			driver.emit(screen.id, big("B"));
			driver.emit(screen.id, big("C"));
			tcp(v.ws).resume();
			await until(
				() => (frames().length === 1 ? true : undefined),
				() => "frame A never arrived",
			);
			// The buffer has drained, but nothing goes out until the next flush.
			for (let i = 0; i < 20; i++) await new Promise(setImmediate);
			expect(frames()).toHaveLength(1);

			vi.advanceTimersByTime(100);
			await until(
				() => (frames().length === 2 ? true : undefined),
				() => "the newest frame was never flushed",
			);
			expect(frames().map((f) => f.data[0])).toEqual(["A", "C"]);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("WS /ws presence", () => {
	/** Runs `body` with the server's intervals under fake timers. */
	async function withTicks(body: () => Promise<void>) {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			await body();
		} finally {
			vi.useRealTimers();
		}
	}
	type Viewer = Awaited<ReturnType<typeof connect>>;
	/** The presence messages `v` got, once anything sent before now has arrived. */
	const presences = async (v: Viewer) => {
		expect(await v.error("x")).toBe("bad_message");
		return v.inbox.filter((m) => m.type === "presence");
	};
	const counts = (...screens: [string, number][]) => ({
		type: "presence",
		screens: screens.map(([screenId, watching]) => ({ screenId, watching })),
	});

	it("counts the sockets on a screen as they join and leave, at most every 250ms", () =>
		withTicks(async () => {
			const { screen, tokens, viewer } = await scene();
			const board = await viewer(tokens.board);
			await board.next({ type: "run" });
			expect(await board.next({ type: "presence" })).toEqual(
				counts([screen.id, 1]),
			);

			const view = await viewer(tokens.view);
			// A new socket gets the counts at once, the others on the next tick.
			expect(await view.next({ type: "presence" })).toEqual(
				counts([screen.id, 2]),
			);
			expect(await presences(board)).toEqual([]);
			vi.advanceTimersByTime(250);
			expect(await board.next({ type: "presence" })).toEqual(
				counts([screen.id, 2]),
			);

			view.ws.close();
			// Ticks until the server has seen the close too.
			await until(
				() => {
					vi.advanceTimersByTime(250);
					return board.inbox.find((m) => m.type === "presence");
				},
				() => "no presence after the view left",
			);
			expect(await presences(board)).toEqual([counts([screen.id, 1])]);
		}));

	it("gives a screen token only its own screen, counting run tokens on it too", async () => {
		const { submit, becomes, app } = await setup();
		const { body: run } = await submit({
			targets: [{ driver: "web" }, { driver: "web" }],
		});
		await becomes(run.id, run.token, "running");
		const [s1, s2] = run.screens;
		const board = await connect(app.wsUrl, { token: tokenOf(run.board_url) });
		const one = await connect(app.wsUrl, { token: tokenOf(s1.view_url) });
		const two = await connect(app.wsUrl, { token: tokenOf(s2.control_url) });
		expect(await one.next({ type: "presence" })).toEqual(counts([s1.id, 2]));
		expect(await two.next({ type: "presence" })).toEqual(counts([s2.id, 2]));
		// The 250ms tick brings the board up to date.
		await board.next(counts([s1.id, 2], [s2.id, 2]));
	});

	it("corrects a joiner's count when someone leaves before the next tick", () =>
		withTicks(async () => {
			const { screen, tokens, viewer } = await scene();
			const b = await viewer(tokens.board);
			vi.advanceTimersByTime(250);
			// The tick recorded 1. A joins and is told 2 at once; B leaves in the same window.
			const a = await viewer(tokens.view);
			expect(await a.next({ type: "presence" })).toEqual(
				counts([screen.id, 2]),
			);
			b.ws.close();
			await b.closed;
			await until(
				() => {
					vi.advanceTimersByTime(250);
					return a.inbox.find((m) => m.type === "presence");
				},
				() => "A still shows 2",
			);
			expect(await presences(a)).toEqual([counts([screen.id, 1])]);
		}));

	it("turns a join storm into one message per socket per 250ms", () =>
		withTicks(async () => {
			const { farm, run, screen, tokens, viewer } = await scene();
			const board = await viewer(tokens.board);
			await board.next({ type: "presence" });
			for (let i = 0; i < 5; i++) {
				await viewer(farm.issueToken("run:view", run.id));
			}
			expect(await presences(board)).toEqual([]);
			vi.advanceTimersByTime(250);
			await board.next({ type: "presence" });
			vi.advanceTimersByTime(250);
			expect(await presences(board)).toEqual([]);
			// The one message had the final count.
			const late = await viewer(farm.issueToken("run:view", run.id));
			expect(await late.next({ type: "presence" })).toEqual(
				counts([screen.id, 7]),
			);
		}));

	it("sends nothing when a link replaces its own socket, since the counts didn't change", () =>
		withTicks(async () => {
			const { tokens, viewer } = await scene();
			const board = await viewer(tokens.board);
			const first = await viewer(tokens.control);
			vi.advanceTimersByTime(250);
			await board.next({ type: "presence", screens: [{ watching: 2 }] });
			board.inbox.length = 0;
			await viewer(tokens.control);
			expect(await first.closed).toBe(4409);
			vi.advanceTimersByTime(250);
			expect(await presences(board)).toEqual([]);
		}));

	it("doesn't wake /wait or change the run's version", () =>
		withTicks(async () => {
			const { app, api, run, tokens, viewer } = await scene();
			const { version } = (
				await api("GET", `/runs/${run.id}`, { token: tokens.admin })
			).body;
			const watching = app.runtime.watchCount(run.id);
			let returned = false;
			const wait = api("GET", `/runs/${run.id}/wait?version=${version}`, {
				token: tokens.admin,
			}).then((r) => {
				returned = true;
				return r;
			});
			await until(
				() =>
					app.runtime.watchCount(run.id) === watching + 1 ? true : undefined,
				() => "the long-poll never parked",
			);
			const board = await viewer(tokens.board);
			await viewer(tokens.view);
			vi.advanceTimersByTime(250);
			await board.next({ type: "presence", screens: [{ watching: 2 }] });
			expect(returned).toBe(false);

			await api("POST", `/runs/${run.id}/needs-human`, {
				token: tokens.admin,
				body: { reason: "x" },
			});
			expect((await wait).body.version).toBe(version + 1);
		}));
});
