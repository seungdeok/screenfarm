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
import { WebSocketServer } from "ws";
import { Channels } from "./channels.js";
import type { DeviceScreen, StartScreen } from "./screen.js";

export type { StartScreen } from "./screen.js";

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

/** What the Mac has for iOS (ADR 0033) and Android (ADR 0034) screens. */
export async function checkKinds(m: Machine): Promise<Omit<Hello, "type">> {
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
	const sdk =
		m.env.ANDROID_HOME ||
		m.env.ANDROID_SDK_ROOT ||
		join(m.env.HOME || homedir(), "Library/Android/sdk");
	const images = join(sdk, "system-images");
	// <api>/<tag>/arm64-v8a; only these tags allow `adb root` (ADR 0034).
	const image = m
		.list(images)
		.some((api) =>
			["google_apis", "default"].some((tag) =>
				m.exists(join(images, api, tag, "arm64-v8a")),
			),
		);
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
		[image, "an arm64 system image (google_apis or default)"],
	] as const;
	const absent = (needs: readonly (readonly [boolean, string])[]) =>
		needs.filter(([has]) => !has).map(([, what]) => what);
	return {
		ios: availability(absent(ios)),
		android: availability(absent(android), ` in the Android SDK at ${sdk}`),
	};
}

const sha256 = (s: string) => createHash("sha256").update(s).digest();

/**
 * The hello the host sends. Without `mac`, the host runs test screens.
 * With `mac`, the result of `checkKinds`, iOS is as the Mac has it, and
 * Android, not built yet, says what the Mac misses or else that it can't run.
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
	const android: Availability = mac.android.available
		? {
				available: false,
				reason:
					"This device host runs Android screens only as test screens so far. Start it with DEVICE_HOST_TEST_SCREENS=1.",
			}
		: mac.android;
	return { type: "hello", ios: mac.ios, android };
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

/**
 * Listens for the ScreenFarm server. A connection must carry
 * `Authorization: Bearer <key>`; the host then sends `hello` and answers the
 * messages of README.md#messages, starting each screen with its kind's
 * function in `kinds`.
 */
export function serve(opts: {
	key: string;
	port: number;
	host: string;
	hello: Hello;
	kinds: Partial<Record<DeviceKind, StartScreen>>;
}): Promise<Server> {
	// A kind is available only with a function that starts its screens.
	const unavailable = (kind: DeviceKind): Availability | undefined => {
		if (opts.kinds[kind]) return undefined;
		const said = opts.hello[kind];
		return said.available
			? {
					available: false,
					reason: `This device host doesn't run ${kind} screens.`,
				}
			: said;
	};
	const hello: Hello = {
		...opts.hello,
		ios: unavailable("ios") ?? opts.hello.ios,
		android: unavailable("android") ?? opts.hello.android,
	};
	const wss = new WebSocketServer({
		noServer: true,
		maxPayload: MAX_HOST_MESSAGE,
	});
	const server = createServer((_req, res) => res.writeHead(404).end());
	server.on("upgrade", (req, socket, head) => {
		socket.on("error", () => socket.destroy());
		const given = req.headers.authorization ?? "";
		if (!timingSafeEqual(sha256(given), sha256(`Bearer ${opts.key}`))) {
			socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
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
			const stop = async (id: string) => {
				const screen = screens.get(id);
				screens.delete(id);
				channels.closeScreen(id);
				screen?.abort.abort();
				await (await screen?.started.catch(() => undefined))?.stop();
			};
			ws.on("close", () => {
				channels.closeAll();
				for (const id of [...screens.keys()]) void stop(id);
			});
			const answer = async (req: HostRequest): Promise<string | undefined> => {
				const screen = "screen" in req ? screens.get(req.screen) : undefined;
				switch (req.type) {
					case "start": {
						const start = Object.hasOwn(opts.kinds, req.kind)
							? opts.kinds[req.kind]
							: undefined;
						if (!start) {
							const said: Availability | undefined = hello[req.kind];
							return said?.available === false
								? said.reason
								: `This device host doesn't run ${req.kind} screens.`;
						}
						if (screen) return "That screen is already running.";
						const abort = new AbortController();
						const entry = {
							abort,
							started: start(
								req.screen,
								req.startUrl,
								(frame) => send({ type: "frame", screen: req.screen, frame }),
								(reason) => {
									if (screens.get(req.screen) !== entry) return;
									screens.delete(req.screen);
									channels.closeScreen(req.screen);
									send({ type: "exit", screen: req.screen, reason });
								},
								abort.signal,
							),
							queue: Promise.resolve() as Promise<unknown>,
						};
						screens.set(req.screen, entry);
						try {
							await entry.started;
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
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(opts.port, opts.host, () => resolve(server));
	});
}
