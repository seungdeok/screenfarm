import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import {
	type AddressInfo,
	connect,
	createServer as createTcpServer,
	type Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Hello, MAX_CHANNEL_BYTES } from "@screenfarm/core";
import {
	hostHello,
	type ScreenApp,
	type StartScreen,
	serve,
	testScreen,
} from "@screenfarm/device-host";
import { adbTunnel } from "@screenfarm/sdk/adb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { connectDeviceHost } from "../src/device-host.js";
import { FakeDriver, PUBLIC, setup } from "./harness.js";

const READY: Hello = {
	type: "hello",
	ios: { available: true },
	android: { available: true },
};
const IOS = { targets: [{ driver: "ios" }] };
const ANDROID = { targets: [{ driver: "android" }] };
const wsPublic = PUBLIC.replace("http", "ws");

/** A server with fake ios and android drivers. */
async function devices(
	opts: { ios?: number; android?: number; kinds?: () => Hello } = {},
) {
	const ios = new FakeDriver();
	const android = new FakeDriver();
	const env = await setup(4, undefined, {
		maxIosScreens: opts.ios ?? 1,
		maxAndroidScreens: opts.android ?? 1,
		drivers: { ios, android },
		deviceKinds: opts.kinds,
	});
	return { ...env, ios, android };
}

describe("the ios and android pools", () => {
	it("are off by default, so their runs are unsatisfiable", async () => {
		const { submit } = await devices({ ios: 0, android: 0 });
		expect((await submit(IOS)).status).toBe(422);
		expect((await submit(ANDROID)).status).toBe(422);
	});

	it("hold MAX_IOS_SCREENS and MAX_ANDROID_SCREENS screens, apart from the web pool", async () => {
		const { submit, ios, android } = await devices({ ios: 1, android: 2 });
		const twoIos = { targets: [{ driver: "ios" }, { driver: "ios" }] };
		expect((await submit(twoIos)).status).toBe(422);
		const mixed = {
			targets: [
				{ driver: "ios" },
				{ driver: "android" },
				{ driver: "android" },
				{ driver: "web" },
			],
		};
		const { status, body } = await submit(mixed);
		expect(status).toBe(202);
		await vi.waitFor(() => expect(ios.started).toHaveLength(1));
		await vi.waitFor(() => expect(android.started).toHaveLength(2));
		expect(ios.screens.get(body.screens[0].id)?.demand).toEqual({
			ios_slot: 1,
		});
		expect(android.screens.get(body.screens[1].id)?.demand).toEqual({
			android_slot: 1,
		});
	});

	it("refuse a run of a kind the device host's newest hello says it can't run, and say why", async () => {
		let kinds: Hello = {
			...READY,
			ios: { available: false, reason: "Missing idb_companion on PATH." },
		};
		const { submit } = await devices({ kinds: () => kinds });
		const refused = await submit(IOS);
		expect(refused.status).toBe(422);
		expect(refused.body.error).toEqual({
			code: "unsatisfiable",
			message:
				"The device host can't run iOS screens right now: Missing idb_companion on PATH.",
		});
		expect((await submit(ANDROID)).status).toBe(202);
		kinds = READY;
		expect((await submit(IOS)).status).toBe(202);
		kinds = { ...READY, android: { available: false, reason: "Missing adb." } };
		expect((await submit(ANDROID)).status).toBe(422);
	});
});

describe("POST /runs with an ios or android target", () => {
	it("passes start_url to an ios screen", async () => {
		const { submit, ios } = await devices();
		const { body } = await submit({
			targets: [{ driver: "ios", start_url: "https://example.com" }],
		});
		await vi.waitFor(() =>
			expect(ios.screens.get(body.screens[0].id)?.startUrl).toBe(
				"https://example.com/",
			),
		);
	});

	it.each([
		["android", { start_url: "https://example.com" }],
		["android", { device: "Pixel 7" }],
	])("refuses a %s target with %o", async (driver, extra) => {
		const { submit } = await devices();
		const { status, body } = await submit({
			targets: [{ driver, ...extra }],
		});
		expect(status).toBe(400);
		expect(body.error.code).toBe("bad_request");
	});

	it("gives an ios screen a /wda connect_url and an android screen /adb, and keeps the other routes off them", async () => {
		const { submit, becomes, upgradeStatus } = await devices();
		const { body } = await submit({
			targets: [{ driver: "ios" }, { driver: "android" }],
		});
		const { token } = body;
		const [ios, android] = body.screens;
		expect(ios.connect_url).toBe(`${PUBLIC}/wda/${ios.id}/${token}`);
		expect(android.connect_url).toBe(
			`${wsPublic}/adb/${android.id}?token=${token}`,
		);
		await becomes(body.id, token, "running");
		expect(
			await upgradeStatus(`${wsPublic}/adb/${ios.id}?token=${token}`),
		).toBe(404);
		for (const s of [ios, android]) {
			for (const route of ["cdp", "pw"]) {
				expect(
					await upgradeStatus(`${wsPublic}/${route}/${s.id}?token=${token}`),
				).toBe(404);
			}
		}
	});
});

