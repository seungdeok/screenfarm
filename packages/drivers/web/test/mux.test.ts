import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { readFrames } from "../src/frames.js";
import { Mux } from "../src/mux.js";

// biome-ignore lint/suspicious/noExplicitAny: test reads arbitrary JSON.
type Json = any;

const tick = () => new Promise(setImmediate);
const NO_SESSION = {
	code: -32001,
	message: "Session with given id not found.",
};

/** A mux over a fake browser pipe, with helpers to play both sides. */
function setup() {
	const toBrowser = new PassThrough();
	const fromBrowser = new PassThrough();
	const browserGot: Json[] = [];
	readFrames(toBrowser, (t) => browserGot.push(JSON.parse(t)));
	const mux = new Mux(toBrowser, fromBrowser, [
		{ method: "Browser.setDownloadBehavior", params: { behavior: "deny" } },
	]);
	const browser = (msg: Json) => fromBrowser.write(`${JSON.stringify(msg)}\0`);
	const client = (agent: boolean) => {
		const socket = mux.open(agent);
		const got: Json[] = [];
		readFrames(socket, (t) => got.push(JSON.parse(t)));
		return {
			got,
			socket,
			send: (msg: Json) => socket.write(`${JSON.stringify(msg)}\0`),
		};
	};
	/** A driver that attached session "D" to target "T". */
	const driverOnT = async () => {
		const driver = client(false);
		driver.send({
			id: 1,
			method: "Target.attachToTarget",
			params: { targetId: "T" },
		});
		await tick();
		const { id } = browserGot.at(-1);
		// Chromium sends the event before the reply.
		browser({
			method: "Target.attachedToTarget",
			params: { sessionId: "D", targetInfo: { targetId: "T" } },
		});
		browser({ id, result: { sessionId: "D" } });
		await tick();
		return driver;
	};
	return { mux, browser, browserGot, client, driverOnT, fromBrowser };
}

