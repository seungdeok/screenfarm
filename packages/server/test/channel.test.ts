import { type ChannelMessage, MAX_CHANNEL_BYTES } from "@screenfarm/core";
import { describe, expect, it, vi } from "vitest";
import { Channel } from "../src/channel.js";

/** A channel whose frames and messages to the host are kept. */
function channel() {
	const frames: Uint8Array[] = [];
	const told: ChannelMessage[] = [];
	const closed = vi.fn();
	const c = new Channel(5, {
		send(frame, done) {
			frames.push(frame);
			done();
		},
		tell: (m) => told.push(m),
		closed,
	});
	return { c, frames, told, closed };
}

describe("Channel", () => {
	it("sends what is written in frames of at most 1 MiB", () => {
		const { c, frames } = channel();
		c.write(new Uint8Array((1 << 20) + 10));
		expect(frames.map((f) => f.length)).toEqual([1 << 20, 4 + 14]);
		expect([...frames[0].subarray(0, 4)]).toEqual([0, 0, 0, 5]);
	});

	it("sends each frame of a large write only once the one before is sent", async () => {
		const sent: (() => void)[] = [];
		const c = new Channel(5, {
			send: (_frame, done) => sent.push(() => done()),
			tell: () => {},
			closed: () => {},
		});
		const written = vi.fn();
		c.write(new Uint8Array(MAX_CHANNEL_BYTES * 3), written);
		for (let i = 1; i <= 3; i++) {
			expect(sent).toHaveLength(i);
			sent[i - 1]();
		}
		await vi.waitFor(() => expect(written).toHaveBeenCalled());
	});

	it("holds back writes while the host asks it to pause", async () => {
		const { c } = channel();
		const written = vi.fn();
		c.message({ type: "pause", channel: 5 });
		c.write(Buffer.from("a"), written);
		await new Promise((r) => setTimeout(r, 20));
		expect(written).not.toHaveBeenCalled();
		c.message({ type: "resume", channel: 5 });
		await vi.waitFor(() => expect(written).toHaveBeenCalled());
	});

	it("lets a held write finish when the channel closes", async () => {
		for (const close of ["host", "server"]) {
			const { c, closed } = channel();
			c.on("error", () => {});
			const written = vi.fn();
			c.message({ type: "pause", channel: 5 });
			c.write(Buffer.from("a"), written);
			if (close === "host") {
				c.message({ type: "close", channel: 5 });
				c.resume();
			} else {
				c.destroy();
			}
			await vi.waitFor(() => expect(written).toHaveBeenCalled());
			await vi.waitFor(() => expect(closed).toHaveBeenCalled());
		}
	});

	it("asks the host to pause while its reader is behind, and to resume once it reads", async () => {
		const { c, told } = channel();
		const mib = new Uint8Array(1 << 20);
		c.received(mib);
		c.received(mib);
		expect(told).toEqual([{ type: "pause", channel: 5 }]);
		while (c.read() !== null);
		await vi.waitFor(() =>
			expect(told).toEqual([
				{ type: "pause", channel: 5 },
				{ type: "resume", channel: 5 },
			]),
		);
	});

	it("closes, and tells the host, when more than 8 MiB waits to be read", () => {
		const { c, told, closed } = channel();
		for (let i = 0; i < 9; i++) c.received(new Uint8Array(1 << 20));
		expect(c.destroyed).toBe(true);
		expect(told).toContainEqual({ type: "close", channel: 5 });
		expect(closed).toHaveBeenCalled();
	});

	it("ends when the host closes it, without telling the host again", async () => {
		const { c, told, closed } = channel();
		c.received(Buffer.from("last"));
		c.message({ type: "close", channel: 5 });
		const read: Buffer[] = [];
		for await (const chunk of c) read.push(chunk);
		expect(Buffer.concat(read).toString()).toBe("last");
		await vi.waitFor(() => expect(closed).toHaveBeenCalled());
		expect(told).not.toContainEqual({ type: "close", channel: 5 });
	});
});
