import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer, isIP } from "node:net";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import grpc from "@grpc/grpc-js";
import loader from "@grpc/proto-loader";
import type { Frame, InputEvent } from "@screenfarm/core";
import sharp from "sharp";
import type { DeviceScreen, StartScreen } from "./screen.js";

/** A system image in the SDK, `system-images/<target>/<tag>/arm64-v8a`. */
export interface AndroidImage {
	target: string;
	tag: string;
}

/** A frame of streamScreenshot, RGB888. */
export interface EmulatorImage {
	format: { width: number; height: number };
	image: Uint8Array;
}

/** The calls of the emulator's gRPC EmulatorController used here. Each call ends when `signal` aborts. */
export interface Controller {
	/**
	 * Calls `onImage` with each new frame, and `onEnd` with what happened if
	 * the stream ends or fails before `signal` aborts.
	 */
	streamScreenshot(
		size: { width: number; height: number },
		onImage: (image: EmulatorImage) => void,
		onEnd: (why: string) => void,
		signal: AbortSignal,
	): void;
	sendTouch(
		touch: { x: number; y: number; pressure: number },
		signal: AbortSignal,
	): Promise<void>;
	sendKey(
		key: { eventType: "keydown" | "keyup"; key: string },
		signal: AbortSignal,
	): Promise<void>;
	setClipboard(text: string, signal: AbortSignal): Promise<void>;
	close(): void;
}

/** What starting an emulator needs from the Mac, so tests can fake it. */
export interface AndroidMac {
	sdk: string;
	image: AndroidImage;
	/** Where each emulator's temporary folder goes: its writes to the AVD, dropped when it exits. */
	dataDir: string;
	/** Where the template AVD's folder goes (ADR 0046). */
	cacheDir: string;
	/** Where emulators write their discovery files, `pid_<pid>.ini`. */
	runningDir: string;
	/** The Mac's own IP addresses, which the guest must not reach (ADR 0043). */
	addresses(): string[];
	/** The command's stdout; rejects if it fails, `signal` aborts or `timeout` ms pass (10 s by default, 0 for none). */
	run(
		cmd: string,
		args: string[],
		signal: AbortSignal,
		timeout?: number,
	): Promise<string>;
	spawn(cmd: string, args: string[], env: Record<string, string>): ChildProcess;
	/** A gRPC client for the emulator on 127.0.0.1:`port`. */
	controller(port: number, token: string): Controller;
	/** How the emulator renders (ADR 0048). */
	gpu: AndroidGpu;
	/** An RGB888 frame as base64 JPEG. */
	encode(width: number, height: number, rgb: Uint8Array): Promise<string>;
	/** The device host's own log, for what the server isn't told. */
	log(text: string): void;
}

// The device each AVD is (#171): a 1080×2400 portrait phone, streamed at half size.
const LCD = { width: 1080, height: 2400, density: 420 };
const FRAME = { width: 540, height: 1200 };
const SCALE = LCD.width / FRAME.width;
// adb finds emulators by itself on console ports 5554 to 5584.
const SLOTS = 16;
const BOOT_MS = 100_000;
const ADB_RESTART_MS = 20_000;
/** One adb or gRPC call. */
const CALL_MS = 10_000;
const WATCH_MS = 3_000;
/** At least this long between the starts of two frames' encoding. */
const FRAME_MS = 16;
/** Wheel distance, in device pixels, that makes a swipe: well above Android's touch slop of 8 dp (21 px). */
const WHEEL_SLOP = 48;
/** How far a swipe's touches stay from the screen's edges, away from Android's edge gestures. */
const EDGE = 72;
const SWIPE_STEPS = 8;
const SWIPE_STEP_MS = 16;
/** Held still before lifting, so the swipe scrolls without a fling. */
const SWIPE_HOLD_MS = 60;
const KEYCODE_PASTE = "279";
/** How long after a paste the clipboard is emptied (ADR 0047). */
const CLEAR_CLIPBOARD_MS = 1000;
/** The emulator's IPv4 DNS: the only part of its networks the guest may reach. */
const DNS4 = ["10.0.2.3", "10.0.2.4", "10.0.2.5", "10.0.2.6"];
/** Addresses where the emulator's networks lead to the Mac's loopback (ADR 0043). */
export const HOST_LOOPBACK = ["10.0.2.2", "fec0::2", "fec0::3"];
const FIREWALL_SET = "screenfarm-firewall-set";

export const REASONS = {
	exited: "The emulator stopped unexpectedly.",
	restarted: "The emulator restarted, so the screen was stopped.",
	open: "The screen's network guard was found open, so the screen was stopped.",
	silent: "The screen stopped answering its network check, so it was stopped.",
	stream: "The emulator stopped sending its screen.",
	addresses: "The Mac's network addresses changed, so the screen was stopped.",
	encoder: "The screen's picture encoder stopped, so the screen was stopped.",
	listening:
		"The emulator's gRPC server listens beyond 127.0.0.1, so the screen was stopped.",
	notLive: "The screen isn't live right now.",
	input: "The screen didn't take that input.",
	stopped: "The screen was stopped while it started.",
	start: "The emulator couldn't start. The device host's log says why.",
	snapshot:
		"The emulator didn't start from its snapshot. The device host makes the snapshot again before the next Android screen.",
};

