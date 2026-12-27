import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	type ClientDuplexStream,
	type ClientWritableStream,
	credentials,
	loadPackageDefinition,
	type ServiceError,
} from "@grpc/grpc-js";
import { loadSync } from "@grpc/proto-loader";
import type { Frame, InputEvent } from "@screenfarm/core";
import type { DeviceScreen, StartScreen } from "./screen.js";

type Direction = "DOWN" | "UP";
interface Point {
	x: number;
	y: number;
}
/** An `idb.HIDEvent` as the gRPC client takes it. */
type HidEvent =
	| {
			press: {
				action: { touch: { point: Point } } | { key: { keycode: number } };
				direction: Direction;
			};
	  }
	| { swipe: { start: Point; end: Point; delta: number } };

const touch = (x: number, y: number, direction: Direction): HidEvent => ({
	press: { action: { touch: { point: { x, y } } }, direction },
});
const key = (keycode: number, direction: Direction): HidEvent => ({
	press: { action: { key: { keycode } }, direction },
});
const press = (keycode: number) => [key(keycode, "DOWN"), key(keycode, "UP")];

const SHIFT = 225;
const COMMAND = 227;
/** `InputEvent` modifier bits, as in CDP. */
const CTRL = 2;
const META = 4;
/** The shortest wheel drag, in points, and how long it holds before it lifts. */
const MIN_SWIPE = 30;
const HOLD_MS = 120;
const DRAG_STEP_MS = 16;
const KEY_V = 25;
const PASTE_SETTLE_MS = 300;

/** Unshifted and shifted characters of the US keyboard's punctuation keys. */
const PUNCTUATION: [
	code: string,
	plain: string,
	shifted: string,
	usage: number,
][] = [
	["Minus", "-", "_", 45],
	["Equal", "=", "+", 46],
	["BracketLeft", "[", "{", 47],
	["BracketRight", "]", "}", 48],
	["Backslash", "\\", "|", 49],
	["Semicolon", ";", ":", 51],
	["Quote", "'", '"', 52],
	["Backquote", "`", "~", 53],
	["Comma", ",", "<", 54],
	["Period", ".", ">", 55],
	["Slash", "/", "?", 56],
];

/** HID key codes (USB HID usage page 7) by `KeyboardEvent.code`. */
const HID_KEYS: Record<string, number> = {
	Enter: 40,
	Escape: 41,
	Backspace: 42,
	Tab: 43,
	Space: 44,
	CapsLock: 57,
	Home: 74,
	PageUp: 75,
	Delete: 76,
	End: 77,
	PageDown: 78,
	ArrowRight: 79,
	ArrowLeft: 80,
	ArrowDown: 81,
	ArrowUp: 82,
	ControlLeft: 224,
	ShiftLeft: SHIFT,
	AltLeft: 226,
	MetaLeft: COMMAND,
	ControlRight: 228,
	ShiftRight: 229,
	AltRight: 230,
	MetaRight: 231,
};
/** Each character a US keyboard types: its key code, and whether Shift is held. */
const US_TEXT: Record<string, [number, boolean]> = {
	" ": [44, false],
	"\n": [40, false],
	"\t": [43, false],
};
for (let i = 0; i < 26; i++) {
	const letter = String.fromCharCode(97 + i);
	HID_KEYS[`Key${letter.toUpperCase()}`] = 4 + i;
	US_TEXT[letter] = [4 + i, false];
	US_TEXT[letter.toUpperCase()] = [4 + i, true];
}
for (let i = 0; i < 10; i++) {
	HID_KEYS[`Digit${(i + 1) % 10}`] = 30 + i;
	US_TEXT["1234567890"[i]] = [30 + i, false];
	US_TEXT["!@#$%^&*()"[i]] = [30 + i, true];
}
for (let i = 0; i < 12; i++) HID_KEYS[`F${i + 1}`] = 58 + i;
for (const [code, plain, shifted, usage] of PUNCTUATION) {
	HID_KEYS[code] = usage;
	US_TEXT[plain] = [usage, false];
	US_TEXT[shifted] = [usage, true];
}

