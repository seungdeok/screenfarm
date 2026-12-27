import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer as createTcpServer, type Socket } from "node:net";
import type {
	Frame,
	Hello,
	HostMessage,
	HostRequest,
	Screen,
	ScreenDriver,
} from "@screenfarm/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { connectDeviceHost } from "../src/device-host.js";

const KEY = "k".repeat(40);
const HELLO: Hello = {
	type: "hello",
	ios: { available: true },
	android: { available: false, reason: "Missing adb." },
};

const listen = (
	server: Server | ReturnType<typeof createTcpServer>,
	port: number,
) =>
	new Promise<number>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () =>
			resolve((server.address() as AddressInfo).port),
		);
	});

/** A device host that checks the key like packages/device-host and sends `hello`. */
async function fakeHost(
	opts: {
		port?: number;
		key?: string;
		status?: number;
		first?: string;
		autoPong?: boolean;
		dropAfterHello?: boolean;
		/** Accepts the connection and never says anything. */
		silent?: boolean;
		/** Answers the server's requests after hello. */
		answer?: (req: HostRequest, send: (m: HostMessage) => void) => void;
	} = {},
) {
	const sockets: WebSocket[] = [];
	const attempts: number[] = [];
	const wss = new WebSocketServer({
		noServer: true,
		autoPong: opts.autoPong ?? true,
	});
	const server = createServer();
	server.on("upgrade", (req, socket, head) => {
		socket.on("error", () => socket.destroy());
		attempts.push(Date.now());
		if (opts.status) {
			socket.end(`HTTP/1.1 ${opts.status} Nope\r\nConnection: close\r\n\r\n`);
			return;
		}
		if (req.headers.authorization !== `Bearer ${opts.key ?? KEY}`) {
			socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
			return;
		}
		wss.handleUpgrade(req, socket, head, (ws) => {
			sockets.push(ws);
			if (!opts.silent) ws.send(opts.first ?? JSON.stringify(HELLO));
			if (opts.dropAfterHello) ws.close();
			const { answer } = opts;
			if (answer) {
				ws.on("message", (data) =>
					answer(JSON.parse(String(data)), (m) => ws.send(JSON.stringify(m))),
				);
			}
		});
	});
	const port = await listen(server, opts.port ?? 0);
	const stop = () =>
		new Promise<void>((done) => {
			for (const ws of sockets) ws.terminate();
			server.close(() => done());
		});
	stops.push(stop);
	return { port, sockets, attempts, stop };
}

/** Accepts TCP connections and never answers, like a host stuck mid-handshake. */
async function silentHost() {
	const conns: Socket[] = [];
	const ended: Socket[] = [];
	const server = createTcpServer((c) => {
		conns.push(c);
		c.on("close", () => ended.push(c)).resume();
	});
	const port = await listen(server, 0);
	stops.push(
		() =>
			new Promise<void>((done) => {
				for (const c of conns) c.destroy();
				server.close(() => done());
			}),
	);
	return { port, conns, ended };
}

/** A port nothing listens on. */
async function freePort(): Promise<number> {
	const host = await fakeHost();
	await host.stop();
	return host.port;
}

/** Waits without timers, so it works under fake timers too. */
async function until(check: () => boolean) {
	while (!check()) await new Promise((r) => setImmediate(r));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const closers: (() => void)[] = [];
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const close of closers.splice(0)) close();
	for (const stop of stops.splice(0)) await stop();
});

function connect(port: number, url = `ws://127.0.0.1:${port}`) {
	const log = { log: vi.fn(), error: vi.fn() };
	const host = connectDeviceHost({
		url,
		key: KEY,
		log,
		retryMs: { first: 20, max: 100 },
	});
	closers.push(host.close);
	const info = () => log.log.mock.calls.map(([l]) => String(l));
	const errors = () => log.error.mock.calls.map(([l]) => String(l));
	return { host, info, errors };
}

