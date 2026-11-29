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
		fanout.push(ws, "f1");
		ws.bufferedAmount = MIB;
		fanout.push(ws, "f2");
		expect(ws.sent).toEqual(["f1", "f2"]);
	});

	it("skips frames for a slow socket and keeps only the newest", () => {
		const fanout = new Fanout();
		const ws = slowSocket();
		ws.bufferedAmount = MIB + 1;
		fanout.push(ws, "f1");
		fanout.push(ws, "f2");
		fanout.flush();
		expect(ws.sent).toEqual([]);

		ws.bufferedAmount = 0;
		fanout.flush();
		fanout.flush();
		expect(ws.sent).toEqual(["f2"]);
	});

	it("never sends an older frame after a newer one", () => {
		const fanout = new Fanout();
		const ws = slowSocket();
		ws.bufferedAmount = MIB + 1;
		fanout.push(ws, "f1");
		ws.bufferedAmount = 0;
		fanout.push(ws, "f2");
		fanout.flush();
		expect(ws.sent).toEqual(["f2"]);
	});

	it("keeps one slot per socket, and forgets a socket that left", () => {
		const fanout = new Fanout();
		const slow = slowSocket();
		const gone = slowSocket();
		const fast = slowSocket();
		slow.bufferedAmount = MIB + 1;
		gone.bufferedAmount = MIB + 1;
		for (const ws of [slow, gone, fast]) fanout.push(ws, "f1");
		fanout.forget(gone);
		slow.bufferedAmount = 0;
		gone.bufferedAmount = 0;
		fanout.flush();
		expect([slow.sent, gone.sent, fast.sent]).toEqual([["f1"], [], ["f1"]]);
	});
});
