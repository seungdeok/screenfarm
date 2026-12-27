import { execFile, execFileSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	type Availability,
	type DeviceKind,
	type Frame,
	type Hello,
	type HostMessage,
	type HostRequest,
	MAX_HOST_MESSAGE,
} from "@screenfarm/core";
import { type WebSocket, WebSocketServer } from "ws";
import type { AndroidImage } from "./android.js";
import { Channels } from "./channels.js";
import { type InstallOptions, installer } from "./install.js";
import type { DeviceScreen, StartScreen } from "./screen.js";

export type { ScreenApp, StartScreen } from "./screen.js";

/** What `checkKinds` looks at, so tests can fake a Mac. */
export interface Machine {
	/** The hardware, not Node's own build: x64 Node runs on these too, under Rosetta. */
	appleSilicon(): boolean;
	env: Record<string, string | undefined>;
	/** The command's stdout, or undefined if it fails. */
	output(cmd: string, args: string[]): Promise<string | undefined>;
	exists(path: string): boolean;
	list(dir: string): string[];
}

function isAppleSilicon(): boolean {
	if (process.platform !== "darwin") return false;
	try {
		return (
			execFileSync("sysctl", ["-n", "hw.optional.arm64"], {
				encoding: "utf8",
			}).trim() === "1"
		);
	} catch {
		return false; // Intel Macs don't have the key.
	}
}

export const thisMachine: Machine = {
	appleSilicon: isAppleSilicon,
	env: process.env,
	output: (cmd, args) =>
		new Promise((resolve) =>
			execFile(cmd, args, { timeout: 30_000 }, (err, out) =>
				resolve(err ? undefined : out),
			),
		),
	exists: existsSync,
	list: (dir) => {
		try {
			return readdirSync(dir);
		} catch {
			return [];
		}
	},
};

/** `missing` lists what is absent; empty means available. */
const availability = (missing: string[], where = ""): Availability =>
	missing.length === 0
		? { available: true }
		: { available: false, reason: `Missing ${missing.join(", ")}${where}.` };

/** Where the Android SDK is: ANDROID_HOME, ANDROID_SDK_ROOT, or Android Studio's place. */
export const sdkDir = (env: Machine["env"]) =>
	env.ANDROID_HOME ||
	env.ANDROID_SDK_ROOT ||
	join(env.HOME || homedir(), "Library/Android/sdk");

/**
 * The arm64 system image emulators start from: the highest API level, and
 * `google_apis` before `default`. Only these tags allow `adb root` (ADR 0034).
 */
export function findImage(m: Machine, sdk: string): AndroidImage | undefined {
	const images = join(sdk, "system-images");
	const level = (target: string) => Number(/\d+$/.exec(target)?.[0] ?? -1);
	return m
		.list(images)
		.sort((a, b) => level(b) - level(a))
		.flatMap((target) =>
			["google_apis", "default"].map((tag) => ({ target, tag })),
		)
		.find(({ target, tag }) =>
			m.exists(join(images, target, tag, "arm64-v8a")),
		);
}

/** What the Mac has for iOS (ADR 0033) and Android (ADR 0034) screens, and the system image Android screens start from. */
export async function checkKinds(
	m: Machine,
): Promise<Omit<Hello, "type"> & { image?: AndroidImage }> {
	if (!m.appleSilicon()) {
		const no = availability(["a Mac with Apple Silicon"]);
		return { ios: no, android: no };
	}
	const runtimes = await m.output("xcrun", [
		"simctl",
		"list",
		"runtimes",
		"-j",
	]);
	const iosRuntime = (
		JSON.parse(runtimes ?? "{}") as {
			runtimes?: { platform?: string; isAvailable?: boolean }[];
		}
	).runtimes?.some((r) => r.platform === "iOS" && r.isAvailable);
	const onPath = (cmd: string) =>
		(m.env.PATH ?? "")
			.split(":")
			.some((dir) => dir && m.exists(join(dir, cmd)));
	const wda = m.env.IOS_WDA_XCTESTRUN;
	const sdk = sdkDir(m.env);
	const image = findImage(m, sdk);
	const ios = [
		[runtimes !== undefined, "Xcode (xcrun simctl)"],
		[runtimes === undefined || iosRuntime === true, "an iOS runtime in Xcode"],
		[onPath("idb_companion"), "idb_companion on PATH"],
		[onPath("ffmpeg"), "ffmpeg on PATH"],
		[!!wda && m.exists(wda), "a WebDriverAgent build at IOS_WDA_XCTESTRUN"],
	] as const;
	const android = [
		[m.exists(join(sdk, "emulator/emulator")), "the emulator"],
		[m.exists(join(sdk, "platform-tools/adb")), "adb"],
		[image !== undefined, "an arm64 system image (google_apis or default)"],
	] as const;
	const absent = (needs: readonly (readonly [boolean, string])[]) =>
		needs.filter(([has]) => !has).map(([, what]) => what);
	return {
		ios: availability(absent(ios)),
		android: availability(absent(android), ` in the Android SDK at ${sdk}`),
		...(image && { image }),
	};
}

