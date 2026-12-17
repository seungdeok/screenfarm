import { describe, expect, it } from "vitest";
import { channelFrame, readChannelFrame } from "../src/channel.js";

describe("channel frames", () => {
	it("carry the channel number big-endian, then the bytes", () => {
		const frame = channelFrame(0x01020304, new Uint8Array([9, 8]));
		expect([...frame]).toEqual([1, 2, 3, 4, 9, 8]);
		expect(readChannelFrame(frame)).toEqual({
			channel: 0x01020304,
			bytes: new Uint8Array([9, 8]),
		});
	});

	it("read a frame inside a larger buffer", () => {
		const big = new Uint8Array([7, 0, 0, 0, 5, 1]);
		expect(readChannelFrame(big.subarray(1))).toEqual({
			channel: 5,
			bytes: new Uint8Array([1]),
		});
	});

	it("are refused when shorter than the channel number", () => {
		expect(readChannelFrame(new Uint8Array(3))).toBeUndefined();
	});
});
