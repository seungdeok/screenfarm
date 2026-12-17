import {
	type ChildProcess,
	execFile,
	spawn,
	spawnSync,
} from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sdkDir } from "@screenfarm/device-host";
import { ScreenFarm } from "@screenfarm/sdk";
import { adbTunnel } from "@screenfarm/sdk/adb";
import { afterAll, describe, expect, it, vi } from "vitest";

// The agent's adb on a real emulator: the built server and device host on this
// Mac, and the SDK's adbTunnel, with the developer's own adb.
describe.skipIf(process.env.ANDROID_E2E !== "1")(
	"adb through the server to an Android screen on this Mac",
	() => {
		const KEY = "d".repeat(32);
		const API_KEY = "e2e-key-0123456789abcdef0123456789";
		const sdk = sdkDir(process.env);
		const adbPath = join(sdk, "platform-tools/adb");
		const adb = (...args: string[]) =>
			new Promise<{ status: number; stdout: string }>((resolve) =>
				execFile(adbPath, args, { timeout: 60_000 }, (err, stdout) =>
					resolve({ status: err ? 1 : 0, stdout }),
				),
			);
		const emulators = () =>
			spawnSync("pgrep", ["-f", "qemu-system.*-avd screen "]).stdout.toString();
		const avds = () =>
			readdirSync(tmpdir()).filter((d) => d.startsWith("screenfarm-avd-"));
		const freePort = async () => {
			const probe = createServer().listen(0, "127.0.0.1");
			await once(probe, "listening");
			const { port } = probe.address() as AddressInfo;
			probe.close();
			return port;
		};
		const children: ChildProcess[] = [];
		const output = new Map<ChildProcess, string>();
		const start = (main: string, env: Record<string, string>) => {
			const child = spawn(process.execPath, [main], {
				env: {
					...Object.fromEntries(
						["PATH", "HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT"].flatMap((k) =>
							process.env[k] === undefined ? [] : [[k, process.env[k]]],
						),
					),
					...env,
				},
				stdio: ["ignore", "pipe", "inherit"],
			});
			child.stdout?.on("data", (d) => {
				output.set(child, (output.get(child) ?? "") + d);
			});
			children.push(child);
			return child;
		};
		let serial = "";
		const dir = mkdtempSync(join(tmpdir(), "screenfarm-adb-e2e-"));
		afterAll(async () => {
			if (serial) await adb("disconnect", serial);
			// The server first, then the device host, which stops its emulators on SIGTERM.
			for (const child of children.toReversed()) {
				if (child.exitCode !== null) continue;
				child.kill("SIGTERM");
				await once(child, "exit");
			}
			await vi.waitFor(() => expect(emulators()).toBe(""), { timeout: 20_000 });
			rmSync(dir, { recursive: true, force: true });
		});

		it("connects, runs shell and moves files, and drops when the run ends", async () => {
			const before = avds();
			const hostPort = await freePort();
			const host = start(
				join(import.meta.dirname, "../../device-host/dist/main.js"),
				{ DEVICE_HOST_KEY: KEY, DEVICE_HOST_PORT: String(hostPort) },
			);
			await vi.waitFor(
				() =>
					expect(output.get(host)).toContain(
						"Android screens on this Mac: ready",
					),
				{ timeout: 30_000, interval: 200 },
			);
			const port = await freePort();
			start(join(import.meta.dirname, "../dist/index.js"), {
				PORT: String(port),
				SCREENFARM_API_KEY: API_KEY,
				MAX_ANDROID_SCREENS: "1",
				ANDROID_HOST: "device-host",
				DEVICE_HOST_URL: `ws://127.0.0.1:${hostPort}`,
				DEVICE_HOST_KEY: KEY,
			});
			const sf = new ScreenFarm({
				baseUrl: `http://localhost:${port}`,
				apiKey: API_KEY,
			});
			await vi.waitFor(
				async () =>
					expect((await fetch(`http://localhost:${port}/healthz`)).ok).toBe(
						true,
					),
				{ timeout: 10_000, interval: 200 },
			);

			const t0 = Date.now();
			const res = await fetch(`http://localhost:${port}/runs`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${API_KEY}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ targets: [{ driver: "android" }] }),
			});
			expect(res.status).toBe(202);
			const run = (await res.json()) as {
				id: string;
				token: string;
				connect_url: string;
			};
			await sf.waitUntilRunning(run);
			const live = Date.now() - t0;
			const errors: Error[] = [];
			const tunnel = await adbTunnel(run.connect_url, {
				onError: (e) => errors.push(e),
			});
			serial = tunnel.address;

			const t1 = Date.now();
			expect((await adb("connect", serial)).stdout, String(errors)).toContain(
				`connected to ${serial}`,
			);
			await vi.waitFor(
				async () =>
					expect((await adb("-s", serial, "get-state")).stdout.trim()).toBe(
						"device",
					),
				{ timeout: 20_000, interval: 200 },
			);
			const connect = Date.now() - t1;
			const sdkLevel = (
				await adb("-s", serial, "shell", "getprop", "ro.build.version.sdk")
			).stdout.trim();
			expect(sdkLevel).toBe("32");
			const emulator = /^(emulator-\d+)\s/m.exec(
				(await adb("devices")).stdout,
			)?.[1];
			expect(emulator).toBeDefined();

			const sent = join(dir, "sent.bin");
			const back = join(dir, "back.bin");
			const bytes = randomBytes(5 * 1024 * 1024);
			writeFileSync(sent, bytes);
			const t2 = Date.now();
			expect(
				(await adb("-s", serial, "push", sent, "/data/local/tmp/sf.bin"))
					.status,
			).toBe(0);
			const push = Date.now() - t2;
			const t3 = Date.now();
			expect(
				(await adb("-s", serial, "pull", "/data/local/tmp/sf.bin", back))
					.status,
			).toBe(0);
			const pull = Date.now() - t3;
			expect(readFileSync(back).equals(bytes)).toBe(true);
			expect(errors).toEqual([]);

			await sf.cancel(run);
			await vi.waitFor(
				async () =>
					expect((await adb("-s", serial, "shell", "true")).status).not.toBe(0),
				{ timeout: 20_000, interval: 500 },
			);
			await tunnel.close();
			expect((await adb("disconnect", serial)).status).toBe(0);
			await vi.waitFor(() => expect(emulators()).toBe(""), { timeout: 20_000 });
			expect(avds()).toEqual(before);
			await vi.waitFor(
				async () => {
					const devices = (await adb("devices")).stdout;
					expect(devices).not.toContain(serial);
					expect(devices).not.toContain(emulator);
				},
				{ timeout: 10_000 },
			);
			serial = "";
			console.log(
				`adb e2e: live after ${live} ms, adb connect to device in ${connect} ms, getprop ro.build.version.sdk ${sdkLevel}, 5 MiB push ${push} ms and pull ${pull} ms, bytes equal.`,
			);
		}, 240_000);
	},
);
