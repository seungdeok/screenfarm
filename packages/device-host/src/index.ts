import { execFile, execFileSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";

/** Whether the host can run one kind of device screen, and why not. */
export type Availability =
	| { available: true }
	| { available: false; reason: string };

/** The first message the host sends on a connection (ADR 0033). */
export interface Hello {
	type: "hello";
	ios: Availability;
	android: Availability;
}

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
 * Listens for the ScreenFarm server. A connection must carry
 * `Authorization: Bearer <key>`; the host then sends `hello`.
 */
export function serve(opts: {
	key: string;
	port: number;
	host: string;
	hello: Hello;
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
			ws.send(JSON.stringify(opts.hello));
		});
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(opts.port, opts.host, () => resolve(server));
	});
}
