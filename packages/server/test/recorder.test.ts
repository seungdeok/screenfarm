import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Recorder } from "../src/recorder.js";
import { colorOf, FFMPEG, jpeg, probe } from "./ffmpeg.js";
import { FakeDriver } from "./harness.js";

const recorders: Recorder[] = [];
afterEach(() => {
	for (const r of recorders.splice(0)) r.close();
});

const RED = jpeg("red");
const BLUE = jpeg("blue");
/** Seconds of s1's recording so far: its finished fragments. */
const recorded = (recorder: Recorder) => {
	const parts = recorder.recording("s1");
	return parts ? probe(Buffer.concat(parts)).duration : 0;
};
const reddish = (c: number[]) => c[0] > 150 && c[2] < 100;
const bluish = (c: number[]) => c[2] > 150 && c[0] < 100;

function setup(
	opts: { ffmpeg?: string; maxBytes?: number; now?: () => number } = {},
) {
	const driver = new FakeDriver();
	const recorder = new Recorder({
		ffmpeg: FFMPEG,
		now: Date.now,
		maxBytes: 256 * 1024 * 1024,
		...opts,
	});
	recorders.push(recorder);
	recorder.start();
	/** Sends `data` as the screen's frames at 30 fps for `ms`. */
	const play = async (data: string, ms: number) => {
		for (const end = Date.now() + ms; Date.now() < end; ) {
			driver.emit("s1", { data });
			await sleep(33);
		}
	};
	return { driver, recorder, play };
}