describe("a device screen on the device host", () => {
	const KEY = "d".repeat(32);
	const hosts: Server[] = [];
	const closers: (() => void)[] = [];
	/** Where the device host keeps uploads. */
	let appsTmp = "";
	beforeEach(async () => {
		appsTmp = await mkdtemp(join(tmpdir(), "sf-apps-"));
	});
	afterEach(async () => {
		for (const close of closers.splice(0)) close();
		for (const h of hosts.splice(0)) h.close();
		// Every upload, finished or stopped, leaves nothing behind.
		await vi.waitFor(async () => expect(await readdir(appsTmp)).toEqual([]));
		await rm(appsTmp, { recursive: true });
	});

	/**
	 * A device host with test screens, or `ios` and `android` screens, and a
	 * server connected to it. With `gate`, each channel waits for it once open.
	 */
	async function scene(
		testScreens = true,
		ios: StartScreen = testScreen,
		android: StartScreen = testScreen,
		gate?: Promise<unknown>,
		serverOptions: Parameters<typeof setup>[2] = {},
	) {
		const host = await serve({
			key: KEY,
			port: 0,
			host: "127.0.0.1",
			hello: testScreens ? hostHello() : hostHello(READY),
			kinds: testScreens ? { ios, android } : {},
			apps: { free: async () => 1024 ** 4, tmp: appsTmp },
		});
		hosts.push(host);
		const sockets: Socket[] = [];
		host.on("upgrade", (_req, socket: Socket) => sockets.push(socket));
		const log = { log: vi.fn(), error: vi.fn() };
		const deviceHost = connectDeviceHost({
			url: `ws://127.0.0.1:${(host.address() as AddressInfo).port}`,
			key: KEY,
			log,
		});
		closers.push(deviceHost.close);
		await deviceHost.firstHello;
		const env = await setup(4, undefined, {
			maxIosScreens: 1,
			maxAndroidScreens: 1,
			drivers: {
				ios: deviceHost.driver("ios"),
				android: deviceHost.driver("android"),
			},
			deviceKinds: deviceHost.hello,
			tunnel: gate
				? async (screenId, port) => {
						const channel = await deviceHost.tunnel(screenId, port);
						await gate;
						return channel;
					}
				: deviceHost.tunnel,
			install: deviceHost.install,
			...serverOptions,
		});
		/** Drops the host's side of every connection, as when the Mac sleeps. */
		const drop = () => {
			for (const s of sockets) s.destroy();
		};
		return { ...env, deviceHost, host, drop, log };
	}

	/** A viewer of the screen that the control link opens. */
	async function viewer(wsUrl: string, controlUrl: string) {
		const ws = new WebSocket(`${wsUrl}/ws`);
		// biome-ignore lint/suspicious/noExplicitAny: test reads arbitrary JSON.
		const frames: any[] = [];
		ws.on("message", (data) => {
			const m = JSON.parse(String(data));
			if (m.type === "frame") frames.push(m);
		});
		await once(ws, "open");
		ws.send(
			JSON.stringify({ type: "auth", token: controlUrl.split("#token=")[1] }),
		);
		return { ws, frames };
	}

	it.each(["ios", "android"])(
		"starts, shows frames, takes a person's input and stops (%s)",
		async (driver) => {
			const { submit, becomes, api, app, deviceHost } = await scene();
			const { body } = await submit({ targets: [{ driver }] });
			await becomes(body.id, body.token, "running");
			const [screen] = body.screens;
			const { ws, frames } = await viewer(app.wsUrl, screen.control_url);
			await vi.waitFor(() => expect(frames).toHaveLength(1));
			expect(frames[0]).toMatchObject({
				screenId: screen.id,
				metadata: { deviceWidth: 180, deviceHeight: 390 },
			});
			ws.send(
				JSON.stringify({
					type: "input",
					screenId: screen.id,
					event: { kind: "text", text: "hi" },
				}),
			);
			// The test screen answers each input with a frame.
			await vi.waitFor(() => expect(frames).toHaveLength(2));
			ws.close();
			await api("DELETE", `/runs/${body.id}`, { token: body.token });
			await vi.waitFor(() =>
				expect(
					deviceHost
						.driver(driver as "ios")
						.input(screen.id, { kind: "text", text: "x" }),
				).rejects.toThrow("No such screen."),
			);
		},
	);

	/** How a request ended: its status, or "closed" if the connection closed first. */
	const ended = (res: Promise<Response>) =>
		res.then(
			(r) => r.status,
			() => "closed",
		);

	/** The paths the fake WebDriverAgent was asked for. */
	const wdaSeen: string[] = [];
	/**
	 * A fake WebDriverAgent that answers with what it was asked. It never
	 * answers /hang, cuts /cut off midway, and answers /bad with status 099.
	 */
	async function fakeWda() {
		wdaSeen.length = 0;
		const wda = createServer((req, res) => {
			wdaSeen.push(req.url ?? "");
			if (req.url === "/hang") return;
			if (req.url === "/cut") {
				res.writeHead(200, { "content-length": "100" });
				res.write("abc", () => req.socket.destroy());
				return;
			}
			if (req.url === "/bad") {
				req.socket.end("HTTP/1.1 099 Odd\r\ncontent-length: 0\r\n\r\n");
				return;
			}
			let body = "";
			req.on("data", (d) => {
				body += d;
			});
			req.on("end", () => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						method: req.method,
						url: req.url,
						host: req.headers.host,
						body,
					}),
				);
			});
		});
		wda.listen(0, "127.0.0.1");
		await once(wda, "listening");
		hosts.push(wda);
		closers.push(() => wda.closeAllConnections());
		const port = (wda.address() as AddressInfo).port;
		/** iOS test screens whose WebDriverAgent is the fake. */
		const ios: StartScreen = async (...args) => ({
			...(await testScreen(...args)),
			port: (name) => (name === "wda" ? port : undefined),
		});
		return ios;
	}

	it("passes /wda through to the screen's WebDriverAgent", async () => {
		const { submit, becomes, app } = await scene(true, await fakeWda());
		const { body } = await submit(IOS);
		await becomes(body.id, body.token, "running");
		const base = `${app.url}/wda/${body.screens[0].id}/${body.token}`;
		const get = await fetch(`${base}/status?x=1`);
		expect(get.status).toBe(200);
		expect(await get.json()).toEqual({
			method: "GET",
			url: "/status?x=1",
			host: "127.0.0.1",
			body: "",
		});
		const post = await fetch(`${base}/session`, {
			method: "POST",
			body: JSON.stringify({ capabilities: {} }),
		});
		expect(await post.json()).toMatchObject({
			method: "POST",
			url: "/session",
			body: JSON.stringify({ capabilities: {} }),
		});
	});

	it("refuses /wda without the run's admin token, on another run's screen, or on a screen that isn't iOS", async () => {
		const { submit, becomes, app, api } = await scene(true, await fakeWda());
		const one = (await submit(IOS)).body;
		const two = (await submit(ANDROID)).body;
		await becomes(one.id, one.token, "running");
		await becomes(two.id, two.token, "running");
		const status = async (screen: string, token: string) =>
			(await fetch(`${app.url}/wda/${screen}/${token}/status`)).status;
		const [screen] = one.screens;
		expect(await status(screen.id, "nope")).toBe(401);
		expect(await status(screen.id, two.token)).toBe(403);
		const link = await api("POST", `/runs/${one.id}/links`, {
			token: one.token,
			body: { screen_id: screen.id },
		});
		const control = String(link.body.url).split("#token=")[1];
		expect(await status(screen.id, control)).toBe(403);
		expect(await status(two.screens[0].id, two.token)).toBe(404);
	});

	it("answers bad_gateway for an answer that isn't HTTP, and ends an answer cut off midway", async () => {
		const { submit, becomes, app } = await scene(true, await fakeWda());
		const { body } = await submit(IOS);
		await becomes(body.id, body.token, "running");
		const base = `${app.url}/wda/${body.screens[0].id}/${body.token}`;
		const bad = await fetch(`${base}/bad`);
		expect(bad.status).toBe(502);
		expect(await bad.json()).toMatchObject({
			error: { code: "bad_gateway" },
		});
		const cut = await fetch(`${base}/cut`);
		expect(cut.status).toBe(200);
		await expect(cut.text()).rejects.toThrow();
		// The server is still there.
		expect((await fetch(`${base}/status`)).status).toBe(200);
	});

	it("fails /wda requests, and keeps running, when the device host goes away", async () => {
		const { submit, becomes, app, drop } = await scene(true, await fakeWda());
		const { body } = await submit(IOS);
		await becomes(body.id, body.token, "running");
		const base = `${app.url}/wda/${body.screens[0].id}/${body.token}`;
		const hanging = fetch(`${base}/hang`);
		const opening = fetch(`${base}/status`);
		await vi.waitFor(() => expect(wdaSeen).toContain("/hang"));
		drop();
		expect([502, "closed"]).toContain(await ended(hanging));
		await opening.catch(() => {});
		expect((await fetch(`${app.url}/healthz`)).status).toBe(200);
	});

	it("closes a /wda request when the run ends, and refuses /wda after it", async () => {
		const { submit, becomes, app, api } = await scene(true, await fakeWda());
		const { body } = await submit(IOS);
		await becomes(body.id, body.token, "running");
		const base = `${app.url}/wda/${body.screens[0].id}/${body.token}`;
		const hanging = ended(fetch(`${base}/hang`));
		await vi.waitFor(() => expect(wdaSeen).toContain("/hang"));
		await api("DELETE", `/runs/${body.id}`, { token: body.token });
		expect([502, "closed"]).toContain(await hanging);
		expect((await fetch(`${base}/status`)).status).toBe(409);
	});

	it("answers bad_gateway when the screen has no WebDriverAgent", async () => {
		const { submit, becomes, api } = await scene();
		const { body } = await submit(IOS);
		await becomes(body.id, body.token, "running");
		const res = await api(
			"GET",
			`/wda/${body.screens[0].id}/${body.token}/status`,
		);
		expect(res.status).toBe(502);
		expect(res.body.error.code).toBe("bad_gateway");
	});

	/** The connections the fake adb server has open. */
	const adbSockets = new Set<Socket>();
	/** How many connections the fake adb server has had. */
	let adbOpened = 0;
	/** A fake adb server that echoes what it gets, and Android test screens whose adb it is. */
	async function fakeAdb() {
		adbSockets.clear();
		adbOpened = 0;
		const adb = createTcpServer((socket) => {
			adbSockets.add(socket);
			adbOpened++;
			socket.once("close", () => adbSockets.delete(socket));
			socket.pipe(socket);
		});
		adb.listen(0, "127.0.0.1");
		await once(adb, "listening");
		closers.push(() => {
			for (const s of adbSockets) s.destroy();
			adb.close();
		});
		const port = (adb.address() as AddressInfo).port;
		const android: StartScreen = async (...args) => ({
			...(await testScreen(...args)),
			port: (name) => (name === "adb" ? port : undefined),
		});
		return android;
	}

	/** A running Android run on the fake adb. */
	async function adbOnly() {
		const env = await scene(true, testScreen, await fakeAdb());
		const { body } = await env.submit(ANDROID);
		await env.becomes(body.id, body.token, "running");
		return { ...env, body };
	}

	/** A running Android run on the fake adb, and `adb` connected to it through `adbTunnel`. */
	async function adbScene() {
		const env = await adbOnly();
		const { body } = env;
		const tunnel = await adbTunnel(
			body.screens[0].connect_url.replace(wsPublic, env.app.wsUrl),
		);
		closers.push(() => void tunnel.close());
		const [host, port] = tunnel.address.split(":");
		const adb = connect(Number(port), host);
		closers.push(() => adb.destroy());
		const received: Buffer[] = [];
		adb.on("data", (d: Buffer) => received.push(d));
		const closed = once(adb, "close");
		await once(adb, "connect");
		return {
			...env,
			body,
			adb,
			closed,
			received: () => Buffer.concat(received),
		};
	}

	it("pipes adb through adbTunnel to the screen's adb, both ways", async () => {
		const { adb, received } = await adbScene();
		const bytes = randomBytes(3 << 20);
		adb.write(bytes);
		await vi.waitFor(() => expect(received().length).toBe(bytes.length));
		expect(received().equals(bytes)).toBe(true);
	});

	it("holds bytes back while adb isn't reading", async () => {
		const { adb } = await adbScene();
		adb.pause();
		const written = 64 << 20;
		for (let i = 0; i < written >> 20; i++) adb.write(Buffer.alloc(1 << 20));
		await vi.waitFor(() => expect(adbSockets.size).toBe(1));
		const [echo] = adbSockets;
		let last = -1;
		await vi.waitFor(
			() => {
				const settled = echo.bytesRead === last;
				last = echo.bytesRead;
				expect(settled).toBe(true);
			},
			{ timeout: 10_000, interval: 100 },
		);
		// The echo stops at adb, so the screen's adb reads only part of what
		// adb wrote, and nothing in between held so much that it closed.
		expect(echo.bytesRead).toBeLessThan(written);
		expect(echo.destroyed).toBe(false);
		expect(adb.destroyed).toBe(false);
	});

	it("closes the screen's adb connection when adb disconnects", async () => {
		const { adb } = await adbScene();
		await vi.waitFor(() => expect(adbSockets.size).toBe(1));
		adb.end();
		await vi.waitFor(() => expect(adbSockets.size).toBe(0));
	});

	it("closes adb when the screen's adb closes", async () => {
		const { closed } = await adbScene();
		await vi.waitFor(() => expect(adbSockets.size).toBe(1));
		for (const s of adbSockets) s.destroy();
		await closed;
	});

	it("closes adb when the run ends, and refuses /adb after it", async () => {
		const { body, api, closed, upgradeStatus } = await adbScene();
		await vi.waitFor(() => expect(adbSockets.size).toBe(1));
		await api("DELETE", `/runs/${body.id}`, { token: body.token });
		await closed;
		await vi.waitFor(() => expect(adbSockets.size).toBe(0));
		expect(await upgradeStatus(body.screens[0].connect_url)).toBe(409);
	});

	it("closes adb when the device host goes away", async () => {
		const { drop, closed } = await adbScene();
		await vi.waitFor(() => expect(adbSockets.size).toBe(1));
		drop();
		await closed;
	});

	it("refuses /adb without the run's admin token, on another run's screen, or on a screen that isn't Android", async () => {
		const { submit, becomes, api, upgradeStatus } = await scene(
			true,
			testScreen,
			await fakeAdb(),
		);
		const one = (await submit(ANDROID)).body;
		const two = (await submit(IOS)).body;
		await becomes(one.id, one.token, "running");
		await becomes(two.id, two.token, "running");
		const status = (screen: string, token: string) =>
			upgradeStatus(`${wsPublic}/adb/${screen}?token=${token}`);
		const [screen] = one.screens;
		expect(await status(screen.id, "nope")).toBe(401);
		expect(await status(screen.id, two.token)).toBe(403);
		const link = await api("POST", `/runs/${one.id}/links`, {
			token: one.token,
			body: { screen_id: screen.id },
		});
		const control = String(link.body.url).split("#token=")[1];
		expect(await status(screen.id, control)).toBe(403);
		expect(await status(two.screens[0].id, two.token)).toBe(404);
		expect(adbSockets.size).toBe(0);
	});

	/** A running Android run on the fake adb, whose channels wait for `gate` once open. */
	async function gatedAdb() {
		let open: (value: unknown) => void = () => {};
		const gate = new Promise((resolve) => {
			open = resolve;
		});
		const env = await scene(true, testScreen, await fakeAdb(), gate);
		const { body } = await env.submit(ANDROID);
		await env.becomes(body.id, body.token, "running");
		return { ...env, body, open };
	}

	/** Sends `/adb`'s upgrade request by hand, with WebSocket version `version`. */
	async function rawUpgrade(wsUrl: string, connectUrl: string, version = 13) {
		const { pathname, search } = new URL(connectUrl);
		const socket = connect(Number(new URL(wsUrl).port), "127.0.0.1");
		closers.push(() => socket.destroy());
		await once(socket, "connect");
		let answer = "";
		socket.on("data", (d) => {
			answer += d;
		});
		socket.write(
			`GET ${pathname}${search} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: ${version}\r\n\r\n`,
		);
		return { socket, answer: () => answer };
	}

	it("closes the channel when the WebSocket handshake fails after it opened", async () => {
		const env = await adbOnly();
		const { answer } = await rawUpgrade(
			env.app.wsUrl,
			env.body.screens[0].connect_url,
			12,
		);
		await vi.waitFor(() => expect(answer()).toMatch(/^HTTP\/1.1 400/));
		expect(adbOpened).toBe(1);
		await vi.waitFor(() => expect(adbSockets.size).toBe(0));
	});

	it("closes the channel when the agent half-closes while it opens", async () => {
		const { app, body, open } = await gatedAdb();
		const { socket } = await rawUpgrade(app.wsUrl, body.screens[0].connect_url);
		await vi.waitFor(() => expect(adbOpened).toBe(1));
		socket.end();
		await new Promise((r) => setTimeout(r, 50));
		open(undefined);
		await vi.waitFor(() => expect(adbSockets.size).toBe(0));
	});

	it("refuses /adb, and closes the channel, when the run ends while it opens", async () => {
		const { body, api, open, upgradeStatus } = await gatedAdb();
		const status = upgradeStatus(body.screens[0].connect_url);
		await vi.waitFor(() => expect(adbOpened).toBe(1));
		await api("DELETE", `/runs/${body.id}`, { token: body.token });
		open(undefined);
		expect(await status).toBe(409);
		await vi.waitFor(() => expect(adbSockets.size).toBe(0));
	});

	it("takes a message of four channel frames, and closes /adb on a larger one", async () => {
		const { body, open } = await adbOnly();
		const ws = open(body.screens[0].connect_url);
		await once(ws, "open");
		let echoed = 0;
		ws.on("message", (d: Buffer) => {
			echoed += d.length;
		});
		ws.send(Buffer.alloc(MAX_CHANNEL_BYTES * 4));
		await vi.waitFor(() => expect(echoed).toBe(MAX_CHANNEL_BYTES * 4));
		const closed = once(ws, "close");
		ws.send(Buffer.alloc(MAX_CHANNEL_BYTES * 4 + 1));
		await closed;
		await vi.waitFor(() => expect(adbSockets.size).toBe(0));
	});

	it("answers bad_gateway when the screen has no adb", async () => {
		const { submit, becomes, upgradeStatus } = await scene();
		const { body } = await submit(ANDROID);
		await becomes(body.id, body.token, "running");
		expect(await upgradeStatus(body.screens[0].connect_url)).toBe(502);
	});

	it("is refused by a device host without test screens, so its runs get 422", async () => {
		const { submit } = await scene(false);
		expect((await submit(IOS)).status).toBe(422);
		expect((await submit(ANDROID)).status).toBe(422);
	});

	it("takes runs of a kind once the device host says it can run it", async () => {
		const { submit, becomes, host, deviceHost } = await scene(false);
		expect((await submit(IOS)).status).toBe(422);
		host.update(hostHello(READY), { ios: testScreen });
		await vi.waitFor(() =>
			expect(deviceHost.hello()?.ios.available).toBe(true),
		);
		const { status, body } = await submit(IOS);
		expect(status).toBe(202);
		await becomes(body.id, body.token, "running");
		expect((await submit(ANDROID)).status).toBe(422);
	});

	it("fails the run when the device host goes away, and logs why", async () => {
		const { submit, becomes, drop, log } = await scene();
		const { body } = await submit(IOS);
		await becomes(body.id, body.token, "running");
		drop();
		await becomes(body.id, body.token, "failed");
		expect(log.error).toHaveBeenCalledWith(
			expect.stringMatching(
				new RegExp(`^iOS screen ${body.screens[0].id} ended: the connection`),
			),
		);
	});

	const APK = "application/vnd.android.package-archive";

	/** Android test screens that install with `install`, and the paths they were given. */
	function apkScreens(install?: ScreenApp["install"]) {
		const installed: string[] = [];
		const android: StartScreen = async (...args) => ({
			...(await testScreen(...args)),
			app: {
				type: APK,
				install:
					install ??
					(async (path) => {
						// adb installs only a file whose name ends in .apk.
						expect(path).toMatch(/\.apk$/);
						installed.push(await readFile(path, "utf8"));
					}),
			},
		});
		return { android, installed };
	}

	/** Uploads `body` as the app of `screen` in `run`. */
	const upload = (
		url: string,
		run: string,
		screen: string,
		token: string,
		body: string | ReadableStream = "an apk",
		type = APK,
	) =>
		fetch(`${url}/runs/${run}/screens/${screen}/app`, {
			method: "PUT",
			headers: { authorization: `Bearer ${token}`, "content-type": type },
			body,
			// A stream goes in chunks.
			...(typeof body !== "string" && { duplex: "half" }),
		} as RequestInit);

	const codeOf = async (res: Response) =>
		((await res.json()) as { error: { code: string; message: string } }).error;

	it("installs an app on an android screen through the device host", async () => {
		const { android, installed } = apkScreens();
		const { submit, becomes, app } = await scene(true, testScreen, android);
		const { body } = await submit(ANDROID);
		await becomes(body.id, body.token, "running");
		const res = await upload(app.url, body.id, body.screens[0].id, body.token);
		expect(res.status).toBe(204);
		expect(installed).toEqual(["an apk"]);
	});

	it("checks the token, the screen's run, its driver and the run's state", async () => {
		const { android } = apkScreens();
		const { submit, becomes, app, api, advance } = await scene(
			true,
			testScreen,
			android,
		);
		const one = (await submit(ANDROID)).body;
		const web = (await submit()).body;
		await becomes(one.id, one.token, "running");
		await becomes(web.id, web.token, "running");
		const [screen] = one.screens;
		const status = async (run: string, s: string, token: string) =>
			(await upload(app.url, run, s, token)).status;
		expect(await status(one.id, screen.id, "nope")).toBe(401);
		expect(await status(one.id, web.screens[0].id, one.token)).toBe(403);
		expect(await status(web.id, web.screens[0].id, web.token)).toBe(404);
		const link = await api("POST", `/runs/${one.id}/links`, {
			token: one.token,
			body: { screen_id: screen.id },
		});
		const control = String(link.body.url).split("#token=")[1];
		expect(await status(one.id, screen.id, control)).toBe(403);
		await api("DELETE", `/runs/${one.id}`, { token: one.token });
		expect(await status(one.id, screen.id, one.token)).toBe(409);
		advance(61 * 60_000);
		app.runtime.tick();
		const removed = await upload(app.url, one.id, screen.id, one.token);
		expect((await codeOf(removed)).code).toBe("run_not_found");
	});

	it("refuses an upload to a screen that isn't live yet, in a run that hasn't ended", async () => {
		let boot: (() => void) | undefined;
		const booted = new Promise<void>((resolve) => {
			boot = resolve;
		});
		const { android: live, installed } = apkScreens();
		const android: StartScreen = async (...args) => {
			await booted;
			return live(...args);
		};
		const { submit, app } = await scene(true, testScreen, android);
		const { body } = await submit(ANDROID);
		const res = await upload(app.url, body.id, body.screens[0].id, body.token);
		expect(res.status).toBe(409);
		expect((await codeOf(res)).code).toBe("invalid_state");
		expect(app.runtime.farm.getRun(body.id)?.state).toBe("booting");
		expect(installed).toEqual([]);
		boot?.();
	});

	it("gives a request other than an upload Node's 5 minutes to arrive, and an upload its own 10", async () => {
		const { android } = apkScreens(
			(_path, s) =>
				new Promise((_, reject) =>
					s.addEventListener("abort", () => reject(s.reason)),
				),
		);
		const { submit, becomes, app } = await scene(
			true,
			testScreen,
			android,
			undefined,
			{ requestMs: 200 },
		);
		const { body } = await submit(ANDROID);
		await becomes(body.id, body.token, "running");
		const { hostname, port } = new URL(app.url);
		const sockets: Socket[] = [];
		/** Starts a request whose body never finishes, and resolves when the server closes it. */
		const drip = (head: string) => {
			const socket = connect(Number(port), hostname);
			sockets.push(socket);
			socket.on("error", () => {});
			socket.write(`${head}Content-Length: 1000\r\n\r\n{`);
			return new Promise<number>((resolve) => {
				const t0 = Date.now();
				socket.on("close", () => resolve(Date.now() - t0));
			});
		};
		const other = await drip(
			`POST /runs/${body.id}/needs-human HTTP/1.1\r\nHost: h\r\nAuthorization: Bearer ${body.token}\r\nContent-Type: application/json\r\n`,
		);
		expect(other).toBeLessThan(2000);
		// Answered at once, but their bodies keep coming a byte at a time.
		const answered = await Promise.all(
			[
				"POST /runs/x/needs-human",
				"PUT /runs/../screens/b/app",
				"PUT /runs/a/screens/../app",
				"PUT /runs/a\\b/screens/c/app",
				"PUT /runs/x/screens/y/app",
			].map(async (line) => {
				const socket = connect(Number(port), hostname);
				sockets.push(socket);
				socket.on("error", () => {});
				socket.write(
					`${line} HTTP/1.1\r\nHost: h\r\nContent-Length: 100000000\r\n\r\n`,
				);
				const dripping = setInterval(() => {
					if (socket.writable) socket.write("x");
				}, 50);
				const t0 = Date.now();
				await new Promise((resolve) => socket.on("close", resolve));
				clearInterval(dripping);
				return [line, Date.now() - t0 < 2000];
			}),
		);
		expect(answered.filter(([, closed]) => !closed)).toEqual([]);
		let closed = false;
		void drip(
			`PUT /runs/${body.id}/screens/${body.screens[0].id}/app HTTP/1.1\r\nHost: h\r\nAuthorization: Bearer ${body.token}\r\nContent-Type: ${APK}\r\n`,
		).then(() => {
			closed = true;
		});
		await new Promise((r) => setTimeout(r, 1000));
		expect(closed).toBe(false);
		for (const socket of sockets) socket.destroy();
	});

	it("refuses another content type, an upload without a length, and one over the limit", async () => {
		const { android, installed } = apkScreens();
		const { submit, becomes, app } = await scene(
			true,
			testScreen,
			android,
			undefined,
			{
				appLimits: { maxBytes: 4 },
			},
		);
		const { body } = await submit(ANDROID);
		await becomes(body.id, body.token, "running");
		const [screen] = body.screens;
		const send = (b?: string | ReadableStream, type?: string) =>
			upload(app.url, body.id, screen.id, body.token, b, type);
		const wrong = await send("apk", "application/zip");
		expect(wrong.status).toBe(400);
		expect((await codeOf(wrong)).message).toBe(
			`This screen takes its app as ${APK}.`,
		);
		const chunked = await send(
			new ReadableStream({
				start(c) {
					c.enqueue(new TextEncoder().encode("apk"));
					c.close();
				},
			}),
		);
		expect(chunked.status).toBe(400);
		const big = await send("12345");
		expect(big.status).toBe(413);
		expect((await codeOf(big)).code).toBe("payload_too_large");
		expect(installed).toEqual([]);
	});

	it("answers install_failed when the device refuses the app, without the tool's output", async () => {
		const { android } = apkScreens(async () => {
			throw new Error("adb: /secret/path INSTALL_FAILED_OLDER_SDK");
		});
		const { submit, becomes, app } = await scene(true, testScreen, android);
		const { body } = await submit(ANDROID);
		await becomes(body.id, body.token, "running");
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const res = await upload(app.url, body.id, body.screens[0].id, body.token);
		error.mockRestore();
		expect(res.status).toBe(422);
		expect(await codeOf(res)).toEqual({
			code: "install_failed",
			message: "The device refused the app.",
		});
	});

	it("takes one upload per screen, and stops the install when the run ends", async () => {
		let signal: AbortSignal | undefined;
		const { android } = apkScreens(
			(_path, s) =>
				new Promise((_, reject) => {
					signal = s;
					s.addEventListener("abort", () => reject(s.reason));
				}),
		);
		const { submit, becomes, app, api } = await scene(
			true,
			testScreen,
			android,
		);
		const { body } = await submit(ANDROID);
		await becomes(body.id, body.token, "running");
		const [screen] = body.screens;
		const first = upload(app.url, body.id, screen.id, body.token);
		await vi.waitFor(() => expect(signal).toBeDefined());
		const second = await upload(app.url, body.id, screen.id, body.token);
		expect(second.status).toBe(409);
		expect((await codeOf(second)).message).toBe(
			"The screen is installing another app.",
		);
		await api("DELETE", `/runs/${body.id}`, { token: body.token });
		const res = await first;
		expect(res.status).toBe(409);
		await vi.waitFor(() => expect(signal?.aborted).toBe(true));
	});

	it("answers install_timeout past the time limit", async () => {
		const { android } = apkScreens(
			(_path, s) =>
				new Promise((_, reject) =>
					s.addEventListener("abort", () => reject(s.reason)),
				),
		);
		const { submit, becomes, app } = await scene(
			true,
			testScreen,
			android,
			undefined,
			{
				appLimits: { totalMs: 200 },
			},
		);
		const { body } = await submit(ANDROID);
		await becomes(body.id, body.token, "running");
		const res = await upload(app.url, body.id, body.screens[0].id, body.token);
		expect(res.status).toBe(408);
		expect((await codeOf(res)).code).toBe("install_timeout");
	});

	it("answers bad_gateway when the device host can't be reached", async () => {
		const { android } = apkScreens();
		const { submit, becomes, app } = await scene(
			true,
			testScreen,
			android,
			undefined,
			{
				install: async () => {
					throw new Error("connect ECONNREFUSED");
				},
			},
		);
		const { body } = await submit(ANDROID);
		await becomes(body.id, body.token, "running");
		const res = await upload(app.url, body.id, body.screens[0].id, body.token);
		expect(res.status).toBe(502);
		expect((await codeOf(res)).code).toBe("bad_gateway");
	});

	it("counts an upload in progress as activity", async () => {
		let finish: (() => void) | undefined;
		const { android } = apkScreens(
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		);
		const { submit, becomes, app, advance } = await scene(
			true,
			testScreen,
			android,
		);
		const { body } = await submit(ANDROID);
		await becomes(body.id, body.token, "running");
		const res = upload(app.url, body.id, body.screens[0].id, body.token);
		await vi.waitFor(() => expect(finish).toBeDefined());
		advance(11 * 60_000);
		app.runtime.tick();
		expect(app.runtime.farm.getRun(body.id)?.state).toBe("running");
		finish?.();
		expect((await res).status).toBe(204);
	});

	it("stops the upload when the device host's connection drops", async () => {
		let started = false;
		const { android } = apkScreens(
			(_path, s) =>
				new Promise((_, reject) => {
					started = true;
					s.addEventListener("abort", () => reject(s.reason));
				}),
		);
		const { submit, becomes, app, drop } = await scene(
			true,
			testScreen,
			android,
		);
		const { body } = await submit(ANDROID);
		await becomes(body.id, body.token, "running");
		const res = upload(app.url, body.id, body.screens[0].id, body.token);
		await vi.waitFor(() => expect(started).toBe(true));
		drop();
		expect([409, 502]).toContain((await res).status);
	});
});
