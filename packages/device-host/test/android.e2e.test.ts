import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import type { Server } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import type { HostMessage, HostRequest } from "@screenfarm/core";
import sharp from "sharp";
import { afterAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { androidGpu, androidScreens, macAndroid } from "../src/android.js";
import {
	checkKinds,
	hostHello,
	sdkDir,
	serve,
	thisMachine,
} from "../src/index.js";

const PACKAGE = "dev.screenfarm.e2e";
/** Android Studio's own JDK, for keytool and apksigner. */
const JAVA_HOME =
	process.env.JAVA_HOME ??
	"/Applications/Android Studio.app/Contents/jbr/Contents/Home";

/**
 * Builds a signed APK with no code of its own, whose launcher activity is the
 * framework's blank one, with `padding` random bytes as an asset.
 */
function buildApk(sdk: string, dir: string, padding: number): Buffer {
	const tools = join(sdk, "build-tools/35.0.0");
	const env = {
		...process.env,
		JAVA_HOME,
		PATH: `${JAVA_HOME}/bin:${process.env.PATH}`,
	};
	const assets = join(dir, `assets-${padding}`);
	mkdirSync(assets);
	if (padding) writeFileSync(join(assets, "padding.bin"), randomBytes(padding));
	writeFileSync(
		join(dir, "AndroidManifest.xml"),
		`<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="${PACKAGE}">
  <uses-sdk android:minSdkVersion="24" android:targetSdkVersion="32"/>
  <application android:hasCode="false" android:label="e2e">
    <activity android:name="android.app.Activity" android:exported="true">
      <intent-filter>
        <action android:name="android.intent.action.MAIN"/>
        <category android:name="android.intent.category.LAUNCHER"/>
      </intent-filter>
    </activity>
  </application>
</manifest>
`,
	);
	const unsigned = join(dir, `unsigned-${padding}.apk`);
	execFileSync(join(tools, "aapt2"), [
		...["link", "--manifest", join(dir, "AndroidManifest.xml")],
		...["-I", join(sdk, "platforms/android-32/android.jar")],
		...["-A", assets, "-o", unsigned],
	]);
	const keystore = join(dir, "e2e.jks");
	// One key for every build, so a later one installs over an earlier one.
	if (!existsSync(keystore)) {
		execFileSync(
			join(JAVA_HOME, "bin/keytool"),
			[
				...["-genkeypair", "-keystore", keystore, "-alias", "e2e"],
				...["-storepass", "android", "-keypass", "android", "-keyalg", "RSA"],
				...["-dname", "CN=e2e", "-validity", "1"],
			],
			{ env },
		);
	}
	const apk = join(dir, `e2e-${padding}.apk`);
	execFileSync(
		join(tools, "apksigner"),
		[
			...["sign", "--ks", keystore, "--ks-pass", "pass:android"],
			...["--out", apk, unsigned],
		],
		{ env },
	);
	return readFileSync(apk);
}

describe.skipIf(process.env.ANDROID_E2E !== "1")(
	"an Android screen on this Mac",
	() => {
		const KEY = "k".repeat(32);
		const sdk = sdkDir(process.env);
		const adb = (...args: string[]) =>
			execFileSync(join(sdk, "platform-tools/adb"), args, { encoding: "utf8" });
		// The emulators, and each one's netsimd, which stops just after it.
		const emulators = () =>
			spawnSync("pgrep", [
				"-f",
				"qemu-system.*-avd screen |emulator/netsimd",
			]).stdout.toString();
		const gone = () =>
			vi.waitFor(() => expect(emulators()).toBe(""), { timeout: 10_000 });
		// The emulators' disk overlays: netsimd may write its logs into a stopped screen's folder, which the next start removes.
		const overlays = () =>
			readdirSync(tmpdir())
				.filter((d) => d.startsWith("screenfarm-emulator-"))
				.flatMap((d) =>
					readdirSync(join(tmpdir(), d)).filter((f) => f.endsWith(".qcow2")),
				);
		const serials = () =>
			[...adb("devices").matchAll(/^(emulator-\d+)\s+device$/gm)].map(
				(m) => m[1] as string,
			);
		const shellOn = (serial: string, cmd: string) =>
			spawnSync(join(sdk, "platform-tools/adb"), ["-s", serial, "shell", cmd], {
				encoding: "utf8",
			});
		let host: Server | undefined;
		let ws: WebSocket | undefined;
		// A failed run still stops its emulator: the host stops a connection's screens when it closes.
		afterAll(async () => {
			ws?.close();
			await vi.waitFor(() => expect(emulators()).toBe(""), { timeout: 20_000 });
			host?.close();
		});

		it("boots from the snapshot, streams, takes taps, keys and Hangul, keeps the guest off the Mac, carries nothing over, and stops clean", async () => {
			const mac = await checkKinds(thisMachine);
			expect(mac.android).toEqual({ available: true });
			if (!mac.image) throw new Error("no image");
			const gpu = androidGpu(process.env.ANDROID_GPU);
			if (!gpu) throw new Error("ANDROID_GPU must be software, host or unset.");
			const android = macAndroid(sdk, mac.image, gpu);
			const tTemplate = Date.now();
			const kind = await androidScreens(android, {
				signal: new AbortController().signal,
				unavailable: (reason) => {
					throw new Error(reason);
				},
			});
			const templateMs = Date.now() - tTemplate;
			/** The AVD the screens run from, read from a running emulator's discovery file. */
			let avd = "";
			// The disks and the snapshot; the emulator's own bookkeeping files in the AVD change on each load.
			const templateFiles = () =>
				[
					...readdirSync(avd).filter((f) => f.endsWith(".qcow2")),
					...["ram.bin", "textures.bin", "hardware.ini"].map(
						(f) => `snapshots/screenfarm/${f}`,
					),
				].map((f) => [
					f,
					createHash("sha256")
						.update(readFileSync(join(avd, f)))
						.digest("hex"),
				]);
			host = await serve({
				key: KEY,
				port: 0,
				host: "127.0.0.1",
				hello: hostHello(mac),
				kinds: { android: kind },
			});
			const hostUrl = `http://127.0.0.1:${(host.address() as AddressInfo).port}`;
			ws = new WebSocket(
				`ws://127.0.0.1:${(host.address() as AddressInfo).port}`,
				{ headers: { authorization: `Bearer ${KEY}` } },
			);
			const inbox: HostMessage[] = [];
			const socket = ws;
			socket.on("message", (d) => inbox.push(JSON.parse(String(d))));
			await vi.waitFor(() => expect(inbox[0]).toMatchObject({ type: "hello" }));
			const ask = async (req: HostRequest & { id: number }, ms = 10_000) => {
				socket.send(JSON.stringify(req));
				return vi.waitFor(
					() => {
						const m = inbox.find(
							(m) => (m.type === "ok" || m.type === "error") && m.id === req.id,
						);
						expect(m).toBeDefined();
						return m;
					},
					{ timeout: ms, interval: 100 },
				);
			};

			const t0 = Date.now();
			expect(
				await ask(
					{ type: "start", id: 1, screen: "a1", kind: "android" },
					120_000,
				),
			).toEqual({ type: "ok", id: 1 });
			const boot = Date.now() - t0;
			avd = readdirSync(android.runningDir)
				.map(
					(f) =>
						/^avd\.dir=(.+)$/m.exec(
							readFileSync(join(android.runningDir, f), "utf8"),
						)?.[1],
				)
				.find((d) => d?.startsWith(android.cacheDir)) as string;
			expect(avd).toBeDefined();
			const [serial] = serials();
			expect(serial).toBeDefined();
			const shell = (cmd: string) => shellOn(serial as string, cmd);

			const t1 = Date.now();
			socket.send(JSON.stringify({ type: "stream", screen: "a1", on: true }));
			const frame = await vi.waitFor(
				() => {
					const m = inbox.find((m) => m.type === "frame");
					expect(m).toBeDefined();
					return m as Extract<HostMessage, { type: "frame" }>;
				},
				{ timeout: 10_000, interval: 20 },
			);
			const firstFrame = Date.now() - t1;
			expect(frame.frame.metadata).toMatchObject({
				deviceWidth: 540,
				deviceHeight: 1200,
			});
			const px = await sharp(
				Buffer.from(frame.frame.data, "base64"),
			).metadata();
			expect([px.width, px.height]).toEqual([540, 1200]);

			// Frames a second while the whole screen keeps changing.
			const page = (html: string) =>
				expect(
					shell(
						`am start -W -n org.chromium.webview_shell/.WebViewBrowserActivity -d 'data:text/html,${html}'`,
					).status,
				).toBe(0);
			page(
				'<body style=margin:0><div id=d style=font-size:300px></div><script>(function f(){d.textContent=performance.now()|0;document.body.style.background="hsl("+(performance.now()/5|0)+",80%25,50%25)";requestAnimationFrame(f)})()</script>',
			);
			await new Promise((r) => setTimeout(r, 3000));
			const counted = inbox.length;
			await new Promise((r) => setTimeout(r, 5000));
			const fps =
				inbox.slice(counted).filter((m) => m.type === "frame").length / 5;
			expect(fps).toBeGreaterThan(5);

			// A page with one big text field below the WebView shell's URL bar.
			page(
				"<body style=margin:0><input style=width:1000px;height:400px;font-size:40px>",
			);
			await new Promise((r) => setTimeout(r, 3000));
			const field = () => {
				shell("uiautomator dump /sdcard/u.xml");
				return shell("cat /sdcard/u.xml").stdout;
			};
			const tap = {
				kind: "mouse",
				button: "left",
				clickCount: 1,
				modifiers: 0,
			} as const;
			let id = 10;
			for (const type of ["mousePressed", "mouseReleased"] as const) {
				await ask({
					type: "input",
					id: id++,
					screen: "a1",
					event: { ...tap, type, x: 270, y: 300 },
				});
			}
			await new Promise((r) => setTimeout(r, 1000));
			expect(
				await ask({
					type: "input",
					id: id++,
					screen: "a1",
					event: { kind: "text", text: "안녕 abc" },
				}),
			).toMatchObject({ type: "ok" });
			for (const type of ["keyDown", "keyUp"] as const) {
				await ask({
					type: "input",
					id: id++,
					screen: "a1",
					event: {
						kind: "key",
						type,
						key: "Backspace",
						code: "Backspace",
						modifiers: 0,
					},
				});
			}
			await vi.waitFor(() => expect(field()).toContain('text="안녕 ab"'), {
				timeout: 10_000,
				interval: 500,
			});
			// The typed text isn't left on the clipboard: a paste of our own adds nothing.
			await new Promise((r) => setTimeout(r, 2000));
			shell("input keyevent 279");
			await new Promise((r) => setTimeout(r, 1000));
			expect(field()).toContain('text="안녕 ab"');

			// Settings' PIN entry sets FLAG_SECURE: a capture inside the guest gets nothing of it, but the emulator's frames still show it.
			const tapText = (label: string) => {
				const at = new RegExp(
					`text="${label}"[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`,
				).exec(field());
				if (!at) return false;
				const [x1, y1, x2, y2] = at.slice(1).map(Number) as [
					number,
					number,
					number,
					number,
				];
				shell(`input tap ${(x1 + x2) / 2} ${(y1 + y2) / 2}`);
				return true;
			};
			shell("am start -a android.app.action.SET_NEW_PASSWORD");
			await vi.waitFor(
				() => {
					// Images with a fingerprint sensor ask about it first.
					tapText("Continue without Pixel Imprint");
					expect(tapText("PIN")).toBe(true);
				},
				{ timeout: 20_000, interval: 1000 },
			);
			// The flags of the PIN entry's own window, up to the next window in the dump.
			await vi.waitFor(
				() =>
					expect(
						/Window\{[^}]*ChooseLockPassword\}:[\s\S]*?(?=\n\s*Window #|$)/.exec(
							shell("dumpsys window windows").stdout,
						)?.[0],
					).toMatch(/\n\s*fl=[^\n]*\bSECURE\b/),
				{ timeout: 10_000, interval: 500 },
			);
			const inGuest = spawnSync(
				join(sdk, "platform-tools/adb"),
				["-s", serial as string, "exec-out", "screencap", "-p"],
				{ maxBuffer: 64 << 20 },
			).stdout;
			if (inGuest.length) {
				const { channels } = await sharp(inGuest).stats();
				expect(
					Math.max(...channels.slice(0, 3).map((c) => c.max)),
				).toBeLessThan(16);
			}
			// The PIN field's cursor blinks, so frames keep coming; one from a second on is past the opening animation.
			await new Promise((r) => setTimeout(r, 1000));
			const sinceSecure = inbox.length;
			const shown = await vi.waitFor(
				() => {
					const m = inbox.slice(sinceSecure).find((m) => m.type === "frame");
					expect(m).toBeDefined();
					return m as Extract<HostMessage, { type: "frame" }>;
				},
				{ timeout: 5000, interval: 100 },
			);
			// The content between the status and navigation bars, which a capture that hid the window would leave black.
			const { channels } = await sharp(Buffer.from(shown.frame.data, "base64"))
				.extract({ left: 0, top: 100, width: 540, height: 1000 })
				.stats();
			expect(channels.slice(0, 3).some((c) => c.stdev > 10)).toBe(true);
			shell("input keyevent 3");
			// The agent's app, uploaded to the host and installed with adb, small and large; then a body that isn't an APK.
			const appDir = mkdtempSync(join(tmpdir(), "sf-android-app-"));
			const installs: string[] = [];
			try {
				const put = (body: Buffer) =>
					fetch(`${hostUrl}/screens/a1/app`, {
						method: "PUT",
						headers: {
							authorization: `Bearer ${KEY}`,
							"content-type": "application/vnd.android.package-archive",
						},
						body,
					});
				for (const padding of [0, 100 * 1024 ** 2]) {
					const apk = buildApk(sdk, appDir, padding);
					const t = Date.now();
					const res = await put(apk);
					expect(res.status).toBe(204);
					installs.push(`${apk.length} B in ${Date.now() - t} ms`);
				}
				const notApk = await put(Buffer.from("not an apk"));
				expect(notApk.status).toBe(422);
				expect(await notApk.json()).toEqual({
					message: "The device refused the app.",
				});
			} finally {
				rmSync(appDir, { recursive: true, force: true });
			}
			const launched = shell(`am start -W -n ${PACKAGE}/android.app.Activity`);
			expect(launched.stdout).toContain("Status: ok");
			const resumed = /topResumedActivity=.*/.exec(
				shell("dumpsys activity activities").stdout,
			)?.[0];
			expect(resumed).toContain(`${PACKAGE}/android.app.Activity`);

			const pid = emulators().trim().split("\n")[0] as string;
			const rss = Number(
				spawnSync("ps", ["-o", "rss=", "-p", pid]).stdout.toString(),
			);

			// The emulator's own adb port listens on the Mac's 127.0.0.1 and ::1,
			// the rest of the emulator's networks also lead to the Mac's loopback,
			// and a listener on every interface stands for the Mac's own addresses.
			const adbPort = Number(serial?.split("-")[1]) + 1;
			const listener = createServer((s) => s.destroy());
			await new Promise<void>((r) => listener.listen(0, "::", r));
			const anyPort = (listener.address() as AddressInfo).port;
			const own = Object.values(networkInterfaces())
				.flat()
				.flatMap((a) =>
					a && !a.internal && !a.address.startsWith("fe80:") ? [a.address] : [],
				);
			const probes = [
				...[
					"10.0.2.2",
					"10.0.2.9",
					"fec0::2",
					"fec0::3",
					"fec0::9",
					"fe80::2%eth0",
					"fe80::2%wlan0",
				].map((ip) => [ip, adbPort] as const),
				["10.0.2.3", adbPort] as const,
				...own.map((ip) => [ip, anyPort] as const),
			];
			try {
				for (const [ip, port] of probes) {
					const r = shell(`nc -w 2 ${ip} ${port} </dev/null; echo rc=$?`);
					expect(`${ip} ${port}: ${r.stderr}${r.stdout}`).toMatch(
						new RegExp(
							`^${ip} ${port}: nc: connect: (Connection refused|Network is unreachable|No route to host)\nrc=1\n$`,
						),
					);
				}
			} finally {
				listener.close();
			}
			// The guest's network itself works: names resolve.
			const online = (serial: string) =>
				expect(shellOn(serial, "ping -c 1 -W 3 example.com").stdout).toMatch(
					/^PING example\.com \(\d+\.\d+\.\d+\.\d+\)/,
				);
			online(serial as string);
			// What a person leaves in one screen, for the next ones to not have.
			expect(
				shell(
					"echo left > /sdcard/screenfarm-e2e && settings put global screenfarm_e2e left",
				).status,
			).toBe(0);

			expect(await ask({ type: "stop", id: id++, screen: "a1" })).toEqual({
				type: "ok",
				id: id - 1,
			});
			await gone();
			expect(overlays()).toEqual([]);
			await vi.waitFor(() => expect(adb("devices")).not.toContain(serial), {
				timeout: 10_000,
			});

			// Two screens at once, from the same snapshot, while the template's files stay as they are.
			const files = templateFiles();
			const tTwo = Date.now();
			const two = await Promise.all(
				(["b1", "b2"] as const).map(async (screen, i) => {
					expect(
						await ask(
							{ type: "start", id: 50 + i, screen, kind: "android" },
							120_000,
						),
					).toEqual({ type: "ok", id: 50 + i });
					return Date.now() - tTwo;
				}),
			);
			const both = serials();
			expect(both).toHaveLength(2);
			const macs: string[] = [];
			for (const s of both) {
				online(s);
				const clock = Number(shellOn(s, "date +%s").stdout) - Date.now() / 1000;
				expect(Math.abs(clock)).toBeLessThan(3);
				expect(shellOn(s, "ls /sdcard/screenfarm-e2e").status).not.toBe(0);
				expect(shellOn(s, `pm list packages ${PACKAGE}`).stdout.trim()).toBe(
					"",
				);
				expect(
					shellOn(s, "settings get global screenfarm_e2e").stdout.trim(),
				).toBe("null");
				macs.push(
					/link\/ether (\S+)/.exec(
						shellOn(s, "ip addr show wlan0").stdout,
					)?.[1] ?? "none",
				);
			}
			expect(templateFiles()).toEqual(files);
			for (const [i, screen] of (["b1", "b2"] as const).entries()) {
				expect(await ask({ type: "stop", id: 60 + i, screen })).toEqual({
					type: "ok",
					id: 60 + i,
				});
			}
			await gone();
			expect(overlays()).toEqual([]);

			// A stop while the next screen boots ends it at once.
			const t2 = Date.now();
			socket.send(
				JSON.stringify({
					type: "start",
					id: 100,
					screen: "a2",
					kind: "android",
				}),
			);
			await vi.waitFor(() => expect(emulators()).not.toBe(""), {
				timeout: 10_000,
			});
			await new Promise((r) => setTimeout(r, 1000));
			const t3 = Date.now();
			expect(await ask({ type: "stop", id: 101, screen: "a2" })).toEqual({
				type: "ok",
				id: 101,
			});
			const stopMs = Date.now() - t3;
			await vi.waitFor(() =>
				expect(
					inbox.find((m) => m.type === "error" && m.id === 100),
				).toBeDefined(),
			);
			await gone();
			expect(overlays()).toEqual([]);
			console.log(
				`Android e2e: template ready after ${templateMs} ms, live after ${boot} ms, two at once live after ${two.join(" and ")} ms with wlan0 ${macs.join(" and ")}, first frame after ${firstFrame} ms, apps uploaded and installed: ${installs.join(", ")}, ${fps} frames a second on a changing screen, emulator RSS ${Math.round(rss / 1024)} MB; a stop ${t3 - t2} ms into a boot answered in ${stopMs} ms.`,
			);
		}, 600_000);
	},
);