/**
 * What a person's input does on a Simulator (ADR 0033): HID events for idb,
 * or text to paste. Text a US keyboard has is typed: iOS puts a space before
 * a pasted word, so pasting one letter at a time would read "a b c".
 * `state` keeps whether a touch is down, and wheel steps not swiped yet.
 */
export function iosInput(
	event: InputEvent,
	state: { touching: boolean; wheel: { x: number; y: number } },
): { hid: HidEvent[]; thenLift?: HidEvent[] } | { paste: string } {
	switch (event.kind) {
		case "mouse": {
			const { type, x, y } = event;
			if (event.button !== "left" && type !== "mouseMoved") return { hid: [] };
			if (type === "mousePressed") {
				state.touching = true;
				return { hid: [touch(x, y, "DOWN")] };
			}
			if (!state.touching) return { hid: [] };
			if (type === "mouseMoved") return { hid: [touch(x, y, "DOWN")] };
			state.touching = false;
			return { hid: [touch(x, y, "UP")] };
		}
		case "wheel": {
			// A drag this short is a tap to iOS; a trackpad sends steps of a few
			// points. The finger stops before it lifts (`thenLift`), so the page
			// moves by the distance and doesn't fling on.
			const { x, y } = event;
			const w = state.wheel;
			w.x += event.deltaX;
			w.y += event.deltaY;
			const distance = Math.hypot(w.x, w.y);
			if (distance < MIN_SWIPE) return { hid: [] };
			const steps = Math.ceil(distance / 10);
			const drag = Array.from({ length: steps + 1 }, (_, i) =>
				touch(x - (w.x * i) / steps, y - (w.y * i) / steps, "DOWN"),
			);
			state.wheel = { x: 0, y: 0 };
			return {
				hid: drag,
				thenLift: [touch(x - w.x, y - w.y, "UP")],
			};
		}
		case "key": {
			// A key that types goes by its character, so any keyboard layout
			// types what it says. A shortcut goes by the key's place.
			if (event.type === "keyDown" && event.text) {
				return iosInput({ kind: "text", text: event.text }, state);
			}
			const typing =
				event.key.length === 1 && !(event.modifiers & (CTRL | META));
			if (event.type === "keyUp" && typing) return { hid: [] };
			const usage = Object.hasOwn(HID_KEYS, event.code)
				? HID_KEYS[event.code]
				: undefined;
			if (usage === undefined) return { hid: [] };
			return { hid: [key(usage, event.type === "keyDown" ? "DOWN" : "UP")] };
		}
		case "text": {
			const chars = [...event.text];
			if (!chars.every((c) => Object.hasOwn(US_TEXT, c))) {
				return { paste: event.text };
			}
			return {
				hid: chars.flatMap((c) => {
					const [usage, shift] = US_TEXT[c];
					return shift
						? [key(SHIFT, "DOWN"), ...press(usage), key(SHIFT, "UP")]
						: press(usage);
				}),
			};
		}
		case "composition":
			return { hid: [] };
	}
}

/** Splits ffmpeg's MJPEG output, JPEG images back to back, into whole images. */
export class JpegSplitter {
	private pending = Buffer.alloc(0);

	push(chunk: Buffer): Buffer[] {
		this.pending = Buffer.concat([this.pending, chunk]);
		const images: Buffer[] = [];
		// Entropy-coded data escapes 0xFF, so 0xFFD9 only ends an image.
		for (let end = this.pending.indexOf(EOI); end >= 0; ) {
			images.push(this.pending.subarray(0, end + 2));
			this.pending = this.pending.subarray(end + 2);
			end = this.pending.indexOf(EOI);
		}
		return images;
	}
}
const EOI = Buffer.from([0xff, 0xd9]);

interface Companion {
	describe(
		req: object,
		done: (
			err: ServiceError | null,
			res?: {
				target_description?: {
					screen_dimensions?: { width_points: number; height_points: number };
				};
			},
		) => void,
	): void;
	hid(done: (err: ServiceError | null) => void): ClientWritableStream<HidEvent>;
	video_stream(): ClientDuplexStream<object, { payload?: { data?: Buffer } }>;
	close(): void;
}