/** The template AVD screens boot from (ADR 0046): its ANDROID_AVD_HOME, and the boot id its snapshot keeps. */
export interface AndroidTemplate {
	home: string;
	bootId: string;
}

/** The emulator flags of every boot, the template's and the screens'. */
const flags = (mac: AndroidMac) => [
	...["-no-window", "-no-audio", "-no-boot-anim"],
	...["-gpu", GPU_FLAG[mac.gpu]],
];
const SNAPSHOT = "screenfarm";
/** In a template's folder: its boot id, written last, so a folder without it isn't finished. */
const MADE = "boot_id";
/** In a template's folder: a screen didn't boot from its snapshot. */
const STALE = "stale";

/** A start error whose message the server may show a person. */
class Readable extends Error {}

const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve) => {
		const t = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(t);
				resolve();
			},
			{ once: true },
		);
	});

/** Console ports of the slots this process uses. */
const taken = new Set<number>();
const free = (port: number) =>
	new Promise<boolean>((resolve) => {
		const s = createServer()
			.once("error", () => resolve(false))
			.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
	});

/** A console port whose console, adb (+1) and gRPC (+3000) ports are free. */
async function takeSlot(): Promise<number> {
	for (let i = 0; i < SLOTS; i++) {
		const port = 5554 + 2 * i;
		if (taken.has(port)) continue;
		taken.add(port);
		const ports = [port, port + 1, port + 3000];
		if ((await Promise.all(ports.map(free))).every(Boolean)) return port;
		taken.delete(port);
	}
	throw new Readable(
		`All ${SLOTS} emulator ports from 5554 are in use. Stop an emulator.`,
	);
}

/**
 * The guest's firewall, run as root (ADR 0043). Per table, one
 * `iptables-restore --noflush` replaces the `screenfarm` chain at once and
 * puts the jump to it first in OUTPUT. The chain rejects the emulator's
 * networks, but IPv4 DNS, and the Mac's own addresses. Prints FIREWALL_SET
 * when both tables are in.
 */
export function firewallScript(addresses: string[]): string {
	const own = addresses.filter((a) => isIP(a) !== 0);
	const reject = (d: string) => `-A screenfarm ! -o lo -d ${d} -j REJECT`;
	const tables = [
		[
			"iptables",
			[
				...DNS4.flatMap((d) =>
					["udp", "tcp"].map(
						(p) => `-A screenfarm -d ${d} -p ${p} --dport 53 -j RETURN`,
					),
				),
				reject("10.0.2.0/24"),
				...own.filter((a) => isIP(a) === 4).map(reject),
			],
		],
		[
			"ip6tables",
			[reject("fec0::/64"), ...own.filter((a) => isIP(a) === 6).map(reject)],
		],
	] as const;
	const restore = tables.map(
		([t, rules]) =>
			`if ${t} -w -S OUTPUT | sed -n 2p | grep -qx -- '-A OUTPUT -j screenfarm'; then D=; I=; ` +
			`elif ${t} -w -C OUTPUT -j screenfarm 2>/dev/null; then D='-D OUTPUT -j screenfarm'; I='-I OUTPUT 1 -j screenfarm'; ` +
			`else D=; I='-I OUTPUT 1 -j screenfarm'; fi && ` +
			`printf '%s\\n' '*filter' ':screenfarm - [0:0]' ${rules.map((r) => `'${r}'`).join(" ")} "$D" "$I" COMMIT | ${t}-restore -w --noflush`,
	);
	return `${restore.join(" && ")} && echo ${FIREWALL_SET}`;
}

/** An unprivileged check from the guest: prints `open:<address>` for each loopback address it reaches, and `probed` if a connection the rules allow gets through. */
export const probeScript = (port: number) =>
	`for a in ${HOST_LOOPBACK.join(" ")}; do nc -w 1 $a ${port} </dev/null >/dev/null 2>&1 && echo open:$a; done; nc -w 1 ${DNS4[0]} 53 </dev/null >/dev/null 2>&1 && echo probed; true`;

