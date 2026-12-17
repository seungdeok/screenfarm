import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer as createTcpServer, type Socket } from "node:net";
import type { Hello } from "@screenfarm/core";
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
			ws.send(opts.first ?? JSON.stringify(HELLO));
			if (opts.dropAfterHello) ws.close();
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
