import { describe, expect, it } from "vitest";
import { Farm } from "../src/index.js";

const SEC = 1000;

function setup(screens = 1) {
	let t = 0;
	let n = 0;
	const farm = new Farm(
		[{ id: "web", capacity: { web_slot: 2 }, drivers: ["web"] }],
		{
			now: () => t,
			newId: () => `id${++n}`,
			sign: (d) => d,
			verify: () => true,
		},
	);
	const { runId } = farm.submitRun({
		targets: Array.from({ length: screens }, () => ({ driver: "web" })),
	});
	const screenIds = farm.getRun(runId)?.screenIds ?? [];
	for (const id of screenIds) farm.screenLive(id);
	const [screenId] = screenIds;
	return {
		farm,
		runId,
		screenId,
		screenIds,
		holder: (id = screenId) => farm.getScreen(id)?.lease.holder,
		state: () => farm.getRun(runId)?.state,
		advance: (ms: number) => {
			t += ms;
		},
	};
}

const refused = (code: string) => expect.objectContaining({ code });

describe("one person per screen (ADR 0029)", () => {
	it("the first link to open a screen has it; another link is refused", () => {
		const { farm, screenId } = setup();
		farm.openScreen(screenId, { jti: "a", name: "Alice" });
		expect(farm.getScreen(screenId)?.occupant).toEqual({
			subject: "a",
			name: "Alice",
			activeAt: 0,
		});
		expect(() => farm.openScreen(screenId, { jti: "b" })).toThrow(
			refused("screen_in_use"),
		);
		// The same link again: a reload or another tab of it.
		expect(() => farm.openScreen(screenId, { jti: "a" })).not.toThrow();
	});

	it("the script can free a screen whose page stays open", () => {
		const { farm, screenId } = setup();
		farm.openScreen(screenId, { jti: "a" });
		expect(farm.releaseScreen(screenId)).toBe("a");
		expect(farm.getScreen(screenId)?.occupant).toBeUndefined();
		expect(() => farm.openScreen(screenId, { jti: "b" })).not.toThrow();
		// The old link's page closing later changes nothing.
		farm.leaveScreen(screenId, "a");
		expect(farm.getScreen(screenId)?.occupant).toEqual({
			subject: "b",
			activeAt: 0,
		});
		farm.releaseScreen(screenId);
		expect(farm.releaseScreen(screenId)).toBeUndefined();
	});

	it("keeps the screen for the same link for 10s after it leaves, then frees it", () => {
		const { farm, screenId, advance } = setup();
		farm.openScreen(screenId, { jti: "a" });
		farm.leaveScreen(screenId, "a");
		advance(10 * SEC - 1);
		expect(() => farm.openScreen(screenId, { jti: "b" })).toThrow(
			refused("screen_in_use"),
		);
		advance(1);
		// Free once the grace is over, even before a tick clears it.
		expect(() => farm.openScreen(screenId, { jti: "b" })).not.toThrow();
		expect(farm.getScreen(screenId)?.occupant?.subject).toBe("b");
	});

	it("a reconnect within the grace keeps the screen and ends the grace", () => {
		const { farm, screenId, advance } = setup();
		farm.openScreen(screenId, { jti: "a" });
		farm.leaveScreen(screenId, "a");
		advance(5 * SEC);
		farm.openScreen(screenId, { jti: "a" });
		advance(60 * SEC);
		farm.tick();
		expect(() => farm.openScreen(screenId, { jti: "b" })).toThrow(
			refused("screen_in_use"),
		);
	});

	it("a tick clears a screen whose grace is over", () => {
		const { farm, screenId, advance } = setup();
		farm.openScreen(screenId, { jti: "a" });
		farm.leaveScreen(screenId, "a");
		advance(10 * SEC);
		farm.tick();
		expect(farm.getScreen(screenId)?.occupant).toBeUndefined();
	});

	it("ignores a leave from a link that doesn't have the screen", () => {
		const { farm, screenId, advance } = setup();
		farm.openScreen(screenId, { jti: "a" });
		farm.leaveScreen(screenId, "b");
		advance(60 * SEC);
		expect(() => farm.openScreen(screenId, { jti: "b" })).toThrow(
			refused("screen_in_use"),
		);
	});
});

