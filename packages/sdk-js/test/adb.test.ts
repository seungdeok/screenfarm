import { createServer, type Server } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { adbTunnel } from "../src/adb.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0)) await fn();
});

const listen = (server: Server) =>
	new Promise<number>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () =>
			resolve((server.address() as AddressInfo).port),
		);
	});

const until = async (check: () => boolean) => {
	for (let i = 0; i < 200 && !check(); i++) {
		await new Promise((r) => setTimeout(r, 10));
	}
	expect(check()).toBe(true);
};

interface FarmSocket {
	ws: WebSocket;
	received: () => Buffer;
}

/** A server with `/adb`: it records each socket, the URL it was opened with and what it received. */
async function fakeServer(opts: { status?: number; hold?: boolean } = {}) {
	const sockets: FarmSocket[] = [];
	const urls: string[] = [];
	/** Upgrades left unanswered with `hold`. */
	const held: Duplex[] = [];
	const wss = new WebSocketServer({ noServer: true });
	const server: Server = createServer();
	server.on("upgrade", (req, socket, head) => {
		socket.on("error", () => socket.destroy());
		urls.push(req.url ?? "");
		if (opts.hold) {
			held.push(socket);
			return;
		}
		if (opts.status) {
			socket.end(`HTTP/1.1 ${opts.status} Nope\r\nConnection: close\r\n\r\n`);
			return;
		}
		wss.handleUpgrade(req, socket, head, (ws) => {
			const got: Buffer[] = [];
			ws.on("message", (d) => got.push(d as Buffer));
			sockets.push({ ws, received: () => Buffer.concat(got) });
		});
	});
	const port = await listen(server);
	cleanup.push(() => {
		for (const ws of wss.clients) ws.terminate();
		for (const socket of held) socket.destroy();
		return new Promise((r) => server.close(r));
	});
	return {
		url: `ws://127.0.0.1:${port}/adb/s1?token=sf1.admin`,
		urls,
		held,
		sockets,
		/** Waits for the server's `i`th WebSocket. */
		socket: async (i = 0) => {
			await until(() => sockets.length > i);
			return sockets[i];
		},
	};
}

/** Connects to the tunnel the way `adb connect` does. */
async function adbClient(address: string) {
	const [host, port] = address.split(":");
	const socket: Socket = connect(Number(port), host);
	await new Promise((resolve, reject) => {
		socket.once("error", reject);
		socket.once("connect", resolve);
	});
	cleanup.push(() => socket.destroy());
	const received: Buffer[] = [];
	socket.on("data", (d: Buffer) => received.push(d));
	const closed = new Promise((r) => socket.once("close", r));
	return { socket, received: () => Buffer.concat(received), closed };
}

/** A tunnel to `url` that records `onError`, with adb connected to it. */
async function tunnelTo(url: string) {
	const errors: Error[] = [];
	const tunnel = await adbTunnel(url, { onError: (e) => errors.push(e) });
	cleanup.push(() => tunnel.close());
	return { tunnel, errors, adb: await adbClient(tunnel.address) };
}

