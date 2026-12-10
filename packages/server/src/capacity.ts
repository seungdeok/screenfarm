import type { Config } from "./config.js";

/** Per-screen costs, as `scripts/capacity.ts --measure` reads them from `docker stats`. */
export interface Constants {
	/** Server memory with no screens. */
	baseMiB: number;
	/** Memory the first screen adds, Chromium's shared part included. */
	firstMiB: number;
	/** Memory each further screen adds. */
	perScreenMiB: number;
	/** CPU of an open screen nobody watches. */
	idleCores: number;
	/** CPU one person watching adds to a screen. */
	watchedCores: number;
	/** CPU each further person on the same screen adds. */
	extraWatcherCores: number;
	/** Live view bandwidth per watcher. */
	watcherMiBps: number;
}

// Measured in issue #108: Apple M1 Pro, Colima VM with 6 CPUs and 8 GB, a page
// with animation. WebKit screens are counted like Chromium ones
// (docs/self-hosting.md#webkit-screens: a little more memory per screen).
// scripts/capacity.ts uses the same numbers.
export const MEASURED: Constants = {
	baseMiB: 117,
	firstMiB: 600,
	perScreenMiB: 390,
	idleCores: 0.36,
	watchedCores: 0.39,
	extraWatcherCores: 0.05,
	watcherMiBps: 2.1,
};
/** Headroom, also from #108: 20% of CPU and 15% of memory stay free. */
export const CPU_HEADROOM = 0.8;
export const MEMORY_HEADROOM = 0.85;

/**
 * A plain warning when the machine looks too small for the configured screens,
 * or undefined when it looks big enough. Inside Docker, the machine is the VM.
 * Screens are counted as open and unwatched.
 */
export function capacityWarning(
	config: Pick<Config, "maxWebScreens" | "maxWebkitScreens">,
	machine: { cpus: number; memoryBytes: number },
): string | undefined {
	const screens = config.maxWebScreens + config.maxWebkitScreens;
	const needCpus = (screens * MEASURED.idleCores) / CPU_HEADROOM;
	const needMib = Math.round(
		(MEASURED.baseMiB +
			MEASURED.firstMiB +
			(screens - 1) * MEASURED.perScreenMiB) /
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