describe("Mux", () => {
	it("gives each call a pipe-wide id and returns the reply with the caller's", async () => {
		const { browser, browserGot, client } = setup();
		const driver = client(false);
		const agent = client(true);
		driver.send({ id: 1, method: "Browser.getVersion" });
		agent.send({ id: 1, method: "Browser.getVersion" });
		await tick();
		const [a, b] = browserGot.map((m) => m.id);
		expect(a).not.toBe(b);
		browser({ id: b, result: { who: "agent" } });
		browser({ id: a, result: { who: "driver" } });
		await tick();
		expect(driver.got).toEqual([{ id: 1, result: { who: "driver" } }]);
		expect(agent.got).toEqual([{ id: 1, result: { who: "agent" } }]);
	});

	it("sends a session's messages only to the client that attached it", async () => {
		const { browser, client, driverOnT } = setup();
		const driver = await driverOnT();
		const agent = client(true);
		// An auto-attached session is the agent's.
		browser({
			method: "Target.attachedToTarget",
			params: { sessionId: "A", targetInfo: { targetId: "T" } },
		});
		browser({
			method: "Page.screencastFrame",
			params: { sessionId: 1 },
			sessionId: "D",
		});
		browser({ method: "Page.loadEventFired", params: {}, sessionId: "A" });
		browser({ method: "Target.targetInfoChanged", params: {} });
		await tick();
		expect(driver.got.map((m) => m.method ?? "reply")).toEqual([
			"Target.attachedToTarget",
			"reply",
			"Page.screencastFrame",
			"Target.targetInfoChanged",
		]);
		expect(agent.got.map((m) => m.method)).toEqual([
			"Target.attachedToTarget",
			"Page.loadEventFired",
			"Target.targetInfoChanged",
		]);
	});

	it("tells an agent's auto-attach from the driver's attach to the same target (#153)", async () => {
		// A popup: the driver attaches to it while the agent's auto-attach does
		// too. Both events come before the driver's reply, in either order.
		for (const agentFirst of [true, false]) {
			const { browser, browserGot, client } = setup();
			const driver = client(false);
			const agent = client(true);
			driver.send({
				id: 1,
				method: "Target.attachToTarget",
				params: { targetId: "P" },
			});
			await tick();
			const { id } = browserGot.at(-1);
			const attached = (sessionId: string) =>
				browser({
					method: "Target.attachedToTarget",
					params: { sessionId, targetInfo: { targetId: "P" } },
				});
			if (agentFirst) attached("A");
			attached("D");
			if (!agentFirst) attached("A");
			browser({ method: "Inspector.workerScriptLoaded", sessionId: "A" });
			browser({ id, result: { sessionId: "D" } });
			await tick();
			expect(driver.got.map((m) => m.params?.sessionId ?? "reply")).toEqual([
				"D",
				"reply",
			]);
			expect(agent.got.map((m) => m.method)).toEqual([
				"Target.attachedToTarget",
				"Inspector.workerScriptLoaded",
			]);
			expect(agent.got[0].params.sessionId).toBe("A");
		}
	});

	it("gives a held auto-attach to the agent it was for, even after a failed attach or that agent leaving", async () => {
		const { browser, browserGot, client } = setup();
		const driver = client(false);
		const attach = async () => {
			driver.send({
				id: 1,
				method: "Target.attachToTarget",
				params: { targetId: "P" },
			});
			await tick();
			return browserGot.at(-1).id;
		};
		const autoAttached = (sessionId: string) =>
			browser({
				method: "Target.attachedToTarget",
				params: { sessionId, targetInfo: { targetId: "P" } },
			});
		const failed = { code: -32000, message: "No target with given id found" };

		// The attach fails: the held session is still the agent's.
		const first = client(true);
		let id = await attach();
		autoAttached("A1");
		browser({ id, error: failed });
		await tick();
		expect(first.got.map((m) => m.params?.sessionId)).toEqual(["A1"]);

		// The agent leaves while its session is held, and a new one comes in
		// before the reply: the session is detached, not handed on.
		id = await attach();
		autoAttached("A2");
		first.socket.destroy();
		await tick();
		for (const m of browserGot.filter(
			(m) => m.method === "Target.setAutoAttach",
		)) {
			browser({ id: m.id, result: {} });
		}
		await tick();
		const next = client(true);
		browserGot.length = 0;
		browser({ id, error: failed });
		await tick();
		expect(next.got).toEqual([]);
		expect(browserGot).toContainEqual(
			expect.objectContaining({
				method: "Target.detachFromTarget",
				params: { sessionId: "A2" },
			}),
		);
	});

	it("holds an auto-attach while any attach to its target is pending, and no longer", async () => {
		const { browser, browserGot, client } = setup();
		const driver = client(false);
		const agent = client(true);
		for (const id of [1, 2]) {
			driver.send({
				id,
				method: "Target.attachToTarget",
				params: { targetId: "P" },
			});
		}
		await tick();
		const [first, second] = browserGot.map((m) => m.id);
		const autoAttached = (sessionId: string) =>
			browser({
				method: "Target.attachedToTarget",
				params: { sessionId, targetInfo: { targetId: "P" } },
			});
		browser({ id: first, error: { code: -32000, message: "failed" } });
		autoAttached("X");
		await tick();
		expect(agent.got).toEqual([]);
		browser({ id: second, result: { sessionId: "D" } });
		await tick();
		expect(agent.got.map((m) => m.params.sessionId)).toEqual(["X"]);
		// No attach to P is left: the next one isn't held.
		autoAttached("Y");
		await tick();
		expect(agent.got.map((m) => m.params.sessionId)).toEqual(["X", "Y"]);
	});

	it("routes events as fast with every attach a client may have pending as with none", async () => {
		const { browser, client } = setup();
		const driver = client(false);
		const agent = client(true);
		const n = 10_000;
		/** How long `n` auto-attach events take to reach the agent. */
		const route = async (tag: string) => {
			const start = performance.now();
			const before = agent.got.length;
			for (let i = 0; i < n; i++) {
				browser({
					method: "Target.attachedToTarget",
					params: {
						sessionId: `${tag}${i}`,
						targetInfo: { targetId: "other" },
					},
				});
			}
			while (agent.got.length < before + n) await tick();
			return performance.now() - start;
		};
		const idle = await route("a");
		for (const c of [driver, agent]) {
			for (let id = 1; id < n; id++) {
				c.send({
					id,
					method: "Target.attachToTarget",
					params: { targetId: `T${id}` },
				});
			}
		}
		await tick();
		// Scanning every pending call per event made this about 10 times slower.
		expect(await route("b")).toBeLessThan(idle * 3);
	});

	it("doesn't hold an attach event without a session, or browser-level events after it", async () => {
		const { browser, client } = setup();
		const driver = client(false);
		const agent = client(true);
		driver.send({
			id: 1,
			method: "Target.attachToTarget",
			params: { targetId: "P" },
		});
		await tick();
		browser({
			method: "Target.attachedToTarget",
			params: { targetInfo: { targetId: "P" } },
		});
		browser({ method: "Target.targetInfoChanged", params: {} });
		await tick();
		// Both pass straight through; nothing waits for the attach's reply.
		expect(agent.got.map((m) => m.method)).toEqual([
			"Target.attachedToTarget",
			"Target.targetInfoChanged",
		]);
	});

	it("gives each of two attaches to the same target its own session", async () => {
		const { browser, browserGot, client } = setup();
		const driver = client(false);
		const agent = client(true);
		for (const c of [driver, agent]) {
			c.send({
				id: 1,
				method: "Target.attachToTarget",
				params: { targetId: "P" },
			});
		}
		await tick();
		const [d, a] = browserGot.map((m) => m.id);
		for (const sessionId of ["D", "A"]) {
			browser({
				method: "Target.attachedToTarget",
				params: { sessionId, targetInfo: { targetId: "P" } },
			});
		}
		browser({ id: a, result: { sessionId: "A" } });
		browser({ id: d, result: { sessionId: "D" } });
		await tick();
		for (const [c, s] of [
			[driver, "D"],
			[agent, "A"],
		] as const) {
			expect(c.got).toEqual([
				expect.objectContaining({
					params: expect.objectContaining({ sessionId: s }),
				}),
				{ id: 1, result: { sessionId: s } },
			]);
		}
	});

	it("doesn't let an agent name the driver's session", async () => {
		const { browser, browserGot, client, driverOnT } = setup();
		await driverOnT();
		const agent = client(true);
		browserGot.length = 0;
		agent.send({ id: 1, method: "Runtime.evaluate", sessionId: "D" });
		agent.send({
			id: 2,
			method: "Target.detachFromTarget",
			params: { sessionId: "D" },
		});
		// By target id, before the agent has a session on it.
		agent.send({
			id: 3,
			method: "Target.detachFromTarget",
			params: { targetId: "T" },
		});
		await tick();
		expect(browserGot).toEqual([]);
		expect(agent.got).toEqual(
			[1, 2, 3].map((id) => ({ id, error: NO_SESSION })),
		);

		// With a session of its own on the target, that one is detached.
		browser({
			method: "Target.attachedToTarget",
			params: { sessionId: "A", targetInfo: { targetId: "T" } },
		});
		await tick();
		agent.send({
			id: 4,
			method: "Target.detachFromTarget",
			params: { targetId: "T" },
		});
		await tick();
		expect(browserGot.map((m) => [m.method, m.params])).toEqual([
			["Target.detachFromTarget", { sessionId: "A" }],
		]);
	});

	it("passes an agent's calls on its own sessions, and maps a call by target id to its own session", async () => {
		const { browser, browserGot, client, driverOnT } = setup();
		await driverOnT();
		const agent = client(true);
		browser({
			method: "Target.attachedToTarget",
			params: { sessionId: "A", targetInfo: { targetId: "T" } },
		});
		await tick();
		browserGot.length = 0;
		agent.send({ id: 1, method: "Runtime.evaluate", sessionId: "A" });
		agent.send({
			id: 2,
			method: "Target.sendMessageToTarget",
			params: { targetId: "T", message: "{}" },
		});
		agent.send({ id: 3, method: "Target.detachFromTarget", params: {} });
		await tick();
		expect(browserGot.map((m) => [m.method, m.sessionId, m.params])).toEqual([
			["Runtime.evaluate", "A", undefined],
			[
				"Target.sendMessageToTarget",
				undefined,
				{ sessionId: "A", message: "{}" },
			],
		]);
		expect(agent.got.at(-1)).toEqual({ id: 3, error: NO_SESSION });
	});

	it("closes a client with too many unanswered calls", async () => {
		const { client } = setup();
		const agent = client(true);
		for (let id = 1; id <= 10_001; id++) {
			agent.send({ id, method: "Browser.getVersion" });
		}
		await new Promise((r) => setTimeout(r, 50));
		expect(agent.socket.destroyed).toBe(true);
	});

	it("cuts off an agent that doesn't read", async () => {
		const { browser, mux } = setup();
		const agent = mux.open(true);
		const big = "x".repeat(40 * 1024 * 1024);
		browser({ method: "Target.targetInfoChanged", params: { big } });
		browser({ method: "Target.targetInfoChanged", params: { big } });
		await new Promise((r) => setTimeout(r, 50));
		expect(agent.destroyed).toBe(true);
	});

	it("cleans up what a replaced agent still had on its way, and gives the new one none of it", async () => {
		const { browser, browserGot, client } = setup();
		const first = client(true);
		first.send({ id: 1, method: "Target.createBrowserContext" });
		first.send({
			id: 2,
			method: "Target.setAutoAttach",
			params: { autoAttach: true },
		});
		await tick();
		const create = browserGot[0].id;
		const second = client(true);
		await tick();
		const settle = browserGot.find(
			(m) =>
				m.method === "Target.setAutoAttach" && m.params.autoAttach === false,
		).id;
		browserGot.length = 0;
		// Late: the old context's reply, and an auto-attach from before the undo.
		browser({ id: create, result: { browserContextId: "C" } });
		browser({
			method: "Target.attachedToTarget",
			params: { sessionId: "OLD", targetInfo: { targetId: "T" } },
		});
		browser({ id: settle, result: {} });
		// After the undo, an auto-attach is the new agent's.
		browser({
			method: "Target.attachedToTarget",
			params: { sessionId: "NEW", targetInfo: { targetId: "T" } },
		});
		await tick();
		expect(browserGot.map((m) => [m.method, m.params])).toEqual([
			["Target.disposeBrowserContext", { browserContextId: "C" }],
			["Target.detachFromTarget", { sessionId: "OLD" }],
		]);
		expect(second.got.map((m) => m.params?.sessionId)).toEqual(["NEW"]);
		expect(first.got).toEqual([]);
	});

	it("lets a new agent replace the one before it, and closes a client that sends garbage", async () => {
		const { client } = setup();
		const first = client(true);
		const second = client(true);
		await tick();
		expect(first.socket.destroyed).toBe(true);
		expect(second.socket.destroyed).toBe(false);
		const bad = client(false);
		bad.send("not a call");
		await tick();
		expect(bad.socket.destroyed).toBe(true);
	});

	it("undoes what an agent left on the shared connection when it leaves", async () => {
		const { browser, browserGot, client } = setup();
		const agent = client(true);
		agent.send({ id: 1, method: "Target.createBrowserContext" });
		await tick();
		browser({ id: browserGot[0].id, result: { browserContextId: "C" } });
		browser({
			method: "Target.attachedToTarget",
			params: { sessionId: "A", targetInfo: { targetId: "T" } },
		});
		await tick();
		browserGot.length = 0;
		agent.socket.destroy();
		await tick();
		expect(browserGot.map((m) => [m.method, m.params])).toEqual([
			["Target.detachFromTarget", { sessionId: "A" }],
			["Target.disposeBrowserContext", { browserContextId: "C" }],
			[
				"Target.setAutoAttach",
				{ autoAttach: false, waitForDebuggerOnStart: false },
			],
			["Target.setDiscoverTargets", { discover: false }],
			["Fetch.disable", {}],
			["Browser.resetPermissions", {}],
			["Security.setIgnoreCertificateErrors", { ignore: false }],
			["Browser.setDownloadBehavior", { behavior: "deny" }],
		]);
	});

	it("closes every client when the browser's pipe closes", async () => {
		const { client, fromBrowser } = setup();
		const driver = client(false);
		const agent = client(true);
		fromBrowser.destroy();
		await tick();
		expect(driver.socket.destroyed).toBe(true);
		expect(agent.socket.destroyed).toBe(true);
	});
});
