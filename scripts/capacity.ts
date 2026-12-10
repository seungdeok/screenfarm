// How many screens this machine can hold, from per-screen numbers measured
// with `docker stats` (issue #108). docs/self-hosting.md explains the output.
// Usage:
//   node scripts/capacity.ts [--watchers N]   N people on each watched screen (default 1)
//   npm run build && SCREENFARM_API_KEY=<key> node scripts/capacity.ts --measure
// --measure needs a local ScreenFarm with no runs and MAX_WEB_SCREENS >= 2
// (SCREENFARM_URL, default http://localhost:8080; SCREENFARM_CONTAINER if
// the container can't be found by its published port). It saves the numbers
// to capacity.json (CAPACITY_FILE), which the default mode then reads.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";
import { parseArgs, promisify } from "node:util";

const execFileAsync = promisify(execFile);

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

/** Apple M1 Pro, Colima VM with 6 CPUs and 8 GB, a page with animation (#108). */
export const MEASURED: Constants = {
	baseMiB: 117,
	firstMiB: 600,
	perScreenMiB: 390,
	idleCores: 0.36,
	watchedCores: 0.39,
	extraWatcherCores: 0.05,
	watcherMiBps: 2.1,
};

export interface Machine {
	cores: number;
	memoryMiB: number;
	/** MAX_WEB_SCREENS. */
	maxScreens: number;
}

/** Headroom: 20% of CPU and 15% of memory stay free. */
const CPU_USE = 0.8;
const MEMORY_USE = 0.85;

const cpuPerScreen = (c: Constants, watched: number, watchers: number) =>
	c.idleCores +
	watched * (c.watchedCores + (watchers - 1) * c.extraWatcherCores);

/**
 * Screens that fit when a `watched` share of them (0..1) each has `watchers`
 * people on it, and what limits it.
 */
export function capacity(
	m: Machine,
	c: Constants,
	watched: number,
	watchers = 1,
) {
	const cpu = Math.floor(
		(m.cores * CPU_USE) / cpuPerScreen(c, watched, watchers),
	);
	const free = m.memoryMiB * MEMORY_USE - c.baseMiB - c.firstMiB;
	const memory = Math.max(0, Math.floor(1 + free / c.perScreenMiB));
	const screens = Math.min(cpu, memory, m.maxScreens);
	const limit =
		screens === m.maxScreens
			? "MAX_WEB_SCREENS"
			: screens === cpu
				? "cpu"
				: "memory";
	return { screens, cpu, memory, limit };
}

/** The smallest VM that holds `screens` screens, a `watched` share of them watched by one person. */
export function vmFor(screens: number, c: Constants, watched: number) {
	const mib = c.baseMiB + c.firstMiB + (screens - 1) * c.perScreenMiB;
	return {
		cores: Math.ceil((screens * cpuPerScreen(c, watched, 1)) / CPU_USE),
		memoryGiB: Math.ceil(mib / MEMORY_USE / 1024),
	};
}

const sh = (cmd: string, args: string[]) =>
	execFileSync(cmd, args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	}).trim();
/** Rounded, and never below 0: a small difference can come out negative from noise. */
const fixed = (n: number, digits = 2) => Math.max(0, Number(n.toFixed(digits)));

/** Docker's CPUs and memory (the VM on macOS and Windows), or null without Docker. */
function dockerMachine() {
	try {
		const [cpus, bytes] = sh("docker", [
			"info",
			"--format",
			"{{.NCPU}} {{.MemTotal}}",
		])
			.split(" ")
			.map(Number);
		return cpus > 0 && bytes > 0
			? { cores: cpus, memoryMiB: bytes / 2 ** 20 }
			: null;
	} catch {
		return null;
	}
}

