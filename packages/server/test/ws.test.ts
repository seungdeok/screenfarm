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
		control: tokenOf(screen.control_url),
		/** Another control link for the same screen: a different `jti`. */
		other: farm.issueToken("screen:control", run.id, screen.id),
	};
	const viewer = (token?: string, opts: { autoPong?: boolean } = {}) =>
		connect(env.app.wsUrl, { token, ...opts });
	/** The control link of another running run's screen, for a second person. */
	const elsewhere = async () => tokenOf((await env.running()).control_url);
	/** Sends input to the screen and waits until the driver has it. */
	const type = async (v: Awaited<ReturnType<typeof viewer>>, t = "x") => {
		const before = env.driver.inputs.length;
		v.send({ type: "input", screenId: screen.id, event: text(t) });
		await vi.waitFor(() =>
			expect(env.driver.inputs.length).toBeGreaterThan(before),
		);
	};
	const holder = () => farm.getScreen(screen.id)?.lease.holder;
	/** When the screen's grace ends, once its page has closed. */
	const grace = () => farm.getScreen(screen.id)?.occupant?.graceUntil;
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
		elsewhere,
		type,
		holder,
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
			const v = await connect(app.wsUrl, { query: `?token=${tokens.control}` });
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
		{ type: "input", screenId: "s" },
		"not json",
	])("closes with 4401 when the first message is %o", async (first) => {
		const { viewer } = await scene();
		const v = await viewer();
		v.send(first);
		expect(await v.closed).toBe(4401);
	});

	it("refuses the run's admin token: only a control link opens a screen", async () => {
		const { tokens, viewer } = await scene();
		const v = await viewer();
		v.send({ type: "auth", token: tokens.admin });
		expect(await v.closed).toBe(4401);
		expect(v.inbox).toEqual([]);
	});

	it("says hello, sends a run snapshot, then every change", async () => {
		const { api, run, screen, tokens, viewer } = await scene();
		const v = await viewer(tokens.control);
		expect(v.hello).toEqual({
			type: "hello",
			scope: "screen:control",
			runId: run.id,
			screenIds: [screen.id],
		});
		await v.next({ type: "run", run: { id: run.id, state: "running" } });

		await api("POST", `/runs/${run.id}/needs-human`, {
			token: tokens.admin,
			body: { reason: "captcha" },
		});
		await v.next({
			type: "run",
			run: { state: "needs_human", reason: "captcha" },
		});
	});

	it("counts as activity for 30 minutes with no input, and sends the final run before closing with 4410", async () => {
		const { farm, run, tokens, viewer, tick } = await scene();
		const v = await viewer(tokens.control);
		await v.next({ type: "run" });
		tick(10 * MIN);
		expect(farm.getRun(run.id)?.state).toBe("running");
		// ADR 0030: the open page counts for 30 minutes, then 10 idle.
		tick(30 * MIN);
		expect(await v.closed).toBe(4410);
		expect(v.inbox.at(-1)).toMatchObject({
			type: "run",
			run: { id: run.id, state: "cancelled" },
		});
	});
});