/** Clients over the SDK's own emulator_controller.proto, with the emulator's token. */
export function emulatorController(
	sdk: string,
): (port: number, token: string) => Controller {
	let Client: grpc.ServiceClientConstructor | undefined;
	return (port, token) => {
		Client ??= (
			grpc.loadPackageDefinition(
				loader.loadSync(join(sdk, "emulator/lib/emulator_controller.proto"), {
					keepCase: true,
					enums: String,
					longs: Number,
				}),
			) as unknown as {
				android: {
					emulation: {
						control: { EmulatorController: grpc.ServiceClientConstructor };
					};
				};
			}
		).android.emulation.control.EmulatorController;
		const client = new Client(
			`127.0.0.1:${port}`,
			grpc.credentials.createInsecure(),
			{ "grpc.max_receive_message_length": 64 << 20 },
		);
		const md = new grpc.Metadata();
		md.set("authorization", `Bearer ${token}`);
		const method = (name: string) => {
			const fn = client[name];
			if (typeof fn !== "function") {
				throw new Error(`This emulator has no gRPC method ${name}.`);
			}
			return fn.bind(client);
		};
		const unary = (name: string, req: object, signal: AbortSignal) =>
			new Promise<void>((resolve, reject) => {
				const call = method(name)(
					req,
					md,
					{ deadline: Date.now() + CALL_MS },
					(err: grpc.ServiceError | null) =>
						err
							? reject(new Error(`gRPC ${name}: ${err.code} ${err.details}`))
							: resolve(),
				) as grpc.ClientUnaryCall;
				signal.addEventListener("abort", () => call.cancel(), { once: true });
			});
		return {
			streamScreenshot(size, onImage, onEnd, signal) {
				const call = method("streamScreenshot")(
					{ format: "RGB888", ...size },
					md,
				) as grpc.ClientReadableStream<EmulatorImage>;
				signal.addEventListener("abort", () => call.cancel(), { once: true });
				let ended = false;
				const end = (why: string) => {
					if (ended || signal.aborted) return;
					ended = true;
					onEnd(why);
				};
				call.on("data", onImage);
				call.on("error", (err: grpc.ServiceError) =>
					end(`gRPC streamScreenshot: ${err.code} ${err.details}`),
				);
				call.on("end", () => end("gRPC streamScreenshot ended"));
			},
			sendTouch: (t, signal) =>
				unary("sendTouch", { touches: [{ ...t, identifier: 0 }] }, signal),
			sendKey: (k, signal) => unary("sendKey", k, signal),
			setClipboard: (text, signal) => unary("setClipboard", { text }, signal),
			close: () => client.close(),
		};
	};
}

/** `ANDROID_GPU`: software rendering, or the Mac's GPU, which the emulator deprecates on macOS from API 35. */
export type AndroidGpu = "software" | "host";
const GPU_FLAG: Record<AndroidGpu, string> = {
	software: "swiftshader_indirect",
	host: "host",
};
/** The `ANDROID_GPU` value as a mode, or undefined if it is neither. */
export const androidGpu = (value: string | undefined) => {
	const gpu = value || "software";
	return Object.hasOwn(GPU_FLAG, gpu) ? (gpu as AndroidGpu) : undefined;
};

export const encodeJpeg = async (
	width: number,
	height: number,
	rgb: Uint8Array,
) =>
	(
		await sharp(rgb, { raw: { width, height, channels: 3 } })
			.jpeg({ quality: 60 })
			.toBuffer()
	).toString("base64");

/** This Mac, for emulators from `sdk` and `image`. */
export const macAndroid = (
	sdk: string,
	image: AndroidImage,
	gpu: AndroidGpu,
): AndroidMac => ({
	sdk,
	image,
	gpu,
	dataDir: tmpdir(),
	cacheDir: join(homedir(), "Library/Caches/ScreenFarm/android"),
	runningDir: join(homedir(), "Library/Caches/TemporaryItems/avd/running"),
	// The guest reaches the Mac's addresses through NAT, but not link-local ones.
	addresses: () =>
		Object.values(networkInterfaces())
			.flat()
			.flatMap((a) =>
				a && !a.internal && !a.address.startsWith("fe80:") ? [a.address] : [],
			),
	run: (cmd, args, signal, timeout = CALL_MS) =>
		new Promise((resolve, reject) =>
			execFile(cmd, args, { timeout, signal }, (err, out) =>
				err ? reject(err) : resolve(out),
			),
		),
	spawn: (cmd, args, env) =>
		spawn(cmd, args, { env: { ...process.env, ...env } }),
	controller: emulatorController(sdk),
	encode: encodeJpeg,
	log: (text) => console.error(text),
});

/** Folders younger than this may belong to a screen that is starting. */
const SWEEP_AFTER_MS = 2 * 60_000;

const EMULATOR_PREFIX = "screenfarm-emulator-";

/**
 * Removes emulator folders in `dataDir` whose emulator, named in their `pid`
 * file, isn't running: a killed emulator leaves its writes there. A folder
 * without one goes once it is old enough, so a start can write it first; the
 * emulator's netsimd writes its logs into a stopped screen's folder again.
 */
export function sweepEmulators(mac: Pick<AndroidMac, "dataDir">) {
	for (const dir of list(mac.dataDir)) {
		const path = join(mac.dataDir, dir);
		if (!dir.startsWith(EMULATOR_PREFIX)) continue;
		try {
			const pid = Number(readFileSync(join(path, "pid"), "utf8"));
			if (pid > 0 && alive(pid)) continue;
		} catch {
			try {
				if (Date.now() - statSync(path).mtimeMs < SWEEP_AFTER_MS) continue;
			} catch {
				continue;
			}
		}
		rmSync(path, { recursive: true, force: true });
	}
}
const list = (dir: string) => {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
};
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
};

/** The AVD's config.ini (#171): fixed RAM and cores, a hardware keyboard for gRPC keys. */
export const configIni = (image: AndroidImage) =>
	`${[
		"PlayStore.enabled=no",
		"abi.type=arm64-v8a",
		"hw.cpu.arch=arm64",
		"hw.cpu.ncore=4",
		"hw.ramSize=2048",
		`hw.lcd.width=${LCD.width}`,
		`hw.lcd.height=${LCD.height}`,
		`hw.lcd.density=${LCD.density}`,
		"hw.keyboard=yes",
		`image.sysdir.1=system-images/${image.target}/${image.tag}/arm64-v8a/`,
		`tag.id=${image.tag}`,
	].join("\n")}\n`;

