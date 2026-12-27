import { once } from "node:events";
import type { Server } from "node:http";
import {
	type AddressInfo,
	connect,
	createServer as createTcpServer,
	connect as netConnect,
	type Socket,
} from "node:net";
import {
	channelFrame,
	type Hello,
	type HostMessage,
	type HostRequest,
	readChannelFrame,
} from "@screenfarm/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
	checkKinds,
	findImage,
	frameSender,
	hostHello,
	type Machine,
	recheckKinds,
	serve,
	shutdown,
	testScreen,
} from "../src/index.js";
import type { DeviceScreen, StartScreen } from "../src/screen.js";
import { zip as zipOf } from "./zip.js";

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
		"/bin/ffmpeg",
		"/wda/WebDriverAgentRunner.xctestrun",
	].filter((f) => !without.some((w) => f.includes(w)));
	return {
		appleSilicon: () => true,
		env: {
			ANDROID_HOME: SDK,
			PATH: "/usr/bin:/bin",
			IOS_WDA_XCTESTRUN: "/wda/WebDriverAgentRunner.xctestrun",
		},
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
			image: { target: "android-32", tag: "google_apis" },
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

	it("needs ffmpeg and a WebDriverAgent build for iOS", async () => {
		expect((await checkKinds(mac(["ffmpeg", "xctestrun"]))).ios).toEqual({
			available: false,
			reason:
				"Missing ffmpeg on PATH, a WebDriverAgent build at IOS_WDA_XCTESTRUN.",
		});
		const unset = mac([], { env: { ANDROID_HOME: SDK, PATH: "/bin" } });
		expect((await checkKinds(unset)).ios).toMatchObject({
			reason: "Missing a WebDriverAgent build at IOS_WDA_XCTESTRUN.",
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

describe("findImage", () => {
	it("takes the highest API level, google_apis before default", () => {
		const have = [
			"/sdk/system-images/android-9/google_apis/arm64-v8a",
			"/sdk/system-images/android-32/default/arm64-v8a",
			"/sdk/system-images/android-32/google_apis/arm64-v8a",
			"/sdk/system-images/android-26/google_apis/arm64-v8a",
		];
		expect(
			findImage(
				mac([], {
					list: () => ["android-9", "android-32", "android-26"],
					exists: (p) => have.includes(p),
				}),
				"/sdk",
			),
		).toEqual({ target: "android-32", tag: "google_apis" });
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

	async function connect(
		authorization?: string,
		kinds: Partial<Record<"ios" | "android", StartScreen>> = {
			ios: testScreen,
		},
	) {
		const server = await serve({
			key: KEY,
			port: 0,
			host: "127.0.0.1",
			hello,
			kinds,
		});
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

	it("says a kind is not available when it has nothing to start it with", async () => {
		expect(await connect(`Bearer ${KEY}`, {})).toEqual({
			message: {
				...hello,
				ios: {
					available: false,
					reason: "This device host doesn't run ios screens.",
				},
			},
		});
	});

	it("refuses a connection without the key or with another one", async () => {
		expect(await connect()).toEqual({ status: 401 });
		expect(await connect(`Bearer ${"x".repeat(32)}`)).toEqual({ status: 401 });
	});

	it("closes a refused connection even when the client keeps its side open", async () => {
		const server = await serve({
			key: KEY,
			port: 0,
			host: "127.0.0.1",
			hello,
			kinds: {},
		});
		servers.push(server);
		const { port } = server.address() as AddressInfo;
		const socket = netConnect({ port, host: "127.0.0.1", allowHalfOpen: true });
		socket.write(
			`GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
		);
		socket.on("error", () => {});
		await once(socket, "data");
		socket.resume();
		// Writing to a socket the server has closed gets a reset; to a half-open one it doesn't.
		const poke = setInterval(() => socket.write("x"), 100);
		await vi.waitFor(() => expect(socket.destroyed).toBe(true), {
			timeout: 2000,
		});
		clearInterval(poke);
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

	const tests = { ios: testScreen, android: testScreen };

	it("stops every screen on shutdown, and starts no more", async () => {
		const stop = vi.fn(async () => {});
		const { ask, host } = await server({
			android: async () => ({ stream() {}, input: async () => {}, stop }),
		});
		await ask(
			{ type: "start", id: 1, screen: "a1", kind: "android" },
			{ type: "ok", id: 1 },
		);
		await host.stopScreens();
		expect(stop).toHaveBeenCalledOnce();
		await ask(
			{ type: "start", id: 2, screen: "a2", kind: "android" },
			{
				type: "error",
				id: 2,
				message: "The device host is shutting down.",
			},
		);
	});

	/** A server connection to a host, after its hello. */
	async function server(
		kinds: Partial<Record<"ios" | "android", StartScreen>>,
		apps?: Parameters<typeof serve>[0]["apps"],
	) {
		const host = await serve({
			key: KEY,
			port: 0,
			host: "127.0.0.1",
			hello,
			kinds,
			apps,
		});
		servers.push(host);
		const { port } = host.address() as AddressInfo;
		const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
			headers: { authorization: `Bearer ${KEY}` },
		});
		const inbox: HostMessage[] = [];
		/** Channel bytes the host sent, by channel. */
		const bytes = new Map<number, string>();
		ws.on("message", (data, binary) => {
			if (!binary) return inbox.push(JSON.parse(String(data)));
			const read = readChannelFrame(data as Buffer);
			if (!read) return;
			const text = Buffer.from(read.bytes).toString();
			bytes.set(read.channel, (bytes.get(read.channel) ?? "") + text);
		});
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
		/** Sends `text` on `channel`. */
		const write = (channel: number, text: string) =>
			ws.send(channelFrame(channel, Buffer.from(text)));
		return { ws, inbox, ask, bytes, write, host };
	}

	it("answers an app upload that fails unexpectedly with 500, logs it, and keeps serving", async () => {
		const kinds = {
			ios: (async (...args) => ({
				...(await testScreen(...args)),
				app: {
					type: "application/zip",
					install: async () => {
						throw new Error("refused");
					},
				},
			})) satisfies StartScreen,
		};
		const { ask, host } = await server(kinds, {
			free: async () => 1024 ** 4,
			log: () => {
				throw new Error("the log is broken");
			},
		});
		await ask(
			{ type: "start", id: 1, screen: "s1", kind: "ios" },
			{ type: "ok", id: 1 },
		);
		const url = `http://127.0.0.1:${(host.address() as AddressInfo).port}`;
		const put = (path: string, body: Uint8Array) =>
			fetch(`${url}${path}`, {
				method: "PUT",
				headers: {
					authorization: `Bearer ${KEY}`,
					"content-type": "application/zip",
				},
				body,
			});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const zip = zipOf([
				{ name: "My.app/" },
				{ name: "My.app/Info.plist", data: "<plist/>" },
			]);
			expect((await put("/screens/s1/app", zip)).status).toBe(500);
			expect(error).toHaveBeenCalledWith(
				expect.stringContaining("the log is broken"),
			);
			expect((await put("/screens/%E0/app", zip)).status).toBe(404);
		} finally {
			error.mockRestore();
		}
	});

	it("leaves no time limit of Node's on requests, and answers one that isn't an upload at once and closes it", async () => {
		const { host } = await server(tests);
		expect(host.requestTimeout).toBe(0);
		const socket = connect((host.address() as AddressInfo).port, "127.0.0.1");
		let got = "";
		socket.on("data", (d) => {
			got += d;
		});
		socket.on("error", () => {});
		socket.write(
			"POST /other HTTP/1.1\r\nHost: h\r\nContent-Length: 1000\r\n\r\nab",
		);
		await once(socket, "close");
		expect(got).toMatch(/^HTTP\/1\.1 401 /);
	});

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
		const { ask, inbox } = await server(tests);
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
		const { ask } = await server(tests);
		await ask(
			{ type: "start", id: 1, screen: "a1", kind: "android" },
			{ type: "ok", id: 1 },
		);
	});

	it("sends frames only while the screen streams", async () => {
		const { ask, inbox } = await server(tests);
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
		const { ask } = await server(tests);
		const start = { type: "start", screen: "s1", kind: "ios" } as const;
		await ask({ ...start, id: 1 }, { type: "ok", id: 1 });
		await ask({ ...start, id: 2 }, { type: "error", id: 2 });
	});

	it("answers a request it doesn't know with an error", async () => {
		const { ask } = await server(tests);
		await ask({ type: "reboot", id: 7 } as unknown as HostRequest, {
			type: "error",
			id: 7,
			message: 'This device host doesn\'t know the request "reboot".',
		});
	});

	it("refuses a start of a kind it doesn't run, with the hello's reason if there is one", async () => {
		const { ask } = await server({});
		await ask(
			{ type: "start", id: 1, screen: "a1", kind: "android" },
			{ type: "error", id: 1, message: "Missing adb." },
		);
		await ask(
			{ type: "start", id: 2, screen: "i1", kind: "ios" },
			{
				type: "error",
				id: 2,
				message: "This device host doesn't run ios screens.",
			},
		);
	});

	it("says hello again when what it runs changes, and starts the kind it now runs", async () => {
		const { ask, inbox, host } = await server({});
		const ready: Hello = { ...hello, android: { available: true } };
		host.update(ready, { android: testScreen });
		await vi.waitFor(() =>
			expect(inbox).toEqual([
				{
					...ready,
					ios: {
						available: false,
						reason: "This device host doesn't run ios screens.",
					},
				},
			]),
		);
		inbox.shift();
		host.update(ready, { android: testScreen });
		await ask(
			{ type: "start", id: 1, screen: "a1", kind: "android" },
			{ type: "ok", id: 1 },
		);
		expect(inbox).toEqual([]);
	});

	it("tells the server when a screen stops by itself, and forgets it", async () => {
		let exit: (reason: string) => void = () => {};
		const ios: StartScreen = async (id, url, onFrame, onExit, signal) => {
			exit = onExit;
			return testScreen(id, url, onFrame, onExit, signal);
		};
		const { ask } = await server({ ios });
		await ask(
			{ type: "start", id: 1, screen: "s1", kind: "ios" },
			{ type: "ok", id: 1 },
		);
		exit("WebDriverAgent exited with code 1.");
		await ask(
			{ type: "input", id: 2, screen: "s1", event: tap },
			{ type: "error", id: 2, message: "No such screen." },
		);
	});

	it("gives up a start that a stop came for, without waiting for it", async () => {
		let signal: AbortSignal | undefined;
		const ios: StartScreen = (_id, _url, _frame, _exit, s) => {
			signal = s;
			return new Promise((_resolve, reject) =>
				s.addEventListener("abort", () => reject(new Error("aborted"))),
			);
		};
		const { ws, inbox, ask } = await server({ ios });
		ws.send(
			JSON.stringify({ type: "start", id: 1, screen: "s1", kind: "ios" }),
		);
		await vi.waitFor(() => expect(signal).toBeDefined());
		await ask({ type: "stop", id: 2, screen: "s1" }, { type: "ok", id: 2 });
		await ask(
			{ type: "input", id: 3, screen: "s1", event: tap },
			{ type: "error", id: 3, message: "No such screen." },
		);
		await vi.waitFor(() =>
			expect(inbox).toContainEqual({
				type: "error",
				id: 1,
				message: "The screen was stopped while it started.",
			}),
		);
		expect(signal?.aborted).toBe(true);
	});

	it("stops a screen whose start finished after a stop came for it", async () => {
		let ready: (s: DeviceScreen) => void = () => {};
		const stop = vi.fn(async () => {});
		const ios: StartScreen = () => new Promise((r) => (ready = r));
		const { ws, inbox } = await server({ ios });
		ws.send(
			JSON.stringify({ type: "start", id: 1, screen: "s1", kind: "ios" }),
		);
		ws.send(JSON.stringify({ type: "stop", id: 2, screen: "s1" }));
		await new Promise((r) => setTimeout(r, 50));
		ready({ stream() {}, async input() {}, stop });
		await vi.waitFor(() =>
			expect(inbox).toEqual(
				expect.arrayContaining([
					{ type: "ok", id: 2 },
					{
						type: "error",
						id: 1,
						message: "The screen was stopped while it started.",
					},
				]),
			),
		);
		expect(stop).toHaveBeenCalledOnce();
	});

	it("gives up starts when the connection closes", async () => {
		let signal: AbortSignal | undefined;
		const ios: StartScreen = (_id, _url, _frame, _exit, s) => {
			signal = s;
			return new Promise(() => {});
		};
		const { ws } = await server({ ios });
		ws.send(
			JSON.stringify({ type: "start", id: 1, screen: "s1", kind: "ios" }),
		);
		await vi.waitFor(() => expect(signal).toBeDefined());
		ws.close();
		await vi.waitFor(() => expect(signal?.aborted).toBe(true));
	});

	it("runs a screen's inputs in the order they came", async () => {
		const seen: string[] = [];
		const ios: StartScreen = async () => ({
			stream() {},
			async input(event) {
				if (event.kind !== "text") return;
				// The first input takes longest.
				await new Promise((r) => setTimeout(r, event.text === "a" ? 50 : 0));
				seen.push(event.text);
			},
			async stop() {},
		});
		const { ws, ask } = await server({ ios });
		await ask(
			{ type: "start", id: 1, screen: "s1", kind: "ios" },
			{ type: "ok", id: 1 },
		);
		for (const [id, text] of [
			[2, "a"],
			[3, "b"],
			[4, "c"],
		] as const) {
			ws.send(
				JSON.stringify({
					type: "input",
					id,
					screen: "s1",
					event: { kind: "text", text },
				}),
			);
		}
		await ask({ type: "stop", id: 5, screen: "s1" }, { type: "ok", id: 5 });
		await vi.waitFor(() => expect(seen).toEqual(["a", "b", "c"]));
	});

	const closers: (() => void)[] = [];
	afterEach(() => {
		for (const close of closers.splice(0)) close();
	});

	/** A TCP server on loopback that answers each chunk with "echo: ", and the sockets it took. */
	async function port() {
		const sockets: Socket[] = [];
		const tcp = createTcpServer((socket) => {
			sockets.push(socket);
			socket.on("data", (d) => socket.write(`echo: ${d}`));
		});
		tcp.listen(0, "127.0.0.1");
		await once(tcp, "listening");
		const close = () => {
			tcp.close();
			for (const socket of sockets) socket.destroy();
		};
		closers.push(close);
		return { number: (tcp.address() as AddressInfo).port, sockets, close };
	}

	/** iOS screens whose wda port is `wda`. */
	const withWda =
		(wda: number): StartScreen =>
		async (...args) => ({
			...(await testScreen(...args)),
			port: (name) => (name === "wda" ? wda : undefined),
		});

	/** A connection with screen s1 started, its wda port at `wda`. */
	async function started(wda: number) {
		const s = await server({ ios: withWda(wda) });
		await s.ask(
			{ type: "start", id: 1, screen: "s1", kind: "ios" },
			{ type: "ok", id: 1 },
		);
		return s;
	}

	const open = (id: number, channel: number, screen = "s1"): HostRequest => ({
		type: "open",
		id,
		screen,
		channel,
		port: "wda",
	});

	it("opens a channel to a screen's port and passes bytes both ways", async () => {
		const wda = await port();
		const { ask, bytes, write } = await started(wda.number);
		await ask(open(2, 7), { type: "ok", id: 2 });
		write(7, "hi");
		await vi.waitFor(() => expect(bytes.get(7)).toBe("echo: hi"));
	});

	it("refuses a screen it doesn't have, a port the screen doesn't have, and a channel in use", async () => {
		const wda = await port();
		const { ask } = await started(wda.number);
		const refused = (id: number, message: string) => ({
			type: "error",
			id,
			message,
		});
		await ask(open(2, 7, "nope"), refused(2, "No such screen."));
		await ask(
			{ type: "open", id: 3, screen: "s1", channel: 7, port: "adb" },
			refused(3, "That screen has no adb port."),
		);
		await ask(open(4, 7), { type: "ok", id: 4 });
		await ask(open(5, 7), refused(5, "That channel is already open."));
		await ask(
			open(6, 0),
			refused(6, "A channel is a whole number from 1 to 4294967295."),
		);
	});

	it("opens at most 16 channels to one screen", async () => {
		const wda = await port();
		const { ask } = await started(wda.number);
		for (let c = 1; c <= 16; c++) {
			await ask(open(100 + c, c), { type: "ok", id: 100 + c });
		}
		await ask(open(200, 17), {
			type: "error",
			id: 200,
			message: "That screen has 16 open channels already.",
		});
	});

	it("says why a port can't be reached", async () => {
		const wda = await port();
		wda.close();
		const { ask } = await started(wda.number);
		expect(await ask(open(2, 7), { id: 2 })).toMatchObject({
			type: "error",
			message: expect.stringMatching(/^Can't reach the screen's wda port: /),
		});
	});

	it("keeps a screen's channel open while its frames flow", async () => {
		const wda = await port();
		const { ws, ask, bytes, write, inbox } = await started(wda.number);
		await ask(open(2, 7), { type: "ok", id: 2 });
		ws.send(JSON.stringify({ type: "stream", screen: "s1", on: true }));
		for (let id = 3; id < 6; id++) {
			await ask(
				{ type: "input", id, screen: "s1", event: tap },
				{ type: "ok", id },
			);
		}
		expect(inbox.filter((m) => m.type === "frame").length).toBeGreaterThan(1);
		write(7, "hi");
		await vi.waitFor(() => expect(bytes.get(7)).toBe("echo: hi"));
		expect(inbox).not.toContainEqual({ type: "close", channel: 7 });
	});

	it("closes a channel both ways", async () => {
		const wda = await port();
		const { ws, ask, inbox } = await started(wda.number);
		await ask(open(2, 7), { type: "ok", id: 2 });
		await ask(open(3, 8), { type: "ok", id: 3 });
		// The server closes 7: the host closes its socket.
		ws.send(JSON.stringify({ type: "close", channel: 7 }));
		await vi.waitFor(() => expect(wda.sockets[0].readableEnded).toBe(true));
		// The port closes 8: the host tells the server.
		wda.sockets[1].destroy();
		await vi.waitFor(() =>
			expect(inbox).toContainEqual({ type: "close", channel: 8 }),
		);
		expect(inbox).not.toContainEqual({ type: "close", channel: 7 });
	});

	it("closes a screen's channels when it stops or exits, and every channel when the connection closes", async () => {
		const wda = await port();
		let exit: (reason: string) => void = () => {};
		const s = await server({
			ios: async (id, url, onFrame, onExit, signal) => {
				if (id === "s2") exit = onExit;
				return withWda(wda.number)(id, url, onFrame, onExit, signal);
			},
		});
		for (const [id, screen] of [
			[1, "s1"],
			[2, "s2"],
			[3, "s3"],
		] as const) {
			await s.ask(
				{ type: "start", id, screen, kind: "ios" },
				{ type: "ok", id },
			);
			await s.ask(open(10 + id, id, screen), { type: "ok", id: 10 + id });
		}
		await vi.waitFor(() => expect(wda.sockets).toHaveLength(3));
		await s.ask({ type: "stop", id: 20, screen: "s1" }, { type: "ok", id: 20 });
		await vi.waitFor(() =>
			expect(s.inbox).toContainEqual({ type: "close", channel: 1 }),
		);
		exit("gone");
		await vi.waitFor(() =>
			expect(s.inbox).toContainEqual({ type: "close", channel: 2 }),
		);
		await vi.waitFor(() => expect(wda.sockets[1].readableEnded).toBe(true));
		expect(wda.sockets[2].readableEnded).toBe(false);
		s.ws.close();
		await vi.waitFor(() => expect(wda.sockets[2].readableEnded).toBe(true));
	});
});

describe("frameSender", () => {
	const frame = (data: string) => ({
		data,
		metadata: {
			deviceWidth: 1,
			deviceHeight: 1,
			offsetTop: 0,
			pageScaleFactor: 1,
		},
	});

	it("keeps each screen's newest frame while over 1 MiB is unsent, and sends it once that drains", async () => {
		const ws = { bufferedAmount: 0 };
		const sent: HostMessage[] = [];
		const frames = frameSender(ws, (m) => sent.push(m));
		frames.send("a", frame("1"));
		ws.bufferedAmount = 2 * 1024 * 1024;
		frames.send("a", frame("2"));
		frames.send("a", frame("3"));
		frames.send("b", frame("4"));
		await new Promise((r) => setTimeout(r, 250));
		expect(sent).toHaveLength(1);
		ws.bufferedAmount = 0;
		await vi.waitFor(() => expect(sent).toHaveLength(3));
		expect(sent.map((m) => m.type === "frame" && m.frame.data)).toEqual([
			"1",
			"3",
			"4",
		]);
		frames.close();
	});

	it("drops a stopped screen's waiting frame", async () => {
		const ws = { bufferedAmount: 2 * 1024 * 1024 };
		const sent: HostMessage[] = [];
		const frames = frameSender(ws, (m) => sent.push(m));
		frames.send("a", frame("1"));
		frames.forget("a");
		ws.bufferedAmount = 0;
		await new Promise((r) => setTimeout(r, 250));
		expect(sent).toEqual([]);
		frames.close();
	});
});

describe("recheckKinds", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	const ready: Hello = {
		type: "hello",
		ios: { available: true },
		android: { available: true },
	};
	const noIos: Hello = {
		...ready,
		ios: { available: false, reason: "Missing Xcode (xcrun simctl)." },
	};

	it("checks every 30 seconds while a kind isn't available, passes on each change, and stops once both are", async () => {
		vi.useFakeTimers();
		const answers = [noIos, noIos, ready];
		const check = vi.fn(async () => answers.shift() ?? ready);
		const changed = vi.fn();
		recheckKinds(noIos, check, changed);
		await vi.advanceTimersByTimeAsync(29_999);
		expect(check).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(check).toHaveBeenCalledTimes(1);
		expect(changed).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(check).toHaveBeenCalledTimes(3);
		expect(changed).toHaveBeenCalledExactlyOnceWith(ready);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(check).toHaveBeenCalledTimes(3);
	});

	it("doesn't check when both kinds are available, nor after it is stopped", async () => {
		vi.useFakeTimers();
		const check = vi.fn(async () => noIos);
		recheckKinds(ready, check, () => {});
		const stop = recheckKinds(noIos, check, () => {});
		stop();
		await vi.advanceTimersByTimeAsync(120_000);
		expect(check).not.toHaveBeenCalled();
	});
});

describe("shutdown", () => {
	it("stops checking first, then a template being made, then every screen, once for any number of signals", async () => {
		const order: string[] = [];
		let screensStopped = () => {};
		const quit = new AbortController();
		quit.signal.addEventListener("abort", () => order.push("quit"));
		const stop = shutdown({
			stopRechecking: () => order.push("rechecking"),
			quit,
			checking: async () => {
				order.push("checking");
				throw new Error("The template couldn't be made.");
			},
			stopScreens: () => {
				order.push("screens");
				return new Promise((r) => {
					screensStopped = r;
				});
			},
		});
		let done = 0;
		const first = stop().then(() => done++);
		const second = stop().then(() => done++);
		await vi.waitFor(() => expect(order).toContain("screens"));
		expect(order).toEqual(["rechecking", "quit", "checking", "screens"]);
		expect(done).toBe(0);
		screensStopped();
		await Promise.all([first, second]);
		expect(done).toBe(2);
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

	it("without test screens, runs each kind as the Mac has it", async () => {
		expect(hostHello(await checkKinds(mac(["adb"])))).toEqual({
			type: "hello",
			ios: { available: true },
			android: {
				available: false,
				reason: "Missing adb in the Android SDK at /sdk.",
			},
		});
		expect(hostHello(await checkKinds(mac())).android).toEqual({
			available: true,
		});
	});
});