const proto = loadPackageDefinition(
	loadSync(fileURLToPath(new URL("../proto/idb.proto", import.meta.url)), {
		keepCase: true,
		longs: Number,
		enums: String,
		defaults: true,
		oneofs: true,
	}),
) as unknown as {
	idb: { CompanionService: new (target: string, creds: unknown) => Companion };
};

/** Runs a command and resolves with its stdout, or rejects with its stderr. */
function run(
	cmd: string,
	args: string[],
	{
		input,
		timeout = 60_000,
		signal,
		env,
	}: {
		input?: string;
		timeout?: number;
		signal?: AbortSignal;
		env?: NodeJS.ProcessEnv;
	} = {},
): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = execFile(
			cmd,
			args,
			{ timeout, maxBuffer: 16 << 20, signal, env },
			(err, out, stderr) =>
				err
					? reject(
							new Error(
								`${cmd} ${args[0] ?? ""} ${args[1] ?? ""} failed: ${String(stderr).trim() || err.message}`,
							),
						)
					: resolve(out),
		);
		if (input !== undefined) child.stdin?.end(input);
	});
}

const simctl = (args: string[], opts?: Parameters<typeof run>[2]) =>
	run("xcrun", ["simctl", ...args], opts);

/** A free TCP port on 127.0.0.1. */
function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolve(port));
		});
	});
}

async function until(
	what: string,
	ms: number,
	signal: AbortSignal,
	ready: () => boolean | Promise<boolean>,
): Promise<void> {
	const deadline = Date.now() + ms;
	while (!(await ready())) {
		signal.throwIfAborted();
		if (Date.now() > deadline)
			throw new Error(`${what} took over ${ms / 1000} s.`);
		await sleep(100);
	}
}

interface SimDevice {
	name: string;
	udid: string;
	state: string;
	deviceTypeIdentifier?: string;
}
interface Runtime {
	identifier: string;
	platform?: string;
	isAvailable?: boolean;
	version: string;
	supportedDeviceTypes?: { name: string; identifier: string }[];
}

const SCREEN_PREFIX = "ScreenFarm screen ";

async function devices(): Promise<(SimDevice & { runtime: string })[]> {
	const { devices } = JSON.parse(await simctl(["list", "devices", "-j"])) as {
		devices: Record<string, SimDevice[]>;
	};
	return Object.entries(devices).flatMap(([runtime, list]) =>
		list.map((d) => ({ ...d, runtime })),
	);
}

/**
 * Gets iOS screens ready (ADR 0033): deletes screens a previous run left
 * behind, and makes the template device, booted once, that each screen is a
 * clone of. `device` is a device type name, by default the newest numbered
 * iPhone on the newest iOS runtime. Resolves with the function that starts a
 * screen.
 */
export async function iosScreens(opts: {
	device?: string;
	xctestrun: string;
	log: (line: string) => void;
}): Promise<StartScreen> {
	const leftover = (await devices()).filter((d) =>
		d.name.startsWith(SCREEN_PREFIX),
	);
	await Promise.all(
		leftover.map(async (d) => {
			await simctl(["shutdown", d.udid]).catch(() => {});
			await simctl(["delete", d.udid]);
			opts.log(`Deleted ${d.name}, left from an earlier run.`);
		}),
	);
	const { runtimes } = JSON.parse(await simctl(["list", "runtimes", "-j"])) as {
		runtimes: Runtime[];
	};
	const runtime = runtimes
		.filter((r) => r.platform === "iOS" && r.isAvailable)
		.sort((a, b) =>
			a.version.localeCompare(b.version, undefined, { numeric: true }),
		)
		.at(-1);
	if (!runtime) throw new Error("Xcode has no iOS runtime.");
	const types = runtime.supportedDeviceTypes ?? [];
	const type = opts.device
		? types.find((t) => t.name === opts.device)
		: types
				.filter((t) => /^iPhone \d+$/.test(t.name))
				.sort((a, b) =>
					a.name.localeCompare(b.name, undefined, { numeric: true }),
				)
				.at(-1);
	if (!type) {
		throw new Error(
			opts.device
				? `iOS ${runtime.version} has no device type "${opts.device}" (IOS_DEVICE).`
				: `iOS ${runtime.version} has no iPhone device type.`,
		);
	}
	const name = `ScreenFarm template ${type.name} iOS ${runtime.version}`;
	const template =
		(await devices()).find(
			(d) => d.name === name && d.runtime === runtime.identifier,
		)?.udid ??
		(await createTemplate(name, type.identifier, runtime.identifier, opts.log));
	await simctl(["shutdown", template]).catch(() => {});
	return (id, startUrl, onFrame, onExit, signal) =>
		startScreen(
			template,
			opts.xctestrun,
			id,
			startUrl,
			onFrame,
			onExit,
			signal,
		);
}

