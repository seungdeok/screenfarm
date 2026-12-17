import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Hello, HostMessage, HostRequest } from "@screenfarm/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { checkKinds, hostHello, type Machine, serve } from "../src/index.js";

const SDK = "/sdk";
const IOS_17 = JSON.stringify({
	runtimes: [{ platform: "iOS", isAvailable: true }],
});

/** A Mac with everything installed, minus what `without` names. */
function mac(without: string[] = [], over: Partial<Machine> = {}): Machine {
	const files = [
		`${SDK}/emulator/emulator`,
		`${SDK}/platform-tools/adb`,
		`${SDK}/system-images/android-32/google_apis/arm64-v8a`,
		"/bin/idb_companion",
	].filter((f) => !without.some((w) => f.includes(w)));
	return {
		appleSilicon: () => true,
		env: { ANDROID_HOME: SDK, PATH: "/usr/bin:/bin" },
		output: async (cmd) => (without.includes(cmd) ? undefined : IOS_17),
		exists: (p) => files.includes(p),
		list: (dir) =>
			dir === `${SDK}/system-images` && !without.includes("system-images")
				? ["android-32"]
				: [],
		...over,
	};
}

describe("checkKinds", () => {
	it("reports both kinds ready on a Mac with everything installed", async () => {
		expect(await checkKinds(mac())).toEqual({
			ios: { available: true },
			android: { available: true },
		});
	});

	it("names what is missing", async () => {
		const kinds = await checkKinds(mac(["idb_companion", "adb", "arm64-v8a"]));
		expect(kinds.ios).toEqual({
			available: false,
			reason: "Missing idb_companion on PATH.",
		});
		expect(kinds.android).toEqual({
			available: false,
			reason:
				"Missing adb, an arm64 system image (google_apis or default) in the Android SDK at /sdk.",
		});
	});

	it("needs Xcode for iOS", async () => {
		expect((await checkKinds(mac(["xcrun"]))).ios).toEqual({
			available: false,
			reason: "Missing Xcode (xcrun simctl).",
		});
	});

	it("needs an iOS runtime that is available", async () => {
		const only = (runtimes: object[]) =>
			mac([], { output: async () => JSON.stringify({ runtimes }) });
		const none = {
			available: false,
			reason: "Missing an iOS runtime in Xcode.",
		};
		expect((await checkKinds(only([]))).ios).toEqual(none);
		expect(
			(await checkKinds(only([{ platform: "iOS", isAvailable: false }]))).ios,
		).toEqual(none);
		expect(
			(await checkKinds(only([{ platform: "watchOS", isAvailable: true }])))
				.ios,
		).toEqual(none);
	});

	it("looks in ~/Library/Android/sdk when ANDROID_HOME is empty", async () => {
		const kinds = await checkKinds(
			mac([], { env: { ANDROID_HOME: "", HOME: "/Users/me" } }),
		);
		expect(kinds.android).toMatchObject({
			reason: expect.stringContaining("/Users/me/Library/Android/sdk."),
		});
	});

	it("does not take a Google Play image", async () => {
		const kinds = await checkKinds(
			mac([], {
				exists: (p) =>
					!p.includes("system-images") ||
					p.endsWith("google_apis_playstore/arm64-v8a"),
			}),
		);
		expect(kinds.android.available).toBe(false);
	});

	it("runs only on Apple Silicon Macs", async () => {
		const no = {
			available: false,
			reason: "Missing a Mac with Apple Silicon.",
		};
		expect(await checkKinds(mac([], { appleSilicon: () => false }))).toEqual({
			ios: no,
			android: no,
		});
	});
});

describe("serve", () => {
	const KEY = "k".repeat(32);
	const hello: Hello = {
		type: "hello",
		ios: { available: true },
		android: { available: false, reason: "Missing adb." },
	};
	const servers: Server[] = [];
	afterEach(() => {
		for (const s of servers.splice(0)) s.close();
	});

	async function connect(authorization?: string) {
		const server = await serve({ key: KEY, port: 0, host: "127.0.0.1", hello });
		servers.push(server);
		const { port } = server.address() as AddressInfo;
		const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
			headers: authorization ? { authorization } : {},
		});
		return new Promise<{ status?: number; message?: unknown }>((resolve) => {
			ws.on("error", () => {});
			ws.on("unexpected-response", (_req, res) =>
				resolve({ status: res.statusCode }),
			);
			ws.on("message", (data) => {
				resolve({ message: JSON.parse(String(data)) });
				ws.close();
			});
		});
	}

	it("sends hello to a connection with the key", async () => {
		expect(await connect(`Bearer ${KEY}`)).toEqual({ message: hello });
	});

	it("refuses a connection without the key or with another one", async () => {
		expect(await connect()).toEqual({ status: 401 });
		expect(await connect(`Bearer ${"x".repeat(32)}`)).toEqual({ status: 401 });
	});
});