describe("connectDeviceHost", () => {
	it("reads hello and says in plain words which device screens the host can run", async () => {
		const fake = await fakeHost();
		const { info, errors } = connect(fake.port);
		await vi.waitFor(() => expect(info()).toHaveLength(1));
		expect(info()[0]).toBe(
			`Connected to the device host at ws://127.0.0.1:${fake.port}. iOS screens: ready. Android screens: not available. Missing adb.`,
		);
		expect(errors()).toEqual([]);
	});

	it("reconnects after the host restarts", async () => {
		const first = await fakeHost();
		const { info, errors } = connect(first.port);
		await vi.waitFor(() => expect(info()).toHaveLength(1));
		await first.stop();
		await vi.waitFor(() => expect(errors()[0]).toMatch(/Lost the device host/));
		const second = await fakeHost({ port: first.port });
		await vi.waitFor(() => expect(info()).toHaveLength(2));
		expect(second.sockets).toHaveLength(1);
	});

	it("says the key is wrong once, keeps trying, and never logs the key", async () => {
		const fake = await fakeHost({ key: "x".repeat(40) });
		const { info, errors } = connect(fake.port);
		await vi.waitFor(() => expect(fake.attempts.length).toBeGreaterThan(2));
		expect(errors()).toHaveLength(1);
		expect(errors()[0]).toMatch(/refused DEVICE_HOST_KEY/);
		expect([...info(), ...errors()].join("\n")).not.toContain(KEY);
	});

	it("says what HTTP status a host that isn't a device host answered with", async () => {
		const fake = await fakeHost({ status: 404 });
		const { errors } = connect(fake.port);
		await vi.waitFor(() => expect(errors()).toHaveLength(1));
		expect(errors()[0]).toMatch(/HTTP 404/);
	});

	it.each([
		["a message that isn't hello", JSON.stringify({ type: "frame" })],
		["text that isn't JSON", "hi"],
		[
			"a hello without a reason",
			JSON.stringify({ ...HELLO, android: { available: false } }),
		],
		[
			"a hello with a kind missing",
			JSON.stringify({ type: "hello", ios: { available: true } }),
		],
	])("drops a host whose first message is %s", async (_, first) => {
		const fake = await fakeHost({ first });
		const { info, errors } = connect(fake.port);
		await vi.waitFor(() => expect(fake.attempts.length).toBeGreaterThan(1));
		expect(errors()[0]).toMatch(/didn't say hello/);
		expect(info()).toEqual([]);
	});

	it("says the host can't be reached, then connects once it is up", async () => {
		const port = await freePort();
		const { info, errors } = connect(port);
		await vi.waitFor(() => expect(errors()).toHaveLength(1));
		expect(errors()[0]).toMatch(/Can't reach the device host/);
		await fakeHost({ port });
		await vi.waitFor(() => expect(info()).toHaveLength(1));
	});

	it("doesn't reset the backoff for a host that says hello and drops", async () => {
		const fake = await fakeHost({ dropAfterHello: true });
		connect(fake.port);
		await vi.waitFor(() => expect(fake.attempts.length).toBeGreaterThan(4));
		// Retries wait 20, 40, 80, then 100 ms: at least 240 ms by the fifth.
		expect(
			(fake.attempts[4] as number) - (fake.attempts[0] as number),
		).toBeGreaterThanOrEqual(230);
	});

	it("reports a URL ws refuses instead of throwing", async () => {
		const { errors } = connect(0, "ws://127.0.0.1:1/#x");
		expect(errors()).toHaveLength(1);
		expect(errors()[0]).toMatch(/fragment/);
	});

	it("stops trying after close", async () => {
		const port = await freePort();
		const { host, errors } = connect(port);
		await vi.waitFor(() => expect(errors()).toHaveLength(1));
		host.close();
		const fake = await fakeHost({ port });
		await sleep(200);
		expect(fake.attempts).toHaveLength(0);
	});

	it("closes cleanly while still connecting", async () => {
		const silent = await silentHost();
		const { host, info, errors } = connect(silent.port);
		await until(() => silent.conns.length === 1);
		host.close();
		await until(() => silent.ended.length === 1);
		await sleep(100);
		expect(silent.conns).toHaveLength(1);
		expect([...info(), ...errors()]).toEqual([]);
	});

	it("doesn't ping a host that hasn't finished the handshake", async () => {
		vi.useFakeTimers({
			toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
		});
		const silent = await silentHost();
		connect(silent.port);
		await until(() => silent.conns.length === 1);
		expect(() => vi.advanceTimersByTime(120_000)).not.toThrow();
	});

	it("drops a host that stops answering pings, and reconnects", async () => {
		vi.useFakeTimers({
			toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
		});
		const fake = await fakeHost({ autoPong: false });
		const { info, errors } = connect(fake.port);
		await until(() => info().length === 1);
		vi.advanceTimersByTime(30_000);
		vi.advanceTimersByTime(30_000);
		await until(() => errors().length === 1);
		expect(errors()[0]).toMatch(/Lost the device host/);
		vi.advanceTimersByTime(20);
		await until(() => info().length === 2);
	});
});

describe("the device screen drivers", () => {
	const FRAME: Frame = {
		data: "anBlZw==",
		metadata: {
			deviceWidth: 393,
			deviceHeight: 852,
			offsetTop: 0,
			pageScaleFactor: 1,
		},
	};
	const screen = (id: string, startUrl?: string) =>
		({ id, startUrl }) as Screen;

	/** A host that does what it is asked and remembers what that was. */
	async function obligingHost() {
		const requests: HostRequest[] = [];
		const fake = await fakeHost({
			answer: (req, send) => {
				requests.push(req);
				if (req.type === "stream" && req.on) {
					send({ type: "frame", screen: req.screen, frame: FRAME });
				}
				if ("id" in req) send({ type: "ok", id: req.id });
			},
		});
		const conn = connect(fake.port);
		await vi.waitFor(() => expect(conn.info()).toHaveLength(1));
		return { ...conn, fake, requests };
	}

	it("starts, streams, takes input on and stops a screen over the host's socket", async () => {
		const { host, requests } = await obligingHost();
		const ios = host.driver("ios");
		await ios.start(screen("s1", "https://example.com/"), () => {});
		const frames: Frame[] = [];
		const unstream = ios.stream("s1", (f) => frames.push(f));
		await vi.waitFor(() => expect(frames).toEqual([FRAME]));
		await ios.input("s1", { kind: "text", text: "hi" });
		unstream();
		await ios.stop("s1");
		expect(requests).toEqual([
			{
				type: "start",
				id: expect.any(Number),
				screen: "s1",
				kind: "ios",
				startUrl: "https://example.com/",
			},
			{ type: "stream", screen: "s1", on: true },
			{
				type: "input",
				id: expect.any(Number),
				screen: "s1",
				event: { kind: "text", text: "hi" },
			},
			{ type: "stream", screen: "s1", on: false },
			{ type: "stop", id: expect.any(Number), screen: "s1" },
		]);
	});

	it("asks the host for the screen's own kind", async () => {
		const { host, requests } = await obligingHost();
		await host.driver("android").start(screen("a1"), () => {});
		expect(requests).toEqual([
			{ type: "start", id: expect.any(Number), screen: "a1", kind: "android" },
		]);
	});

	it("fails a start with the host's reason", async () => {
		const fake = await fakeHost({
			answer: (req, send) => {
				if (req.type === "start") {
					send({ type: "error", id: req.id, message: "Missing adb." });
				}
			},
		});
		const { host, info } = connect(fake.port);
		await vi.waitFor(() => expect(info()).toHaveLength(1));
		await expect(
			host.driver("android").start(screen("a1"), () => {}),
		).rejects.toThrow("Missing adb.");
	});

	it("fails a start cleanly while the host isn't connected", async () => {
		const { host, errors } = connect(await freePort());
		await vi.waitFor(() => expect(errors()).toHaveLength(1));
		await expect(
			host.driver("ios").start(screen("s1"), () => {}),
		).rejects.toThrow(/device host .* isn't connected/);
	});

	it("ends the screens on a host that goes away, and says why", async () => {
		const { host, fake, errors } = await obligingHost();
		const exits: string[] = [];
		await host.driver("ios").start(screen("s1"), () => exits.push("s1"));
		await host.driver("android").start(screen("a1"), () => exits.push("a1"));
		await host.driver("ios").stop("s1");
		for (const ws of fake.sockets) ws.terminate();
		await vi.waitFor(() => expect(exits).toEqual(["a1"]));
		expect(errors()).toContain(
			`Android screen a1 ended: the connection to the device host at ws://127.0.0.1:${fake.port} dropped.`,
		);
	});

	it("fails a request that is waiting when the host goes away", async () => {
		const fake = await fakeHost({ answer: () => {} });
		const { host, info } = connect(fake.port);
		await vi.waitFor(() => expect(info()).toHaveLength(1));
		const start = host.driver("ios").start(screen("s1"), () => {});
		await vi.waitFor(() => expect(fake.sockets).toHaveLength(1));
		for (const ws of fake.sockets) ws.terminate();
		await expect(start).rejects.toThrow(/device host/);
	});

	it("ends a screen the host says stopped, with the host's reason", async () => {
		const { host, fake, errors } = await obligingHost();
		const exits: string[] = [];
		await host.driver("ios").start(screen("s1"), () => exits.push("s1"));
		const exit: HostMessage = {
			type: "exit",
			screen: "s1",
			reason: "The Simulator shut down.",
		};
		fake.sockets[0]?.send(JSON.stringify(exit));
		await vi.waitFor(() => expect(exits).toEqual(["s1"]));
		expect(errors()).toContain("iOS screen s1 ended: The Simulator shut down.");
	});

	it("resolves firstHello with the host's hello", async () => {
		const fake = await fakeHost();
		const { host } = connect(fake.port);
		expect(await host.firstHello).toEqual(HELLO);
	});

	it("resolves firstHello with nothing when the first try fails", async () => {
		const { host } = connect(await freePort());
		expect(await host.firstHello).toBeUndefined();
	});

	it("takes a later hello on the same connection as the newest, and says what changed", async () => {
		const fake = await fakeHost();
		const { host, info, errors } = connect(fake.port);
		expect(host.hello()).toBeUndefined();
		expect(await host.firstHello).toEqual(HELLO);
		expect(host.hello()).toEqual(HELLO);
		const ready: Hello = { ...HELLO, android: { available: true } };
		fake.sockets[0]?.send(JSON.stringify(ready));
		await vi.waitFor(() => expect(host.hello()).toEqual(ready));
		expect(info()[1]).toBe(
			`The device host at ws://127.0.0.1:${fake.port} says: iOS screens: ready. Android screens: ready.`,
		);
		expect(errors()).toEqual([]);
	});

	it("keeps the newest hello after a reconnect", async () => {
		const first = await fakeHost();
		const { host, info } = connect(first.port);
		await vi.waitFor(() => expect(info()).toHaveLength(1));
		await first.stop();
		const ready: Hello = { ...HELLO, android: { available: true } };
		await fakeHost({ port: first.port, first: JSON.stringify(ready) });
		await vi.waitFor(() => expect(host.hello()).toEqual(ready));
	});
});

describe("the first hello", () => {
	it("doesn't wait forever for a host that connects and says nothing", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const fake = await fakeHost({ silent: true });
		const { host, errors } = connect(fake.port);
		await until(() => {
			vi.advanceTimersByTime(1000);
			return errors().length > 0;
		});
		expect(errors()[0]).toBe(
			`The device host at ws://127.0.0.1:${fake.port} connected but didn't say hello within 10 seconds. Is DEVICE_HOST_URL the device host, and is it the same version as the server?`,
		);
		expect(await host.firstHello).toBeUndefined();
	});

	it("says when the host runs test screens", async () => {
		const fake = await fakeHost({
			first: JSON.stringify({ ...HELLO, test: true }),
		});
		const { info } = connect(fake.port);
		await vi.waitFor(() => expect(info()).toHaveLength(1));
		expect(info()[0]).toMatch(
			/Its screens are test screens: they show a test pattern, not a device\.$/,
		);
	});
});

describe("requests to the device host", () => {
	/** A host that takes requests and never answers. */
	async function deafHost() {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const requests: HostRequest[] = [];
		const fake = await fakeHost({ answer: (req) => requests.push(req) });
		const conn = connect(fake.port);
		await until(() => conn.info().length === 1);
		return { ...conn, requests };
	}

	it("gives up on a start after 120 seconds and stops the screen", async () => {
		const { host, requests } = await deafHost();
		const exits: string[] = [];
		const start = host
			.driver("ios")
			.start({ id: "s1" } as Screen, () => exits.push("s1"));
		const failed = expect(start).rejects.toThrow(
			"The device host didn't answer within 120 seconds.",
		);
		await until(() => requests.length === 1);
		vi.advanceTimersByTime(119_000);
		await new Promise((r) => setImmediate(r));
		expect(requests).toHaveLength(1);
		vi.advanceTimersByTime(1000);
		await failed;
		await until(() => requests.length === 2);
		expect(requests[1]).toMatchObject({ type: "stop", screen: "s1" });
		expect(exits).toEqual([]);
	});

	it.each([
		["stop", (d: ScreenDriver) => d.stop("s1")],
		["input", (d: ScreenDriver) => d.input("s1", { kind: "text", text: "x" })],
	])("gives up on %s after 10 seconds", async (_, call) => {
		const { host, requests } = await deafHost();
		const failed = expect(call(host.driver("ios"))).rejects.toThrow(
			"The device host didn't answer within 10 seconds.",
		);
		await until(() => requests.length === 1);
		vi.advanceTimersByTime(10_000);
		await failed;
	});
});

describe("messages from the device host", () => {
	async function streaming() {
		const fake = await fakeHost({
			answer: (req, send) => {
				if ("id" in req) send({ type: "ok", id: req.id });
			},
		});
		const conn = connect(fake.port);
		await vi.waitFor(() => expect(conn.info()).toHaveLength(1));
		const ios = conn.host.driver("ios");
		await ios.start({ id: "s1" } as Screen, () => {});
		const frames: unknown[] = [];
		ios.stream("s1", (f) => frames.push(f));
		const raw = (m: unknown) => fake.sockets[0]?.send(JSON.stringify(m));
		return { ...conn, frames, raw };
	}
	const metadata = {
		deviceWidth: 180,
		deviceHeight: 390,
		offsetTop: 0,
		pageScaleFactor: 1,
	};

	it("passes on only a frame's own fields, so a host can't set what viewers read", async () => {
		const { frames, raw } = await streaming();
		raw({
			type: "frame",
			screen: "s1",
			frame: {
				data: "anBlZw==",
				metadata: { ...metadata, extra: 1 },
				screenId: "someone-else",
				type: "run",
			},
		});
		await vi.waitFor(() =>
			expect(frames).toEqual([{ data: "anBlZw==", metadata }]),
		);
	});

	it("drops a frame for a screen it doesn't stream", async () => {
		const { frames, raw, errors } = await streaming();
		raw({ type: "frame", screen: "other", frame: { data: "x", metadata } });
		raw({ type: "frame", screen: "s1", frame: { data: "y", metadata } });
		await vi.waitFor(() => expect(frames).toEqual([{ data: "y", metadata }]));
		expect(errors()).toEqual([]);
	});

	it.each([
		{ type: "frame", screen: "s1", frame: { data: 1, metadata } },
		{
			type: "frame",
			screen: "s1",
			frame: { data: "x", metadata: { ...metadata, deviceWidth: "180" } },
		},
		{
			type: "frame",
			screen: "s1",
			frame: { data: "x", metadata: { ...metadata, offsetTop: null } },
		},
		{ type: "ok", id: "1" },
		{ type: "error", id: 1 },
		{ type: "exit", screen: "s1" },
		{ type: "hello", ios: { available: true } },
		{ type: "nonsense" },
		"text",
		null,
	])("drops and logs %j", async (bad) => {
		const { frames, raw, errors } = await streaming();
		raw(bad);
		await vi.waitFor(() =>
			expect(errors()).toEqual([
				expect.stringMatching(
					/^The device host at ws:\/\/127\.0\.0\.1:\d+ sent a message the server can't read\. Is it the same version as the server\?$/,
				),
			]),
		);
		expect(frames).toEqual([]);
	});
});

describe("stopping a device screen", () => {
	it("while it starts, fails the start, and a later drop doesn't end it again", async () => {
		const requests: HostRequest[] = [];
		let answerStart = () => {};
		const fake = await fakeHost({
			answer: (req, send) => {
				requests.push(req);
				if (req.type === "start") {
					answerStart = () => send({ type: "ok", id: req.id });
				} else if ("id" in req) send({ type: "ok", id: req.id });
			},
		});
		const { host, info } = connect(fake.port);
		await vi.waitFor(() => expect(info()).toHaveLength(1));
		const ios = host.driver("ios");
		const exits: string[] = [];
		const start = ios.start({ id: "s1" } as Screen, () => exits.push("s1"));
		await vi.waitFor(() => expect(requests).toHaveLength(1));
		await ios.stop("s1");
		answerStart();
		await expect(start).rejects.toThrow("stopped while it started");
		for (const ws of fake.sockets) ws.terminate();
		await sleep(50);
		expect(exits).toEqual([]);
		expect(requests.map((r) => r.type)).toEqual(["start", "stop"]);
	});

	it("after close does nothing and doesn't fail", async () => {
		const fake = await fakeHost({
			answer: (req, send) => {
				if ("id" in req) send({ type: "ok", id: req.id });
			},
		});
		const { host, info } = connect(fake.port);
		await vi.waitFor(() => expect(info()).toHaveLength(1));
		await host.driver("ios").start({ id: "s1" } as Screen, () => {});
		host.close();
		await expect(host.driver("ios").stop("s1")).resolves.toBeUndefined();
	});
});