/** Makes the template device and boots it once. */
async function createTemplate(
	name: string,
	type: string,
	runtime: string,
	log: (line: string) => void,
): Promise<string> {
	log(`Creating ${name} and booting it once…`);
	const udid = (await simctl(["create", name, type, runtime])).trim();
	try {
		await setUp(udid);
	} catch (err) {
		// Half made, it would be taken as made on the next start.
		await simctl(["shutdown", udid]).catch(() => {});
		await simctl(["delete", udid]).catch(() => {});
		throw err;
	}
	return udid;
}

async function setUp(udid: string): Promise<void> {
	await simctl(["boot", udid]);
	await simctl(["bootstatus", udid, "-b"], { timeout: 300_000 });
	// A new device takes the Mac's language and keyboard. HID keys follow
	// that keyboard, so on a Korean Mac the key codes for "Hi" type "ㅗㅑ".
	// A US keyboard types US text; other text is pasted.
	const write = (...args: string[]) =>
		simctl(["spawn", udid, "defaults", "write", "-g", ...args]);
	await write(
		"AppleKeyboards",
		"-array",
		"en_US@sw=QWERTY;hw=Automatic",
		"emoji@sw=Emoji",
	);
	await write("AppleKeyboardsExpanded", "-int", "1");
	// A device does more first-boot work after bootstatus, and a clone of it
	// would do it again on every screen: Safari opened once, and until quiet.
	await simctl(["launch", udid, "com.apple.mobilesafari"]);
	const deadline = Date.now() + SETTLE_LIMIT_MS;
	const samples: number[] = [];
	while (!settled(samples) && Date.now() < deadline) {
		await sleep(SETTLE_SAMPLE_MS);
		samples.push(await deviceCpu(udid));
	}
}

const SETTLE_SAMPLE_MS = 5000;
const SETTLE_LIMIT_MS = 10 * 60_000;
const QUIET_CPU = 20;
const QUIET_SAMPLES = 3;

/** Whether the last few CPU samples, in percent of one core, are all quiet. */
export function settled(samples: number[]): boolean {
	const last = samples.slice(-QUIET_SAMPLES);
	return last.length === QUIET_SAMPLES && last.every((c) => c < QUIET_CPU);
}

/** The CPU the device's processes use now, in percent of one core: its launchd_sim's children. */
async function deviceCpu(udid: string): Promise<number> {
	const rows = (await run("ps", ["-Ao", "pid=,ppid=,%cpu=,command="]))
		.split("\n")
		.map((line) => line.trim().split(/\s+/));
	const launchd = rows.find(
		(r) => r[3]?.endsWith("launchd_sim") && r.slice(4).join(" ").includes(udid),
	)?.[0];
	return rows
		.filter((r) => launchd !== undefined && r[1] === launchd)
		.reduce((sum, r) => sum + Number.parseFloat(r[2]), 0);
}

const COMPANION = "idb_companion";