/** Shell commands the template's boot runs as root before the firewall: part of the key, so a change makes a new template. */
const TEMPLATE_SETUP = [
	// A snapshot's clock comes back at the time it was saved; with automatic time off, the one a screen sets stays.
	["settings", "put", "global", "auto_time", "0"],
];

/** The template's folder name: a hash of what its snapshot loads only with and how it was set up (ADR 0046). */
function templateKey(mac: AndroidMac): string {
	const { target, tag } = mac.image;
	const properties = (path: string) =>
		readFileSync(join(mac.sdk, path, "source.properties"), "utf8");
	return createHash("sha256")
		.update(
			JSON.stringify([
				properties("emulator"),
				target,
				tag,
				properties(`system-images/${target}/${tag}/arm64-v8a`),
				configIni(mac.image),
				flags(mac),
				TEMPLATE_SETUP,
				firewallScript([]),
			]),
		)
		.digest("hex")
		.slice(0, 16);
}

const real = (path: string) => {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
};

/** Screens of this process that start or run from a template, by its folder. */
const users = new Map<string, number>();

/** Whether anything uses the template folder: a screen of this process, or a running emulator (its discovery file). */
function inUse(mac: AndroidMac, home: string): boolean {
	if (users.get(home)) return true;
	for (const file of list(mac.runningDir)) {
		const pid = Number(/^pid_(\d+)\.ini$/.exec(file)?.[1]);
		if (!pid || !alive(pid)) continue;
		try {
			const avd = /^avd\.dir=(.+)$/m.exec(
				readFileSync(join(mac.runningDir, file), "utf8"),
			)?.[1];
			if (avd && real(dirname(avd)) === real(home)) return true;
		} catch {
			// The emulator stopped and removed its file meanwhile.
		}
	}
	return false;
}

/** Why the template of a key, by its path prefix, couldn't be made: not tried again until the key changes. */
const failures = new Map<string, string>();

/**
 * Finds the template for this emulator, system image, AVD and setup, or makes
 * it (ADR 0046): a new AVD, cold booted once, with its automatic time off and
 * its firewall set, saved as the snapshot screens boot from. Deletes every
 * other template nothing uses, a stale one too, and a template it couldn't
 * finish. When `signal` aborts, the template's emulator stops at once.
 */
export async function androidTemplate(
	mac: AndroidMac,
	signal: AbortSignal,
): Promise<AndroidTemplate> {
	let home: string | undefined;
	let prefix = "";
	try {
		prefix = join(mac.cacheDir, `${templateKey(mac)}-`);
		const failed = failures.get(prefix);
		if (failed) throw new Error(failed);
		let found: AndroidTemplate | undefined;
		for (const dir of list(mac.cacheDir)) {
			const path = join(mac.cacheDir, dir);
			const finished =
				!found &&
				path.startsWith(prefix) &&
				existsSync(join(path, MADE)) &&
				!existsSync(join(path, STALE));
			if (finished) {
				found = { home: path, bootId: readFileSync(join(path, MADE), "utf8") };
			} else if (!inUse(mac, path)) {
				rmSync(path, { recursive: true, force: true });
			}
		}
		if (found) return found;
		mkdirSync(mac.cacheDir, { recursive: true });
		home = mkdtempSync(prefix);
		mac.log(
			`Making the Android template from the ${mac.image.target} ${mac.image.tag} system image in ${home}. This takes a few minutes.`,
		);
		const avd = join(home, "screen.avd");
		mkdirSync(avd);
		writeFileSync(
			join(home, "screen.ini"),
			`path=${avd}\ntarget=${mac.image.target}\n`,
		);
		writeFileSync(join(avd, "config.ini"), configIni(mac.image));
		const { screen, bootId } = await boot(
			mac,
			{ home },
			() => {},
			() => {},
			signal,
		);
		await screen.stop();
		writeFileSync(join(home, MADE), bootId);
		return { home, bootId };
	} catch (err) {
		if (home) rmSync(home, { recursive: true, force: true });
		const message = (err as Error).message;
		const reason = failures.has(prefix)
			? message
			: `The Android template couldn't be made: ${message}`;
		if (prefix && !signal.aborted) failures.set(prefix, reason);
		throw new Error(reason);
	}
}

/**
 * Gets Android screens ready (ADR 0046): finds or makes the template, and
 * resolves with the function that starts a screen. Each start first removes
 * what stopped emulators left behind. After a screen that didn't boot from the
 * snapshot, the template is stale: the next start makes a new one first, and
 * a template that isn't the current one goes when its last screen stops. If a
 * new one can't be made, `unavailable` says why. When `signal` aborts, a
 * template being made stops.
 */