describe("WS /ws one person per screen", () => {
	it("refuses another link with screen_in_use and who has it, and sends it nothing else", async () => {
		const { farm, run, screen, tokens, viewer, driver } = await scene();
		const named = farm.issueToken("screen:control", run.id, screen.id, {
			name: "Alice <b>",
		});
		await viewer(named);
		driver.emit(screen.id);
		const second = await viewer();
		second.send({ type: "auth", token: tokens.other });
		expect(await second.closed).toBe(4423);
		expect(second.inbox).toEqual([
			{ type: "error", code: "screen_in_use", name: "Alice <b>" },
		]);
	});

	it("leaves the name out when the link that has the screen has none", async () => {
		const { tokens, viewer } = await scene();
		await viewer(tokens.control);
		const second = await viewer();
		second.send({ type: "auth", token: tokens.other });
		expect(await second.closed).toBe(4423);
		expect(second.inbox).toEqual([{ type: "error", code: "screen_in_use" }]);
	});

	it("frees the screen 10s after its page closes; the same link may come back within them", async () => {
		const { tokens, viewer, tick, grace } = await scene();
		const first = await viewer(tokens.control);
		first.ws.close();
		await vi.waitFor(() => expect(grace()).toBeDefined());

		tick(9_999);
		const refused = await viewer();
		refused.send({ type: "auth", token: tokens.other });
		expect(await refused.closed).toBe(4423);
		const back = await viewer(tokens.control);
		expect(back.hello).toMatchObject({ type: "hello" });
		back.ws.close();
		await vi.waitFor(() => expect(grace()).toBeDefined());

		tick(10_000);
		const next = await viewer(tokens.other);
		expect(next.hello).toMatchObject({ type: "hello" });
	});

	it("moves a link to its newest socket at once, closing the old one with 4409 and no grace", async () => {
		const { tokens, viewer, grace, type } = await scene();
		const first = await viewer(tokens.control);
		const second = await viewer(tokens.control);
		expect(await first.closed).toBe(4409);
		expect(first.inbox).not.toContainEqual(
			expect.objectContaining({ type: "error" }),
		);
		await new Promise(setImmediate);
		expect(grace()).toBeUndefined();
		await type(second);
	});

	it("lets the script free a screen whose page stays open, closing that page with 4411", async () => {
		const { api, run, screen, tokens, viewer, elsewhere } = await scene();
		const first = await viewer(tokens.control);
		const path = `/runs/${run.id}/screens/${screen.id}/release`;
		// Only the admin token, and only a screen of its run.
		expect((await api("POST", path, { token: tokens.control })).status).toBe(
			403,
		);
		expect((await api("POST", path, { token: await elsewhere() })).status).toBe(
			403,
		);
		expect(
			(
				await api("POST", `/runs/${run.id}/screens/nope/release`, {
					token: tokens.admin,
				})
			).status,
		).toBe(403);
		const res = await api("POST", path, { token: tokens.admin });
		expect(res.status).toBe(200);
		expect(res.body.id).toBe(run.id);
		expect(await first.closed).toBe(4411);
		const other = await viewer(tokens.other);
		expect(other.hello).toMatchObject({ type: "hello" });
	});

	it("keeps the screen with a link that reconnects while its old socket is still closing", async () => {
		const { tokens, viewer, grace, tick } = await scene();
		const first = await viewer(tokens.control);
		// The page reloads: its old socket starts closing, but the close doesn't
		// finish until after the new socket has the screen.
		tcp(first.ws).pause();
		first.ws.close();
		const second = await viewer(tokens.control);
		expect(second.hello).toMatchObject({ type: "hello" });
		tcp(first.ws).resume();
		await first.closed;
		await new Promise(setImmediate);
		expect(grace()).toBeUndefined();
		tick(10_000);
		const other = await viewer();
		other.send({ type: "auth", token: tokens.other });
		expect(await other.closed).toBe(4423);
	});

	it("terminates a socket that stops answering pings, then the grace applies", async () => {
		const { app, tokens, viewer, tick, grace } = await scene();
		const mute = await viewer(tokens.control, { autoPong: false });
		app.viewers.ping();
		app.viewers.ping();
		expect(await mute.closed).toBe(1006);
		await vi.waitFor(() => expect(grace()).toBeDefined());
		tick(10_000);
		const next = await viewer(tokens.other);
		expect(next.hello).toMatchObject({ type: "hello" });
	});
});

describe("WS /ws frames", () => {
	it("streams a live screen while its page is open, and stops when it leaves", async () => {
		const { driver, screen, tokens, viewer } = await scene();
		const v = await viewer(tokens.control);
		expect(driver.streams.get(screen.id)?.size).toBe(1);

		driver.emit(screen.id);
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

		v.ws.close();
		await vi.waitFor(() => expect(driver.streams.has(screen.id)).toBe(false));
	});

	it("sends a page that reconnects the screen's latest frame at once", async () => {
		const { driver, screen, tokens, viewer } = await scene();
		const first = await viewer(tokens.control);
		driver.emit(screen.id, { data: "b2xk" });
		driver.emit(screen.id, { data: "bmV3" });
		await first.next({ type: "frame", data: "bmV3" });

		// A static page sends no more frames, so the new socket gets the cached one.
		const again = await viewer(tokens.control);
		expect(await again.next({ type: "frame" })).toMatchObject({
			screenId: screen.id,
			data: "bmV3",
		});
	});

	it("starts streaming a queued run's screen once it is live", async () => {
		const { app, api, driver, submit, run, tokens } = await scene(1);
		const queued = (await submit()).body;
		const [qs] = queued.screens;
		const v = await connect(app.wsUrl, { token: tokenOf(qs.control_url) });
		await v.next({ type: "run", run: { state: "queued" } });
		expect(driver.streams.has(qs.id)).toBe(false);

		await api("POST", `/runs/${run.id}/complete`, { token: tokens.admin });
		await v.next({ type: "run", run: { state: "running" } });
		await vi.waitFor(() => expect(driver.streams.has(qs.id)).toBe(true));
	});
});

