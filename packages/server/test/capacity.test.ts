import { describe, expect, it } from "vitest";
import { capacityWarning } from "../src/capacity.js";

const GiB = 1024 ** 3;

describe("capacityWarning", () => {
	it("warns with the numbers when a 2-CPU, 2 GB VM is asked for 4 screens", () => {
		const warning = capacityWarning(
			{ maxWebScreens: 4, maxWebkitScreens: 0 },
			{ cpus: 2, memoryBytes: 2 * GiB },
		);
		expect(warning).toBeDefined();
		expect(warning).toContain("MAX_WEB_SCREENS=4");
		expect(warning).toContain("2 CPUs and 2048 MiB");
		expect(warning).toContain("2220 MiB");
	});

	it("says nothing when the machine has enough", () => {
		expect(
			capacityWarning(
				{ maxWebScreens: 4, maxWebkitScreens: 0 },
				{ cpus: 6, memoryBytes: 8 * GiB },
			),
		).toBeUndefined();
	});

	it("counts WebKit screens too", () => {
		const enough = { cpus: 6, memoryBytes: 3 * GiB };
		expect(
			capacityWarning({ maxWebScreens: 4, maxWebkitScreens: 0 }, enough),
		).toBeUndefined();
		expect(
			capacityWarning({ maxWebScreens: 4, maxWebkitScreens: 4 }, enough),
		).toContain("MAX_WEBKIT_SCREENS=4");
	});

	it("warns when CPUs alone are short", () => {
		expect(
			capacityWarning(
				{ maxWebScreens: 8, maxWebkitScreens: 0 },
				{ cpus: 2, memoryBytes: 64 * GiB },
			),
		).toContain("3.6 CPUs");
	});
});