async function startScreen(
	template: string,
	xctestrun: string,
	id: string,
	startUrl: string | undefined,
	onFrame: (frame: Frame) => void,
	onExit: (reason: string) => void,
	signal: AbortSignal,
): Promise<DeviceScreen> {
	// Ends the start early: a stop from the server, or a process that died.
	const starting = new AbortController();
	const abort = () =>
		starting.abort(new Error("The screen was stopped while it started."));
	if (signal.aborted) abort();
	else signal.addEventListener("abort", abort, { once: true });
	const sig = starting.signal;
	let ready = false;
	let stopping = false;
	let udid: string | undefined;
	let dir: string | undefined;
	let companion: ChildProcess | undefined;
	let wda: ChildProcess | undefined;
	let client: Companion | undefined;
	let video: { stop(): void } | undefined;
	let wdaPort: number | undefined;

	const stop = async () => {
		stopping = true;
		video?.stop();
		video = undefined;
		wda?.kill();
		// idb_companion 1.7.8 ignores SIGTERM.
		companion?.kill("SIGKILL");
		client?.close();
		if (udid) {
			await simctl(["shutdown", udid]).catch(() => {});
			await simctl(["delete", udid]).catch(() => {});
		}
		if (dir) await rm(dir, { recursive: true, force: true });
	};
	/** A process the screen needs ended, or couldn't start. */
	const lost = (reason: string) => {
		if (stopping) return;
		if (!ready) starting.abort(new Error(reason));
		else void stop().then(() => onExit(reason));
	};
	const watch = (child: ChildProcess, what: string) => {
		child.once("error", (err) =>
			lost(`${what} couldn't start: ${err.message}`),
		);
		child.once("exit", (code) => lost(`${what} exited with code ${code}.`));
		return child;
	};

	try {
		const device = (
			await simctl(["clone", template, `${SCREEN_PREFIX}${id}`])
		).trim();
		udid = device;
		await simctl(["boot", device], { signal: sig });
		await simctl(["bootstatus", device, "-b"], {
			timeout: 120_000,
			signal: sig,
		});
		const tmp = await mkdtemp(join(tmpdir(), "screenfarm-ios-"));
		dir = tmp;

		const openCompanion = async () => {
			const sock = join(tmp, "idb.sock");
			companion = watch(
				spawn(COMPANION, ["--udid", device, "--grpc-domain-sock", sock], {
					stdio: "ignore",
				}),
				COMPANION,
			);
			await until(COMPANION, 15_000, sig, () => existsSync(sock));
			const c = new proto.idb.CompanionService(
				`unix://${sock}`,
				credentials.createInsecure(),
			);
			client = c;
			const size = await new Promise<{ width: number; height: number }>(
				(resolve, reject) =>
					c.describe({}, (err, res) => {
						const d = res?.target_description?.screen_dimensions;
						if (err || !d) reject(err ?? new Error("idb gave no screen size."));
						else resolve({ width: d.width_points, height: d.height_points });
					}),
			);
			return { c, size };
		};
		// For the agent, on loopback only (README.md#webdriveragent).
		const startWda = async () => {
			const [port, mjpeg] = await Promise.all([freePort(), freePort()]);
			wdaPort = port;
			sig.throwIfAborted();
			wda = watch(
				spawn(
					"xcodebuild",
					[
						"test-without-building",
						"-xctestrun",
						xctestrun,
						"-destination",
						`platform=iOS Simulator,id=${device}`,
					],
					{
						stdio: "ignore",
						env: {
							...process.env,
							TEST_RUNNER_USE_IP: "127.0.0.1",
							TEST_RUNNER_USE_PORT: String(port),
							TEST_RUNNER_MJPEG_SERVER_PORT: String(mjpeg),
						},
					},
				),
				"WebDriverAgent",
			);
			await until("WebDriverAgent", 120_000, sig, async () => {
				try {
					return (
						await fetch(`http://127.0.0.1:${port}/status`, { signal: sig })
					).ok;
				} catch {
					return false;
				}
			});
		};
		const [{ c, size }] = await Promise.all([openCompanion(), startWda()]);
		// After WebDriverAgent, whose runner app would cover the page.
		if (startUrl) await simctl(["openurl", device, startUrl], { signal: sig });
		sig.throwIfAborted();
		ready = true;
		signal.removeEventListener("abort", abort);

		const state = { touching: false, wheel: { x: 0, y: 0 } };
		let pastedAt = Number.NEGATIVE_INFINITY;
		/** Sends `events`, `gap` ms apart: iOS takes a drag's speed from their timing. */
		const hid = async (events: HidEvent[], gap = 0) => {
			let call: ReturnType<Companion["hid"]> | undefined;
			const done = new Promise<void>((resolve, reject) => {
				call = c.hid((err) => (err ? reject(err) : resolve()));
			});
			for (const e of events) {
				call?.write(e);
				if (gap) await sleep(gap);
			}
			call?.end();
			await done;
		};
		return {
			stream(on) {
				if (stopping) return;
				video?.stop();
				video = on ? streamVideo(c, size, onFrame, lost) : undefined;
			},
			async input(event) {
				// iOS inserts a paste a moment after Cmd+V; input sent sooner lands first.
				const settle = pastedAt + PASTE_SETTLE_MS - performance.now();
				if (settle > 0) await sleep(settle);
				const action = iosInput(event, state);
				if ("paste" in action) {
					// Without a UTF-8 locale, as under launchd, pbcopy can't read Hangul.
					await simctl(["pbcopy", device], {
						input: action.paste,
						env: { ...process.env, LC_ALL: "en_US.UTF-8" },
					});
					await hid([
						key(COMMAND, "DOWN"),
						...press(KEY_V),
						key(COMMAND, "UP"),
					]);
					pastedAt = performance.now();
				} else if (action.hid.length > 0) {
					await hid(action.hid, action.thenLift ? DRAG_STEP_MS : 0);
					if (action.thenLift) {
						await sleep(HOLD_MS);
						await hid(action.thenLift);
					}
				}
			},
			stop,
			port: (name) => (name === "wda" ? wdaPort : undefined),
			app: {
				type: "application/zip",
				install: async (path, signal) => {
					await simctl(["install", device, path], { signal, timeout: 0 });
				},
			},
		};
	} catch (err) {
		// The other half of the start gives up too.
		if (!sig.aborted) starting.abort(err);
		await stop();
		throw sig.reason;
	}
}

