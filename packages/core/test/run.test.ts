import { describe, expect, it } from "vitest";
import { Farm, type Pool, type ScreenRequest } from "../src/index.js";

const MIN = 60_000;
const web: Pool = { id: "web", capacity: { web_slot: 1 }, drivers: ["web"] };

function setup(pools: Pool[] = [web], options?: { retentionMs?: number }) {
	let t = 0;
	let n = 0;
	const farm = new Farm(
		pools,
		{
			now: () => t,
			newId: () => `id${++n}`,
			sign: (d) => d,
			verify: () => true,
		},
		options,
	);
	const submit = (targets: ScreenRequest[] = [{ driver: "web" }]) =>
		farm.submitRun({ targets });
	const run = (id: string) => farm.getRun(id)?.state;
	const screenIds = (id: string) => farm.getRun(id)?.screenIds ?? [];
	/** Boots a one-screen run and makes it `running`. */
	const running = () => {
		const { runId } = submit();
		const [screenId] = screenIds(runId);
		farm.screenLive(screenId);
		return { runId, screenId };
	};
	return {
		farm,
		submit,
		run,
		screenIds,
		running,
		advance: (ms: number) => {
			t += ms;
		},
	};
}

const refused = (code: string) => expect.objectContaining({ code });

describe("run lifecycle", () => {
	it("submit queues the run, and it boots its screens when capacity is free", () => {
		const { farm, submit, run, screenIds } = setup();
		const a = submit();
		const [screenId] = screenIds(a.runId);
		expect(run(a.runId)).toBe("booting");
		expect(a.effects).toContainEqual({ type: "start_screen", screenId });
		expect(farm.getScreen(screenId)).toMatchObject({
			state: "booting",
			poolId: "web",
			runIds: [a.runId],
			demand: { web_slot: 1 },
		});

		const b = submit();
		expect(run(b.runId)).toBe("queued");
		expect(b.effects).toEqual([{ type: "run_changed", runId: b.runId }]);
	});

	it("a queued run boots once a finished run returns its resources", () => {
		const { farm, submit, run, screenIds, running } = setup();
		const a = running();
		const b = submit();
		const effects = farm.complete(a.runId);
		const [bScreen] = screenIds(b.runId);
		expect(run(b.runId)).toBe("booting");
		expect(effects).toContainEqual({ type: "start_screen", screenId: bScreen });
	});

	it("booting becomes running only when every screen is live", () => {
		const { farm, submit, run, screenIds } = setup([
			{ id: "web", capacity: { web_slot: 2 }, drivers: ["web"] },
		]);
		const { runId } = submit([{ driver: "web" }, { driver: "web" }]);
		const [s1, s2] = screenIds(runId);
		farm.screenLive(s1);
		expect(run(runId)).toBe("booting");
		expect(farm.screenLive(s2)).toEqual([{ type: "run_changed", runId }]);
		expect(run(runId)).toBe("running");
		expect(farm.getScreen(s1)?.state).toBe("live");
	});

	it("requestHuman moves running ⇄ needs_human, and resume moves it back", () => {
		const { farm, submit, run, running } = setup();
		const { runId } = running();
		expect(farm.requestHuman(runId, "captcha")).toEqual([
			{ type: "run_changed", runId },
		]);
		expect(farm.getRun(runId)).toMatchObject({
			state: "needs_human",
			reason: "captcha",
		});
		expect(farm.resume(runId)).toEqual([{ type: "run_changed", runId }]);
		expect(run(runId)).toBe("running");
		expect(farm.resume(runId)).toEqual([]);

		const queued = submit();
		expect(() => farm.requestHuman(queued.runId, "x")).toThrowError(
			refused("invalid_state"),
		);
		expect(() => farm.resume(queued.runId)).toThrowError(
			refused("invalid_state"),
		);
	});

	it("resume refuses a booting run, so it can't skip its screens going live", () => {
		const { farm, submit, run } = setup();
		const { runId } = submit();
		expect(run(runId)).toBe("booting");
		expect(() => farm.resume(runId)).toThrowError(refused("invalid_state"));
		expect(run(runId)).toBe("booting");
	});

	it.each(["running", "needs_human"])(
		"complete from %s stops every screen",
		(from) => {
			const { farm, run, running } = setup();
			const { runId, screenId } = running();
			if (from === "needs_human") farm.requestHuman(runId, "x");
			expect(farm.complete(runId)).toEqual([
				{ type: "stop_screen", screenId },
				{ type: "run_changed", runId },
			]);
			expect(run(runId)).toBe("completed");
			expect(farm.getScreen(screenId)?.state).toBe("released");
		},
	);

	it("complete is refused before the run is running", () => {
		const { farm, submit } = setup();
		const { runId } = submit();
		expect(() => farm.complete(runId)).toThrowError(refused("invalid_state"));
	});

	it.each(["queued", "booting", "running", "needs_human"])(
		"cancel from %s",
		(from) => {
			const { farm, submit, run, screenIds, running } = setup();
			if (from === "queued") running();
			const { runId } =
				from === "running" || from === "needs_human" ? running() : submit();
			if (from === "needs_human") farm.requestHuman(runId, "x");
			expect(run(runId)).toBe(from);
			const [screenId] = screenIds(runId);
			const effects = farm.cancel(runId);
			expect(run(runId)).toBe("cancelled");
			expect(farm.getScreen(screenId)?.state).toBe("released");
			if (from === "queued") {
				expect(effects).toEqual([{ type: "run_changed", runId }]);
			} else {
				expect(effects).toContainEqual({ type: "stop_screen", screenId });
			}
		},
	);

	it.each(["queued", "booting", "running", "needs_human"])(
		"a person ends it from %s, and every screen stops",
		(from) => {
			const { farm, submit, run, screenIds, running } = setup();
			if (from === "queued") running();
			const { runId } =
				from === "running" || from === "needs_human" ? running() : submit();
			if (from === "needs_human") farm.requestHuman(runId, "x");
			const [screenId] = screenIds(runId);
			const effects = farm.endByHuman(runId);
			expect(run(runId)).toBe("ended_by_human");
			expect(farm.getScreen(screenId)?.state).toBe("released");
			if (from !== "queued") {
				expect(effects).toContainEqual({ type: "stop_screen", screenId });
			}
		},
	);

	it("a person who controls one screen ends the whole run", () => {
		const { farm, submit, run, screenIds } = setup([
			{ id: "web", capacity: { web_slot: 2 }, drivers: ["web"] },
		]);
		const { runId } = submit([{ driver: "web" }, { driver: "web" }]);
		const ids = screenIds(runId);
		for (const id of ids) farm.screenLive(id);
		const effects = farm.endByHuman(runId);
		expect(run(runId)).toBe("ended_by_human");
		for (const screenId of ids) {
			expect(farm.getScreen(screenId)?.state).toBe("released");
			expect(effects).toContainEqual({ type: "stop_screen", screenId });
		}
	});

	it("changes to a terminal run are refused", () => {
		const { farm, running } = setup();
		const { runId } = running();
		farm.cancel(runId);
		for (const change of [
			() => farm.cancel(runId),
			() => farm.complete(runId),
			() => farm.endByHuman(runId),
			() => farm.requestHuman(runId, "x"),
			() => farm.resume(runId),
		]) {
			expect(change).toThrowError(refused("invalid_state"));
		}
	});

	it("an unknown run is run_not_found", () => {
		const { farm } = setup();
		expect(() => farm.cancel("nope")).toThrowError(refused("run_not_found"));
		expect(() => farm.touch("nope")).toThrowError(refused("run_not_found"));
	});
});

