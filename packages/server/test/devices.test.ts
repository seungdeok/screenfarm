import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Hello } from "@screenfarm/core";
import {
	hostHello,
	type StartScreen,
	serve,
	testScreen,
} from "@screenfarm/device-host";
import { afterEach, describe, expect, it, vi } from "vitest";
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
	opts: { ios?: number; android?: number; kinds?: Hello } = {},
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

	it("leave out a kind the device host can't run, and say why", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const { submit } = await devices({
			kinds: {
				...READY,
				ios: { available: false, reason: "Missing idb_companion on PATH." },
			},
		});
		expect(error).toHaveBeenCalledWith(
			"MAX_IOS_SCREENS is 1, but the device host can't run iOS screens: Missing idb_companion on PATH. Runs that need one get 422 unsatisfiable.",
		);
		error.mockRestore();
		expect((await submit(IOS)).status).toBe(422);
		expect((await submit(ANDROID)).status).toBe(202);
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

	it("gives an ios screen a /wda connect_url and an android screen /adb, which is 404 until its route exists", async () => {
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
		expect(await upgradeStatus(android.connect_url)).toBe(404);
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
	afterEach(() => {
		for (const close of closers.splice(0)) close();
		for (const h of hosts.splice(0)) h.close();
	});

	/** A device host with test screens, or iOS screens `ios`, and a server connected to it. */
	async function scene(testScreens = true, ios: StartScreen = testScreen) {
		const host = await serve({
			key: KEY,
			port: 0,
			host: "127.0.0.1",
			hello: testScreens ? hostHello() : hostHello(READY),
			kinds: testScreens ? { ios, android: testScreen } : {},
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
		const env = await setup(4, undefined, {
			maxIosScreens: 1,
			maxAndroidScreens: 1,
			drivers: {
				ios: deviceHost.driver("ios"),
				android: deviceHost.driver("android"),
			},
			deviceKinds: await deviceHost.firstHello,
			tunnel: deviceHost.tunnel,
		});
		/** Drops the host's side of every connection, as when the Mac sleeps. */
		const drop = () => {
			for (const s of sockets) s.destroy();
		};
		return { ...env, deviceHost, drop, log };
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
		const hanging = fetch(`${base}/hang`);
		await vi.waitFor(() => expect(wdaSeen).toContain("/hang"));
		await api("DELETE", `/runs/${body.id}`, { token: body.token });
		expect([502, "closed"]).toContain(await ended(hanging));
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

	it("is refused by a device host without test screens, so its runs get 422", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const { submit } = await scene(false);
		expect(error).toHaveBeenCalledTimes(2);
		error.mockRestore();
		expect((await submit(IOS)).status).toBe(422);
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
});