function report(file: string, watchers: number) {
	const saved = existsSync(file);
	const c: Constants = saved
		? JSON.parse(readFileSync(file, "utf8"))
		: MEASURED;
	const host = {
		cores: availableParallelism(),
		memoryMiB: totalmem() / 2 ** 20,
	};
	const docker = dockerMachine();
	const maxScreens = Number(process.env.MAX_WEB_SCREENS || 4);
	const m = { ...(docker ?? host), maxScreens };
	const gib = (mib: number) => `${(mib / 1024).toFixed(1)} GiB`;

	console.log(
		`Machine: ${m.cores} CPUs, ${gib(m.memoryMiB)}${docker ? ` (Docker; host ${host.cores} CPUs, ${gib(host.memoryMiB)})` : " (no Docker found, using the host)"}`,
	);
	console.log(
		`Numbers: ${saved ? file : "measured on an M1 Pro, 6-CPU 8 GB VM (#108); run --measure for this machine"}`,
	);
	console.log(`MAX_WEB_SCREENS: ${maxScreens}`);
	console.log(
		`\nScreens that fit, ${watchers} ${watchers === 1 ? "person" : "people"} on each watched screen:`,
	);
	for (const [label, share] of [
		["all watched", 1],
		["half watched", 0.5],
		["1 in 10 watched", 0.1],
	] as const) {
		const r = capacity(m, c, share, watchers);
		const mibps = r.screens * share * watchers * c.watcherMiBps;
		console.log(
			`  ${label.padEnd(16)}${String(r.screens).padStart(3)}  (CPU allows ${r.cpu}, memory ${r.memory}; limit: ${r.limit})  live view ${mibps.toFixed(1)} MiB/s`,
		);
	}
	const suggested = capacity({ ...m, maxScreens: Infinity }, c, 0.5, watchers);
	const vm = vmFor(maxScreens, c, 0.5);
	console.log(
		`\nSuggested MAX_WEB_SCREENS: ${suggested.screens} (half watched)`,
	);
	console.log(
		`VM for MAX_WEB_SCREENS=${maxScreens}, half watched: ${vm.cores} CPUs, ${vm.memoryGiB} GiB`,
	);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const UNITS: Record<string, number> = {
	B: 2 ** -20,
	KiB: 2 ** -10,
	kB: 1e3 / 2 ** 20,
	MiB: 1,
	MB: 1e6 / 2 ** 20,
	GiB: 1024,
	GB: 1e9 / 2 ** 20,
};

/** Average CPU (cores) and memory (MiB) of the container over a few `docker stats` reads. */
async function sample(container: string, reads = 5) {
	let cores = 0;
	let mib = 0;
	for (let i = 0; i < reads; i++) {
		// "3.05% 117.3MiB / 7.66GiB"
		// Async, so the live view sockets keep reading frames meanwhile.
		const { stdout } = await execFileAsync("docker", [
			"stats",
			"--no-stream",
			"--format",
			"{{.CPUPerc}} {{.MemUsage}}",
			container,
		]);
		const out = stdout.trim();
		const m = /^([\d.]+)% ([\d.]+)([A-Za-z]+) \//.exec(out);
		if (!m || !UNITS[m[3]]) throw new Error(`can't read docker stats: ${out}`);
		cores += Number(m[1]) / 100;
		mib += Number(m[2]) * UNITS[m[3]];
	}
	return { cores: cores / reads, mib: mib / reads };
}

/** A live view socket, like the viewer page's, counting the bytes it receives. */
async function watch(link: string) {
	const url = new URL(link);
	const token = new URLSearchParams(url.hash.slice(1)).get("token");
	const ws = new WebSocket(
		`${url.protocol === "https:" ? "wss" : "ws"}://${url.host}/ws`,
	);
	let bytes = 0;
	ws.onmessage = (e) => {
		bytes += String(e.data).length;
	};
	await new Promise((ok, fail) => {
		ws.onopen = ok;
		ws.onerror = () => fail(new Error(`can't open ${url.host}/ws`));
	});
	ws.send(JSON.stringify({ type: "auth", token }));
	return { bytes: () => bytes, close: () => ws.close() };
}

/** A page that keeps drawing, like a real one with animation. */
const PAGE = `data:text/html,${encodeURIComponent(
	"<style>div{width:300px;height:300px;margin:100px;background:#2557d6;animation:s 1s linear infinite}@keyframes s{to{transform:rotate(1turn)}}</style><div></div>",
)}`;
const SETTLE_MS = 5000;

async function measure(file: string) {
	const baseUrl = process.env.SCREENFARM_URL || "http://localhost:8080";
	const apiKey = process.env.SCREENFARM_API_KEY;
	if (!apiKey) throw new Error("set SCREENFARM_API_KEY");
	const container =
		process.env.SCREENFARM_CONTAINER ||
		sh("docker", [
			"ps",
			"-q",
			"--filter",
			`publish=${new URL(baseUrl).port || 80}`,
		]).split("\n")[0];
	if (!container)
		throw new Error(
			`no container publishes ${baseUrl}; set SCREENFARM_CONTAINER`,
		);
	// ponytail: no API lists runs, so a running browser means a run is active.
	if (/chrom|webkit/i.test(sh("docker", ["top", container]))) {
		throw new Error(
			"runs are active: a browser is running in the container. Measure on an idle server.",
		);
	}

	const { ScreenFarm } = await import("@screenfarm/sdk");
	const farm = new ScreenFarm({ baseUrl, apiKey });
	type Run = Awaited<ReturnType<typeof farm.createRun>>;
	const runs: Run[] = [];
	const sockets: { close(): void }[] = [];
	const open = async () => {
		const run = await farm.createRun({
			targets: [{ driver: "web", startUrl: PAGE }],
		});
		runs.push(run);
		if (run.queuePosition !== null) {
			throw new Error(
				"the second screen is queued: set MAX_WEB_SCREENS to 2 or more",
			);
		}
		await farm.waitUntilRunning(run);
		await sleep(SETTLE_MS);
	};

	try {
		console.log("server, no screens");
		const base = await sample(container);
		console.log("one screen");
		await open();
		const one = await sample(container);
		console.log("two screens");
		await open();
		const two = await sample(container);

		console.log("one person watching");
		const first = await watch(runs[0].screens[0].viewUrl);
		sockets.push(first);
		await sleep(SETTLE_MS);
		const startBytes = first.bytes();
		const startAt = performance.now();
		const watched = await sample(container);
		const mibps =
			(first.bytes() - startBytes) /
			2 ** 20 /
			((performance.now() - startAt) / 1000);

		console.log("two people watching");
		const link = await farm.createLink(runs[0], {
			scope: "screen:view",
			screenId: runs[0].screens[0].id,
		});
		sockets.push(await watch(link));
		await sleep(SETTLE_MS);
		const extra = await sample(container);

		const c: Constants = {
			baseMiB: Math.round(base.mib),
			firstMiB: Math.round(one.mib - base.mib),
			perScreenMiB: Math.round(two.mib - one.mib),
			idleCores: fixed((two.cores - base.cores) / 2),
			watchedCores: fixed(watched.cores - two.cores),
			extraWatcherCores: fixed(extra.cores - watched.cores),
			watcherMiBps: fixed(mibps, 1),
		};
		writeFileSync(file, `${JSON.stringify(c, null, "\t")}\n`);
		console.log(c, `\nsaved to ${file}`);
	} finally {
		for (const s of sockets) s.close();
		for (const run of runs) await farm.cancel(run).catch(() => {});
	}
}

if (import.meta.main) {
	const { values } = parseArgs({
		options: {
			measure: { type: "boolean" },
			watchers: { type: "string", default: "1" },
		},
	});
	const file =
		process.env.CAPACITY_FILE ||
		join(import.meta.dirname, "..", "capacity.json");
	const watchers = Number(values.watchers);
	try {
		if (!(watchers >= 1)) throw new Error("--watchers must be 1 or more");
		if (values.measure) await measure(file);
		else report(file, watchers);
	} catch (err) {
		console.error(`capacity: ${(err as Error).message}`);
		process.exitCode = 1;
	}
}