describe("version goes up on every change to the RunView (ADR 0038)", () => {
	const version = (farm: Farm, id: string) => farm.getRun(id)?.version;

	it("on a change of state", () => {
		const { farm, running } = setup();
		const { runId } = running();
		const v = version(farm, runId) ?? 0;
		expect(farm.requestHuman(runId, "x")).toEqual([
			{ type: "run_changed", runId },
		]);
		expect(version(farm, runId)).toBe(v + 1);
	});

	it("when one screen goes live while the run still boots", () => {
		const { farm, submit, run, screenIds } = setup([
			{ id: "web", capacity: { web_slot: 2 }, drivers: ["web"] },
		]);
		const { runId } = submit([{ driver: "web" }, { driver: "web" }]);
		const v = version(farm, runId) ?? 0;
		expect(farm.screenLive(screenIds(runId)[0])).toEqual([
			{ type: "run_changed", runId },
		]);
		expect(run(runId)).toBe("booting");
		expect(version(farm, runId)).toBe(v + 1);
	});

	it("when a run's place in the queue changes", () => {
		const { farm, submit, running } = setup();
		running();
		const a = submit().runId;
		const b = submit().runId;
		expect(farm.queuePosition(b)).toBe(2);
		const v = version(farm, b) ?? 0;
		expect(farm.cancel(a)).toContainEqual({ type: "run_changed", runId: b });
		expect(farm.queuePosition(b)).toBe(1);
		expect(version(farm, b)).toBe(v + 1);
	});

	it("not when nothing a RunView shows changes", () => {
		const { farm, running, advance } = setup();
		const { runId } = running();
		const v = version(farm, runId);
		advance(MIN);
		expect(farm.tick()).toEqual([]);
		expect(farm.touch(runId)).toEqual([]);
		expect(version(farm, runId)).toBe(v);
	});
});