/**
 * Decodes the companion's h264 stream to JPEGs at the screen's size in
 * points. ffmpeg runs with one thread: frame threading holds a frame per
 * thread, about 400 ms on a 10-core Mac, which a tap must not wait for (#174).
 */
function streamVideo(
	c: Companion,
	size: { width: number; height: number },
	onFrame: (frame: Frame) => void,
	lost: (reason: string) => void,
): { stop(): void } {
	const call = c.video_stream();
	const ffmpeg = spawn(
		"ffmpeg",
		[
			"-loglevel",
			"error",
			"-threads",
			"1",
			// A still screen sends little, and the default probe waits for 5 MB.
			"-probesize",
			"32",
			"-analyzeduration",
			"0",
			"-f",
			"h264",
			"-i",
			"-",
			"-vf",
			`scale=${size.width}:${size.height}`,
			"-q:v",
			"5",
			"-f",
			"image2pipe",
			"-c:v",
			"mjpeg",
			"-",
		],
		{ stdio: ["pipe", "pipe", "ignore"] },
	);
	// Either end stopping on its own leaves the screen without a picture.
	let stopped = false;
	const end = (reason: string) => {
		if (!stopped) lost(reason);
	};
	ffmpeg.once("error", (err) => end(`ffmpeg couldn't start: ${err.message}`));
	ffmpeg.once("exit", (code) => end(`ffmpeg exited with code ${code}.`));
	call.on("error", (err) => end(`idb's video stream failed: ${err.message}`));
	call.on("end", () => end("idb's video stream ended."));
	call.on("data", (m) => {
		if (m.payload?.data) ffmpeg.stdin.write(m.payload.data);
	});
	ffmpeg.stdin.on("error", () => {});
	call.write({
		start: {
			fps: 60,
			format: "H264",
			compression_quality: 0.2,
			scale_factor: 1,
		},
	});
	const splitter = new JpegSplitter();
	ffmpeg.stdout.on("data", (chunk: Buffer) => {
		for (const jpeg of splitter.push(chunk)) {
			onFrame({
				data: jpeg.toString("base64"),
				metadata: {
					deviceWidth: size.width,
					deviceHeight: size.height,
					offsetTop: 0,
					pageScaleFactor: 1,
				},
			});
		}
	});
	return {
		stop() {
			stopped = true;
			call.cancel();
			ffmpeg.stdin.end();
			// ffmpeg waiting on its input ignores SIGTERM.
			ffmpeg.kill("SIGKILL");
		},
	};
}
