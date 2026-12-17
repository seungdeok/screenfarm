import { describe, expect, it } from "vitest";
import {
	NeedsHumanTimeoutError,
	RunEndedError,
	ScreenFarm,
	ScreenFarmError,
} from "../src/index.js";

const BASE = "https://farm.example";
const RUN = { id: "r1", token: "sf1.admin" };

interface Call {
	method: string;
	path: string;
	query: Record<string, string>;
	auth: string | null;
	body?: unknown;
}

/** The server's `RunView` for a state. */
const view = (state: string, version: number, extra: object = {}) => ({
	id: "r1",
	state,
	queue_position: state === "queued" ? 2 : null,
	reason: null,
	version,
	screens: [{ id: "s1", state: "live", lease: { holder: "human" } }],
	...extra,
});

/**
 * A fake ScreenFarm server. `handle` answers each request. The clock only
 * moves when a /wait call times out, by its timeout_ms, as the server's would.
 */
function fake(handle: (call: Call) => { status?: number; body: unknown }) {
	let t = 0;
	const calls: Call[] = [];
	/** Each call's `redirect` option. */
	const redirects: (string | undefined)[] = [];
	const fetch = async (input: string | URL | Request, init?: RequestInit) => {
		redirects.push(init?.redirect);
		const url = new URL(String(input));
		const headers = new Headers(init?.headers);
		const call: Call = {
			method: init?.method ?? "GET",
			path: url.pathname,
			query: Object.fromEntries(url.searchParams),
			auth: headers.get("authorization"),
			...(init?.body !== undefined && { body: JSON.parse(String(init.body)) }),
		};
		calls.push(call);
		const { status = 200, body } = handle(call);
		return new Response(
			body instanceof Uint8Array ? body : JSON.stringify(body),
			{ status },
		);
	};
	const sf = new ScreenFarm({
		baseUrl: `${BASE}/`,
		apiKey: "key",
		fetch,
		now: () => t,
	});
	return {
		sf,
		calls,
		redirects,
		/** Moves the clock, for a /wait that timed out. */
		elapse: (ms: number) => {
			t += ms;
		},
	};
}