describe("screenFailed", () => {
	it.each(["booting", "running", "needs_human"])(
		"fails the run from %s, stops the other screens and releases everything",
		(from) => {
			const { farm, submit, run, screenIds } = setup([
				{ id: "web", capacity: { web_slot: 2 }, drivers: ["web"] },
			]);
			const { runId } = submit([{ driver: "web" }, { driver: "web" }]);
			const [s1, s2] = screenIds(runId);
			if (from !== "booting") {
				farm.screenLive(s1);
				farm.screenLive(s2);
			}
			if (from === "needs_human") farm.requestHuman(runId, "x");
			const waiting = submit([{ driver: "web" }, { driver: "web" }]);

			const effects = farm.screenFailed(s1);
			expect(run(runId)).toBe("failed");
			expect(farm.getScreen(s1)?.state).toBe("failed");
			expect(farm.getScreen(s2)?.state).toBe("released");
			expect(effects).toContainEqual({ type: "stop_screen", screenId: s2 });
			expect(effects).not.toContainEqual({ type: "stop_screen", screenId: s1 });
			expect(run(waiting.runId)).toBe("booting");
		},
	);

	it("ignores an exit from a released screen", () => {
		const { farm, run, running } = setup();
		const { runId, screenId } = running();
		farm.complete(runId);
		expect(farm.screenFailed(screenId)).toEqual([]);
		expect(run(runId)).toBe("completed");
		expect(farm.getScreen(screenId)?.state).toBe("released");
	});
});

describe("idle reaping", () => {
	it("cancels a non-terminal run after 10 minutes with no activity", () => {
		const { farm, submit, run, running, advance } = setup();
		const a = running();
		const b = submit();
		advance(10 * MIN - 1);
		expect(farm.tick()).toEqual([]);
		advance(1);
		const effects = farm.tick();
		expect(run(a.runId)).toBe("cancelled");
		expect(run(b.runId)).toBe("cancelled");
		expect(effects).toContainEqual({
			type: "stop_screen",
			screenId: a.screenId,
		});
	});

	it("touch pushes reaping back", () => {
		const { farm, run, running, advance } = setup();
		const { runId } = running();
		advance(9 * MIN);
		expect(farm.touch(runId)).toEqual([]);
		advance(9 * MIN);
		farm.tick();
		expect(run(runId)).toBe("running");
		advance(MIN);
		farm.tick();
		expect(run(runId)).toBe("cancelled");
	});
});

describe("retention", () => {
	it("drops a terminal run 1 hour after it ended", () => {
		const { farm, running, advance } = setup();
		const { runId, screenId } = running();
		advance(5 * MIN);
		farm.complete(runId);
		advance(60 * MIN - 1);
		expect(farm.tick()).toEqual([]);
		expect(farm.getRun(runId)?.state).toBe("completed");
		advance(1);
		expect(farm.tick()).toEqual([{ type: "run_dropped", runId }]);
		expect(farm.getRun(runId)).toBeUndefined();
		expect(farm.getScreen(screenId)).toBeUndefined();
	});

	it("drops it after the retention it was given", () => {
		const { farm, running, advance } = setup([web], { retentionMs: 5 * MIN });
		const { runId } = running();
		farm.complete(runId);
		advance(5 * MIN - 1);
		expect(farm.tick()).toEqual([]);
		advance(1);
		expect(farm.tick()).toEqual([{ type: "run_dropped", runId }]);
	});
});

describe("resources are granted only on the move to booting", () => {
	it("a running run never gets more", () => {
		const { farm, running } = setup([
			{ id: "web", capacity: { web_slot: 2 }, drivers: ["web"] },
		]);
		const a = running();
		const b = running();
		const effects = farm.complete(b.runId);
		expect(effects.filter((e) => e.type === "start_screen")).toEqual([]);
		expect(farm.getRun(a.runId)?.screenIds).toEqual([a.screenId]);
	});
});
