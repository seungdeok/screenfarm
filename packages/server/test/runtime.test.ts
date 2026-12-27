import { Farm } from "@screenfarm/core";
import { expect, it, vi } from "vitest";
import { Recorder } from "../src/recorder.js";
import { RunLog } from "../src/run-log.js";
import { Runtime } from "../src/runtime.js";
import { FakeDriver } from "./harness.js";

it("looks drivers up by own name only, so an Object.prototype name fails the screen", async () => {
	// A pool that claims to run "constructor": core lets the screen through,
	// so only the runtime's lookup stands between it and Object.prototype.
	const farm = new Farm(
		[{ id: "odd", capacity: { web_slot: 1 }, drivers: ["constructor"] }],
		{
			now: Date.now,
			newId: () => crypto.randomUUID(),
			sign: (d) => d,
			verify: () => true,
		},
	);
	const runtime = new Runtime(
		farm,
		{ web: new FakeDriver() },
		new Recorder({ now: Date.now, maxBytes: 0 }),
		new RunLog(Date.now),
	);
	const { runId, effects } = farm.submitRun({
		targets: [{ driver: "constructor" }],
	});
	const [screenId] = farm.getRun(runId)?.screenIds ?? [];
	expect(runtime.driverOf(screenId)).toBeUndefined();
	expect(() => runtime.apply(effects)).not.toThrow();
	await vi.waitFor(() => expect(farm.getRun(runId)?.state).toBe("failed"));
	expect(() => runtime.tick()).not.toThrow();
	await runtime.shutdown();
});

it("closes a pipe tracked after shutdown at once", async () => {
	const farm = new Farm([], {
		now: Date.now,
		newId: () => crypto.randomUUID(),
		sign: (d) => d,
		verify: () => true,
	});
	const runtime = new Runtime(
		farm,
		{},
		new Recorder({ now: Date.now, maxBytes: 0 }),
		new RunLog(Date.now),
	);
	await runtime.shutdown();
	const close = vi.fn();
	runtime.trackPipe("run", close);
	expect(close).toHaveBeenCalledOnce();
});
