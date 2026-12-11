import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";

const KILL_AFTER_MS = 5_000;

export interface Chromium {
	child: ChildProcess;
	/** DevTools over `--remote-debugging-pipe`: no port at all (ADR 0025). */
	toBrowser: Writable;
	fromBrowser: Readable;
	profileDir: string;
	/** Chromium's TMPDIR. It leaves empty folders there that it never removes. */
	tmpDir: string;
}

export async function launchChromium(opts: {
	chromiumPath: string;
	dataDir: string;
	screenId: string;
	startUrl?: string;
	/** The whole browser's user agent, so a new page has it from its first request. */
	userAgent?: string;
	onExit: (code: number | null) => void;
}): Promise<Chromium> {
	const profileDir = join(opts.dataDir, opts.screenId);
	await mkdir(profileDir, { recursive: true, mode: 0o700 });
	// Not inside the profile: Chromium puts its SingletonSocket here, and a
	// longer path passes the unix socket limit, so Chromium aborts at startup.
	const tmpDir = await mkdtemp(join(tmpdir(), "sf-"));
	// Chromium reads DevTools commands on fd 3 and writes replies on fd 4.
	const child = spawn(
		opts.chromiumPath,
		[
			"--headless=new",
			"--remote-debugging-pipe",
			`--user-data-dir=${profileDir}`,
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-dev-shm-usage",
			"--window-size=1280,800",
			"--no-sandbox",
			...(opts.userAgent ? [`--user-agent=${opts.userAgent}`] : []),
			opts.startUrl ?? "about:blank",
		],
		{
			stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
			env: { ...process.env, TMPDIR: tmpDir },
		},
	);
	try {
		await once(child, "spawn");
	} catch (err) {
		await rm(profileDir, { recursive: true, force: true });
		await rm(tmpDir, { recursive: true, force: true });
		throw err;
	}
	child.on("error", () => {});
	child.on("exit", (code) => opts.onExit(code));
	// Keep draining stderr so a chatty Chromium never blocks on a full pipe.
	child.stderr?.resume();
	return {
		child,
		toBrowser: child.stdio[3] as Writable,
		fromBrowser: child.stdio[4] as Readable,
		profileDir,
		tmpDir,
	};
}

/** SIGTERM, SIGKILL after 5s, then delete the profile and TMPDIR. */
export async function stopChromium(
	c: Pick<Chromium, "child" | "profileDir" | "tmpDir">,
): Promise<void> {
	const { child } = c;
	if (child.exitCode === null && child.signalCode === null) {
		const exited = new Promise((r) => child.once("exit", r));
		child.kill("SIGTERM");
		const timer = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
		await exited;
		clearTimeout(timer);
	}
	// Chromium's helper processes can still be writing a moment after the
	// browser exits, so a folder may not be empty yet (ENOTEMPTY): retry.
	const all = { recursive: true, force: true, maxRetries: 5 };
	await rm(c.profileDir, all);
	await rm(c.tmpDir, all);
}