export async function androidScreens(
	mac: AndroidMac,
	opts: { signal: AbortSignal; unavailable: (reason: string) => void },
): Promise<StartScreen> {
	let current: AndroidTemplate | undefined = await androidTemplate(
		mac,
		opts.signal,
	);
	let making: Promise<void> | undefined;
	const release = (template: AndroidTemplate) => {
		const left = (users.get(template.home) ?? 1) - 1;
		if (left) users.set(template.home, left);
		else users.delete(template.home);
		if (template !== current && !inUse(mac, template.home)) {
			rmSync(template.home, { recursive: true, force: true });
		}
	};
	return async (_id, _url, onFrame, onExit, signal) => {
		sweepEmulators(mac);
		while (!current) {
			making ??= androidTemplate(mac, opts.signal)
				.then(
					(made) => {
						current = made;
					},
					(err: Error) => {
						if (!opts.signal.aborted) opts.unavailable(err.message);
						throw err;
					},
				)
				.finally(() => {
					making = undefined;
				});
			if (signal.aborted) throw new Readable(REASONS.stopped);
			// A stop ends this start at once; the template goes on for the others.
			const wait = making;
			await new Promise<void>((resolve, reject) => {
				const stop = () => reject(new Readable(REASONS.stopped));
				signal.addEventListener("abort", stop, { once: true });
				wait
					.then(resolve, reject)
					.finally(() => signal.removeEventListener("abort", stop));
			});
		}
		// Counted at once, so a new template made meanwhile can't delete this one.
		const template = current;
		users.set(template.home, (users.get(template.home) ?? 0) + 1);
		let released = false;
		const done = () => {
			if (released) return;
			released = true;
			release(template);
		};
		try {
			const screen = await startAndroid(
				mac,
				template,
				onFrame,
				(reason) => {
					done();
					onExit(reason);
				},
				signal,
			);
			return {
				...screen,
				stop: async () => {
					await screen.stop();
					done();
				},
			};
		} catch (err) {
			if ((err as Error).message === REASONS.snapshot && current === template) {
				current = undefined;
				try {
					writeFileSync(join(template.home, STALE), "");
				} catch {
					// Deleted already: a stale template is deleted anyway.
				}
			}
			done();
			throw err;
		}
	};
}

/** A swipe of `d` along one axis from near `p`, moved inward so both ends stay EDGE from the screen's edges. */
const fit = (p: number, d: number, size: number): [number, number] => {
	const room = size - 2 * EDGE;
	const dist = Math.max(-room, Math.min(room, d));
	const lo = EDGE + Math.max(0, dist);
	const hi = size - EDGE + Math.min(0, dist);
	return [Math.max(lo, Math.min(hi, p)), dist];
};

/**
 * Starts an emulator for one screen (ADR 0034, ADR 0039, ADR 0043, ADR 0046):
 * the template's snapshot, read-only, headless, with gRPC on loopback with a
 * token; the guest firewall and clock set again; then frames and input. Every
 * few seconds it checks the guest: a reboot, a guard found open, two checks
 * without an answer, or a change in the Mac's addresses stop the screen.
 * `onExit` says why, if the screen stops without `stop`.
 */
export async function startAndroid(
	mac: AndroidMac,
	template: AndroidTemplate,
	onFrame: (frame: Frame) => void,
	onExit: (reason: string) => void,
	signal: AbortSignal,
): Promise<DeviceScreen> {
	return (await boot(mac, template, onFrame, onExit, signal)).screen;
}

/**
 * Boots an emulator from `from.home` as `startAndroid` says. Without
 * `from.bootId`, it is the template's boot: a cold boot, which saves the
 * snapshot once the guest is set up.
 */
