import { describe, expect, it } from "vitest";
import { Fanout } from "../src/fanout.js";

const MIB = 1024 * 1024;

/** A socket whose send buffer the test fills and drains by hand. */
function slowSocket() {
	return {
		bufferedAmount: 0,
		sent: [] as string[],
		send(data: string) {
			this.sent.push(data);
		},
	};
}

describe("Fanout", () => {
	it("sends at once while the buffer is under 1 MiB", () => {
		const fanout = new Fanout();
		const ws = slowSocket();
		fanout.push(ws, "s1", "f1");
		ws.bufferedAmount = MIB;
		fanout.push(ws, "s1", "f2");
		expect(ws.sent).toEqual(["f1", "f2"]);
	});

	it("skips frames for a slow socket and keeps only the newest", () => {
		const fanout = new Fanout();
		const ws = slowSocket();
		ws.bufferedAmount = MIB + 1;
		fanout.push(ws, "s1", "f1");
		fanout.push(ws, "s1", "f2");
		fanout.flush();
		expect(ws.sent).toEqual([]);

		ws.bufferedAmount = 0;
		fanout.flush();
		fanout.flush();
		expect(ws.sent).toEqual(["f2"]);
	});

	it("never sends an older frame of a screen after a newer one", () => {
		const fanout = new Fanout();
		const ws = slowSocket();
		ws.bufferedAmount = MIB + 1;
		fanout.push(ws, "s1", "f1");
		ws.bufferedAmount = 0;
		fanout.push(ws, "s1", "f2");
		fanout.flush();
		expect(ws.sent).toEqual(["f2"]);
	});

	it("keeps the newest frame of every screen on one slow socket", () => {
		const fanout = new Fanout();
		const board = slowSocket();
		board.bufferedAmount = MIB + 1;
		fanout.push(board, "s1", "s1-old");
		// A static screen: its only frame.
		fanout.push(board, "s2", "s2-only");
		fanout.push(board, "s1", "s1-new");

		board.bufferedAmount = 0;
		fanout.flush();
		expect(board.sent).toEqual(["s1-new", "s2-only"]);
		fanout.flush();
		expect(board.sent).toHaveLength(2);
	});

	it("keeps slots per socket, and forgets a socket that left", () => {
		const fanout = new Fanout();
		const slow = slowSocket();
		const gone = slowSocket();
		const fast = slowSocket();
		slow.bufferedAmount = MIB + 1;
		gone.bufferedAmount = MIB + 1;
		for (const ws of [slow, gone, fast]) fanout.push(ws, "s1", "f1");
		fanout.forget(gone);
		slow.bufferedAmount = 0;
		gone.bufferedAmount = 0;
		fanout.flush();
		expect([slow.sent, gone.sent, fast.sent]).toEqual([["f1"], [], ["f1"]]);
	});
});
