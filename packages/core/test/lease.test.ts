import { describe, expect, it } from "vitest";
import { Farm } from "../src/index.js";

const SEC = 1000;
const MIN = 60 * SEC;

function setup() {
	let t = 0;
	let n = 0;
	const farm = new Farm(
		[{ id: "web", capacity: { web_slot: 1 }, drivers: ["web"] }],
		{
			now: () => t,
			newId: () => `id${++n}`,
			sign: (d) => d,
			verify: () => true,
		},
	);
	const { runId } = farm.submitRun({ targets: [{ driver: "web" }] });
	const [screenId] = farm.getRun(runId)?.screenIds ?? [];
	farm.screenLive(screenId);
	return {
		farm,
		runId,
		screenId,
		lease: () => farm.getScreen(screenId)?.lease,
		state: () => farm.getRun(runId)?.state,
		advance: (ms: number) => {
			t += ms;
		},
	};
}

const refused = (code: string) => expect.objectContaining({ code });
const leaseChanged = (screenId: string) => ({
	type: "lease_changed",
	screenId,
});

describe("leases", () => {
	it("a human acquires the agent's lease for 10 minutes", () => {
		const { farm, screenId, lease } = setup();
		expect(lease()).toEqual({ holder: "agent" });
		const { leaseId, effects } = farm.acquireLease(screenId, "jtiA");
		expect(effects).toEqual([leaseChanged(screenId)]);
		expect(lease()).toEqual({
			holder: "human",
			leaseId,
			subject: "jtiA",
			expiresAt: 10 * MIN,
		});
	});

	it("a second acquire is refused, from any subject", () => {
		const { farm, screenId } = setup();
		farm.acquireLease(screenId, "jtiA");
		expect(() => farm.acquireLease(screenId, "jtiB")).toThrow(
			refused("lease_held"),
		);
		expect(() => farm.acquireLease(screenId, "jtiA")).toThrow(
			refused("lease_held"),
		);
	});

	it("TTL expiry hands control back to the agent", () => {
		const { farm, screenId, lease, advance } = setup();
		farm.acquireLease(screenId, "jtiA");
		advance(10 * MIN - 1);
		expect(farm.tick()).not.toContainEqual(leaseChanged(screenId));
		expect(lease()?.holder).toBe("human");
		advance(1);
		expect(farm.tick()).toContainEqual(leaseChanged(screenId));
		expect(lease()).toEqual({ holder: "agent" });
	});

	it("an expired lease no longer blocks a new acquire, even before a tick", () => {
		const { farm, screenId, lease, advance } = setup();
		const a = farm.acquireLease(screenId, "jtiA");
		advance(10 * MIN);
		const b = farm.acquireLease(screenId, "jtiB");
		expect(b.leaseId).not.toBe(a.leaseId);
		expect(lease()).toMatchObject({ holder: "human", subject: "jtiB" });
	});

	it("reattach within grace keeps the lease", () => {
		const { farm, screenId, lease, advance } = setup();
		const { leaseId } = farm.acquireLease(screenId, "jtiA");
		expect(farm.leaseDisconnected(screenId, leaseId)).toEqual([
			leaseChanged(screenId),
		]);
		expect(lease()).toMatchObject({ graceUntil: 10 * SEC });
		advance(10 * SEC - 1);
		const again = farm.leaseReattach(screenId, "jtiA");
		expect(again.leaseId).toBe(leaseId);
		expect(lease()).toEqual({
			holder: "human",
			leaseId,
			subject: "jtiA",
			expiresAt: 10 * MIN,
		});
	});

	it("a different subject is refused during grace", () => {
		const { farm, screenId } = setup();
		const { leaseId } = farm.acquireLease(screenId, "jtiA");
		farm.leaseDisconnected(screenId, leaseId);
		expect(() => farm.acquireLease(screenId, "jtiB")).toThrow(
			refused("lease_held"),
		);
		expect(() => farm.leaseReattach(screenId, "jtiB")).toThrow(
			refused("lease_held"),
		);
	});

	it("past grace, control goes to the agent", () => {
		const { farm, screenId, lease, advance } = setup();
		const { leaseId } = farm.acquireLease(screenId, "jtiA");
		farm.leaseDisconnected(screenId, leaseId);
		advance(10 * SEC);
		expect(() => farm.leaseReattach(screenId, "jtiA")).toThrow(
			refused("no_lease"),
		);
		const next = farm.acquireLease(screenId, "jtiB");
		expect(next.leaseId).not.toBe(leaseId);
		expect(next.effects).toEqual([
			leaseChanged(screenId),
			leaseChanged(screenId),
		]);
		expect(lease()).toMatchObject({ subject: "jtiB" });
	});

	it("grace ending is applied on tick", () => {
		const { farm, screenId, lease, advance } = setup();
		const { leaseId } = farm.acquireLease(screenId, "jtiA");
		farm.leaseDisconnected(screenId, leaseId);
		advance(10 * SEC);
		expect(farm.tick()).toContainEqual(leaseChanged(screenId));
		expect(lease()).toEqual({ holder: "agent" });
	});

	it("release hands control back; a wrong leaseId or no lease is refused", () => {
		const { farm, screenId, lease } = setup();
		expect(() => farm.releaseLease(screenId, "x")).toThrow(refused("no_lease"));
		const { leaseId } = farm.acquireLease(screenId, "jtiA");
		expect(() => farm.releaseLease(screenId, "x")).toThrow(refused("no_lease"));
		expect(() => farm.leaseDisconnected(screenId, "x")).toThrow(
			refused("no_lease"),
		);
		expect(farm.releaseLease(screenId, leaseId)).toEqual([
			leaseChanged(screenId),
		]);
		expect(lease()).toEqual({ holder: "agent" });
		expect(() => farm.releaseLease(screenId, leaseId)).toThrow(
			refused("no_lease"),
		);
	});

	it("releasing while needs_human moves the run to running", () => {
		const { farm, runId, screenId, state } = setup();
		farm.requestHuman(runId, "captcha");
		const { leaseId } = farm.acquireLease(screenId, "jtiA");
		expect(farm.releaseLease(screenId, leaseId)).toEqual([
			leaseChanged(screenId),
			{ type: "run_changed", runId },
		]);
		expect(state()).toBe("running");
		expect(farm.getRun(runId)?.reason).toBeUndefined();
		expect(farm.resume(runId)).toEqual([]);
	});

	it("expiry while needs_human moves the run to running", () => {
		const { farm, runId, screenId, state, advance } = setup();
		farm.requestHuman(runId, "captcha");
		farm.acquireLease(screenId, "jtiA");
		advance(10 * MIN);
		farm.touch(runId);
		expect(farm.tick()).toEqual([
			leaseChanged(screenId),
			{ type: "run_changed", runId },
		]);
		expect(state()).toBe("running");
	});

	it("an ended run is left alone when its lease returns", () => {
		const { farm, runId, screenId, state } = setup();
		farm.requestHuman(runId, "captcha");
		const { leaseId } = farm.acquireLease(screenId, "jtiA");
		farm.complete(runId);
		expect(farm.releaseLease(screenId, leaseId)).toEqual([
			leaseChanged(screenId),
		]);
		expect(state()).toBe("completed");
	});

	it("lease calls on an unknown screen are refused", () => {
		const { farm } = setup();
		expect(() => farm.acquireLease("nope", "jtiA")).toThrow(
			refused("run_not_found"),
		);
	});
});
