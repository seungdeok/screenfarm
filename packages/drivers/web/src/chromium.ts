import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";

const STARTUP_TIMEOUT_MS = 15_000;
const KILL_AFTER_MS = 5_000;
const LISTENING = /DevTools listening on (ws:\/\/\S+)/;

export interface Chromium {
	child: ChildProcess;
	/** The browser's DevTools WebSocket URL, only reachable from this host. */
	wsUrl: string;
	profileDir: string;
}

export async function launchChromium(opts: {
	chromiumPath: string;
	dataDir: string;
	screenId: string;
	startUrl?: string;
	onExit: (code: number | null) => void;
}): Promise<Chromium> {
	const profileDir = join(opts.dataDir, opts.screenId);
	await mkdir(profileDir, { recursive: true, mode: 0o700 });
	const child = spawn(
		opts.chromiumPath,
		[
			"--headless=new",
			"--remote-debugging-address=127.0.0.1",
			"--remote-debugging-port=0",
			`--user-data-dir=${profileDir}`,
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-dev-shm-usage",
			"--window-size=1280,800",
			"--no-sandbox",
			opts.startUrl ?? "about:blank",
		],
		{ stdio: ["ignore", "ignore", "pipe"] },
	);
	child.on("exit", (code) => opts.onExit(code));
	try {
		const wsUrl = await waitForDevToolsUrl(child.stderr, STARTUP_TIMEOUT_MS);
		// Keep draining stderr so a chatty Chromium never blocks on a full pipe.
		child.stderr?.resume();
		return { child, wsUrl, profileDir };
	} catch (err) {
		await stopChromium({ child, profileDir });
		throw err;
	}
}

/** Resolves with the DevTools URL Chromium prints on stderr at startup. */
export function waitForDevToolsUrl(
	stderr: Readable | null,
	timeoutMs: number,
): Promise<string> {
	return new Promise((resolve, reject) => {
		if (!stderr) return reject(new Error("chromium has no stderr"));
		let seen = "";
		const done = (err: Error | null, url?: string) => {
			clearTimeout(timer);
			stderr.off("data", onData);
			stderr.off("end", onEnd);
			if (err) reject(err);
			else resolve(url as string);
		};
		const onData = (chunk: Buffer | string) => {
			// ponytail: keeps all startup output, fine for the few KB Chromium prints.
			seen += chunk.toString();
			const match = LISTENING.exec(seen);
			if (match) done(null, match[1]);
		};
		const onEnd = () =>
			done(new Error(`chromium exited before DevTools was ready:\n${seen}`));
		const timer = setTimeout(
			() =>
				done(new Error(`no DevTools URL from chromium within ${timeoutMs}ms`)),
			timeoutMs,
		);
		stderr.on("data", onData);
		stderr.on("end", onEnd);
	});
}

/** SIGTERM, SIGKILL after 5s, then delete the profile. */
export async function stopChromium(
	c: Pick<Chromium, "child" | "profileDir">,
): Promise<void> {
	const { child } = c;
	if (child.exitCode === null && child.signalCode === null) {
		const exited = new Promise((r) => child.once("exit", r));
		child.kill("SIGTERM");
		const timer = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
		await exited;
		clearTimeout(timer);
	}
	await rm(c.profileDir, { recursive: true, force: true });
}
