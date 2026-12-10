import { describe, expect, it } from "vitest";
import { MEASURED } from "../packages/server/src/capacity.ts";
import { capacity, vmFor } from "../scripts/capacity.ts";

// Issue #108: Colima VM with 6 CPUs and 8 GiB.
const vm = { cores: 6, memoryMiB: 8192, maxScreens: Number.POSITIVE_INFINITY };

describe("capacity", () => {
	it("keeps the numbers measured in #108 as the defaults", () => {
		expect(MEASURED).toEqual({
			baseMiB: 117,
			firstMiB: 600,
			perScreenMiB: 390,
			idleCores: 0.36,
			watchedCores: 0.39,
			extraWatcherCores: 0.05,
			watcherMiBps: 2.1,
		});
	});

	it("is limited by CPU when every screen is watched", () => {
		// 6 × 0.8 / (0.36 + 0.39) = 6.4; memory allows 1 + (6963.2 − 717) / 390 = 17.
		expect(capacity(vm, MEASURED, 1)).toEqual({
			screens: 6,
			cpu: 6,
			memory: 17,
			limit: "cpu",
		});
	});

	it("fits more screens when fewer are watched", () => {
		expect(capacity(vm, MEASURED, 0.5).screens).toBe(8); // 4.8 / 0.555
		expect(capacity(vm, MEASURED, 0.1).screens).toBe(12); // 4.8 / 0.399
	});

	it("counts the extra people on a watched screen", () => {
		// 3 people per screen: 0.36 + 0.39 + 2 × 0.05 = 0.85, 4.8 / 0.85 = 5.6.
		expect(capacity(vm, MEASURED, 1, 3).screens).toBe(5);
	});

	it("is limited by memory on a small VM", () => {
		const small = { ...vm, cores: 16, memoryMiB: 2048 };
		// 1 + (1740.8 − 717) / 390 = 3.6
		expect(capacity(small, MEASURED, 1)).toMatchObject({
			screens: 3,
			limit: "memory",
		});
	});

	it("never goes over MAX_WEB_SCREENS", () => {
		expect(capacity({ ...vm, maxScreens: 4 }, MEASURED, 0.1)).toMatchObject({
			screens: 4,
			limit: "MAX_WEB_SCREENS",
		});
	});

	it("is 0 when not even one screen fits in memory", () => {
		expect(capacity({ ...vm, memoryMiB: 512 }, MEASURED, 1).screens).toBe(0);
	});
});

describe("vmFor", () => {
	it("sizes a VM for a number of half-watched screens", () => {
		// CPU 4 × 0.555 / 0.8 = 2.8; memory (117 + 600 + 3 × 390) / 0.85 = 2220 MiB.
		expect(vmFor(4, MEASURED, 0.5)).toEqual({ cores: 3, memoryGiB: 3 });
	});
});
