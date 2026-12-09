import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { bridge, HIGH_WATER } from "../src/pw.js";

/** The parts of a ws WebSocket that bridge() uses. */
class FakeWs extends EventEmitter {
	bufferedAmount = 0;
	isPaused = false;
	sent: string[] = [];
	callbacks: (() => void)[] = [];
	closedWith?: number;
	pause() {
		this.isPaused = true;
	}
	resume() {
		this.isPaused = false;
	}
	send(data: Buffer, _opts: { binary: false }, cb: () => void) {
		this.sent.push(data.toString());
		this.callbacks.push(cb);
	}
	close(code: number) {
		this.closedWith = code;
	}
}

/** The parts of a net.Socket that bridge() uses. */
class FakeSocket extends EventEmitter {
	paused = false;
	writeOk = true;
	written: string[] = [];
	destroyed = false;
	isPaused() {
		return this.paused;
	}
	pause() {
		this.paused = true;
	}
	resume() {
		this.paused = false;
	}
	cork() {}
	uncork() {}
	write(data: Buffer) {
		this.written.push(data.toString());
		return this.writeOk;
	}
	destroy() {
		this.destroyed = true;
	}
}

function pair(maxMessage?: number) {
	const ws = new FakeWs();
	const upstream = new FakeSocket();
	bridge(ws as unknown as WebSocket, upstream as unknown as Socket, maxMessage);
	return { ws, upstream };
}

describe("bridge", () => {
	it("stops reading from the browser while the agent is backed up, and resumes once it drains", () => {
		const { ws, upstream } = pair();
		ws.bufferedAmount = HIGH_WATER + 1;
		upstream.emit("data", Buffer.from("{}\0"));
		expect(upstream.paused).toBe(true);
		ws.callbacks[0]();
		expect(upstream.paused).toBe(true);
		ws.bufferedAmount = 0;
		ws.callbacks[0]();
		expect(upstream.paused).toBe(false);
	});

	it("stops reading from the agent while the browser is backed up, with one drain listener", () => {
		const { ws, upstream } = pair();
		upstream.writeOk = false;
		// ws still emits messages it had buffered before pause().
		for (const m of ["1", "2", "3"]) ws.emit("message", Buffer.from(m));
		expect(ws.isPaused).toBe(true);
		expect(upstream.listenerCount("drain")).toBe(1);
		upstream.emit("drain");
		expect(ws.isPaused).toBe(false);
		expect(upstream.written.join("")).toBe("1\0" + "2\0" + "3\0");
	});

	it("drops a message holding a NUL and every message after it, closing with 1007", () => {
		const { ws, upstream } = pair();
		ws.emit("message", Buffer.from("a\0b"));
		ws.emit("message", Buffer.from("c"));
		expect(ws.closedWith).toBe(1007);
		expect(upstream.written).toEqual([]);
	});

	it("drops the browser's socket when one message grows past the limit", () => {
		const { ws, upstream } = pair(8);
		upstream.emit("data", Buffer.from("12345"));
		upstream.emit("data", Buffer.from("6789"));
		expect(upstream.destroyed).toBe(true);
		expect(ws.sent).toEqual([]);
	});
});
