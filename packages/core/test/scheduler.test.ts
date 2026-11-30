import { describe, expect, it } from "vitest";
import { Farm, type Pool, type ScreenRequest } from "../src/index.js";

const SEC = 1000;
const kvm = (n: number): ScreenRequest => ({
	driver: "android",
	demand: { kvm: n },
});
const web: ScreenRequest = { driver: "web" };

function setup(pools: Pool[]) {
	let t = 0;
	let n = 0;
	const farm = new Farm(pools, {
		now: () => t,
		newId: () => `id${++n}`,
		sign: (d) => d,
		verify: () => true,
	});
	const submit = (...targets: ScreenRequest[]) =>
		farm.submitRun({ targets }).runId;
	const state = (id: string) => farm.getRun(id)?.state;
	const screens = (id: string) =>
		(farm.getRun(id)?.screenIds ?? []).map((s) => farm.getScreen(s));
	/** Marks every screen of the run live, so it is `running`. */
	const live = (id: string) => {
		for (const s of farm.getRun(id)?.screenIds ?? []) farm.screenLive(s);
		return id;
	};
	return {
		farm,
		submit,
		state,
		screens,
		live,
		advance: (ms: number) => {
			t += ms;
		},
	};
}

const kvmPool = (id: string, n: number): Pool => ({
	id,
	capacity: { kvm: n },
	drivers: ["android"],
});
const webPool = (n: number): Pool => ({
	id: "web",
	capacity: { web_slot: n },
	drivers: ["web"],
});

