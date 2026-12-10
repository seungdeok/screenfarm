import type { Config } from "./config.js";

// Measured in issue #108: Apple M1 Pro, Colima VM with 6 CPUs and 8 GB, a page
// with animation, nobody watching. WebKit screens are counted like Chromium
// ones (docs/self-hosting.md#webkit-screens: a little more memory per screen).
// The 0.8 and 0.85 headroom factors are #108's too.
const BASE_MIB = 117;
const FIRST_SCREEN_MIB = 600;
const NEXT_SCREEN_MIB = 390;
const CPU_PER_SCREEN = 0.36;
const CPU_HEADROOM = 0.8;
const MEMORY_HEADROOM = 0.85;

/**
 * A plain warning when the machine looks too small for the configured screens,
 * or undefined when it looks big enough. Inside Docker, the machine is the VM.
 */
export function capacityWarning(
	config: Pick<Config, "maxWebScreens" | "maxWebkitScreens">,
	machine: { cpus: number; memoryBytes: number },
): string | undefined {
	const screens = config.maxWebScreens + config.maxWebkitScreens;
	const needCpus = (screens * CPU_PER_SCREEN) / CPU_HEADROOM;
	const needMib = Math.round(
		(BASE_MIB + FIRST_SCREEN_MIB + (screens - 1) * NEXT_SCREEN_MIB) /
			MEMORY_HEADROOM,
	);
	const haveMib = Math.round(machine.memoryBytes / 1024 ** 2);
	if (needCpus <= machine.cpus && needMib <= haveMib) return undefined;
	return (
		`MAX_WEB_SCREENS=${config.maxWebScreens} and MAX_WEBKIT_SCREENS=${config.maxWebkitScreens} ` +
		`allow ${screens} screens at once, which need about ${needCpus.toFixed(1)} CPUs and ${needMib} MiB of memory. ` +
		`This machine has ${machine.cpus} CPUs and ${haveMib} MiB. ` +
		"Screens may get slow or crash. Lower MAX_WEB_SCREENS or MAX_WEBKIT_SCREENS, or give Docker more CPUs and memory."
	);
}