async function boot(
	mac: AndroidMac,
	from: { home: string; bootId?: string },
	onFrame: (frame: Frame) => void,
	onExit: (reason: string) => void,
	signal: AbortSignal,
): Promise<{ screen: DeviceScreen; bootId: string }> {
	const making = from.bootId === undefined;
	/** Aborts every call of this screen when it stops. */
	const life = new AbortController();
	const calls = life.signal;
	let port = 0;
	let emulatorTmp: string | undefined;
	let child: ChildProcess | undefined;
	let exited: Promise<void> = Promise.resolve();
	let api: Controller | undefined;
	let endStream: (() => void) | undefined;
	/** The screen's last encode: a restarted stream waits for it, so one frame is encoded at a time. */
	let encoded: Promise<unknown> = Promise.resolve();
	let clearClipboard: NodeJS.Timeout | undefined;
	let clearing: Promise<void> = Promise.resolve();
	let watch: NodeJS.Timeout | undefined;
	let live = false;
	/** Started: from then on the server hears why the screen stops. */
	let running = false;
	let stopping = false;
	/** The console port this screen holds in `taken`, 0 once freed. */
	let slot = 0;
	let stopped: Promise<void> | undefined;
	let output = "";
	let bootedAs = "";

	let pressed: { x: number; y: number } | undefined;
	const notLive = () => {
		live = false;
		pressed = undefined;
		endStream?.();
	};

	const remove = (path: string, options: { recursive?: boolean }) => {
		try {
			rmSync(path, { ...options, force: true });
		} catch (err) {
			mac.log(
				`Android screen on port ${port}: couldn't remove ${path}: ${(err as Error).message}`,
			);
		}
	};
	/** Frees whatever the screen holds now; runs again for what a start took after a stop. */
	const cleanUp = () => {
		clearInterval(watch);
		clearTimeout(clearClipboard);
		life.abort();
		endStream?.();
		api?.close();
		if (child?.pid) remove(join(mac.runningDir, `pid_${child.pid}.ini`), {});
		if (emulatorTmp) remove(emulatorTmp, { recursive: true });
		emulatorTmp = undefined;
		taken.delete(slot);
		slot = 0;
	};
	const stop = () => {
		stopped ??= (async () => {
			stopping = true;
			life.abort();
			notLive();
			const c = child;
			if (c?.pid && c.exitCode === null && c.signalCode === null) {
				c.kill("SIGTERM");
				const killed = setTimeout(() => c.kill("SIGKILL"), 5_000);
				await exited;
				clearTimeout(killed);
			}
			cleanUp();
		})();
		return stopped;
	};
	/** Stops the screen and tells the server why, unless it is stopping already. */
	const exit = async (reason: string, detail: string) => {
		if (stopping) return;
		mac.log(`Android screen on port ${port} stopped: ${detail}`);
		await stop();
		if (running) onExit(reason);
	};
	const onAbort = () => void stop();
	signal.addEventListener("abort", onAbort, { once: true });

	const adb = (...args: string[]) =>
		mac.run(
			join(mac.sdk, "platform-tools/adb"),
			["-s", `emulator-${port}`, ...args],
			calls,
		);
	const shell = async (...args: string[]) =>
		(await adb("shell", ...args)).trim();
	/** Retries `check` until it is true or `ms` pass, through adb restarts. */
	const until = async (
		what: string,
		check: () => Promise<boolean>,
		ms: number,
	) => {
		const deadline = Date.now() + ms;
		while (true) {
			if (stopping) throw new Readable(REASONS.stopped);
			if (await check().catch(() => false)) return;
			if (Date.now() > deadline) {
				throw new Readable(`The emulator ${what} in time.`);
			}
			await sleep(250, calls);
		}
	};
	const bootId = () => shell("cat", "/proc/sys/kernel/random/boot_id");
	const probe = () => shell(probeScript(port));
	/** The addresses the rules cover, to notice when the Mac's change. */
	let covered = "";
	const addresses = () => [...new Set(mac.addresses())].sort();
	/**
	 * As root, sets the rules and, once the network is up, the clock to the
	 * Mac's; then checks without root that the guest can't reach the Mac.
	 */
	const guard = async () => {
		const now = addresses();
		// A failed `adb root` shows in the uid check that follows.
		await adb("root").catch((err) =>
			mac.log(
				`Android screen on port ${port}: adb root failed: ${(err as Error).message}`,
			),
		);
		await until(
			"didn't restart adb as root",
			async () => (await shell("id", "-u")) === "0",
			ADB_RESTART_MS,
		);
		if (making) for (const cmd of TEMPLATE_SETUP) await shell(...cmd);
		if (!(await shell(firewallScript(now))).includes(FIREWALL_SET)) {
			throw new Readable("The emulator's network rules couldn't be set.");
		}
		await until(
			"didn't bring up its Wi-Fi",
			async () => / inet /.test(await shell("ip", "addr", "show", "wlan0")),
			// Right after a cold boot, Wi-Fi took 2 to more than 20 seconds.
			making ? BOOT_MS : ADB_RESTART_MS,
		);
		await shell("date", "-u", `@${Math.round(Date.now() / 1000)}`);
		await adb("unroot").catch((err) =>
			mac.log(
				`Android screen on port ${port}: adb unroot failed: ${(err as Error).message}`,
			),
		);
		await until(
			"didn't restart adb as shell",
			async () => (await shell("id", "-u")) !== "0",
			ADB_RESTART_MS,
		);
		let found = "";
		await until(
			"didn't answer its network check",
			async () => {
				found = await probe();
				return found.includes("probed") || found.includes("open:");
			},
			ADB_RESTART_MS,
		);
		if (found.includes("open:")) {
			throw new Readable(
				"The emulator's network rules didn't hold, so the screen was stopped.",
			);
		}
		covered = now.join(" ");
	};

	const startStream = () => {
		if (!api || endStream) return;
		const ended = new AbortController();
		const streamSignal = AbortSignal.any([calls, ended.signal]);
		let latest: EmulatorImage | undefined;
		let timer: NodeJS.Timeout | undefined;
		let encoding = false;
		let last = 0;
		// The newest frame wins: frames that come in while one is encoded or waits replace it.
		const next = () => {
			if (encoding || timer || !latest || streamSignal.aborted) return;
			timer = setTimeout(
				() => {
					timer = undefined;
					if (!latest || streamSignal.aborted) return;
					const { width, height } = latest.format;
					const { image } = latest;
					latest = undefined;
					encoding = true;
					last = Date.now();
					const encode = encoded.then(() => mac.encode(width, height, image));
					encoded = encode.catch(() => {});
					encode.then(
						(data) => {
							encoding = false;
							if (streamSignal.aborted) return;
							onFrame({
								data,
								metadata: {
									deviceWidth: width,
									deviceHeight: height,
									offsetTop: 0,
									pageScaleFactor: 1,
								},
							});
							next();
						},
						(err: Error) => void exit(REASONS.encoder, err.message),
					);
				},
				Math.max(0, last + FRAME_MS - Date.now()),
			);
		};
		api.streamScreenshot(
			FRAME,
			(image) => {
				latest = image;
				next();
			},
			(why) => void exit(REASONS.stream, why),
			streamSignal,
		);
		endStream = () => {
			ended.abort();
			clearTimeout(timer);
			endStream = undefined;
		};
	};

	const watchGuest = (bootedAs: string) => {
		let busy = false;
		let misses = 0;
		watch = setInterval(async () => {
			if (busy || !live) return;
			busy = true;
			try {
				let id: string;
				let found: string;
				try {
					id = await bootId();
					found = await probe();
					if (!id || !found.includes("probed")) throw new Error("no answer");
					misses = 0;
				} catch (err) {
					if (++misses >= 2) {
						await exit(
							REASONS.silent,
							`two checks failed: ${(err as Error).message}`,
						);
					}
					return;
				}
				if (id !== bootedAs) {
					return await exit(
						REASONS.restarted,
						`boot id ${bootedAs} became ${id}`,
					);
				}
				if (found.includes("open:")) {
					return await exit(
						REASONS.open,
						`the guest reached ${found.match(/open:\S+/g)?.join(", ")}`,
					);
				}
				if (addresses().join(" ") !== covered) {
					return await exit(
						REASONS.addresses,
						`the Mac's addresses ${covered} became ${addresses().join(" ")}`,
					);
				}
			} finally {
				busy = false;
			}
		}, WATCH_MS);
	};

	try {
		if (signal.aborted) throw new Readable(REASONS.stopped);
		port = slot = await takeSlot();
		const grpcPort = port + 3000;
		const tmp = mkdtempSync(join(mac.dataDir, EMULATOR_PREFIX));
		emulatorTmp = tmp;
		if (stopping) throw new Readable(REASONS.stopped);
		const c = mac.spawn(
			join(mac.sdk, "emulator/emulator"),
			[
				...["-avd", "screen", "-port", String(port)],
				...["-grpc", String(grpcPort), "-grpc-use-token"],
				...flags(mac),
				...(making
					? ["-no-snapshot"]
					: ["-snapshot", SNAPSHOT, "-read-only", "-no-snapshot-save"]),
			],
			// The emulator's netsimd, its Wi-Fi network, lives in ANDROID_TMP: one per screen, so screens from one snapshot don't share a Wi-Fi network and its MAC address.
			{
				ANDROID_AVD_HOME: from.home,
				ANDROID_TMP: tmp,
				ANDROID_SDK_ROOT: mac.sdk,
				ANDROID_HOME: mac.sdk,
			},
		);
		child = c;
		if (c.pid) writeFileSync(join(tmp, "pid"), String(c.pid));
		const keep = (d: Buffer) => {
			output = (output + d).slice(-2000);
		};
		c.stdout?.on("data", keep);
		c.stderr?.on("data", keep);
		exited = new Promise((resolve) => {
			const ended = (detail: string) => {
				resolve();
				notLive();
				cleanUp();
				if (stopping) return;
				stopping = true;
				mac.log(
					`Android screen on port ${port}: the emulator ${detail}. ${output.trim()}`,
				);
				if (running) onExit(REASONS.exited);
			};
			c.once("exit", (code, sig) => ended(`exited (${sig ?? `code ${code}`})`));
			c.once("error", (err) => ended(`couldn't start: ${err.message}`));
		});

		let token = "";
		await until(
			"didn't start its gRPC server",
			async () => {
				const ini = readFileSync(
					join(mac.runningDir, `pid_${c.pid}.ini`),
					"utf8",
				);
				token = /^grpc\.token=(.+)$/m.exec(ini)?.[1] ?? "";
				return token !== "" && ini.includes(`\ngrpc.port=${grpcPort}\n`);
			},
			BOOT_MS,
		);
		// ADR 0039: the gRPC server must be on loopback only. lsof exits 1 when nothing listens.
		const listening = (
			await mac
				.run(
					"lsof",
					[
						...["-nP", "-a", "-p", String(c.pid)],
						...[`-iTCP:${grpcPort}`, "-sTCP:LISTEN", "-Fn"],
					],
					calls,
				)
				.catch(() => "")
		)
			.split("\n")
			.filter((l) => l.startsWith("n"))
			.map((l) => l.slice(1));
		if (
			!listening.length ||
			!listening.every((a) => a.startsWith("127.0.0.1:"))
		) {
			mac.log(
				`Android screen on port ${port}: its gRPC server listens on ${listening.join(", ") || "no address"}.`,
			);
			throw new Readable(REASONS.listening);
		}
		api = mac.controller(grpcPort, token);
		await until(
			"didn't finish booting",
			async () => (await shell("getprop", "sys.boot_completed")) === "1",
			BOOT_MS,
		);
		// The snapshot keeps the template's boot id; another one is a cold boot.
		bootedAs = await bootId();
		if (!making && bootedAs !== from.bootId) {
			mac.log(
				`Android screen on port ${port}: boot id ${bootedAs}, not the template's ${from.bootId}.`,
			);
			throw new Readable(REASONS.snapshot);
		}
		await guard();
		if (
			making &&
			!(
				await adb("emu", "avd", "snapshot", "save", SNAPSHOT).catch(() => "")
			).includes("OK")
		) {
			throw new Readable("The emulator couldn't save its snapshot.");
		}
		if (signal.aborted || stopping) throw new Readable(REASONS.stopped);
		live = true;
		running = true;
		watchGuest(bootedAs);
	} catch (err) {
		const stoppedEarly = stopping;
		await stop();
		cleanUp();
		signal.removeEventListener("abort", onAbort);
		if (signal.aborted) throw new Error(REASONS.stopped);
		mac.log(
			`Android screen on port ${port} didn't start: ${(err as Error).message} ${output.trim()}`,
		);
		throw new Error(
			err instanceof Readable && !stoppedEarly ? err.message : REASONS.start,
		);
	}
	signal.removeEventListener("abort", onAbort);

	const grpcApi = api;
	/** A touch at device pixels, kept on the screen. */
	const touch = (x: number, y: number, pressure: number) => {
		const at = {
			x: Math.max(0, Math.min(LCD.width - 1, Math.round(x))),
			y: Math.max(0, Math.min(LCD.height - 1, Math.round(y))),
		};
		pressed = pressure ? at : undefined;
		return grpcApi.sendTouch({ ...at, pressure }, calls);
	};

	// Wheel steps add up; a swipe runs alone, and steps that come meanwhile make the next one.
	let wheel = { x: 0, y: 0, dx: 0, dy: 0 };
	let swiping: Promise<void> | undefined;
	const due = () => live && Math.hypot(wheel.dx, wheel.dy) >= WHEEL_SLOP;
	const swipes = async () => {
		try {
			while (due()) {
				const [x, dx] = fit(wheel.x, wheel.dx, LCD.width);
				const [y, dy] = fit(wheel.y, wheel.dy, LCD.height);
				wheel = { ...wheel, dx: 0, dy: 0 };
				await touch(x, y, 1);
				for (let i = 1; i <= SWIPE_STEPS; i++) {
					await sleep(SWIPE_STEP_MS, calls);
					if (!live) return;
					await touch(
						x - (dx * i) / SWIPE_STEPS,
						y - (dy * i) / SWIPE_STEPS,
						1,
					);
				}
				await sleep(SWIPE_HOLD_MS, calls);
				if (!live) return;
				await touch(x - dx, y - dy, 0);
			}
		} finally {
			swiping = undefined;
		}
	};

	const input = async (e: InputEvent) => {
		switch (e.kind) {
			case "mouse": {
				await swiping;
				if (!live) throw new Error(REASONS.notLive);
				const down = e.type !== "mouseReleased";
				if (e.type === "mouseMoved" && !pressed) return;
				return touch(e.x * SCALE, e.y * SCALE, down ? 1 : 0);
			}
			case "wheel":
				wheel = {
					x: e.x * SCALE,
					y: e.y * SCALE,
					dx: wheel.dx + e.deltaX * SCALE,
					dy: wheel.dy + e.deltaY * SCALE,
				};
				if (!swiping && due()) {
					swiping = swipes().catch((err) =>
						mac.log(
							`Android screen on port ${port}: a swipe failed: ${(err as Error).message}`,
						),
					);
				}
				return;
			case "key":
				return grpcApi.sendKey(
					{ eventType: e.type === "keyDown" ? "keydown" : "keyup", key: e.key },
					calls,
				);
			case "text":
				// gRPC keys drop Hangul and `input text` fails on it; a paste doesn't (ADR 0034).
				clearTimeout(clearClipboard);
				await clearing;
				try {
					await grpcApi.setClipboard(e.text, calls);
					await shell("input", "keyevent", KEYCODE_PASTE);
				} finally {
					// The app reads the clipboard after `input` returns, so it is emptied a little later (ADR 0047).
					if (!calls.aborted) {
						clearClipboard = setTimeout(() => {
							clearing = grpcApi.setClipboard("", calls).catch((err) => {
								if (!calls.aborted) {
									mac.log(
										`Android screen on port ${port}: emptying the clipboard failed: ${(err as Error).message}`,
									);
								}
							});
						}, CLEAR_CLIPBOARD_MS);
					}
				}
				return;
			case "composition":
				return;
		}
	};

	const screen: DeviceScreen = {
		stream(on) {
			endStream?.();
			if (on && live) startStream();
		},
		async input(e) {
			if (!live) throw new Error(REASONS.notLive);
			try {
				await input(e);
			} catch (err) {
				mac.log(
					`Android screen on port ${port}: ${e.kind} input failed: ${(err as Error).message}`,
				);
				throw new Error(live ? REASONS.input : REASONS.notLive);
			}
		},
		stop,
		port: (name) => (name === "adb" && live ? port + 1 : undefined),
		app: {
			type: "application/vnd.android.package-archive",
			// The installer limits the time; the app goes to this screen's own writes, dropped at stop (ADR 0037).
			async install(path, signal) {
				if (!live) throw new Error(REASONS.notLive);
				const out = await mac.run(
					join(mac.sdk, "platform-tools/adb"),
					["-s", `emulator-${port}`, "install", "-r", "-t", path],
					AbortSignal.any([calls, signal]),
					0,
				);
				if (!/^Success\s*$/m.test(out)) throw new Error(out.trim());
			},
		},
	};
	return { screen, bootId: bootedAs };
}