describe("ScreenFarm", () => {
	it("createRun posts the targets with the API key, and maps the links", async () => {
		const { sf, calls } = fake(() => ({
			status: 202,
			body: {
				...view("queued", 1),
				token: "sf1.admin",
				control_url: `${BASE}/c/s1#token=c`,
				connect_url: "wss://farm.example/cdp/s1?token=sf1.admin",
				screens: [
					{
						id: "s1",
						state: "pending",
						lease: { holder: "agent" },
						control_url: "c",
						connect_url: "x",
					},
				],
			},
		}));
		const run = await sf.createRun({
			targets: [
				{ driver: "web", startUrl: "https://example.com/", device: "Pixel 7" },
			],
			label: "alice",
		});
		expect(calls).toEqual([
			{
				method: "POST",
				path: "/runs",
				query: {},
				auth: "Bearer key",
				body: {
					targets: [
						{
							driver: "web",
							start_url: "https://example.com/",
							device: "Pixel 7",
						},
					],
					label: "alice",
					agent: { type: "external" },
				},
			},
		]);
		expect(run).toEqual({
			id: "r1",
			token: "sf1.admin",
			state: "queued",
			queuePosition: 2,
			reason: null,
			version: 1,
			controlUrl: `${BASE}/c/s1#token=c`,
			connectUrl: "wss://farm.example/cdp/s1?token=sf1.admin",
			screens: [
				{
					id: "s1",
					state: "pending",
					lease: { holder: "agent" },
					controlUrl: "c",
					connectUrl: "x",
				},
			],
		});
	});

	it("getRun reads the run with its admin token", async () => {
		const { sf, calls } = fake(() => ({ body: view("running", 3) }));
		expect(await sf.getRun(RUN)).toEqual({
			id: "r1",
			state: "running",
			queuePosition: null,
			reason: null,
			version: 3,
			screens: [
				{
					id: "s1",
					state: "live",
					lease: { holder: "human" },
				},
			],
		});
		expect(calls).toMatchObject([
			{ method: "GET", path: "/runs/r1", auth: "Bearer sf1.admin" },
		]);
	});

	it("waitUntilRunning long-polls from queued through booting to running", async () => {
		const states = [view("queued", 1), view("booting", 2), view("running", 3)];
		const { sf, calls } = fake((c) => ({
			body: c.path.endsWith("/wait")
				? states[Number(c.query.version)]
				: states[0],
		}));
		expect((await sf.waitUntilRunning(RUN)).state).toBe("running");
		expect(calls.map((c) => [c.path, c.query])).toEqual([
			["/runs/r1", {}],
			["/runs/r1/wait", { version: "1", timeout_ms: "25000" }],
			["/runs/r1/wait", { version: "2", timeout_ms: "25000" }],
		]);
		expect(calls.every((c) => c.auth === "Bearer sf1.admin")).toBe(true);
	});

	it("waitUntilRunning waits while a person works on a screen (ADR 0029)", async () => {
		const states = [view("needs_human", 4), view("running", 5)];
		const { sf, calls } = fake((c) => ({
			body: c.path.endsWith("/wait") ? states[1] : states[0],
		}));
		expect((await sf.waitUntilRunning(RUN)).state).toBe("running");
		expect(calls.map((c) => c.path)).toEqual(["/runs/r1", "/runs/r1/wait"]);
	});

	it("resume hands the screens back to the agent with the admin token", async () => {
		const { sf, calls } = fake(() => ({ body: view("running", 5) }));
		expect((await sf.resume(RUN)).state).toBe("running");
		expect(calls.map((c) => [c.method, c.path, c.auth])).toEqual([
			["POST", "/runs/r1/resume", "Bearer sf1.admin"],
		]);
	});

	it("releaseScreen frees a screen for another link with the admin token", async () => {
		const { sf, calls } = fake(() => ({ body: view("running", 5) }));
		expect((await sf.releaseScreen(RUN, "s1")).state).toBe("running");
		expect(calls.map((c) => [c.method, c.path, c.auth])).toEqual([
			["POST", "/runs/r1/screens/s1/release", "Bearer sf1.admin"],
		]);
	});

	it("recording and screenshot get the screen's bytes with the admin token", async () => {
		const bytes = new Uint8Array([0xff, 0xd8, 0, 1]);
		const { sf, calls } = fake(() => ({ body: bytes }));
		expect(await sf.recording(RUN, "s 1")).toEqual(bytes);
		expect(await sf.screenshot(RUN, "s1")).toEqual(bytes);
		expect(await sf.screenshot(RUN, "s1", { at: 1500 })).toEqual(bytes);
		expect(calls.map((c) => [c.path, c.query, c.auth])).toEqual([
			["/runs/r1/screens/s%201/recording", {}, "Bearer sf1.admin"],
			["/runs/r1/screens/s1/screenshot", {}, "Bearer sf1.admin"],
			["/runs/r1/screens/s1/screenshot", { at: "1500" }, "Bearer sf1.admin"],
		]);
	});

	it("screenshot throws the server's error code", async () => {
		const { sf } = fake(() => ({
			status: 503,
			body: { error: { code: "recording_unavailable", message: "no ffmpeg" } },
		}));
		const err = await sf.screenshot(RUN, "s1", { at: 0 }).catch((e) => e);
		expect(err).toBeInstanceOf(ScreenFarmError);
		expect(err.code).toBe("recording_unavailable");
		expect(err.status).toBe(503);
	});

	it("log gets the run's entries", async () => {
		const entries = [
			{ at: "2026-12-18T00:00:00.000Z", kind: "state", message: "booting" },
		];
		const { sf, calls } = fake(() => ({ body: { entries } }));
		expect(await sf.log(RUN)).toEqual(entries);
		expect(calls.map((c) => [c.method, c.path, c.auth])).toEqual([
			["GET", "/runs/r1/log", "Bearer sf1.admin"],
		]);
	});

	it("waitUntilRunning throws RunEndedError when the run ends first", async () => {
		const { sf } = fake((c) => ({
			body: c.path.endsWith("/wait") ? view("failed", 3) : view("booting", 2),
		}));
		const err = await sf.waitUntilRunning(RUN).catch((e) => e);
		expect(err).toBeInstanceOf(RunEndedError);
		expect(err.run.state).toBe("failed");
	});

	it("needsHuman asks for a human and resolves once the run is running again", async () => {
		let waits = 0;
		const { sf, calls, elapse } = fake((c) => {
			if (c.method === "POST") return { body: view("needs_human", 4) };
			// Two long-polls time out while the human works, then they're done.
			if (++waits <= 2) {
				elapse(25_000);
				return { body: view("needs_human", 4) };
			}
			return { body: view("running", 5) };
		});
		const run = await sf.needsHuman(RUN, { reason: "enter the OTP" });
		expect(run.state).toBe("running");
		expect(calls.map((c) => [c.method, c.path, c.query, c.body])).toEqual([
			["POST", "/runs/r1/needs-human", {}, { reason: "enter the OTP" }],
			[
				"GET",
				"/runs/r1/wait",
				{ version: "4", timeout_ms: "25000" },
				undefined,
			],
			[
				"GET",
				"/runs/r1/wait",
				{ version: "4", timeout_ms: "25000" },
				undefined,
			],
			[
				"GET",
				"/runs/r1/wait",
				{ version: "4", timeout_ms: "25000" },
				undefined,
			],
		]);
	});

	it("needsHuman times out after timeoutMs and leaves the run alone", async () => {
		const { sf, calls, elapse } = fake((c) => {
			if (c.method === "GET") elapse(Number(c.query.timeout_ms));
			return { body: view("needs_human", 4) };
		});
		const err = await sf
			.needsHuman(RUN, { reason: "x", timeoutMs: 60_000 })
			.catch((e) => e);
		expect(err).toBeInstanceOf(NeedsHumanTimeoutError);
		expect(calls.map((c) => [c.method, c.query.timeout_ms])).toEqual([
			["POST", undefined],
			["GET", "25000"],
			["GET", "25000"],
			["GET", "10000"],
		]);
	});

	it("needsHuman throws RunEndedError when the run ends meanwhile", async () => {
		const { sf } = fake((c) => ({
			body: c.method === "POST" ? view("needs_human", 4) : view("cancelled", 5),
		}));
		const err = await sf.needsHuman(RUN, { reason: "x" }).catch((e) => e);
		expect(err).toBeInstanceOf(RunEndedError);
		expect(err.run.state).toBe("cancelled");
	});

	it("treats a run a person ended as ended", async () => {
		const { sf } = fake((c) => ({
			body:
				c.method === "POST"
					? view("needs_human", 4)
					: view("ended_by_human", 5),
		}));
		const err = await sf.needsHuman(RUN, { reason: "x" }).catch((e) => e);
		expect(err).toBeInstanceOf(RunEndedError);
		expect(err.run.state).toBe("ended_by_human");
	});

	it("complete and cancel end the run with its admin token", async () => {
		const { sf, calls } = fake((c) => ({
			body: view(c.method === "DELETE" ? "cancelled" : "completed", 6),
		}));
		expect((await sf.complete(RUN)).state).toBe("completed");
		expect((await sf.cancel(RUN)).state).toBe("cancelled");
		expect(calls.map((c) => [c.method, c.path, c.auth])).toEqual([
			["POST", "/runs/r1/complete", "Bearer sf1.admin"],
			["DELETE", "/runs/r1", "Bearer sf1.admin"],
		]);
	});

	it("createLink asks for a fresh control link with the admin token, and returns its URL", async () => {
		const { sf, calls } = fake((c) => {
			const { screen_id } = c.body as Record<string, string>;
			return {
				status: 201,
				body: { url: `${BASE}/c/${screen_id}#token=sf1.new`, screen_id },
			};
		});
		expect(await sf.createLink(RUN, { screenId: "s1", name: "bob" })).toBe(
			`${BASE}/c/s1#token=sf1.new`,
		);
		expect(calls).toEqual([
			{
				method: "POST",
				path: "/runs/r1/links",
				query: {},
				auth: "Bearer sf1.admin",
				body: { screen_id: "s1", name: "bob" },
			},
		]);
	});

	it("turns a server error into a ScreenFarmError with code and status", async () => {
		const { sf } = fake(() => ({
			status: 409,
			body: { error: { code: "invalid_state", message: "Not now." } },
		}));
		const err = await sf.needsHuman(RUN, { reason: "x" }).catch((e) => e);
		expect(err).toBeInstanceOf(ScreenFarmError);
		expect(err).toMatchObject({
			code: "invalid_state",
			status: 409,
			message: "Not now.",
		});
	});

	it("needsHuman after a timeout keeps waiting on the same request", async () => {
		let state = "running";
		let timedOut = false;
		const { sf, calls, elapse } = fake((c) => {
			if (c.method === "POST") {
				// Core refuses needs_human → needs_human.
				if (state === "needs_human") {
					return {
						status: 409,
						body: { error: { code: "invalid_state", message: "No." } },
					};
				}
				state = "needs_human";
				return { body: view(state, 4) };
			}
			if (c.path.endsWith("/wait") && !timedOut) {
				elapse(Number(c.query.timeout_ms));
				return { body: view(state, 4) };
			}
			if (c.path.endsWith("/wait")) return { body: view("running", 5) };
			return { body: view(state, 4) };
		});
		const first = await sf
			.needsHuman(RUN, { reason: "x", timeoutMs: 1000 })
			.catch((e) => e);
		expect(first).toBeInstanceOf(NeedsHumanTimeoutError);

		timedOut = true;
		const run = await sf.needsHuman(RUN, { reason: "x" });
		expect(run.state).toBe("running");
		expect(
			calls.slice(2).map((c) => [c.method, c.path, c.query.version]),
		).toEqual([
			["POST", "/runs/r1/needs-human", undefined],
			["GET", "/runs/r1", undefined],
			["GET", "/runs/r1/wait", "4"],
		]);
	});

	it("still refuses invalid_state when the run isn't waiting for a human", async () => {
		const { sf } = fake((c) =>
			c.method === "POST"
				? {
						status: 409,
						body: { error: { code: "invalid_state", message: "Booting." } },
					}
				: { body: view("booting", 2) },
		);
		const err = await sf.needsHuman(RUN, { reason: "x" }).catch((e) => e);
		expect(err).toMatchObject({ code: "invalid_state", status: 409 });
	});

	it.each([Number.NaN, -1])(
		"refuses timeoutMs %s before calling the server",
		async (timeoutMs) => {
			const { sf, calls } = fake(() => ({ body: view("needs_human", 4) }));
			const err = await sf
				.needsHuman(RUN, { reason: "x", timeoutMs })
				.catch((e) => e);
			expect(err).toBeInstanceOf(TypeError);
			expect(calls).toEqual([]);
		},
	);

	it("rounds the long-poll timeout up to whole milliseconds", async () => {
		const { sf, calls, elapse } = fake((c) => {
			if (c.method === "GET") elapse(Number(c.query.timeout_ms));
			return { body: view("needs_human", 4) };
		});
		await sf
			.needsHuman(RUN, { reason: "x", timeoutMs: 1000.5 })
			.catch(() => {});
		expect(calls[1].query.timeout_ms).toBe("1001");
	});

	it("never follows redirects, so the token can't go elsewhere", async () => {
		const { sf, redirects } = fake(() => ({ body: view("running", 3) }));
		await sf.getRun(RUN);
		await sf.complete(RUN);
		expect(redirects).toEqual(["error", "error"]);
	});

	it("handles an error body that isn't JSON", async () => {
		const sf = new ScreenFarm({
			baseUrl: BASE,
			fetch: async () => new Response("<html>502</html>", { status: 502 }),
		});
		const err = await sf.getRun(RUN).catch((e) => e);
		expect(err).toBeInstanceOf(ScreenFarmError);
		expect(err).toMatchObject({ code: "http_error", status: 502 });
	});
});
