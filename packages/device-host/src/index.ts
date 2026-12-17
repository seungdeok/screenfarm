import { execFile, execFileSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
	Availability,
	Frame,
	Hello,
	HostMessage,
	HostRequest,
} from "@screenfarm/core";
import { WebSocketServer } from "ws";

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
	const idb = (m.env.PATH ?? "")
		.split(":")
		.some((dir) => dir && m.exists(join(dir, "idb_companion")));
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
		// ponytail: WebDriverAgent is checked by the PR that starts it.
		[idb, "idb_companion on PATH"],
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
 * Only test screens are built so far, so with `mac`, the result of
 * `checkKinds`, a kind says what the Mac misses, or else that it can't run.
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
	const only = (a: Availability): Availability =>
		a.available
			? {
					available: false,
					reason:
						"This device host runs only test screens so far. Start it with DEVICE_HOST_TEST_SCREENS=1.",
				}
			: a;
	return { type: "hello", ios: only(mac.ios), android: only(mac.android) };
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

/**
 * Listens for the ScreenFarm server. A connection must carry
 * `Authorization: Bearer <key>`; the host then sends `hello` and answers the
 * messages of README.md#messages. With `testScreens`, every screen is a test
 * screen: it shows a test pattern and answers each input with a new frame.
 */
export function serve(opts: {
	key: string;
	port: number;
	host: string;
	hello: Hello;
	testScreens?: boolean;
}): Promise<Server> {
	const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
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
			const send = (m: HostMessage) => ws.send(JSON.stringify(m));
			send(opts.hello);
			// Screens of this connection, and whether each streams. They end with it.
			const screens = new Map<string, { streaming: boolean }>();
			const answer = (req: HostRequest): string | undefined => {
				const screen = screens.get(req.screen);
				switch (req.type) {
					case "start": {
						const kind: Availability | undefined = opts.hello[req.kind];
						if (!opts.testScreens) {
							return kind?.available === false
								? kind.reason
								: "This device host runs only test screens so far. Start it with DEVICE_HOST_TEST_SCREENS=1.";
						}
						if (screen) return "That screen is already running.";
						screens.set(req.screen, { streaming: false });
						return;
					}
					case "stop":
						screens.delete(req.screen);
						return;
					case "stream":
						if (screen) screen.streaming = req.on;
						if (screen?.streaming) {
							send({ type: "frame", screen: req.screen, frame: TEST_FRAME });
						}
						return;
					case "input":
						if (!screen) return "No such screen.";
						if (screen.streaming) {
							send({ type: "frame", screen: req.screen, frame: TEST_FRAME });
						}
						return;
					default:
						return `This device host doesn't know the request "${(req as { type: unknown }).type}".`;
				}
			};
			ws.on("message", (data) => {
				let req: HostRequest | null;
				try {
					req = JSON.parse(String(data));
				} catch {
					return;
				}
				if (typeof req !== "object" || req === null) return;
				const error = answer(req);
				if (req.type === "stream") return;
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