const sha256 = (s: string) => createHash("sha256").update(s).digest();

/**
 * The hello the host sends. Without `mac`, the host runs test screens.
 * With `mac`, the result of `checkKinds`, each kind is as the Mac has it.
 */
export function hostHello(mac?: Omit<Hello, "type">): Hello {
	if (!mac) {
		return {
			type: "hello",
			ios: { available: true },
			android: { available: true },
			test: true,
		};
	}
	return { type: "hello", ios: mac.ios, android: mac.android };
}

/** How often the host checks again for a kind it can't run yet. */
const RECHECK_MS = 30_000;

/**
 * While `hello` says a kind isn't available, calls `check` every RECHECK_MS
 * and hands each hello that differs from the one before to `changed`. Stops
 * once both kinds are available, or when the returned function is called.
 */
export function recheckKinds(
	hello: Hello,
	check: () => Promise<Hello>,
	changed: (hello: Hello) => void,
): () => void {
	let last = hello;
	let timer: NodeJS.Timeout | undefined;
	let stopped = false;
	const next = () => {
		if (stopped || (last.ios.available && last.android.available)) return;
		timer = setTimeout(async () => {
			// A check that fails, as `xcrun` can while the Mac starts up, changes nothing.
			const now = await check().catch(() => last);
			if (stopped) return;
			if (JSON.stringify(now) !== JSON.stringify(last)) changed(now);
			last = now;
			next();
		}, RECHECK_MS);
	};
	next();
	return () => {
		stopped = true;
		clearTimeout(timer);
	};
}

/** The picture every test screen shows: color bars, 180×390. */
const TEST_FRAME: Frame = {
	data: readFileSync(new URL("../test-pattern.jpg", import.meta.url)).toString(
		"base64",
	),
	metadata: {
		deviceWidth: 180,
		deviceHeight: 390,
		offsetTop: 0,
		pageScaleFactor: 1,
	},
};

/** A screen that shows a test pattern and answers each input with a new frame. */
/**
 * Stops the device host, once for every signal that asks: no more checks of
 * the Mac, then a template being made, then every screen.
 */
export function shutdown(steps: {
	stopRechecking: () => void;
	quit: AbortController;
	checking: () => Promise<unknown>;
	stopScreens: () => Promise<void>;
}): () => Promise<void> {
	let stopping: Promise<void> | undefined;
	const stop = async () => {
		steps.stopRechecking();
		steps.quit.abort();
		await steps.checking().catch(() => {});
		await steps.stopScreens();
	};
	return () => {
		stopping ??= stop();
		return stopping;
	};
}

export const testScreen: StartScreen = async (_id, _url, onFrame) => {
	let streaming = false;
	return {
		stream(on) {
			streaming = on;
			if (on) onFrame(TEST_FRAME);
		},
		async input() {
			if (streaming) onFrame(TEST_FRAME);
		},
		async stop() {},
	};
};

/** While a connection has this much unsent, each screen's newest frame waits for it to drain, like the server's /ws fanout. */
const MAX_BUFFERED = 1024 * 1024;

/**
 * Sends each screen's frames over `ws`. While it has more than MAX_BUFFERED
 * unsent, each screen's newest frame waits and goes once it drains.
 */
