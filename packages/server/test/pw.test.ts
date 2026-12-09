import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { setup as baseSetup, MIN, PUBLIC } from "./harness.js";

/** Stands in for a WebKit screen's `browser.bind()` socket. */
const dir = await mkdtemp(join(tmpdir(), "sf-pw-"));
const socketPath = join(dir, "pw.sock");
/** What each connection to the socket received, as raw text. */
const received: string[] = [];
const sockets: Socket[] = [];
const upstream = createServer((socket) => {
	const i = received.push("") - 1;
	sockets.push(socket);
	socket.on("data", (chunk) => {
		received[i] += chunk.toString();
	});
});
upstream.listen(socketPath);
await once(upstream, "listening");
afterAll(async () => {
	for (const s of sockets) s.destroy();
	await new Promise((r) => upstream.close(r));
	await rm(dir, { recursive: true, force: true });
});

const WEBKIT = { targets: [{ driver: "webkit" }] };

async function setup(maxWebkitScreens = 1) {
	const env = await baseSetup(4, undefined, { maxWebkitScreens });
	env.webkit.cdpUrl = socketPath;
	const wsPublic = PUBLIC.replace("http", "ws");
	/** Submits a one-screen WebKit run and waits until it is `running`. */
	const runningWebkit = async () => {
		const { body } = await env.submit(WEBKIT);
		await env.becomes(body.id, body.token, "running");
		return body;
	};
	/** Opens the run's connect_url and waits for the socket it bridges to. */
	const connect = async (connectUrl: string) => {
		const before = sockets.length;
		const ws = env.open(connectUrl);
		await once(ws, "open");
		await vi.waitFor(() => expect(sockets.length).toBe(before + 1));
		return { ws, socket: sockets[before], index: before };
	};
	return {
		...env,
		wsPublic,
		status: env.upgradeStatus,
		runningWebkit,
		connect,
	};
}

describe("the webkit pool", () => {
	it("is off by default, so a webkit run is unsatisfiable", async () => {
		const { submit } = await setup(0);
		expect(await submit(WEBKIT)).toMatchObject({
			status: 422,
			body: { error: { code: "unsatisfiable" } },
		});
	});

	it("is off when the server has no webkit driver, even with MAX_WEBKIT_SCREENS set", async () => {
		const { submit } = await baseSetup(4, undefined, {
			maxWebkitScreens: 2,
			noWebkitDriver: true,
		});
		expect((await submit(WEBKIT)).status).toBe(422);
	});

	it("holds MAX_WEBKIT_SCREENS webkit screens, apart from the web pool", async () => {
		const { submit } = await setup(2);
		const three = { targets: Array(3).fill({ driver: "webkit" }) };
		expect((await submit(three)).status).toBe(422);
		const mixed = {
			targets: [...Array(2).fill({ driver: "webkit" }), { driver: "web" }],
		};
		expect((await submit(mixed)).status).toBe(202);
	});

	it("gives a webkit screen a /pw connect_url and a web screen /cdp", async () => {
		const { submit, wsPublic } = await setup();
		const { body } = await submit({
			targets: [{ driver: "webkit" }, { driver: "web" }],
		});
		const [webkit, web] = body.screens;
		const token = encodeURIComponent(body.token);
		expect(webkit.connect_url).toBe(
			`${wsPublic}/pw/${webkit.id}?token=${token}`,
		);
		expect(web.connect_url).toBe(`${wsPublic}/cdp/${web.id}?token=${token}`);
		expect(body.connect_url).toBe(webkit.connect_url);
	});
});

