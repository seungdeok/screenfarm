import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Hello } from "@screenfarm/core";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { checkKinds, type Machine, serve } from "../src/index.js";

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