describe("serve's screens", () => {
	const KEY = "k".repeat(32);
	const hello: Hello = {
		type: "hello",
		ios: { available: true },
		android: { available: false, reason: "Missing adb." },
	};
	const servers: Server[] = [];
	afterEach(() => {
		for (const s of servers.splice(0)) s.close();
	});

	/** A server connection to a host, after its hello. */
	async function server(testScreens: boolean) {
		const host = await serve({
			key: KEY,
			port: 0,
			host: "127.0.0.1",
			hello,
			testScreens,
		});
		servers.push(host);
		const { port } = host.address() as AddressInfo;
		const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
			headers: { authorization: `Bearer ${KEY}` },
		});
		const inbox: HostMessage[] = [];
		ws.on("message", (data) => inbox.push(JSON.parse(String(data))));
		await vi.waitFor(() => expect(inbox).toHaveLength(1));
		inbox.shift();
		/** Sends `req` and waits for the message that matches `want`. */
		const ask = async (req: HostRequest, want: object) => {
			ws.send(JSON.stringify(req));
			return vi.waitFor(() => {
				const i = inbox.findIndex((m) => {
					try {
						expect(m).toMatchObject(want);
						return true;
					} catch {
						return false;
					}
				});
				expect(i).toBeGreaterThan(-1);
				return inbox.splice(i, 1)[0];
			});
		};
		return { ws, inbox, ask };
	}

	const tap = {
		kind: "mouse",
		type: "mousePressed",
		x: 10,
		y: 20,
		button: "left",
		clickCount: 1,
		modifiers: 0,
	} as const;

	it("starts a test screen that streams a test pattern, answers input with a new frame, and stops", async () => {
		const { ask, inbox } = await server(true);
		await ask(
			{ type: "start", id: 1, screen: "s1", kind: "ios" },
			{ type: "ok", id: 1 },
		);
		const frame = await ask(
			{ type: "stream", screen: "s1", on: true },
			{ type: "frame", screen: "s1" },
		);
		expect(frame).toMatchObject({
			frame: {
				metadata: {
					deviceWidth: 180,
					deviceHeight: 390,
					offsetTop: 0,
					pageScaleFactor: 1,
				},
			},
		});
		const jpeg = Buffer.from(
			(frame as { frame: { data: string } }).frame.data,
			"base64",
		);
		expect(jpeg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
		await ask(
			{ type: "input", id: 3, screen: "s1", event: tap },
			{ type: "frame", screen: "s1" },
		);
		await ask({ type: "stop", id: 4, screen: "s1" }, { type: "ok", id: 4 });
		expect(inbox).toEqual([{ type: "ok", id: 3 }]);
		await ask(
			{ type: "input", id: 5, screen: "s1", event: tap },
			{ type: "error", id: 5, message: "No such screen." },
		);
	});

	it("starts an android test screen even when the Mac has no Android SDK", async () => {
		const { ask } = await server(true);
		await ask(
			{ type: "start", id: 1, screen: "a1", kind: "android" },
			{ type: "ok", id: 1 },
		);
	});

	it("sends frames only while the screen streams", async () => {
		const { ask, inbox } = await server(true);
		await ask(
			{ type: "start", id: 1, screen: "s1", kind: "ios" },
			{ type: "ok", id: 1 },
		);
		await ask(
			{ type: "input", id: 2, screen: "s1", event: tap },
			{ type: "ok", id: 2 },
		);
		expect(inbox).toEqual([]);
	});

	it("refuses a screen that is already running", async () => {
		const { ask } = await server(true);
		const start = { type: "start", screen: "s1", kind: "ios" } as const;
		await ask({ ...start, id: 1 }, { type: "ok", id: 1 });
		await ask({ ...start, id: 2 }, { type: "error", id: 2 });
	});

	it("answers a request it doesn't know with an error", async () => {
		const { ask } = await server(true);
		await ask({ type: "reboot", id: 7 } as unknown as HostRequest, {
			type: "error",
			id: 7,
			message: 'This device host doesn\'t know the request "reboot".',
		});
	});

	it("without test screens, refuses a start with the reason the kind can't run", async () => {
		const { ask } = await server(false);
		await ask(
			{ type: "start", id: 1, screen: "a1", kind: "android" },
			{ type: "error", id: 1, message: "Missing adb." },
		);
		const ios = await ask(
			{ type: "start", id: 2, screen: "i1", kind: "ios" },
			{ type: "error", id: 2 },
		);
		expect(ios).toMatchObject({
			message: expect.stringContaining("DEVICE_HOST_TEST_SCREENS=1"),
		});
	});
});

describe("hostHello", () => {
	it("says both kinds run as test screens without a Mac's check", () => {
		expect(hostHello()).toEqual({
			type: "hello",
			ios: { available: true },
			android: { available: true },
			test: true,
		});
	});

	it("without test screens, gives what the Mac misses, or else that only test screens run", async () => {
		const kinds = await checkKinds(mac(["adb"]));
		expect(hostHello(kinds)).toEqual({
			type: "hello",
			ios: {
				available: false,
				reason:
					"This device host runs only test screens so far. Start it with DEVICE_HOST_TEST_SCREENS=1.",
			},
			android: {
				available: false,
				reason: "Missing adb in the Android SDK at /sdk.",
			},
		});
	});
});