export function frameSender(
	ws: Pick<WebSocket, "bufferedAmount">,
	send: (m: HostMessage) => void,
) {
	const waiting = new Map<string, Frame>();
	let drain: NodeJS.Timeout | undefined;
	return {
		send(id: string, frame: Frame) {
			if (ws.bufferedAmount <= MAX_BUFFERED) {
				// Clearing the waiting frame means an older one can never follow this one.
				waiting.delete(id);
				send({ type: "frame", screen: id, frame });
				return;
			}
			waiting.set(id, frame);
			drain ??= setInterval(() => {
				for (const [id, frame] of waiting) {
					if (ws.bufferedAmount > MAX_BUFFERED) return;
					waiting.delete(id);
					send({ type: "frame", screen: id, frame });
				}
				clearInterval(drain);
				drain = undefined;
			}, 100);
		},
		/** Drops the screen's waiting frame, once it stops. */
		forget: (id: string) => void waiting.delete(id),
		close: () => clearInterval(drain),
	};
}

/**
 * Listens for the ScreenFarm server. A connection must carry
 * `Authorization: Bearer <key>`; the host then sends `hello` and answers the
 * messages of README.md#messages, starting each screen with its kind's
 * function in `kinds`. `update` replaces the hello and `kinds`, and sends
 * the new hello to every connection if it differs. `stopScreens` stops taking
 * connections and starts, then stops every screen.
 */
export function serve(opts: {
	key: string;
	port: number;
	host: string;
	hello: Hello;
	kinds: Partial<Record<DeviceKind, StartScreen>>;
	/** Where and how app uploads are kept. Tests change it. */
	apps?: Pick<InstallOptions, "tmp" | "free" | "limits" | "log">;
}): Promise<
	Server & {
		update(hello: Hello, kinds: Partial<Record<DeviceKind, StartScreen>>): void;
		stopScreens(): Promise<void>;
	}
