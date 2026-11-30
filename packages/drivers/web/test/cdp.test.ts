import { createHash } from "node:crypto";
import { once } from "node:events";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Cdp } from "../src/cdp.js";

/** A WebSocket server that accepts the upgrade, then never reads or replies. */
async function silentServer() {
	const sockets: Socket[] = [];
	const server = createServer((socket) => {
		sockets.push(socket);
		socket.once("data", (head) => {
			const key = /Sec-WebSocket-Key: (.+)\r\n/i.exec(String(head))?.[1] ?? "";
			const accept = createHash("sha1")
				.update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
				.digest("base64");
			socket.write(
				`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
			);
			socket.pause();
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	return {
		url: `ws://127.0.0.1:${port}/`,
		close: () => {
			for (const s of sockets) s.destroy();
			server.close();
		},
	};
}

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0)) c();
});

describe("Cdp", () => {
	it("fails a call that gets no reply in time, and forgets it", async () => {
		const stub = await silentServer();
		cleanups.push(stub.close);
		const cdp = await Cdp.connect(stub.url, 50);
		cleanups.push(() => cdp.close());
		const calls = Array.from({ length: 50 }, () =>
			cdp.send("Input.insertText", { text: "x".repeat(60 * 1024) }),
		);
		expect(cdp.pendingCount).toBe(50);
		for (const call of calls) {
			await expect(call).rejects.toThrow(
				"cdp Input.insertText: no reply in 50 ms",
			);
		}
		expect(cdp.pendingCount).toBe(0);
	});

	it("refuses calls at once while the socket is backed up, so its buffer stays bounded", async () => {
		const stub = await silentServer();
		cleanups.push(stub.close);
		const cdp = await Cdp.connect(stub.url, 60_000);
		cleanups.push(() => cdp.close());
		const text = "x".repeat(60 * 1024);
		let refused = 0;
		let maxBuffered = 0;
		// 30 MB at a peer that never reads: far more than the kernel buffers.
		for (let i = 0; i < 500; i++) {
			cdp.send("Input.insertText", { text }).catch((err: Error) => {
				if (err.message === "cdp backed up") refused++;
			});
			maxBuffered = Math.max(maxBuffered, cdp.bufferedAmount);
			await new Promise(setImmediate);
		}
		expect(refused).toBeGreaterThan(0);
		expect(maxBuffered).toBeLessThanOrEqual(4 * 1024 * 1024 + 64 * 1024);
	});
});