describe("Recorder", () => {
	it("records a live screen as an H.264 MP4 that plays", async () => {
		const { driver, recorder, play } = setup();
		const started = Date.now();
		recorder.live("s1", driver);
		await vi.waitFor(
			async () => {
				await play(RED, 250);
				expect(recorded(recorder)).toBeGreaterThan(2);
			},
			{ timeout: 10_000, interval: 0 },
		);
		await recorder.stop("s1");
		const { codec, duration } = probe(
			Buffer.concat(recorder.recording("s1") ?? []),
		);
		expect(codec).toBe("h264");
		expect(duration).toBeGreaterThan(2);
		// No longer than it was live.
		expect(duration).toBeLessThan((Date.now() - started) / 1000);
		// Stopped, it records no more.
		expect(driver.streams.has("s1")).toBe(false);
	}, 15_000);

	it("counts the bytes its recordings take, until their screens are forgotten", async () => {
		const { driver, recorder, play } = setup();
		expect(recorder.bytes).toBe(0);
		recorder.live("s1", driver);
		await play(RED, 2500);
		await recorder.stop("s1");
		const mp4 = Buffer.concat(recorder.recording("s1") ?? []);
		expect(mp4.length).toBeGreaterThan(0);
		expect(recorder.bytes).toBe(mp4.length);
		recorder.prune(() => false);
		expect(recorder.bytes).toBe(0);
	}, 15_000);

	it("with a cap of 0 records nothing and keeps only the newest frame", async () => {
		const { driver, recorder, play } = setup({ maxBytes: 0 });
		expect(recorder.available).toBe(false);
		recorder.live("s1", driver);
		await play(RED, 2500);
		await recorder.stop("s1");
		expect(recorder.recording("s1")).toBeUndefined();
		expect(recorder.bytes).toBe(0);
		expect(await recorder.screenshot("s1")).toEqual(Buffer.from(RED, "base64"));
	}, 15_000);

	it("logs no error for a screen that stopped before its first frame", async () => {
		const { driver, recorder } = setup();
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			recorder.live("s1", driver);
			await recorder.stop("s1");
			expect(errors).not.toHaveBeenCalled();
			expect(recorder.recording("s1")).toBeUndefined();
		} finally {
			errors.mockRestore();
		}
	});

	it("gives the newest frame, or the frame at a time since the screen went live", async () => {
		const { driver, recorder, play } = setup();
		recorder.live("s1", driver);
		await play(RED, 2200);
		await play(BLUE, 2200);
		expect(await recorder.screenshot("s1")).toEqual(
			Buffer.from(BLUE, "base64"),
		);
		await recorder.stop("s1");
		expect(
			reddish(colorOf((await recorder.screenshot("s1", 1000)) ?? Buffer.of())),
		).toBe(true);
		expect(
			bluish(colorOf((await recorder.screenshot("s1", 3500)) ?? Buffer.of())),
		).toBe(true);
		// After the screen stopped: nothing.
		expect(await recorder.screenshot("s1", 60_000)).toBeUndefined();
	}, 20_000);

	it("keeps recording a screen that doesn't change", async () => {
		const { driver, recorder, play } = setup();
		recorder.live("s1", driver);
		await play(RED, 100);
		// The drivers send no frames while nothing changes.
		await vi.waitFor(
			() => expect(recorded(recorder)).toBeGreaterThanOrEqual(2),
			{ timeout: 10_000, interval: 250 },
		);
	}, 15_000);

	it("drops the oldest fragments past the cap, and the rest still plays", async () => {
		const { driver, recorder, play } = setup({ maxBytes: 1 });
		recorder.live("s1", driver);
		await play(RED, 2200);
		await play(BLUE, 3000);
		await recorder.stop("s1");
		const mp4 = Buffer.concat(recorder.recording("s1") ?? []);
		expect(probe(mp4).codec).toBe("h264");
		expect(probe(mp4).duration).toBeLessThan(3);
		// The red part is gone.
		expect(await recorder.screenshot("s1", 500)).toBeUndefined();
		expect(
			bluish(colorOf((await recorder.screenshot("s1", 4800)) ?? Buffer.of())),
		).toBe(true);
	}, 20_000);

	it("gives the newest frame for a time only if no frame came after it", async () => {
		let now = 0;
		const { driver, recorder } = setup({ now: () => now });
		recorder.live("s1", driver);
		driver.emit("s1", { data: RED });
		now = 500;
		driver.emit("s1", { data: BLUE });
		now = 1000;
		// Red was on the screen at 100, but the encoder hasn't written it out.
		expect(await recorder.screenshot("s1", 100)).toBeUndefined();
		expect(await recorder.screenshot("s1", 600)).toEqual(
			Buffer.from(BLUE, "base64"),
		);
		expect(await recorder.screenshot("s1", 1001)).toBeUndefined();
	});

	it("stops streaming the screen when it stops, and forgets everything on close", async () => {
		const { driver, recorder } = setup();
		recorder.live("s1", driver);
		recorder.live("s2", driver);
		driver.emit("s1", { data: RED });
		await recorder.stop("s1");
		expect(driver.streams.has("s1")).toBe(false);
		expect(await recorder.screenshot("s1")).toBeDefined();
		recorder.close();
		expect(driver.streams.has("s2")).toBe(false);
		expect(await recorder.screenshot("s1")).toBeUndefined();
	});

	it("without ffmpeg keeps only the newest frame", async () => {
		const { driver, recorder } = setup({ ffmpeg: undefined });
		expect(recorder.available).toBe(false);
		recorder.live("s1", driver);
		expect(await recorder.screenshot("s1")).toBeUndefined();
		driver.emit("s1", { data: RED });
		expect(await recorder.screenshot("s1")).toEqual(Buffer.from(RED, "base64"));
		expect(recorder.recording("s1")).toBeUndefined();
	});

	it("forgets the screens that are gone", async () => {
		const { driver, recorder } = setup({ ffmpeg: undefined });
		recorder.live("s1", driver);
		recorder.live("s2", driver);
		driver.emit("s1", { data: RED });
		driver.emit("s2", { data: RED });
		recorder.prune((id) => id === "s2");
		expect(await recorder.screenshot("s1")).toBeUndefined();
		expect(await recorder.screenshot("s2")).toBeDefined();
		expect(driver.streams.has("s1")).toBe(false);
	});
});