describe("WS /pw/:screenId", () => {
	it("sends each message to the socket ending in NUL, and each NUL-ended reply back as one text message", async () => {
		const { runningWebkit, connect } = await setup();
		const run = await runningWebkit();
		const { ws, socket, index } = await connect(run.connect_url);

		ws.send('{"id":1}');
		ws.send('{"id":2,"x":"é"}');
		await vi.waitFor(() =>
			expect(received[index]).toBe('{"id":1}\0{"id":2,"x":"é"}\0'),
		);

		const got: { text: string; binary: boolean }[] = [];
		ws.on("message", (data, binary) =>
			got.push({ text: data.toString(), binary }),
		);
		// One reply split across writes, then two in one write. é is split mid-byte.
		const e = Buffer.from("é");
		socket.write(Buffer.concat([Buffer.from('{"a":"'), e.subarray(0, 1)]));
		socket.write(
			Buffer.concat([e.subarray(1), Buffer.from('"}\0{"b":1}\0{"c"')]),
		);
		socket.write(":2}\0");
		await vi.waitFor(() => expect(got).toHaveLength(3));
		expect(got).toEqual([
			{ text: '{"a":"é"}', binary: false },
			{ text: '{"b":1}', binary: false },
			{ text: '{"c":2}', binary: false },
		]);
		ws.close();
	});

	it("closes the socket when a message holds a NUL, which would split it in two", async () => {
		const { runningWebkit, connect } = await setup();
		const run = await runningWebkit();
		const { ws, index } = await connect(run.connect_url);
		const closed = once(ws, "close");
		ws.send('{"id":1}\0{"id":2}');
		await closed;
		expect(received[index]).toBe("");
	});

	it("needs a run:admin token, a run that hasn't ended and a live screen", async () => {
		const { api, submit, runningWebkit, status, wsPublic } = await setup(2);
		const run = await runningWebkit();
		const [screen] = run.screens;
		const viewToken = encodeURIComponent(screen.view_url.split("#token=")[1]);
		const url = (token: string) => `${wsPublic}/pw/${screen.id}?token=${token}`;

		expect(await status(url(""))).toBe(401);
		expect(await status(url(viewToken))).toBe(403);
		const controlToken = encodeURIComponent(
			screen.control_url.split("#token=")[1],
		);
		expect(await status(url(controlToken))).toBe(403);
		const other = await runningWebkit();
		expect(await status(url(encodeURIComponent(other.token)))).toBe(403);
		const queued = (await submit(WEBKIT)).body;
		expect(await status(queued.connect_url)).toBe(409);

		await api("POST", `/runs/${run.id}/complete`, { token: run.token });
		expect(await status(run.connect_url)).toBe(409);
	});

	it("is only for webkit screens, and /cdp only for the others", async () => {
		const { running, runningWebkit, status } = await setup();
		const web = await running();
		const webkit = await runningWebkit();
		expect(await status(web.connect_url.replace("/cdp/", "/pw/"))).toBe(404);
		expect(await status(webkit.connect_url.replace("/pw/", "/cdp/"))).toBe(404);
	});

	it("answers 502 when nothing listens on the screen's socket", async () => {
		const { webkit, runningWebkit, status } = await setup();
		const run = await runningWebkit();
		webkit.cdpUrl = join(dir, "missing.sock");
		expect(await status(run.connect_url)).toBe(502);
	});

	it.each([
		["complete", "POST", "/complete"],
		["cancel", "DELETE", ""],
	])("closes on %s", async (_, method, suffix) => {
		const { api, runningWebkit, connect } = await setup();
		const run = await runningWebkit();
		const { ws, socket } = await connect(run.connect_url);
		const closed = Promise.all([once(ws, "close"), once(socket, "close")]);
		const res = await api(method, `/runs/${run.id}${suffix}`, {
			token: run.token,
		});
		expect(res.status).toBe(200);
		await closed;
	});

	it("closes the WebSocket when the browser's socket closes", async () => {
		const { runningWebkit, connect } = await setup();
		const run = await runningWebkit();
		const { ws, socket } = await connect(run.connect_url);
		const closed = once(ws, "close");
		socket.destroy();
		await closed;
	});

	it("an open bridge counts as activity, so the run isn't reaped", async () => {
		const { app, runningWebkit, connect, advance } = await setup();
		const run = await runningWebkit();
		const { ws, socket } = await connect(run.connect_url);
		advance(10 * MIN);
		app.runtime.tick();
		expect(app.runtime.farm.getRun(run.id)?.state).toBe("running");

		const closed = Promise.all([once(ws, "close"), once(socket, "close")]);
		ws.close();
		await closed;
		await vi.waitFor(() => {
			advance(10 * MIN);
			app.runtime.tick();
			expect(app.runtime.farm.getRun(run.id)?.state).toBe("cancelled");
		});
	});
});