describe("the agent and a person switch by themselves (ADR 0029)", () => {
	it("a person's input pauses a running run and gives them the screen", () => {
		const { farm, runId, screenId, holder, state } = setup();
		expect(holder()).toBe("agent");
		expect(farm.takeOver(screenId)).toEqual([{ type: "run_changed", runId }]);
		expect(holder()).toBe("human");
		expect(state()).toBe("needs_human");
		expect(farm.getRun(runId)?.reason).toBeUndefined();
		// Further input changes nothing.
		expect(farm.takeOver(screenId)).toEqual([]);
		expect(state()).toBe("needs_human");
	});

	it("on a run that asked for a person, input changes the lease and the version (ADR 0038)", () => {
		const { farm, runId, screenId, holder, state } = setup();
		farm.requestHuman(runId, "captcha");
		const v = farm.getRun(runId)?.version ?? 0;
		expect(farm.takeOver(screenId)).toEqual([{ type: "run_changed", runId }]);
		expect(holder()).toBe("human");
		expect(state()).toBe("needs_human");
		expect(farm.getRun(runId)?.version).toBe(v + 1);
		expect(farm.getRun(runId)?.reason).toBe("captcha");
	});

	it("resume gives every screen back to the agent and the run carries on", () => {
		const { farm, runId, screenIds, holder, state } = setup(2);
		farm.takeOver(screenIds[0]);
		farm.takeOver(screenIds[1]);
		expect(farm.resume(runId)).toEqual([{ type: "run_changed", runId }]);
		expect(state()).toBe("running");
		expect(screenIds.map((id) => holder(id))).toEqual(["agent", "agent"]);
	});

	it("the person keeps the screen when their page closes, until resume", () => {
		const { farm, screenId, holder, state, advance } = setup();
		farm.openScreen(screenId, { jti: "a" });
		farm.takeOver(screenId);
		farm.leaveScreen(screenId, "a");
		// Not as long as idle reaping, which would cancel the run.
		advance(9 * 60 * SEC);
		farm.tick();
		expect(holder()).toBe("human");
		expect(state()).toBe("needs_human");
	});

	it("input before the run is running is refused", () => {
		const { farm } = setup();
		const { runId } = farm.submitRun({ targets: [{ driver: "web" }] });
		const [screenId] = farm.getRun(runId)?.screenIds ?? [];
		expect(() => farm.takeOver(screenId)).toThrow(refused("invalid_state"));
	});

	it("calls on an unknown screen are refused", () => {
		const { farm } = setup();
		expect(() => farm.openScreen("nope", { jti: "a" })).toThrow(
			refused("run_not_found"),
		);
		expect(() => farm.takeOver("nope")).toThrow(refused("run_not_found"));
	});
});

describe("an open control page counts as activity (ADR 0030)", () => {
	const MIN = 60 * SEC;

	it("keeps a run with only a page open, until 10 minutes after it closes", () => {
		const { farm, screenId, state, advance } = setup();
		farm.openScreen(screenId, { jti: "a" });
		advance(20 * MIN);
		farm.tick();
		expect(state()).toBe("running");
		farm.leaveScreen(screenId, "a");
		advance(10 * MIN - 1);
		farm.tick();
		expect(state()).toBe("running");
		advance(1);
		farm.tick();
		expect(state()).toBe("cancelled");
	});

	it("stops counting 30 minutes after the person's last input", () => {
		const { farm, screenId, state, advance } = setup();
		farm.openScreen(screenId, { jti: "a" });
		advance(20 * MIN);
		farm.takeOver(screenId);
		// 30 minutes for the page, then the usual 10.
		advance(40 * MIN - 1);
		farm.tick();
		expect(state()).toBe("needs_human");
		advance(1);
		farm.tick();
		expect(state()).toBe("cancelled");
	});

	it("a page with no input counts for 30 minutes after it opened", () => {
		const { farm, screenId, state, advance } = setup();
		advance(5 * MIN);
		farm.openScreen(screenId, { jti: "a" });
		advance(20 * MIN);
		// The page reconnecting by itself is not input.
		farm.leaveScreen(screenId, "a");
		farm.openScreen(screenId, { jti: "a" });
		advance(20 * MIN - 1);
		farm.tick();
		expect(state()).toBe("running");
		advance(1);
		farm.tick();
		expect(state()).toBe("cancelled");
	});

	it("a page the script freed stops counting", () => {
		const { farm, screenId, state, advance } = setup();
		farm.openScreen(screenId, { jti: "a" });
		advance(20 * MIN);
		farm.tick();
		farm.releaseScreen(screenId);
		advance(10 * MIN - 1);
		farm.tick();
		expect(state()).toBe("running");
		advance(1);
		farm.tick();
		expect(state()).toBe("cancelled");
	});
});
