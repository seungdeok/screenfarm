import { describe, expect, it } from "vitest";
import {
	Farm,
	type Pool,
	type Screen,
	type ScreenRequest,
} from "../src/index.js";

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

	it("a named pool must run the screen's driver", () => {
		const { submit } = setup([kvmPool("kvm-a", 2), webPool(2)]);
		const unsatisfiable = expect.objectContaining({ code: "unsatisfiable" });
		expect(() => submit({ ...web, pool: "kvm-a" })).toThrowError(unsatisfiable);
		for (const driver of ["constructor", "toString", "__proto__"]) {
			expect(() => submit({ driver, pool: "web" })).toThrowError(unsatisfiable);
		}
		expect(() => submit({ ...web, pool: "web" })).not.toThrow();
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
			// CPU time, not wall time: other work on the same machine can stretch
			// the wall clock past any margin without the search getting slower.
			const start = process.cpuUsage();
			expect(() => submit(...Array(16).fill(kvm(3)))).toThrowError(
				unsatisfiable,
			);
			const { user, system } = process.cpuUsage(start);
			// About 20 ms on an arm64 laptop; the margin is for slow CI runners.
			expect((user + system) / 1000).toBeLessThan(500);
		});
	});

	describe("the head is placed so it fits when a fit exists", () => {
		it("a{kvm:2}, b{kvm:1}: [kvm 1, kvm 2] boots", () => {
			const { submit, state } = setup([kvmPool("a", 2), kvmPool("b", 1)]);
			expect(state(submit(kvm(1), kvm(2)))).toBe("booting");
		});

		it("reserves part of a placement that fits once capacity frees, and boots when it does", () => {
			const { farm, submit, state, screens, live } = setup([
				kvmPool("a", 2),
				kvmPool("b", 1),
			]);
			const holder = live(submit(kvm(1)));
			// The holder took a, the first pool with room.
			expect(screens(holder)[0]?.poolId).toBe("a");
			const head = submit(kvm(1), kvm(2));
			// Now: a has 1, b has 1. kvm 2 fits only in a, so the head must
			// leave a for it and hold b for kvm 1.
			expect(state(head)).toBe("reserving");
			expect(screens(head).map((s) => s?.poolId)).toEqual(["b", undefined]);
			farm.complete(holder);
			expect(state(head)).toBe("booting");
			expect(screens(head).map((s) => s?.poolId)).toEqual(["b", "a"]);
		});

		it("keeps the scheduler's guarantees as runs come and go (random simulation)", () => {
			const rand = mulberry32(4747);
			const keys = ["kvm", "gpu"];
			const drivers = ["android", "ios"];
			const vec = (max: number) =>
				Object.fromEntries(keys.map((k) => [k, rand(max + 1)]));
			const problems: string[] = [];
			let headsChecked = 0;
			for (let c = 0; c < 1000; c++) {
				const pools: Pool[] = Array.from({ length: 2 + rand(2) }, (_, i) => ({
					id: `p${i}`,
					capacity: vec(4),
					drivers: rand(3) === 0 ? [...drivers] : [drivers[rand(2)]],
				}));
				const { farm, state } = setup(pools);
				const target = (): ScreenRequest => ({
					driver: drivers[rand(2)],
					demand: vec(2),
					...(rand(4) === 0 && { pool: pools[rand(pools.length)].id }),
				});
				const submit = (n: number) => {
					try {
						return farm.submitRun({
							targets: Array.from({ length: n }, target),
						}).runId;
					} catch {
						return undefined;
					}
				};
				const ids: string[] = [];
				const screensOf = (id: string) =>
					(farm.getRun(id)?.screenIds ?? []).map((s) => farm.getScreen(s));
				const held = (sc: Screen | undefined) =>
					sc?.poolId !== undefined &&
					sc.state !== "released" &&
					sc.state !== "failed";
				const check = (step: string) => {
					const where = `case ${c}, ${step}`;
					const used = new Map(pools.map((p) => [p.id, vec(0)]));
					for (const id of ids) {
						for (const sc of screensOf(id)) {
							if (!sc || !held(sc)) continue;
							const u = used.get(sc.poolId as string) ?? {};
							for (const [k, n = 0] of Object.entries(sc.demand)) {
								u[k] = (u[k] ?? 0) + n;
							}
						}
						const queued = ["queued", "reserving"].includes(state(id) ?? "");
						const pos = farm.queuePosition(id);
						if (queued && pos !== 1 && screensOf(id).some(held)) {
							problems.push(`${where}: run at position ${pos} holds capacity`);
						}
					}
					for (const p of pools) {
						for (const k of keys) {
							if ((used.get(p.id)?.[k] ?? 0) > (p.capacity[k] ?? 0)) {
								problems.push(`${where}: ${p.id}/${k} over capacity`);
							}
						}
					}
					const head = ids.find((id) => farm.queuePosition(id) === 1);
					if (!head) return;
					headsChecked++;
					// Free capacity plus what the head holds itself.
					const free = pools.map((p) => {
						const f = { ...p.capacity };
						for (const [k, n = 0] of Object.entries(used.get(p.id) ?? {})) {
							f[k] = (f[k] ?? 0) - n;
						}
						return f;
					});
					for (const sc of screensOf(head)) {
						if (!sc || !held(sc)) continue;
						const f = free[pools.findIndex((p) => p.id === sc.poolId)];
						for (const [k, n = 0] of Object.entries(sc.demand)) {
							f[k] = (f[k] ?? 0) + n;
						}
					}
					const heads = screensOf(head).map((sc) => ({
						demand: sc?.demand ?? {},
						pools: pools.flatMap((p, i) =>
							(
								sc?.pool
									? p.id === sc.pool
									: p.drivers.includes(sc?.driver ?? "")
							)
								? [i]
								: [],
						),
					}));
					if (bruteForce(heads, free)) {
						problems.push(`${where}: head waits though a full fit exists`);
					}
				};

				// Holders take capacity and run; the ones that don't boot are cancelled.
				const others: string[] = [];
				for (let h = 1 + rand(3); h > 0; h--) {
					const id = submit(1);
					if (!id) continue;
					if (state(id) !== "booting") {
						farm.cancel(id);
						continue;
					}
					for (const sc of screensOf(id)) farm.screenLive(sc?.id ?? "");
					ids.push(id);
					others.push(id);
				}
				const head = submit(1 + rand(4));
				if (!head) continue;
				ids.push(head);
				check("after the head");
				for (let b = rand(4); b > 0; b--) {
					const id = submit(1 + rand(2));
					if (!id) continue;
					ids.push(id);
					others.push(id);
					check("after a run behind the head");
				}
				// End the others in random order, with a tick after each.
				while (others.length > 0) {
					const [id] = others.splice(rand(others.length), 1);
					const st = state(id);
					if (st === "booting") {
						for (const sc of screensOf(id)) farm.screenLive(sc?.id ?? "");
					}
					if (st === "booting" || st === "running") farm.complete(id);
					else if (st === "queued" || st === "reserving") farm.cancel(id);
					farm.tick();
					check(`after ending ${id}`);
				}
				if (state(head) !== "booting") {
					problems.push(
						`case ${c}: head is ${state(head)} after the others ended`,
					);
				}
			}
			expect(problems.slice(0, 5)).toEqual([]);
			expect(headsChecked).toBeGreaterThan(500);
		});

		it("boots exactly when brute force finds a fit in the free capacity (random small cases)", () => {
			const rand = mulberry32(47);
			const keys = ["kvm", "gpu"];
			const vec = (max: number) =>
				Object.fromEntries(keys.map((k) => [k, rand(max + 1)]));
			const wrong: string[] = [];
			const counts = { fits: 0, waits: 0 };
			for (let c = 0; c < 1000; c++) {
				const pools = Array.from({ length: 2 + rand(2) }, (_, i) => ({
					id: `p${i}`,
					capacity: vec(4),
					drivers: ["android"],
				}));
				const { farm, state } = setup(pools);
				const submit = (targets: ScreenRequest[]) => {
					try {
						return farm.submitRun({ targets }).runId;
					} catch {
						return undefined;
					}
				};
				// Holders that boot now take capacity; the rest are cancelled.
				const free = new Map(pools.map((p) => [p.id, { ...p.capacity }]));
				for (let h = 1 + rand(4); h > 0; h--) {
					const id = submit([{ driver: "android", demand: vec(2) }]);
					if (!id) continue;
					if (state(id) !== "booting") {
						farm.cancel(id);
						continue;
					}
					const screen = farm.getScreen(farm.getRun(id)?.screenIds[0] ?? "");
					const f = free.get(screen?.poolId ?? "") ?? {};
					for (const [k, n = 0] of Object.entries(screen?.demand ?? {})) {
						f[k] = (f[k] ?? 0) - n;
					}
				}
				const head = Array.from({ length: 1 + rand(4) }, () => ({
					driver: "android",
					demand: vec(2),
				}));
				const id = submit(head);
				if (!id) continue;
				const fits = bruteForce(head, [...free.values()]);
				const got = state(id);
				if ((got === "booting") !== fits) {
					wrong.push(JSON.stringify({ pools, free: [...free], head, got }));
				}
				counts[fits ? "fits" : "waits"]++;
			}
			expect(wrong.slice(0, 3)).toEqual([]);
			expect(counts.fits).toBeGreaterThan(100);
			expect(counts.waits).toBeGreaterThan(100);
		});
	});

	it("blocks contested keys even when a pool id contains a slash", () => {
		const { submit, state, live } = setup([kvmPool("g/x", 2)]);
		live(submit(kvm(1)));
		const head = submit(kvm(2));
		const behind = submit(kvm(1));
		expect(state(head)).toBe("queued");
		expect(state(behind)).toBe("queued");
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

/** A seeded random integer below `n` (mulberry32), so a failure reproduces. */
function mulberry32(seed: number): (n: number) => number {
	let state = seed;
	return (n) => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), state | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n);
	};
}

/**
 * Whether every screen fits at once in one of its allowed pools (indexes into
 * `free`, every pool if not given), trying every assignment.
 */
function bruteForce(
	screens: { demand: Partial<Record<string, number>>; pools?: number[] }[],
	free: Partial<Record<string, number>>[],
): boolean {
	const go = (i: number): boolean => {
		if (i === screens.length) return true;
		for (const p of screens[i].pools ?? free.keys()) {
			const pool = free[p];
			const d = Object.entries(screens[i].demand);
			if (d.some(([k, n = 0]) => (pool[k] ?? 0) < n)) continue;
			for (const [k, n = 0] of d) pool[k] = (pool[k] ?? 0) - n;
			const ok = go(i + 1);
			for (const [k, n = 0] of d) pool[k] = (pool[k] ?? 0) + n;
			if (ok) return true;
		}
		return false;
	};
	return go(0);
}