describe("WS /ws input switches the screen to the person", () => {
	it("pauses a running run at a person's first input, and resume gives the screen back to the agent", async () => {
		const { api, run, tokens, viewer, type, holder, state } = await scene();
		const v = await viewer(tokens.control);
		await v.next({ type: "run", run: { state: "running" } });

		await type(v);
		await v.next({
			type: "run",
			run: {
				state: "needs_human",
				reason: null,
				screens: [{ lease: { holder: "human" } }],
			},
		});

		// Only the program resumes, not the person's link.
		expect(
			await api("POST", `/runs/${run.id}/resume`, { token: tokens.control }),
		).toMatchObject({ status: 403, body: { error: { code: "forbidden" } } });
		expect(
			await api("POST", `/runs/${run.id}/resume`, { token: tokens.admin }),
		).toMatchObject({
			status: 200,
			body: { state: "running", screens: [{ lease: { holder: "agent" } }] },
		});
		await v.next({
			type: "run",
			run: { state: "running", screens: [{ lease: { holder: "agent" } }] },
		});

		// The page stays open: touching the screen again pauses the agent again.
		await type(v);
		await vi.waitFor(async () =>
			expect(await state(run.id, tokens.admin)).toBe("needs_human"),
		);
		expect(holder()).toBe("human");
	});

	it("drops a pointer only passing over the screen while the agent works", async () => {
		const { driver, screen, tokens, viewer, mouse, holder, type } =
			await scene();
		const v = await viewer(tokens.control);
		driver.emit(screen.id);
		await v.next({ type: "frame" });
		const move = { ...mouse(5, 5), type: "mouseMoved", button: "none" };
		v.send({ type: "input", screenId: screen.id, event: move });
		// A round trip: the move has been handled by now.
		expect(await v.error("x")).toBe("bad_message");
		expect(driver.inputs).toEqual([]);
		expect(holder()).toBe("agent");

		await type(v);
		v.send({ type: "input", screenId: screen.id, event: move });
		await vi.waitFor(() => expect(driver.inputs).toHaveLength(2));
	});

	it("keeps the screen with the person when their page closes, until resume", async () => {
		const { api, run, tokens, viewer, type, holder, tick, state } =
			await scene();
		const v = await viewer(tokens.control);
		await type(v);
		v.ws.close();
		tick(60_000);
		expect(holder()).toBe("human");
		expect(await state(run.id, tokens.admin)).toBe("needs_human");
		await api("POST", `/runs/${run.id}/resume`, { token: tokens.admin });
		expect(holder()).toBe("agent");
	});

	it("wakes the agent's /wait when a person takes over, not on a lease change alone", async () => {
		const { app, api, run, tokens, viewer, type } = await scene();
		const v = await viewer(tokens.control);
		await api("POST", `/runs/${run.id}/needs-human`, {
			token: tokens.admin,
			body: { reason: "x" },
		});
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

		// The run already waits for a person: only the lease changes.
		await type(v);
		await v.next({
			type: "run",
			run: { screens: [{ lease: { holder: "human" } }] },
		});
		await new Promise(setImmediate);
		expect(returned).toBe(false);

		await api("POST", `/runs/${run.id}/resume`, { token: tokens.admin });
		expect((await wait).body).toMatchObject({
			state: "running",
			version: version + 1,
		});
	});

	it("keeps at most 32 inputs in flight per screen, and refuses the rest with input_busy", async () => {
		const { driver, screen, tokens, viewer, text } = await scene();
		const v = await viewer(tokens.control);
		driver.holdInput = true;
		for (let i = 0; i < 50; i++) {
			v.send({
				type: "input",
				screenId: screen.id,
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
		v.send({ type: "input", screenId: screen.id, event: text("y") });
		await vi.waitFor(() => expect(driver.inputs).toHaveLength(33));
	});

	it("doesn't count an input whose driver call threw at once", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const { driver, screen, tokens, viewer, text } = await scene();
			const v = await viewer(tokens.control);
			driver.throwInput = true;
			// As many as the cap: if they stayed counted, the next would be refused.
			for (let i = 0; i < 32; i++) {
				v.send({ type: "input", screenId: screen.id, event: text("x") });
			}
			await vi.waitFor(() => expect(error).toHaveBeenCalled());
			driver.throwInput = false;
			v.send({ type: "input", screenId: screen.id, event: text("y") });
			await vi.waitFor(() => expect(driver.inputs).toHaveLength(1));
			expect(v.inbox.filter((m) => m.type === "error")).toEqual([]);
		} finally {
			error.mockRestore();
		}
	});

	it("logs failed inputs at most once every 10s, and tells the person when the browser is backed up", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const { driver, screen, tokens, viewer, text, advance } = await scene();
			const v = await viewer(tokens.control);
			driver.failInput = new Error("cdp backed up");
			const send = () =>
				v.send({ type: "input", screenId: screen.id, event: text("x") });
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

	it("forwards input clamped to the frame size, and only for its own screen", async () => {
		const { driver, screen, tokens, viewer, mouse, elsewhere } = await scene();
		const v = await viewer(tokens.control);
		driver.emit(screen.id);
		await v.next({ type: "frame" });

		const input = (event: unknown) =>
			v.send({ type: "input", screenId: screen.id, event });
		input({ ...mouse(5000, -5), extra: "dropped" });
		input({ kind: "text", text: "hello" });
		input({ kind: "composition", text: "하", extra: "dropped" });
		await vi.waitFor(() => expect(driver.inputs).toHaveLength(3));
		expect(driver.inputs).toEqual([
			{ screenId: screen.id, event: mouse(799, 0) },
			{ screenId: screen.id, event: { kind: "text", text: "hello" } },
			{ screenId: screen.id, event: { kind: "composition", text: "하" } },
		]);

		const other = await viewer(await elsewhere());
		expect(
			await other.error({
				type: "input",
				screenId: screen.id,
				event: mouse(1, 1),
			}),
		).toBe("forbidden");
	});

	it.each([
		"{",
		{ type: "nope", screenId: "s" },
		{ type: "input" },
		// Removed with the lease messages (ADR 0029).
		{ type: "lease.acquire", screenId: "s" },
		{ type: "input", screenId: "s", event: { kind: "mouse", x: "1" } },
	])("answers bad_message to %o", async (msg) => {
		const { tokens, viewer } = await scene();
		const v = await viewer(tokens.control);
		expect(await v.error(msg)).toBe("bad_message");
	});

	it("refuses pointer input before the first frame, and bad or out-of-range fields", async () => {
		const { driver, screen, tokens, viewer, mouse, text } = await scene();
		const v = await viewer(tokens.control);
		const input = (event: unknown) => ({
			type: "input",
			screenId: screen.id,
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
			{ kind: "composition", text: "x".repeat(257) },
		]) {
			expect(await v.error(input(bad)), JSON.stringify(bad)).toBe(
				"bad_message",
			);
		}
		const longest = { kind: "composition", text: "x".repeat(256) };
		v.send(input(wheel(10_000)));
		v.send(input(mouse(-1, 600)));
		v.send(input(longest));
		await vi.waitFor(() => expect(driver.inputs).toHaveLength(4));
		expect(driver.inputs.slice(1).map((i) => i.event)).toEqual([
			wheel(10_000),
			mouse(0, 599),
			longest,
		]);
	});

	it("refuses input to a screen whose run isn't running yet", async () => {
		const { app, driver, submit } = await setup();
		driver.holdStart = true;
		const run = (
			await submit({ targets: [{ driver: "web" }, { driver: "web" }] })
		).body;
		const [s1] = run.screens;
		driver.finishStart(s1.id);
		const v = await connect(app.wsUrl, { token: tokenOf(s1.control_url) });
		await v.next({
			type: "run",
			run: { screens: [{ state: "live" }, { state: "booting" }] },
		});
		expect(
			await v.error({
				type: "input",
				screenId: s1.id,
				event: { kind: "text", text: "x" },
			}),
		).toBe("invalid_state");
		expect(driver.inputs).toEqual([]);
	});
});

describe("WS /ws hardening", () => {
	it("ignores messages that arrive after a 4401 close", async () => {
		const { tokens, viewer } = await scene();
		const holder = await viewer(tokens.control);
		const late = await viewer();
		late.send("not auth");
		late.send({ type: "auth", token: tokens.control });
		expect(await late.closed).toBe(4401);
		// No auth happened, so the holder kept its socket.
		expect(await holder.error("x")).toBe("bad_message");
	});

	it("lets a viewer authenticate while idle sockets hold every slot of the old cap", async () => {
		const { tokens, viewer } = await scene(4, {
			viewerLimits: { maxSockets: 2 },
		});
		await viewer();
		await viewer();
		const v = await viewer(tokens.control);
		expect(v.hello).toMatchObject({ type: "hello" });
	});

	it("terminates the socket that waited longest for auth when the waiting room is full", async () => {
		const { tokens, viewer } = await scene(4, {
			viewerLimits: { maxPending: 2 },
		});
		const oldest = await viewer();
		const next = await viewer();
		const v = await viewer(tokens.control);
		expect(v.hello).toMatchObject({ type: "hello" });
		expect(await oldest.closed).toBe(1006);
		expect(next.ws.readyState).toBe(WebSocket.OPEN);
	});

	it("caps authenticated sockets, except a link replacing its own socket", async () => {
		const { tokens, viewer, elsewhere } = await scene(4, {
			viewerLimits: { maxSockets: 1 },
		});
		const first = await viewer(tokens.control);
		const over = await viewer();
		over.send({ type: "auth", token: await elsewhere() });
		expect(await over.closed).toBe(1006);
		expect(over.inbox).toEqual([]);
		const again = await viewer(tokens.control);
		expect(again.hello).toMatchObject({ type: "hello" });
		expect(await first.closed).toBe(4409);
	});

	it("doesn't let a link that reconnects fast, never finishing its closes, fill the cap", async () => {
		const { tokens, viewer, elsewhere } = await scene(4, {
			viewerLimits: { maxSockets: 3 },
		});
		const results: (string | number)[] = [];
		let last: Awaited<ReturnType<typeof viewer>> | undefined;
		for (let i = 0; i < 5; i++) {
			// The replaced socket never reads its close frame, so it stays closing.
			if (last) tcp(last.ws).pause();
			const v = await viewer();
			v.send({ type: "auth", token: tokens.control });
			const result = await Promise.race([
				v.next({ type: "hello" }).then(() => "hello"),
				v.closed,
			]);
			results.push(result);
			if (result === "hello") last = v;
		}
		// One open socket and one still closing: the third reconnect waits.
		expect(results).toEqual(["hello", "hello", 1006, 1006, 1006]);
		const other = await viewer(await elsewhere());
		expect(other.hello).toMatchObject({ type: "hello" });
	});

	it("doesn't evict an authenticated socket to make room for waiting ones", async () => {
		const { tokens, viewer } = await scene(4, {
			viewerLimits: { maxPending: 1 },
		});
		const v = await viewer(tokens.control);
		for (let i = 0; i < 3; i++) await viewer();
		expect(await v.error("x")).toBe("bad_message");
		expect(v.ws.readyState).toBe(WebSocket.OPEN);
	});

	it("logs refusals and evictions at most once every 10s, with counts only", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const { tokens, viewer, advance, elsewhere } = await scene(4, {
				viewerLimits: { maxSockets: 1, maxPending: 1 },
			});
			const otherToken = await elsewhere();
			await viewer(tokens.control);
			for (let i = 0; i < 3; i++) await viewer();
			const over = await viewer();
			over.send({ type: "auth", token: otherToken });
			await over.closed;
			advance(10_000);
			// The second of these evicts the first: a new event after 10s logs.
			await viewer();
			await viewer();
			const lines = warn.mock.calls.map((c) => String(c[0]));
			expect(lines).toHaveLength(2);
			for (const line of lines) {
				expect(line).not.toContain(tokens.control);
				expect(line).not.toContain(otherToken);
			}
			expect(lines[1]).toMatch(
				/1 auth\(s\) refused at the 1-socket cap or with a link still closing, 3 waiting socket\(s\) evicted/,
			);
		} finally {
			warn.mockRestore();
		}
	});

	it("terminates a socket that doesn't read its control messages", async () => {
		const { api, run, driver, screen, tokens, viewer } = await scene();
		const v = await viewer(tokens.control);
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

	it("closes a socket whose token expired with 4401 at the next ping", async () => {
		const { app, tokens, viewer, advance, running } = await scene();
		const old = await viewer(tokens.control);
		advance(24 * 60 * MIN);
		const fresh = await viewer(tokenOf((await running()).control_url));
		app.viewers.ping();
		expect(await old.closed).toBe(4401);
		expect(fresh.ws.readyState).toBe(WebSocket.OPEN);
	});

	it("tells the page when its screen of a booting run goes live, and streams it", async () => {
		const { app, driver, submit, api } = await setup();
		driver.holdStart = true;
		const run = (
			await submit({ targets: [{ driver: "web" }, { driver: "web" }] })
		).body;
		const [s1, s2] = run.screens.map((s: { id: string }) => s.id);
		const v = await connect(app.wsUrl, {
			token: tokenOf(run.screens[0].control_url),
		});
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

	it("flushes the newest skipped frame on the 100ms tick once a slow viewer drains", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			const { driver, screen, tokens, viewer } = await scene();
			const v = await viewer(tokens.control);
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
