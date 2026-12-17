import { once } from "node:events";
import { type AddressInfo, createServer, type Socket } from "node:net";
import {
	type ChannelMessage,
	channelFrame,
	readChannelFrame,
} from "@screenfarm/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { Channels } from "../src/channels.js";

const closers: (() => void)[] = [];
afterEach(() => {
	for (const close of closers.splice(0)) close();
});

/** A TCP server on loopback, and the sockets it took. */
async function port(onSocket: (socket: Socket) => void = () => {}) {
	const sockets: Socket[] = [];
	const tcp = createServer((socket) => {
		sockets.push(socket);
		onSocket(socket);
	});
	tcp.listen(0, "127.0.0.1");
	await once(tcp, "listening");
	closers.push(() => {
		tcp.close();
		for (const socket of sockets) socket.destroy();
	});
	return { number: (tcp.address() as AddressInfo).port, sockets };
}

/** Channels on a fake WebSocket whose `bufferedAmount` a test sets. */
function channels() {
	const ws = {
		readyState: 1,
		OPEN: 1,
		bufferedAmount: 0,
		/** Bytes sent on each channel. */
		sent: new Map<number, number>(),
		send(frame: Uint8Array) {
			const read = readChannelFrame(frame);
			if (!read) return;
			ws.sent.set(
				read.channel,
				(ws.sent.get(read.channel) ?? 0) + read.bytes.length,
			);
		},
	};
	const told: ChannelMessage[] = [];
	const c = new Channels(ws as unknown as WebSocket, (m) => told.push(m));
	closers.push(() => c.closeAll());
	return { c, ws, told };
}

describe("Channels", () => {
	it("answers an open that a stop cuts short", async () => {
		const wda = await port();
		const { c } = channels();
		const opened = c.connect("s1", 1, "wda", wda.number);
		c.closeScreen("s1");
		await expect(opened).resolves.toBe(
			"The channel was closed while it opened.",
		);
	});

	it("stops reading a port while the WebSocket holds too much, and reads again once it has room", async () => {
		const wda = await port();
		const { c, ws } = channels();
		expect(await c.connect("s1", 1, "wda", wda.number)).toBeUndefined();
		await vi.waitFor(() => expect(wda.sockets).toHaveLength(1));
		ws.bufferedAmount = 2 << 20;
		wda.sockets[0].write("a");
		await vi.waitFor(() => expect(ws.sent.get(1)).toBe(1));
		wda.sockets[0].write("b");
		await new Promise((r) => setTimeout(r, 100));
		expect(ws.sent.get(1)).toBe(1);
		ws.bufferedAmount = 0;
		await vi.waitFor(() => expect(ws.sent.get(1)).toBe(2));
	});

	it("stops reading a port while the server asks it to", async () => {
		const wda = await port();
		const { c, ws } = channels();
		await c.connect("s1", 1, "wda", wda.number);
		await vi.waitFor(() => expect(wda.sockets).toHaveLength(1));
		c.message({ type: "pause", channel: 1 });
		wda.sockets[0].write("a");
		await new Promise((r) => setTimeout(r, 100));
		expect(ws.sent.get(1)).toBeUndefined();
		c.message({ type: "resume", channel: 1 });
		await vi.waitFor(() => expect(ws.sent.get(1)).toBe(1));
	});

	it("asks the server to pause when a port doesn't read, and closes the channel past 8 MiB", async () => {
		const wda = await port((socket) => socket.pause());
		const { c, told } = channels();
		await c.connect("s1", 1, "wda", wda.number);
		const mib = new Uint8Array(1 << 20);
		for (let i = 0; i < 64 && !told.some((m) => m.type === "close"); i++) {
			c.received(channelFrame(1, mib));
		}
		expect(told).toEqual([
			{ type: "pause", channel: 1 },
			{ type: "close", channel: 1 },
		]);
	});

	it("tells the server to resume once a paused port has read what it held", async () => {
		let reader: Socket | undefined;
		const wda = await port((socket) => {
			reader = socket;
			socket.pause();
		});
		const { c, told } = channels();
		await c.connect("s1", 1, "wda", wda.number);
		const mib = new Uint8Array(1 << 20);
		for (let i = 0; i < 64 && told.length === 0; i++) {
			c.received(channelFrame(1, mib));
		}
		expect(told).toEqual([{ type: "pause", channel: 1 }]);
		reader?.resume();
		await vi.waitFor(() =>
			expect(told).toContainEqual({ type: "resume", channel: 1 }),
		);
	});
});