describe("adbTunnel", () => {
	it("listens on loopback and pipes bytes both ways to connect_url", async () => {
		const farm = await fakeServer();
		const { tunnel, adb } = await tunnelTo(farm.url);
		expect(tunnel.address).toMatch(/^127\.0\.0\.1:\d+$/);
		const server = await farm.socket();

		adb.socket.write(Buffer.from("CNXN\x00\x01"));
		await until(() => server.received().equals(Buffer.from("CNXN\x00\x01")));
		server.ws.send(Buffer.from([0, 1, 2, 255]));
		await until(() => adb.received().equals(Buffer.from([0, 1, 2, 255])));
		expect(farm.urls).toEqual(["/adb/s1?token=sf1.admin"]);
	});

	it("sends bytes adb writes before the WebSocket is open", async () => {
		const farm = await fakeServer();
		const { adb } = await tunnelTo(farm.url);
		adb.socket.write("early");
		const server = await farm.socket();
		await until(() => server.received().toString() === "early");
	});

	it("opens one WebSocket per adb connection", async () => {
		const farm = await fakeServer();
		const { tunnel } = await tunnelTo(farm.url);
		await adbClient(tunnel.address);
		await farm.socket(1);
	});

	it("closes the adb connection when the server closes the WebSocket", async () => {
		const farm = await fakeServer();
		const { adb } = await tunnelTo(farm.url);
		(await farm.socket()).ws.close();
		await adb.closed;
	});

	it("closes the WebSocket when adb disconnects", async () => {
		const farm = await fakeServer();
		const { adb, errors } = await tunnelTo(farm.url);
		const { ws } = await farm.socket();
		const closed = new Promise((r) => ws.once("close", r));
		adb.socket.end();
		await closed;
		expect(errors).toEqual([]);
	});

	it("closes the adb connection and reports why when the server refuses the upgrade", async () => {
		const farm = await fakeServer({ status: 401 });
		const { adb, errors } = await tunnelTo(farm.url);
		await adb.closed;
		await until(() => errors.length === 1);
		expect(errors[0].message).toContain("401");
	});

	it("closes the adb connection and reports why when the server is unreachable", async () => {
		const gone = createServer();
		const port = await listen(gone);
		await new Promise((r) => gone.close(r));
		const { adb, errors } = await tunnelTo(
			`ws://127.0.0.1:${port}/adb/s1?token=t`,
		);
		await adb.closed;
		await until(() => errors.length === 1);
		expect(errors[0]).toMatchObject({ code: "ECONNREFUSED" });
	});

	it("drops the pending upgrade, and reports nothing, when adb leaves during the handshake", async () => {
		const farm = await fakeServer({ hold: true });
		const { adb, errors } = await tunnelTo(farm.url);
		await until(() => farm.held.length === 1);
		const dropped = new Promise((r) => farm.held[0].once("end", r));
		adb.socket.end();
		await dropped;
		await adb.closed;
		expect(errors).toEqual([]);
	});

	it("reports nothing when close() drops a pending handshake", async () => {
		const farm = await fakeServer({ hold: true });
		const { tunnel, adb, errors } = await tunnelTo(farm.url);
		await until(() => farm.held.length === 1);
		await tunnel.close();
		await adb.closed;
		await new Promise((r) => setImmediate(r));
		expect(errors).toEqual([]);
	});

	it("stops reading from the server while adb isn't reading", async () => {
		const farm = await fakeServer();
		const { adb } = await tunnelTo(farm.url);
		adb.socket.pause();
		const { ws } = await farm.socket();
		const mib = Buffer.alloc(1 << 20);
		for (let i = 0; i < 16; i++) ws.send(mib);
		let last = -1;
		await until(() => {
			const settled = ws.bufferedAmount === last;
			last = ws.bufferedAmount;
			return settled;
		});
		// Most of the 16 MiB is still queued on the server, not in the tunnel.
		expect(ws.bufferedAmount).toBeGreaterThan(8 << 20);
	});

	it("close() stops listening and drops live connections", async () => {
		const farm = await fakeServer();
		const { tunnel, adb } = await tunnelTo(farm.url);
		const { ws } = await farm.socket();
		const wsClosed = new Promise((r) => ws.once("close", r));
		await tunnel.close();
		await adb.closed;
		await wsClosed;
		const [host, port] = tunnel.address.split(":");
		const refused = await new Promise((r) => {
			const s = connect(Number(port), host);
			s.once("error", r);
			s.once("connect", () => r(null));
		});
		expect(refused).toMatchObject({ code: "ECONNREFUSED" });
	});

	it("rejects a URL that isn't ws: or wss:", async () => {
		await expect(
			adbTunnel("http://farm.example/adb/s1?token=t"),
		).rejects.toThrow(TypeError);
	});
});