> {
	// A kind is available only with a function that starts its screens.
	const helloOf = (
		said: Hello,
		kinds: Partial<Record<DeviceKind, StartScreen>>,
	): Hello => {
		const availability = (kind: DeviceKind): Availability =>
			kinds[kind] || !said[kind].available
				? said[kind]
				: {
						available: false,
						reason: `This device host doesn't run ${kind} screens.`,
					};
		return {
			...said,
			ios: availability("ios"),
			android: availability("android"),
		};
	};
	let kinds = opts.kinds;
	let hello = helloOf(opts.hello, kinds);
	const wss = new WebSocketServer({
		noServer: true,
		maxPayload: MAX_HOST_MESSAGE,
	});
	// Screens that have started, on any connection, for app uploads. `gone`
	// aborts once the screen stops.
	const ready = new Map<
		string,
		{ screen: DeviceScreen; gone: AbortController }
	>();
	const forget = (id: string) => {
		ready.get(id)?.gone.abort();
		ready.delete(id);
	};
	const install = installer({
		key: opts.key,
		find: (id) => {
			const r = ready.get(id);
			return r && { screen: r.screen, gone: r.gone.signal };
		},
		...opts.apps,
	});
	const server = createServer((req, res) =>
		install(req, res).catch((err: Error) => {
			console.error(`An app upload failed: ${err.message}`);
			if (res.headersSent) res.destroy();
			else res.writeHead(500, { connection: "close" }).end();
		}),
	);
	// Every request but an upload is answered before its body is read, and an upload keeps its own time (ADR 0049).
	server.requestTimeout = 0;
	/** Each connection's stop of all its screens, and its send. */
	const connections = new Map<() => Promise<void>, (m: HostMessage) => void>();
	let closing = false;
	server.on("upgrade", (req, socket, head) => {
		socket.on("error", () => socket.destroy());
		const given = req.headers.authorization ?? "";
		if (!timingSafeEqual(sha256(given), sha256(`Bearer ${opts.key}`))) {
			// No HTTP timeout covers an upgrade's socket, and a client may never close its side.
			socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n", () =>
				socket.destroy(),
			);
			return;
		}
		wss.handleUpgrade(req, socket, head, (ws) => {
			ws.on("error", () => ws.terminate());
			const send = (m: HostMessage) => {
				if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
			};
			send(hello);
			// Screens of this connection, from the moment they start. They end
			// with it. A screen's inputs run one after another, in `queue`.
			const screens = new Map<
				string,
				{
					started: Promise<DeviceScreen>;
					abort: AbortController;
					queue: Promise<unknown>;
				}
			>();
			const channels = new Channels(ws, send);
			const frames = frameSender(ws, send);
			const stop = async (id: string) => {
				const screen = screens.get(id);
				screens.delete(id);
				frames.forget(id);
				forget(id);
				channels.closeScreen(id);
				screen?.abort.abort();
				await (await screen?.started.catch(() => undefined))?.stop();
			};
			const stopAll = async () => {
				await Promise.all([...screens.keys()].map(stop));
			};
			connections.set(stopAll, send);
			ws.on("close", () => {
				frames.close();
				channels.closeAll();
				connections.delete(stopAll);
				void stopAll();
			});
			const answer = async (req: HostRequest): Promise<string | undefined> => {
				const screen = "screen" in req ? screens.get(req.screen) : undefined;
				switch (req.type) {
					case "start": {
						const start = Object.hasOwn(kinds, req.kind)
							? kinds[req.kind]
							: undefined;
						if (!start) {
							const said: Availability | undefined = hello[req.kind];
							return said?.available === false
								? said.reason
								: `This device host doesn't run ${req.kind} screens.`;
						}
						if (screen) return "That screen is already running.";
						if (closing) return "The device host is shutting down.";
						const abort = new AbortController();
						const entry = {
							abort,
							started: start(
								req.screen,
								req.startUrl,
								(frame) => frames.send(req.screen, frame),
								(reason) => {
									if (screens.get(req.screen) !== entry) return;
									screens.delete(req.screen);
									forget(req.screen);
									channels.closeScreen(req.screen);
									frames.forget(req.screen);
									send({ type: "exit", screen: req.screen, reason });
								},
								abort.signal,
							),
							queue: Promise.resolve() as Promise<unknown>,
						};
						screens.set(req.screen, entry);
						let started: DeviceScreen;
						try {
							started = await entry.started;
						} catch (err) {
							if (screens.get(req.screen) !== entry) {
								return "The screen was stopped while it started.";
							}
							screens.delete(req.screen);
							return (err as Error).message;
						}
						// A stop while it started has taken it out, and stops it.
						if (screens.get(req.screen) !== entry) {
							return "The screen was stopped while it started.";
						}
						ready.set(req.screen, {
							screen: started,
							gone: new AbortController(),
						});
						return;
					}
					case "stop":
						await stop(req.screen);
						return;
					case "stream":
						void screen?.started.then((s) => s.stream(req.on)).catch(() => {});
						return;
					case "input": {
						if (!screen) return "No such screen.";
						const done = screen.queue.then(async () =>
							(await screen.started).input(req.event),
						);
						screen.queue = done.catch(() => {});
						try {
							await done;
						} catch (err) {
							return (err as Error).message;
						}
						return;
					}
					case "open": {
						if (!screen) return "No such screen.";
						const ready = await screen.started.catch(() => undefined);
						if (!ready || screens.get(req.screen) !== screen) {
							return "No such screen.";
						}
						const port = ready.port?.(req.port);
						if (port === undefined) {
							return `That screen has no ${req.port} port.`;
						}
						return channels.connect(req.screen, req.channel, req.port, port);
					}
					case "close":
					case "pause":
					case "resume":
						channels.message(req);
						return;
					default:
						return `This device host doesn't know the request "${(req as { type: unknown }).type}".`;
				}
			};
			ws.on("message", async (data, binary) => {
				if (binary) return channels.received(data as Buffer);
				let req: HostRequest | null;
				try {
					req = JSON.parse(String(data));
				} catch {
					return;
				}
				if (typeof req !== "object" || req === null) return;
				const error = await answer(req);
				if (!("id" in req)) return;
				send(
					error === undefined
						? { type: "ok", id: req.id }
						: { type: "error", id: req.id, message: error },
				);
			});
		});
	});
	const stopScreens = async () => {
		closing = true;
		server.close();
		await Promise.all([...connections.keys()].map((stopAll) => stopAll()));
	};
	const update = (
		said: Hello,
		next: Partial<Record<DeviceKind, StartScreen>>,
	) => {
		kinds = next;
		const before = JSON.stringify(hello);
		hello = helloOf(said, kinds);
		if (JSON.stringify(hello) === before) return;
		for (const send of connections.values()) send(hello);
	};
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(opts.port, opts.host, () =>
			resolve(Object.assign(server, { update, stopScreens })),
		);
	});
}
