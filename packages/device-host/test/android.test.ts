import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Frame, InputEvent } from "@screenfarm/core";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type AndroidMac,
	androidGpu,
	androidScreens,
	androidTemplate,
	type Controller,
	type EmulatorImage,
	encodeJpeg,
	firewallScript,
	macAndroid,
	probeScript,
	REASONS,
	startAndroid,
	sweepEmulators,
} from "../src/android.js";

const image = (width: number, height: number, rgb = [255, 0, 0]) => ({
	format: { width, height },
	image: Buffer.from(Array.from({ length: width * height }, () => rgb).flat()),
});
const BOOT_ID = "shell cat /proc/sys/kernel/random/boot_id";
const BOOTED = "shell getprop sys.boot_completed";

const SAVE = "emu avd snapshot save screenfarm";
const WLAN = "shell ip addr show wlan0";

/** A Mac whose emulator is `sleep`, whose adb and lsof are answered here, and whose gRPC is recorded. */
function fakeMac(
	over: {
		lsof?: string;
		emulator?: string;
		addresses?: string[];
		gpu?: AndroidMac["gpu"];
		encode?: AndroidMac["encode"];
	} = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "screenfarm-android-test-"));
	const runningDir = join(dir, "running");
	const dataDir = join(dir, "data");
	const cacheDir = join(dir, "cache");
	const sdk = join(dir, "sdk");
	mkdirSync(runningDir);
	mkdirSync(dataDir);
	const imageDir = join(sdk, "system-images/android-32/google_apis/arm64-v8a");
	mkdirSync(join(sdk, "emulator"), { recursive: true });
	mkdirSync(imageDir, { recursive: true });
	writeFileSync(
		join(sdk, "emulator/source.properties"),
		"Pkg.Revision=35.2.10\n",
	);
	writeFileSync(join(imageDir, "source.properties"), "Pkg.Revision=4\n");
	/** A made template, for the screens of tests that don't make one. */
	const template = { home: join(dir, "template"), bootId: "boot-1" };
	mkdirSync(template.home);
	const calls: string[] = [];
	const grpc: unknown[][] = [];
	const logs: string[] = [];
	const state = {
		uid: "2000",
		bootId: "boot-1",
		booted: "1",
		/** The guest reaches the Mac: what the probe finds. */
		open: false,
		firewallFails: false,
		/** The rules go in, but the probe still finds the guard open. */
		firewallLeaks: false,
		/** adb calls that never answer, until they are aborted. */
		hang: new Set<string>(),
		/** adb calls that fail. */
		fail: new Set<string>(),
		/** The probe's control, a connection the firewall lets through, gets an answer. */
		control: true,
		/** wlan0 has an IPv4 address. */
		wifi: true,
		/** Called with each adb call before it is answered. */
		before: (_line: string) => {},
		/** How the emulator answers a setClipboard, once it is recorded. */
		clipboard: (_text: string): Promise<void> => Promise.resolve(),
		/** The next emulator writes its discovery file only when `discover` is called. */
		holdDiscovery: false,
		discover: () => {},
		addresses: over.addresses ?? ["192.168.1.5", "2001:db8::5"],
		/** What `adb install` prints. */
		install: "Performing Streamed Install\r\nSuccess\r\n",
		/** The time limit of each adb call, by its line. */
		timeouts: new Map<string, number | undefined>(),
	};
	let children: ChildProcess[] = [];
	const spawns: { args: string[]; env: Record<string, string> }[] = [];
	let config = "";
	const streams: {
		onImage: (i: EmulatorImage) => void;
		onEnd: (why: string) => void;
		signal: AbortSignal;
	}[] = [];
	const controller: Controller = {
		streamScreenshot(size, onImage, onEnd, signal) {
			grpc.push(["streamScreenshot", size]);
			streams.push({ onImage, onEnd, signal });
		},
		sendTouch: async (t) => void grpc.push(["sendTouch", t]),
		sendKey: async (k) => void grpc.push(["sendKey", k]),
		setClipboard: async (t) => {
			grpc.push(["setClipboard", t]);
			await state.clipboard(t);
		},
		close: () => void grpc.push(["close"]),
	};
	const mac: AndroidMac = {
		sdk,
		image: { target: "android-32", tag: "google_apis" },
		dataDir,
		cacheDir,
		runningDir,
		addresses: () => state.addresses,
		async run(cmd, args, signal, timeout) {
			if (cmd === "lsof") {
				const port = /-iTCP:(\d+)/.exec(args.join(" "))?.[1];
				if (over.lsof === "") throw new Error("lsof exited with 1");
				return over.lsof ?? `p1\nf5\nn127.0.0.1:${port}\n`;
			}
			expect(cmd).toBe(join(sdk, "platform-tools/adb"));
			const line = args.slice(2).join(" ");
			calls.push(line);
			state.timeouts.set(line, timeout);
			state.before(line);
			if (state.hang.has(line)) {
				await new Promise((_, reject) =>
					signal.addEventListener("abort", () => reject(new Error("aborted"))),
				);
			}
			if (state.fail.has(line)) throw new Error(`adb ${line} failed`);
			if (line === "root") state.uid = "0";
			if (line === "unroot") state.uid = "2000";
			if (line === "shell id -u") return `${state.uid}\r\n`;
			if (line === BOOTED) return `${state.booted}\n`;
			if (line === BOOT_ID) return `${state.bootId}\n`;
			if (line.startsWith("shell for a in")) {
				return `${state.open ? "open:10.0.2.2\n" : ""}${state.control ? "probed\n" : ""}`;
			}
			if (line.startsWith("shell if iptables")) {
				if (state.uid !== "0" || state.firewallFails)
					return "Permission denied";
				state.open = state.firewallLeaks;
				return "screenfarm-firewall-set\n";
			}
			if (line === SAVE) return "OK\r\n";
			if (line.startsWith("install ")) return state.install;
			if (line === WLAN) {
				return `link/ether 02:15:b2:00:00:00 brd ff:ff:ff:ff:ff:ff\n${state.wifi ? " inet 10.0.2.16/24 scope global wlan0\n" : ""}`;
			}
			return "";
		},
		spawn(cmd, args, env) {
			expect(cmd).toBe(join(sdk, "emulator/emulator"));
			spawns.push({ args, env });
			const ini = join(env.ANDROID_AVD_HOME as string, "screen.avd/config.ini");
			if (existsSync(ini)) config = readFileSync(ini, "utf8");
			const child = spawn(over.emulator ?? "sleep", ["60"]);
			children.push(child);
			const grpcPort = args[args.indexOf("-grpc") + 1];
			const discovered = () =>
				writeFileSync(
					join(runningDir, `pid_${child.pid}.ini`),
					`port.adb=5555\navd.dir=${env.ANDROID_AVD_HOME}/screen.avd\ngrpc.token=t0k\ngrpc.port=${grpcPort}\n`,
				);
			if (state.holdDiscovery) {
				state.holdDiscovery = false;
				state.discover = discovered;
			} else if (child.pid) discovered();
			return child;
		},
		controller: (port, token) => {
			grpc.push(["controller", port, token]);
			return controller;
		},
		gpu: over.gpu ?? "software",
		encode: over.encode ?? encodeJpeg,
		log: (text) => void logs.push(text),
	};
	return {
		mac,
		state,
		dataDir,
		cacheDir,
		sdk,
		imageDir,
		template,
		runningDir,
		calls,
		grpc,
		logs,
		streams,
		spawns,
		port: () => {
			const args = spawns.at(-1)?.args ?? [];
			return Number(args[args.indexOf("-port") + 1]);
		},
		spawned: () =>
			spawns.at(-1) as { args: string[]; env: Record<string, string> },
		config: () => config,
		children: () => children,
		cleanUp: () => {
			for (const c of children) c.kill("SIGKILL");
			children = [];
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

const firewallCalls = (addresses: string[]) => [
	"root",
	"shell id -u",
	`shell ${firewallScript(addresses)}`,
	WLAN,
	"shell date -u @now",
	"unroot",
	"shell id -u",
];
/** The adb calls but the polls, with the time the clock is set to checked against the Mac's and put as `@now`. */
const steps = (calls: string[]) =>
	calls
		.filter(
			(c) => c !== BOOTED && c !== BOOT_ID && !c.startsWith("shell for a in"),
		)
		.map((c) => {
			const t = /^shell date -u @(\d+)$/.exec(c)?.[1];
			if (!t) return c;
			expect(Math.abs(Number(t) - Date.now() / 1000)).toBeLessThan(5);
			return "shell date -u @now";
		});
const mouse = (
	type: "mousePressed" | "mouseMoved" | "mouseReleased",
	x: number,
	y: number,
): InputEvent => ({
	kind: "mouse",
	type,
	x,
	y,
	button: "left",
	clickCount: 1,
	modifiers: 0,
});

/** Runs the firewall script with fake iptables that record what they're given. */
function runFirewall(addresses: string[], jump: "first" | "later" | "none") {
	const dir = mkdtempSync(join(tmpdir(), "screenfarm-fw-test-"));
	try {
		const fake = `#!/bin/sh
t=$(basename "$0")
case "$*" in
	"-w -S OUTPUT") echo "-P OUTPUT ACCEPT"
		[ "$JUMP" = first ] && echo "-A OUTPUT -j screenfarm"
		echo "-A OUTPUT -j oem_out"
		[ "$JUMP" = later ] && echo "-A OUTPUT -j screenfarm"
		exit 0 ;;
	"-w -C OUTPUT -j screenfarm") [ "$JUMP" != none ] ; exit $? ;;
	"-w --noflush") { echo "$t $*"; cat; } >> "$OUT" ; exit 0 ;;
esac
echo "unexpected: $t $*" >> "$OUT"; exit 1
`;
		for (const t of [
			"iptables",
			"ip6tables",
			"iptables-restore",
			"ip6tables-restore",
		]) {
			writeFileSync(join(dir, t), fake, { mode: 0o755 });
		}
		const out = join(dir, "out");
		const printed = execFileSync("sh", ["-c", firewallScript(addresses)], {
			env: { PATH: `${dir}:/usr/bin:/bin`, JUMP: jump, OUT: out },
			encoding: "utf8",
		});
		return { printed, restored: readFileSync(out, "utf8") };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

// Each case runs the script in a real shell, which a busy Mac slows past the 5 s default.
describe("firewallScript", { timeout: 30_000 }, () => {
	it("replaces each table's chain in one restore, rejecting the emulator's networks after IPv4 DNS, and the Mac's addresses", () => {
		const { printed, restored } = runFirewall(
			["192.168.1.5", "2001:db8::5", "not an ip"],
			"first",
		);
		expect(printed).toBe("screenfarm-firewall-set\n");
		const [v4, v6] = restored.split(/(?=ip6tables-restore)/);
		expect(v4?.split("\n").filter(Boolean)).toEqual([
			"iptables-restore -w --noflush",
			"*filter",
			":screenfarm - [0:0]",
			...["10.0.2.3", "10.0.2.4", "10.0.2.5", "10.0.2.6"].flatMap((d) =>
				["udp", "tcp"].map(
					(p) => `-A screenfarm -d ${d} -p ${p} --dport 53 -j RETURN`,
				),
			),
			"-A screenfarm ! -o lo -d 10.0.2.0/24 -j REJECT",
			"-A screenfarm ! -o lo -d 192.168.1.5 -j REJECT",
			"COMMIT",
		]);
		expect(v6?.split("\n").filter(Boolean)).toEqual([
			"ip6tables-restore -w --noflush",
			"*filter",
			":screenfarm - [0:0]",
			"-A screenfarm ! -o lo -d fec0::/64 -j REJECT",
			"-A screenfarm ! -o lo -d 2001:db8::5 -j REJECT",
			"COMMIT",
		]);
	});

	it("puts the jump to the chain first in OUTPUT, wherever it was", () => {
		const jumps = (jump: "first" | "later" | "none") =>
			runFirewall([], jump)
				.restored.split("\n")
				.filter((l) => l.includes("OUTPUT"));
		expect(jumps("first")).toEqual([]);
		expect(jumps("later")).toEqual([
			"-D OUTPUT -j screenfarm",
			"-I OUTPUT 1 -j screenfarm",
			"-D OUTPUT -j screenfarm",
			"-I OUTPUT 1 -j screenfarm",
		]);
		expect(jumps("none")).toEqual([
			"-I OUTPUT 1 -j screenfarm",
			"-I OUTPUT 1 -j screenfarm",
		]);
	});

	it("probes the Mac's loopback addresses without root, and says it probed only if the DNS it lets through answers", () => {
		expect(probeScript(5554)).toBe(
			"for a in 10.0.2.2 fec0::2 fec0::3; do nc -w 1 $a 5554 </dev/null >/dev/null 2>&1 && echo open:$a; done; nc -w 1 10.0.2.3 53 </dev/null >/dev/null 2>&1 && echo probed; true",
		);
	});
});

const never = new AbortController().signal;

describe("startAndroid", () => {
	const macs: ReturnType<typeof fakeMac>[] = [];
	const mac = (over?: Parameters<typeof fakeMac>[0]) => {
		const m = fakeMac(over);
		macs.push(m);
		return m;
	};
	const start = (
		m: ReturnType<typeof fakeMac>,
		opts: { onFrame?: (f: Frame) => void; onExit?: (r: string) => void } = {},
		signal = new AbortController().signal,
	) =>
		startAndroid(
			m.mac,
			m.template,
			opts.onFrame ?? (() => {}),
			opts.onExit ?? (() => {}),
			signal,
		);
	afterEach(() => {
		for (const m of macs.splice(0)) m.cleanUp();
	});

	it("waits for Wi-Fi up to 100 seconds on the template's cold boot, and up to 20 on a snapshot start", async () => {
		const m = mac();
		let offset = 0;
		const now = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => now() + offset);
		let polls = 0;
		m.state.wifi = false;
		m.state.before = (line) => {
			if (line !== WLAN) return;
			offset += 30_000;
			m.state.wifi = ++polls % 2 === 0;
		};
		try {
			await androidTemplate(m.mac, never);
			polls = 0;
			m.state.wifi = false;
			await expect(start(m)).rejects.toThrow(
				new Error("The emulator didn't bring up its Wi-Fi in time."),
			);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("boots the template's snapshot read-only with gRPC on loopback and a token, and sets the firewall and the clock again before it is live", async () => {
		const m = mac();
		const screen = await start(m);
		const { args, env } = m.spawned();
		const port = m.port();
		expect(args).toEqual([
			...["-avd", "screen", "-port", String(port)],
			...["-grpc", String(port + 3000), "-grpc-use-token"],
			...["-no-window", "-no-audio", "-no-boot-anim"],
			...["-gpu", "swiftshader_indirect"],
			...["-snapshot", "screenfarm", "-read-only", "-no-snapshot-save"],
		]);
		expect(env.ANDROID_AVD_HOME).toBe(m.template.home);
		expect(env.ANDROID_TMP?.startsWith(m.dataDir)).toBe(true);
		expect(m.grpc[0]).toEqual(["controller", port + 3000, "t0k"]);
		expect(m.calls.indexOf(BOOT_ID)).toBeLessThan(m.calls.indexOf("root"));
		expect(steps(m.calls)).toEqual(
			firewallCalls(["192.168.1.5", "2001:db8::5"]),
		);
		await screen.stop();
	});

	it("sets the clock only once Wi-Fi is up", async () => {
		const m = mac();
		m.state.wifi = false;
		let polls = 0;
		m.state.before = (line) => {
			if (line === WLAN && ++polls === 3) m.state.wifi = true;
		};
		await (await start(m)).stop();
		const date = m.calls.findIndex((c) => c.startsWith("shell date"));
		expect(m.calls.slice(0, date).filter((c) => c === WLAN)).toHaveLength(3);
	});

	it("gives each running screen's emulator a temporary folder of its own, so its own netsimd", async () => {
		const m = mac();
		const screens = [await start(m), await start(m)];
		const [a, b] = m.spawns.map(({ env }) => env.ANDROID_TMP);
		expect(a?.startsWith(m.dataDir)).toBe(true);
		expect(b?.startsWith(m.dataDir)).toBe(true);
		expect(a).not.toBe(b);
		await Promise.all(screens.map((s) => s.stop()));
	});

	it("fails the start when the guest didn't boot from the snapshot", async () => {
		const m = mac();
		m.state.bootId = "boot-2";
		await expect(start(m)).rejects.toThrow(new Error(REASONS.snapshot));
		expect(m.calls).not.toContain("root");
		expect(m.children().at(-1)?.signalCode).toBe("SIGTERM");
		expect(readdirSync(m.dataDir)).toEqual([]);
	});

	it("doesn't go live when the rules can't be set again after the load", async () => {
		const m = mac();
		m.state.firewallFails = true;
		await expect(start(m)).rejects.toThrow(
			"The emulator's network rules couldn't be set.",
		);
		expect(m.calls).not.toContain("unroot");
	});

	it("stops the emulator and removes its temporary folder and discovery file, once", async () => {
		const m = mac();
		const screen = await start(m);
		const [child] = m.children();
		await Promise.all([screen.stop(), screen.stop()]);
		expect(child?.signalCode).toBe("SIGTERM");
		expect(readdirSync(m.dataDir)).toEqual([]);
		expect(readdirSync(m.runningDir)).toEqual([]);
	});

	it("frees its ports once, so a stop after the emulator exited can't free another screen's", async () => {
		const a = mac();
		const onExit = vi.fn();
		const first = await start(a, { onExit });
		const port = a.port();
		a.children()[0]?.kill("SIGKILL");
		await vi.waitFor(() => expect(onExit).toHaveBeenCalled());
		const b = mac();
		const second = await start(b);
		expect(b.port()).toBe(port);
		await first.stop();
		const c = mac();
		const third = await start(c);
		expect(c.port()).toBe(port + 2);
		await Promise.all([second.stop(), third.stop()]);
	});

	it("refuses an emulator whose gRPC server listens beyond loopback, leaving nothing behind", async () => {
		const m = mac({ lsof: "p1\nf5\nn*:8554\n" });
		await expect(start(m)).rejects.toThrow(new Error(REASONS.listening));
		expect(m.logs.join("\n")).toContain("its gRPC server listens on *:8554.");
		expect(m.children()[0]?.signalCode).toBe("SIGTERM");
		expect(readdirSync(m.dataDir)).toEqual([]);
	});

	it("says so when the gRPC server listens nowhere (lsof finds nothing)", async () => {
		const m = mac({ lsof: "" });
		await expect(start(m)).rejects.toThrow(new Error(REASONS.listening));
		expect(m.logs.join("\n")).toContain(
			"its gRPC server listens on no address.",
		);
	});

	it("fails the start, crashes nothing and frees its ports when the emulator can't be run", async () => {
		const m = mac({ emulator: "/no/such/emulator" });
		await expect(start(m)).rejects.toThrow(REASONS.start);
		expect(readdirSync(m.dataDir)).toEqual([]);
		expect(m.logs.join("\n")).toContain("ENOENT");
		const n = mac();
		const screen = await start(n);
		expect(n.port()).toBe(m.port());
		await screen.stop();
	});

	it("gives up a boot at once when the start is aborted, leaving nothing running", async () => {
		const m = mac();
		m.state.booted = "0";
		const abort = new AbortController();
		const started = start(m, {}, abort.signal);
		await vi.waitFor(() => expect(m.calls).toContain(BOOTED));
		const t0 = Date.now();
		abort.abort();
		await expect(started).rejects.toThrow(REASONS.stopped);
		expect(Date.now() - t0).toBeLessThan(2000);
		expect(m.children()[0]?.signalCode).toBe("SIGTERM");
		expect(readdirSync(m.dataDir)).toEqual([]);
	});

	it("aborts an adb call that hangs when the start is aborted", async () => {
		const m = mac();
		m.state.hang.add("unroot");
		const abort = new AbortController();
		const started = start(m, {}, abort.signal);
		await vi.waitFor(() => expect(m.calls).toContain("unroot"));
		const t0 = Date.now();
		abort.abort();
		await expect(started).rejects.toThrow(REASONS.stopped);
		expect(Date.now() - t0).toBeLessThan(1000);
		expect(m.children()[0]?.signalCode).toBe("SIGTERM");
		expect(readdirSync(m.dataDir)).toEqual([]);
	});

	it("tells the server a fixed reason when the emulator exits on its own, and logs the rest", async () => {
		const m = mac();
		const onExit = vi.fn();
		await start(m, { onExit });
		m.children()[0]?.kill("SIGKILL");
		await vi.waitFor(() => expect(onExit).toHaveBeenCalledWith(REASONS.exited));
		expect(m.logs.join("\n")).toContain("exited (SIGKILL)");
		expect(readdirSync(m.dataDir)).toEqual([]);
	});

	it("streams JPEG frames of 540×1200, the newest one, at most about 60 a second", async () => {
		const m = mac();
		const frames: [number, Frame][] = [];
		const screen = await start(m, {
			onFrame: (f) => frames.push([Date.now(), f]),
		});
		screen.stream(true);
		expect(m.grpc.at(-1)).toEqual([
			"streamScreenshot",
			{ width: 540, height: 1200 },
		]);
		const stream = m.streams[0];
		stream?.onImage(image(4, 2, [255, 0, 0]));
		stream?.onImage(image(4, 2, [0, 0, 255]));
		await vi.waitFor(() => expect(frames).toHaveLength(1));
		const [, frame] = frames[0] as [number, Frame];
		expect(frame.metadata).toEqual({
			deviceWidth: 4,
			deviceHeight: 2,
			offsetTop: 0,
			pageScaleFactor: 1,
		});
		const px = await sharp(Buffer.from(frame.data, "base64")).raw().toBuffer();
		expect(px[2]).toBeGreaterThan(200); // blue: the newer frame
		expect(px[0]).toBeLessThan(50);
		const feed = setInterval(() => stream?.onImage(image(4, 2)), 2);
		await new Promise((r) => setTimeout(r, 500));
		clearInterval(feed);
		const sent = frames.length - 1;
		expect(sent).toBeLessThanOrEqual(33);
		expect(sent).toBeGreaterThanOrEqual(5);
		screen.stream(false);
		expect(stream?.signal.aborted).toBe(true);
		await screen.stop();
	});

	it("stops the screen with a fixed reason when the screenshot stream ends, and logs why", async () => {
		const m = mac();
		const onExit = vi.fn();
		const screen = await start(m, { onExit });
		screen.stream(true);
		m.streams[0]?.onEnd("gRPC streamScreenshot: 14 Connection dropped");
		await vi.waitFor(() => expect(onExit).toHaveBeenCalledWith(REASONS.stream));
		expect(m.streams).toHaveLength(1);
		expect(m.logs.join("\n")).toContain("14 Connection dropped");
		expect(readdirSync(m.dataDir)).toEqual([]);
		await screen.stop();
	});

	it("taps and swipes in device pixels, sends keys, and pastes text over adb", async () => {
		const m = mac();
		const screen = await start(m);
		const since = m.grpc.length;
		await screen.input(mouse("mouseMoved", 1, 1));
		await screen.input(mouse("mousePressed", 10, 20));
		await screen.input(mouse("mouseMoved", 15, 30));
		await screen.input(mouse("mouseReleased", 15, 30));
		await screen.input(mouse("mouseMoved", 1, 1));
		await screen.input({
			kind: "key",
			type: "keyDown",
			key: "a",
			code: "KeyA",
			text: "a",
			modifiers: 0,
		});
		await screen.input({ kind: "text", text: "안녕" });
		expect(m.grpc.slice(since)).toEqual([
			["sendTouch", { x: 20, y: 40, pressure: 1 }],
			["sendTouch", { x: 30, y: 60, pressure: 1 }],
			["sendTouch", { x: 30, y: 60, pressure: 0 }],
			["sendKey", { eventType: "keydown", key: "a" }],
			["setClipboard", "안녕"],
		]);
		expect(m.calls.at(-1)).toBe("shell input keyevent 279");
		await screen.stop();
		await expect(screen.input({ kind: "text", text: "x" })).rejects.toThrow(
			REASONS.notLive,
		);
	});

	it("tells the server fixed text when input fails, and logs the rest", async () => {
		const m = mac();
		m.state.fail.add("shell input keyevent 279");
		const screen = await start(m);
		await expect(screen.input({ kind: "text", text: "x" })).rejects.toThrow(
			new Error(REASONS.input),
		);
		expect(m.logs.join("\n")).toContain("adb shell input keyevent 279 failed");
		await screen.stop();
	});

	it("empties the clipboard a second after a paste, unless more text comes first, and after a failed paste too", async () => {
		const m = mac();
		const screen = await start(m);
		const since = m.grpc.length;
		const clipboard = () =>
			m.grpc.slice(since).filter(([call]) => call === "setClipboard");
		let onPaste: unknown[] | undefined;
		m.state.before = (line) => {
			if (line === "shell input keyevent 279") onPaste = m.grpc.at(-1);
		};
		await screen.input({ kind: "text", text: "secret" });
		expect(onPaste).toEqual(["setClipboard", "secret"]);
		await screen.input({ kind: "text", text: "more" });
		await new Promise((r) => setTimeout(r, 500));
		expect(clipboard()).toEqual([
			["setClipboard", "secret"],
			["setClipboard", "more"],
		]);
		await vi.waitFor(
			() => expect(clipboard().at(-1)).toEqual(["setClipboard", ""]),
			{ timeout: 3000 },
		);
		expect(clipboard()).toHaveLength(3);

		m.state.fail.add("shell input keyevent 279");
		await expect(screen.input({ kind: "text", text: "again" })).rejects.toThrow(
			REASONS.input,
		);
		await vi.waitFor(
			() =>
				expect(clipboard().slice(-2)).toEqual([
					["setClipboard", "again"],
					["setClipboard", ""],
				]),
			{ timeout: 3000 },
		);
		await screen.stop();
	});

	it("waits for a clear already sent before the next paste, and logs a clear that failed", async () => {
		const m = mac();
		const screen = await start(m);
		let release: (err?: Error) => void = () => {};
		m.state.clipboard = (text) =>
			text === ""
				? new Promise((resolve, reject) => {
						release = (err) => (err ? reject(err) : resolve());
					})
				: Promise.resolve();
		await screen.input({ kind: "text", text: "a" });
		await vi.waitFor(
			() => expect(m.grpc.at(-1)).toEqual(["setClipboard", ""]),
			{ timeout: 3000 },
		);
		const next = screen.input({ kind: "text", text: "b" });
		await new Promise((r) => setTimeout(r, 50));
		expect(m.grpc.at(-1)).toEqual(["setClipboard", ""]);
		release(new Error("deadline"));
		await next;
		expect(m.grpc.at(-1)).toEqual(["setClipboard", "b"]);
		expect(m.logs.join("\n")).toContain(
			"emptying the clipboard failed: deadline",
		);
		await screen.stop();
	});

	it("empties the clipboard when putting the text on it failed, and not after a stop", async () => {
		const m = mac();
		const screen = await start(m);
		m.state.clipboard = (text) =>
			text === "lost"
				? Promise.reject(new Error("deadline"))
				: Promise.resolve();
		await expect(
			screen.input({ kind: "text", text: "lost" }),
		).rejects.toThrow();
		await vi.waitFor(
			() => expect(m.grpc.at(-1)).toEqual(["setClipboard", ""]),
			{ timeout: 3000 },
		);
		await screen.input({ kind: "text", text: "last" });
		await screen.stop();
		const stopped = m.grpc.length;
		await new Promise((r) => setTimeout(r, 1500));
		expect(m.grpc.slice(stopped)).not.toContainEqual(["setClipboard", ""]);
	});

	const wheel = (deltaY: number, x = 100, y = 500): InputEvent => ({
		kind: "wheel",
		x,
		y,
		deltaX: 0,
		deltaY,
	});
	const touches = (m: ReturnType<typeof fakeMac>, since: number) =>
		m.grpc
			.slice(since)
			.map(([, t]) => t as { x: number; y: number; pressure: number });

	it("adds up small wheel steps without touching, then swipes their whole distance", async () => {
		const m = mac();
		const screen = await start(m);
		const since = m.grpc.length;
		for (let i = 0; i < 4; i++) await screen.input(wheel(5));
		expect(m.grpc.slice(since)).toEqual([]);
		await screen.input(wheel(5));
		await vi.waitFor(() => expect(touches(m, since)).toHaveLength(10));
		const t = touches(m, since);
		expect(t[0]).toEqual({ x: 200, y: 1000, pressure: 1 });
		expect(t.at(-2)).toEqual({ x: 200, y: 950, pressure: 1 });
		expect(t.at(-1)).toEqual({ x: 200, y: 950, pressure: 0 });
		await screen.input(wheel(5));
		expect(m.grpc.slice(since)).toHaveLength(10);
		await screen.stop();
	});

	it("adds wheel steps that come during a swipe into one next swipe", async () => {
		const m = mac();
		const screen = await start(m);
		const since = m.grpc.length;
		await screen.input(wheel(30));
		for (let i = 0; i < 5; i++) await screen.input(wheel(30));
		await vi.waitFor(() => expect(touches(m, since)).toHaveLength(20));
		await new Promise((r) => setTimeout(r, 300));
		const t = touches(m, since);
		expect(t).toHaveLength(20);
		expect(t[9]).toEqual({ x: 200, y: 940, pressure: 0 });
		expect(t[10]?.y).toBe(1000);
		expect(t[19]).toEqual({ x: 200, y: 700, pressure: 0 });
		await screen.stop();
	});

	it("keeps a swipe's touches 72 px from the screen's edges", async () => {
		const m = mac();
		const screen = await start(m);
		const since = m.grpc.length;
		await screen.input(wheel(-40, 0, 1190));
		await vi.waitFor(() => expect(touches(m, since)).toHaveLength(10));
		const t = touches(m, since);
		expect(t[0]).toEqual({ x: 72, y: 2400 - 72 - 80, pressure: 1 });
		expect(t.at(-1)).toEqual({ x: 72, y: 2400 - 72, pressure: 0 });
		await screen.stop();
	});

	it("doesn't press after a swipe if the screen stopped meanwhile", async () => {
		const m = mac();
		const screen = await start(m);
		await screen.input({
			kind: "wheel",
			x: 100,
			y: 500,
			deltaX: 0,
			deltaY: 60,
		});
		const pressed = expect(
			screen.input(mouse("mousePressed", 10, 20)),
		).rejects.toThrow(REASONS.notLive);
		await screen.stop();
		await pressed;
		expect(m.grpc).not.toContainEqual([
			"sendTouch",
			{ x: 20, y: 40, pressure: 1 },
		]);
	});

	it("stops the screen when the guest reboots", async () => {
		const m = mac();
		const onExit = vi.fn();
		await start(m, { onExit });
		m.state.bootId = "boot-2";
		await vi.waitFor(
			() => expect(onExit).toHaveBeenCalledWith(REASONS.restarted),
			{ timeout: 5000 },
		);
		expect(m.children()[0]?.signalCode).toBe("SIGTERM");
		expect(readdirSync(m.dataDir)).toEqual([]);
	});

	it("stops the screen when the guest reaches the Mac's loopback", async () => {
		const m = mac();
		const onExit = vi.fn();
		await start(m, { onExit });
		m.state.open = true;
		await vi.waitFor(() => expect(onExit).toHaveBeenCalledWith(REASONS.open), {
			timeout: 5000,
		});
		expect(m.logs.join("\n")).toContain("the guest reached open:10.0.2.2");
		expect(readdirSync(m.dataDir)).toEqual([]);
	});

	it("doesn't go live when the probe after setting the rules finds the guard open", async () => {
		const m = mac();
		m.state.firewallLeaks = true;
		await expect(start(m)).rejects.toThrow(
			"The emulator's network rules didn't hold, so the screen was stopped.",
		);
		expect(readdirSync(m.dataDir)).toEqual([]);
	});

	it("stops the screen after two checks in a row get no answer, but not after one", async () => {
		const m = mac();
		const onExit = vi.fn();
		await start(m, { onExit });
		m.state.fail.add(BOOT_ID);
		const since = m.calls.length;
		await vi.waitFor(() => expect(m.calls.slice(since)).toContain(BOOT_ID), {
			timeout: 5000,
		});
		m.state.fail.delete(BOOT_ID);
		const answered = m.calls.length;
		await vi.waitFor(
			() =>
				expect(
					m.calls.slice(answered).some((c) => c.startsWith("shell for a in")),
				).toBe(true),
			{ timeout: 5000 },
		);
		expect(onExit).not.toHaveBeenCalled();
		m.state.fail.add(BOOT_ID);
		await vi.waitFor(
			() => expect(onExit).toHaveBeenCalledWith(REASONS.silent),
			{ timeout: 8000 },
		);
		expect(readdirSync(m.dataDir)).toEqual([]);
	}, 20_000);

	it("stops the screen when the Mac's addresses change", async () => {
		const m = mac();
		const onExit = vi.fn();
		await start(m, { onExit });
		const set = m.calls.filter((c) => c.startsWith("shell if iptables")).length;
		m.state.addresses = ["192.168.1.9"];
		await vi.waitFor(
			() => expect(onExit).toHaveBeenCalledWith(REASONS.addresses),
			{ timeout: 5000 },
		);
		expect(
			m.calls.filter((c) => c.startsWith("shell if iptables")),
		).toHaveLength(set);
		expect(readdirSync(m.dataDir)).toEqual([]);
	});

	it("counts a check whose control connection gets no answer as a miss", async () => {
		const m = mac();
		const onExit = vi.fn();
		await start(m, { onExit });
		m.state.control = false;
		await vi.waitFor(
			() => expect(onExit).toHaveBeenCalledWith(REASONS.silent),
			{
				timeout: 10_000,
			},
		);
	}, 15_000);

	it("checks again at start until the control answers, and only then goes live", async () => {
		const m = mac();
		m.state.control = false;
		let probes = 0;
		m.state.before = (line) => {
			if (line.startsWith("shell for a in") && ++probes === 3) {
				m.state.control = true;
			}
		};
		await (await start(m)).stop();
		expect(probes).toBeGreaterThanOrEqual(3);
	});

	it("frees its port and temporary folder when a stop comes while it takes them", async () => {
		const first = mac();
		await (await start(first)).stop();
		const port = first.port();
		const m = mac();
		const abort = new AbortController();
		const started = start(m, {}, abort.signal);
		abort.abort();
		await expect(started).rejects.toThrow(REASONS.stopped);
		expect(readdirSync(m.dataDir)).toEqual([]);
		const n = mac();
		await (await start(n)).stop();
		expect(n.port()).toBe(port);
	});

	it("doesn't go live when the start is aborted during its last check", async () => {
		const m = mac();
		const abort = new AbortController();
		m.state.before = (line) => {
			if (line === BOOT_ID) abort.abort();
		};
		await expect(start(m, {}, abort.signal)).rejects.toThrow(REASONS.stopped);
		const calls = m.calls.length;
		await new Promise((r) => setTimeout(r, 3500));
		expect(m.calls).toHaveLength(calls);
	}, 10_000);

	it("encodes one frame at a time, keeps the newest that came meanwhile, and drops what a stopped stream encoded", async () => {
		const pending: ((data: string) => void)[] = [];
		const widths: number[] = [];
		const m = mac({
			encode: (width) =>
				new Promise((resolve) => {
					widths.push(width);
					pending.push(resolve);
				}),
		});
		const frames: string[] = [];
		const screen = await start(m, { onFrame: (f) => frames.push(f.data) });
		const settle = () => new Promise((r) => setTimeout(r, 50));
		screen.stream(true);
		m.streams[0]?.onImage(image(1, 1));
		await vi.waitFor(() => expect(pending).toHaveLength(1));
		m.streams[0]?.onImage(image(2, 1));
		m.streams[0]?.onImage(image(3, 1));
		await settle();
		expect(pending).toHaveLength(1);
		pending[0]?.("a");
		await vi.waitFor(() => expect(widths).toEqual([1, 3]));
		expect(frames).toEqual(["a"]);

		// A restarted stream waits for the encode still running, whose frame goes nowhere.
		screen.stream(false);
		screen.stream(true);
		m.streams[1]?.onImage(image(4, 1));
		await settle();
		expect(widths).toEqual([1, 3]);
		pending[1]?.("b");
		await vi.waitFor(() => expect(widths).toEqual([1, 3, 4]));
		pending[2]?.("c");
		await vi.waitFor(() => expect(frames).toEqual(["a", "c"]));
		await screen.stop();
	});

	it("doesn't count an encode that fails after the screen stopped", async () => {
		let fail: ((err: Error) => void) | undefined;
		const m = mac({
			encode: () =>
				new Promise((_, reject) => {
					fail = reject;
				}),
		});
		const onExit = vi.fn();
		const screen = await start(m, { onExit });
		screen.stream(true);
		m.streams[0]?.onImage(image(1, 1));
		await vi.waitFor(() => expect(fail).toBeDefined());
		await screen.stop();
		fail?.(new Error("late"));
		await new Promise((r) => setTimeout(r, 50));
		expect(onExit).not.toHaveBeenCalledWith(REASONS.encoder);
		expect(m.logs.join("\n")).not.toContain("late");
	});

	it("stops the screen when its encoder fails", async () => {
		const m = mac({ encode: () => Promise.reject(new Error("boom")) });
		const onExit = vi.fn();
		const screen = await start(m, { onExit });
		screen.stream(true);
		m.streams[0]?.onImage(image(4, 2));
		await vi.waitFor(() =>
			expect(onExit).toHaveBeenCalledWith(REASONS.encoder),
		);
		expect(m.logs.join("\n")).toContain("boom");
	});

	it("renders with the Mac's GPU when asked", async () => {
		const m = mac({ gpu: "host" });
		await start(m);
		const { args } = m.spawned();
		expect(args.slice(args.indexOf("-gpu"), args.indexOf("-gpu") + 2)).toEqual([
			"-gpu",
			"host",
		]);
	});

	it("installs an apk with adb install -r -t, limited only by the caller's signal", async () => {
		const m = mac();
		const screen = await start(m);
		expect(screen.app?.type).toBe("application/vnd.android.package-archive");
		await screen.app?.install("/tmp/up/upload", new AbortController().signal);
		expect(m.calls).toContain("install -r -t /tmp/up/upload");
		expect(m.state.timeouts.get("install -r -t /tmp/up/upload")).toBe(0);
		await screen.stop();
	});

	it("fails an install that adb doesn't report as a success, such as a body that isn't an APK", async () => {
		const m = mac();
		const screen = await start(m);
		m.state.install =
			"Performing Streamed Install\r\nadb: failed to install /tmp/up/upload: Failure [INSTALL_PARSE_FAILED_NOT_APK]\r\n";
		await expect(
			screen.app?.install("/tmp/up/upload", new AbortController().signal),
		).rejects.toThrow("INSTALL_PARSE_FAILED_NOT_APK");
		m.state.install = "";
		m.state.fail.add("install -r -t /tmp/up/upload");
		await expect(
			screen.app?.install("/tmp/up/upload", new AbortController().signal),
		).rejects.toThrow("failed");
		await screen.stop();
	});

	it("stops an install when its signal aborts or the screen stops, and installs nothing on a screen that isn't live", async () => {
		const m = mac();
		const screen = await start(m);
		const line = "install -r -t /tmp/up/upload";
		m.state.hang.add(line);
		const abort = new AbortController();
		const first = screen.app?.install("/tmp/up/upload", abort.signal);
		await vi.waitFor(() => expect(m.calls).toContain(line));
		abort.abort();
		await expect(first).rejects.toThrow("aborted");
		const second = screen.app?.install(
			"/tmp/up/upload",
			new AbortController().signal,
		);
		await vi.waitFor(() =>
			expect(m.calls.filter((c) => c === line)).toHaveLength(2),
		);
		const stopped = expect(second).rejects.toThrow("aborted");
		await screen.stop();
		await stopped;
		await expect(
			screen.app?.install("/tmp/up/upload", new AbortController().signal),
		).rejects.toThrow(REASONS.notLive);
		expect(m.calls.filter((c) => c === line)).toHaveLength(2);
	});

	it("gives the emulator's adb port only while live", async () => {
		const m = mac();
		const screen = await start(m);
		expect(screen.port?.("adb")).toBe(m.port() + 1);
		expect(screen.port?.("wda")).toBeUndefined();
		await screen.stop();
		expect(screen.port?.("adb")).toBeUndefined();
	});
});

describe("androidTemplate", () => {
	const macs: ReturnType<typeof fakeMac>[] = [];
	const mac = () => {
		const m = fakeMac();
		macs.push(m);
		return m;
	};
	afterEach(() => {
		for (const m of macs.splice(0)) m.cleanUp();
	});

	it("cold boots a new AVD once, sets the clock setting and the firewall as root, unroots, and saves the snapshot", async () => {
		const m = mac();
		const template = await androidTemplate(m.mac, never);
		const { args, env } = m.spawned();
		const port = m.port();
		expect(args).toEqual([
			...["-avd", "screen", "-port", String(port)],
			...["-grpc", String(port + 3000), "-grpc-use-token"],
			...["-no-window", "-no-audio", "-no-boot-anim"],
			...["-gpu", "swiftshader_indirect"],
			"-no-snapshot",
		]);
		expect(env.ANDROID_AVD_HOME).toBe(template.home);
		expect(dirname(template.home)).toBe(m.cacheDir);
		for (const line of [
			"hw.ramSize=2048",
			"hw.cpu.ncore=4",
			"hw.keyboard=yes",
			"image.sysdir.1=system-images/android-32/google_apis/arm64-v8a/",
		]) {
			expect(m.config()).toContain(`${line}\n`);
		}
		const [root, id, ...rest] = firewallCalls(["192.168.1.5", "2001:db8::5"]);
		expect(steps(m.calls)).toEqual([
			root,
			id,
			"shell settings put global auto_time 0",
			...rest,
			SAVE,
		]);
		expect(template.bootId).toBe("boot-1");
		expect(m.children()[0]?.signalCode).toBe("SIGTERM");
		expect(m.logs.join("\n")).toContain("Making the Android template");
		expect(await androidTemplate(m.mac, never)).toEqual(template);
		expect(m.spawns).toHaveLength(1);
	});

	it("makes a new template when the key changes, and deletes the old one", async () => {
		const m = mac();
		const old = await androidTemplate(m.mac, never);
		writeFileSync(
			join(m.sdk, "emulator/source.properties"),
			"Pkg.Revision=35.3.1\n",
		);
		const made = await androidTemplate(m.mac, never);
		expect(made.home).not.toBe(old.home);
		expect(readdirSync(m.cacheDir)).toEqual([basename(made.home)]);
		expect(m.spawns).toHaveLength(2);
	});

	it("makes a new template when the GPU mode changes", async () => {
		const m = mac();
		const old = await androidTemplate(m.mac, never);
		const made = await androidTemplate({ ...m.mac, gpu: "host" }, never);
		expect(made.home).not.toBe(old.home);
		expect(m.spawns.at(-1)?.args).toContain("host");
	});

	it("deletes a template a crash left unfinished, and makes a new one", async () => {
		const m = mac();
		const crashed = await androidTemplate(m.mac, never);
		rmSync(join(crashed.home, "boot_id"));
		const made = await androidTemplate(m.mac, never);
		expect(made.home).not.toBe(crashed.home);
		expect(readdirSync(m.cacheDir)).toEqual([basename(made.home)]);
	});

	it("deletes a template it couldn't finish, says why, and doesn't try again until the key changes", async () => {
		const m = mac();
		m.state.fail.add(SAVE);
		const why =
			"The Android template couldn't be made: The emulator couldn't save its snapshot.";
		await expect(androidTemplate(m.mac, never)).rejects.toThrow(new Error(why));
		expect(readdirSync(m.cacheDir)).toEqual([]);
		m.state.fail.delete(SAVE);
		await expect(androidTemplate(m.mac, never)).rejects.toThrow(new Error(why));
		expect(m.spawns).toHaveLength(1);
		writeFileSync(join(m.imageDir, "source.properties"), "Pkg.Revision=5\n");
		await androidTemplate(m.mac, never);
		expect(m.spawns).toHaveLength(2);
	});

	it("stops the template's emulator at once when its signal aborts, deletes the half-made template, and tries again next time", async () => {
		const m = mac();
		m.state.booted = "0";
		const quit = new AbortController();
		const making = androidTemplate(m.mac, quit.signal);
		await vi.waitFor(() => expect(m.calls).toContain(BOOTED));
		quit.abort();
		await expect(making).rejects.toThrow();
		expect(m.children()[0]?.signalCode).toBe("SIGTERM");
		expect(readdirSync(m.cacheDir)).toEqual([]);
		expect(readdirSync(m.runningDir)).toEqual([]);
		m.state.booted = "1";
		await androidTemplate(m.mac, never);
		expect(m.spawns).toHaveLength(2);
	});
});

describe("androidScreens", () => {
	const macs: ReturnType<typeof fakeMac>[] = [];
	afterEach(() => {
		for (const m of macs.splice(0)) m.cleanUp();
	});
	const ready = async (unavailable: (reason: string) => void = () => {}) => {
		const m = fakeMac();
		macs.push(m);
		const screens = await androidScreens(m.mac, { signal: never, unavailable });
		const start = (signal = never) =>
			screens(
				"a1",
				undefined,
				() => {},
				() => {},
				signal,
			);
		const [old] = readdirSync(m.cacheDir);
		return { m, start, old: join(m.cacheDir, old as string) };
	};
	const kinds = (m: ReturnType<typeof fakeMac>) =>
		m.spawns.map(({ args }) =>
			args.includes("-no-snapshot") ? "template" : "screen",
		);

	it("makes a new template before the next start after a screen didn't boot from the snapshot, and deletes the old one when its last screen stops", async () => {
		const { m, start, old } = await ready();
		const first = await start();
		m.state.bootId = "boot-2";
		await expect(start()).rejects.toThrow(new Error(REASONS.snapshot));
		const second = await start();
		expect(kinds(m)).toEqual([
			"template",
			"screen",
			"screen",
			"template",
			"screen",
		]);
		expect(m.spawned().env.ANDROID_AVD_HOME).not.toBe(old);
		expect(existsSync(old)).toBe(true);
		await first.stop();
		expect(existsSync(old)).toBe(false);
		await second.stop();
		expect(readdirSync(m.cacheDir)).toHaveLength(1);
	});

	it("makes one new template for starts that come together, and keeps the old one for a screen still starting from it", async () => {
		const { m, start, old } = await ready();
		m.state.holdDiscovery = true;
		const starting = start();
		await vi.waitFor(() => expect(m.spawns).toHaveLength(2));
		m.state.bootId = "boot-2";
		await expect(start()).rejects.toThrow(new Error(REASONS.snapshot));
		const both = await Promise.all([start(), start()]);
		expect(kinds(m).filter((k) => k === "template")).toHaveLength(2);
		expect(existsSync(old)).toBe(true);
		m.state.discover();
		await expect(starting).rejects.toThrow(new Error(REASONS.snapshot));
		expect(existsSync(old)).toBe(false);
		await Promise.all(both.map((s) => s.stop()));
	});

	it("still says the snapshot didn't load when the stale template is gone already", async () => {
		const { m, start, old } = await ready();
		m.state.bootId = "boot-2";
		m.state.before = (line) => {
			if (line === BOOT_ID) rmSync(old, { recursive: true, force: true });
		};
		await expect(start()).rejects.toThrow(new Error(REASONS.snapshot));
	});

	it("ends a start that waits for a new template as soon as it is stopped, and goes on making the template for other starts", async () => {
		const { m, start } = await ready();
		m.state.bootId = "boot-2";
		await expect(start()).rejects.toThrow(new Error(REASONS.snapshot));
		m.state.booted = "0";
		const stop = new AbortController();
		const stopped = start(stop.signal);
		const other = start();
		await vi.waitFor(() => expect(m.spawns).toHaveLength(3));
		const t0 = Date.now();
		stop.abort();
		await expect(stopped).rejects.toThrow(new Error(REASONS.stopped));
		expect(Date.now() - t0).toBeLessThan(1000);
		m.state.booted = "1";
		await (await other).stop();
		expect(kinds(m)).toEqual(["template", "screen", "template", "screen"]);
	});

	it("says Android is unavailable, with the reason, when a new template can't be made", async () => {
		const unavailable = vi.fn();
		const { m, start } = await ready(unavailable);
		m.state.bootId = "boot-2";
		await expect(start()).rejects.toThrow(new Error(REASONS.snapshot));
		m.state.fail.add(SAVE);
		const why =
			"The Android template couldn't be made: The emulator couldn't save its snapshot.";
		await expect(start()).rejects.toThrow(new Error(why));
		expect(unavailable).toHaveBeenCalledWith(why);
	});
});

describe("the device host's main", () => {
	it("leaves its key out of the environment, so no emulator gets it", async () => {
		const port = await new Promise<number>((resolve) => {
			const s = createServer().listen(0, "127.0.0.1", () => {
				const { port } = s.address() as AddressInfo;
				s.close(() => resolve(port));
			});
		});
		vi.stubEnv("DEVICE_HOST_KEY", "k".repeat(32));
		vi.stubEnv("DEVICE_HOST_TEST_SCREENS", "1");
		vi.stubEnv("DEVICE_HOST_PORT", String(port));
		vi.spyOn(console, "log").mockImplementation(() => {});
		const exit = vi
			.spyOn(process, "exit")
			.mockImplementation((() => undefined) as never);
		try {
			await import("../src/main.js");
			const child = macAndroid(
				"/sdk",
				{ target: "android-32", tag: "google_apis" },
				"software",
			).spawn("/usr/bin/env", [], { ANDROID_AVD_HOME: "/avd" });
			let out = "";
			child.stdout?.on("data", (d) => {
				out += d;
			});
			await new Promise((r) => child.once("close", r));
			expect(out).toContain("ANDROID_AVD_HOME=/avd\n");
			expect(out).not.toContain("DEVICE_HOST_KEY");
			process.emit("SIGTERM");
			await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
		} finally {
			vi.unstubAllEnvs();
			vi.restoreAllMocks();
		}
	});
});

describe("androidGpu", () => {
	it("takes software, host, or nothing for software", () => {
		expect(androidGpu(undefined)).toBe("software");
		expect(androidGpu("software")).toBe("software");
		expect(androidGpu("host")).toBe("host");
		expect(androidGpu("swiftshader_indirect")).toBeUndefined();
		expect(androidGpu("")).toBe("software");
	});
});

describe("sweepEmulators", () => {
	it("removes the temporary folders of emulators that aren't running, and old ones without an emulator, but not new ones", () => {
		const dataDir = mkdtempSync(join(tmpdir(), "screenfarm-sweep-test-"));
		try {
			const pids = {
				old: 0,
				dead: 999999,
				"new-dead": 999999,
				used: process.pid,
				new: 0,
			};
			for (const [name, pid] of Object.entries(pids)) {
				mkdirSync(join(dataDir, `screenfarm-emulator-${name}`));
				if (pid) {
					writeFileSync(
						join(dataDir, `screenfarm-emulator-${name}`, "pid"),
						String(pid),
					);
				}
			}
			mkdirSync(join(dataDir, "something-else"));
			const old = new Date(Date.now() - 3 * 60_000);
			for (const d of ["old", "dead", "used"]) {
				utimesSync(join(dataDir, `screenfarm-emulator-${d}`), old, old);
			}
			sweepEmulators({ dataDir });
			expect(readdirSync(dataDir).sort()).toEqual([
				"screenfarm-emulator-new",
				"screenfarm-emulator-used",
				"something-else",
			]);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
});