describe("scheduler", () => {
	it("gang reservation avoids deadlock", () => {
		const { farm, submit, state, live } = setup([
			kvmPool("kvm", 2),
			webPool(4),
		]);
		const holder = live(submit(kvm(2)));
		const a = submit(kvm(2), web);
		const b = submit(kvm(2), web);
		// a holds a web slot while it waits for kvm. b may not hold anything.
		expect(state(a)).toBe("reserving");
		expect(state(b)).toBe("queued");

		farm.complete(holder);
		expect(state(a)).toBe("booting");
		expect(state(b)).toBe("reserving");

		farm.complete(live(a));
		expect(state(b)).toBe("booting");
	});

	it("requeue on timeout goes behind runs queued in the same millisecond", () => {
		const { farm, submit, live, advance } = setup([
			kvmPool("kvm", 2),
			webPool(1),
		]);
		live(submit(kvm(2)));
		const a = submit(kvm(2), web);
		advance(60 * SEC);
		const b = submit(kvm(2));
		expect(farm.queuePosition(b)).toBe(1);
		expect(farm.queuePosition(a)).toBe(2);
	});

	it("reservation timeout releases all and requeues", () => {
		const { farm, submit, state, screens, live, advance } = setup([
			kvmPool("kvm", 2),
			webPool(1),
		]);
		live(submit(kvm(2)));
		const a = submit(kvm(2), web);
		const b = submit(web);
		expect(state(a)).toBe("reserving");
		expect(farm.getRun(a)?.reservingSince).toBe(0);
		expect(farm.getRun(b)?.reservingSince).toBeUndefined();
		expect(screens(a).map((s) => s?.poolId)).toEqual([undefined, "web"]);

		advance(60 * SEC - 1);
		farm.tick();
		expect(state(a)).toBe("reserving");

		advance(1);
		const effects = farm.tick();
		expect(effects).toContainEqual({ type: "run_changed", runId: a });
		expect(state(b)).toBe("booting");
		expect(state(a)).toBe("queued");
		expect(farm.getRun(a)?.reservingSince).toBeUndefined();
		expect(farm.getRun(b)?.reservingSince).toBeUndefined();
		expect(screens(a).map((s) => s?.poolId)).toEqual([undefined, undefined]);
		expect(farm.queuePosition(a)).toBe(1);
	});

	it("queue_position is 1-based and ordered by queue time", () => {
		const { farm, submit, live, advance } = setup([webPool(1)]);
		const first = live(submit(web));
		const ids = [1, 2, 3].map(() => {
			advance(1);
			return submit(web);
		});
		expect(ids.map((id) => farm.queuePosition(id))).toEqual([1, 2, 3]);
		expect(farm.queuePosition(first)).toBeUndefined();

		farm.cancel(ids[0]);
		expect(farm.queuePosition(ids[0])).toBeUndefined();
		expect(farm.queuePosition(ids[2])).toBe(2);
	});

	it("unsatisfiable per-pool → 422", () => {
		const { farm, submit } = setup([kvmPool("kvm-a", 2), kvmPool("kvm-b", 2)]);
		const unsatisfiable = expect.objectContaining({ code: "unsatisfiable" });
		expect(() => submit(kvm(3))).toThrowError(unsatisfiable);
		expect(() => submit(web)).toThrowError(unsatisfiable);
		expect(() => submit({ ...kvm(1), pool: "nope" })).toThrowError(
			unsatisfiable,
		);
		expect(farm.queuePosition("id1")).toBeUndefined();
		expect(farm.getRun(submit(kvm(2)))?.state).toBe("booting");
	});

	describe("a run must fit as a whole when every pool is empty", () => {
		const unsatisfiable = expect.objectContaining({ code: "unsatisfiable" });

		it("5 web screens in {web_slot: 4} → unsatisfiable; 4 → accepted", () => {
			const { farm, submit } = setup([webPool(4)]);
			expect(() => submit(...Array(5).fill(web))).toThrowError(unsatisfiable);
			expect(farm.getRun(submit(...Array(4).fill(web)))?.state).toBe("booting");
		});

		it("adds up demand across screens in the same pools", () => {
			const { submit } = setup([kvmPool("kvm-a", 2), kvmPool("kvm-b", 2)]);
			expect(() => submit(kvm(2), kvm(2), kvm(1))).toThrowError(unsatisfiable);
			expect(() => submit(kvm(2), kvm(2))).not.toThrow();
		});

		it("accepts a run that fits only by using several pools and drivers", () => {
			const { submit } = setup([
				kvmPool("kvm-a", 2),
				kvmPool("kvm-b", 1),
				webPool(1),
			]);
			// The first-fit pool for kvm(1) is kvm-a, which leaves no room for kvm(2).
			expect(() => submit(kvm(1), kvm(2), web)).not.toThrow();
			expect(() => submit(kvm(1), kvm(2), web, web)).toThrowError(
				unsatisfiable,
			);
		});

		it("decides a worst case of 16 screens and 8 pools quickly", () => {
			// 16 screens of kvm 3 in eight different pools of kvm 2..9: together
			// they take 12, so the search has to rule out every way to spread them.
			const pools = [2, 3, 4, 5, 6, 7, 8, 9].map((n) => kvmPool(`k${n}`, n));
			const { submit } = setup(pools);
			const start = performance.now();
			expect(() => submit(...Array(16).fill(kvm(3)))).toThrowError(
				unsatisfiable,
			);
			// About 20 ms on an arm64 laptop; the margin is for slow CI runners.
			expect(performance.now() - start).toBeLessThan(500);
		});
	});

	it("backfill does not steal head's contested key", () => {
		const { farm, submit, state, live } = setup([
			kvmPool("kvm", 2),
			webPool(2),
		]);
		const small = live(submit(web));
		const head = submit({ driver: "web", demand: { web_slot: 2 } });
		const thief = submit(web);
		const other = submit(kvm(2));
		// One web slot is free, but the head is waiting for it.
		expect(state(head)).toBe("queued");
		expect(state(thief)).toBe("queued");
		// A run that touches nothing the head needs backfills.
		expect(state(other)).toBe("booting");

		farm.complete(small);
		expect(state(head)).toBe("booting");
		expect(state(thief)).toBe("queued");
	});

	it("large head eventually runs under a stream of small runs", () => {
		const { farm, submit, state, live } = setup([webPool(2)]);
		const smalls = [live(submit(web)), live(submit(web))];
		const head = submit({ driver: "web", demand: { web_slot: 2 } });
		for (let i = 0; i < 5 && state(head) !== "booting"; i++) {
			smalls.push(submit(web));
			farm.complete(smalls.shift() as string);
		}
		expect(state(head)).toBe("booting");
	});

	it("running run never acquires more", () => {
		const { farm, submit, screens, live } = setup([webPool(3)]);
		const a = live(submit(web));
		const b = live(submit(web, web));
		const before = screens(a);
		const effects = [...farm.complete(b), ...farm.tick()];
		expect(effects.filter((e) => e.type === "start_screen")).toEqual([]);
		expect(screens(a)).toEqual(before);
	});
});
