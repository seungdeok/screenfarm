import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// What an ordinary page loaded in screen A can reach on the same host:
// screen B's DevTools, the server itself, and another loopback service
// (docs/spec/SPEC.md#10-limitations, ADR 0011). Runs the built server with a
// real Chromium; set CHROMIUM_PATH.
// biome-ignore lint/suspicious/noExplicitAny: test reads arbitrary JSON.
type Json = any;

const chromiumPath = process.env.CHROMIUM_PATH ?? "";
const serverMain = join(import.meta.dirname, "../dist/index.js");
const KEY = "page-reach-key-0123456789abcdef0123";
const ready = existsSync(chromiumPath) && existsSync(serverMain);

const listen = async (server: Server) => {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return (server.address() as AddressInfo).port;
};

let server: ChildProcess | undefined;
let base = "";
let dataDir = "";
/** The "ordinary site" the screens load, and a private service next to it. */
const site = createServer((_, res) => res.end("<title>site</title>ok"));
const service = createServer((_, res) => res.end("secret"));
let sitePort = 0;
let servicePort = 0;

beforeAll(async () => {
	if (!ready) return;
	sitePort = await listen(site);
	servicePort = await listen(service);
	const probe = createServer();
	const port = await listen(probe);
	probe.close();
	dataDir = mkdtempSync(join(tmpdir(), "sf-reach-"));
	server = spawn(process.execPath, [serverMain], {
		env: {
			PATH: process.env.PATH,
			PORT: String(port),
			SCREENFARM_API_KEY: KEY,
			CHROMIUM_PATH: chromiumPath,
			DATA_DIR: dataDir,
		},
		stdio: "ignore",
	});
	base = `http://127.0.0.1:${port}`;
	for (const end = Date.now() + 10_000; ; ) {
		if (
			await fetch(`${base}/healthz`).then(
				(r) => r.ok,
				() => false,
			)
		)
			break;
		if (Date.now() > end) throw new Error("the server didn't come up");
		await new Promise((r) => setTimeout(r, 100));
	}
});

afterAll(async () => {
	if (server) {
		const exited = once(server, "exit");
		server.kill("SIGTERM");
		await exited;
	}
	site.close();
	service.close();
	if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

/** Runs `expression` in the page of the screen behind `connectUrl`, as the page. */
async function inPage(
	connectUrl: string,
	expression: string,
): Promise<unknown> {
	const ws = new WebSocket(connectUrl);
	await once(ws as unknown as EventTarget, "open");
	let id = 0;
	const call = (method: string, params = {}, sessionId?: string) =>
		new Promise<Record<string, unknown>>((resolve, reject) => {
			const mine = ++id;
			const onMessage = (e: MessageEvent) => {
				const msg = JSON.parse(String(e.data));
				if (msg.id !== mine) return;
				ws.removeEventListener("message", onMessage);
				if (msg.error) reject(new Error(msg.error.message));
				else resolve(msg.result);
			};
			ws.addEventListener("message", onMessage);
			ws.send(JSON.stringify({ id: mine, method, params, sessionId }));
		});
	try {
		const { targetInfos } = (await call("Target.getTargets")) as {
			targetInfos: { targetId: string; type: string }[];
		};
		const page = targetInfos.find((t) => t.type === "page");
		const { sessionId } = (await call("Target.attachToTarget", {
			targetId: page?.targetId,
			flatten: true,
		})) as { sessionId: string };
		const { result } = (await call(
			"Runtime.evaluate",
			{ expression, awaitPromise: true, returnByValue: true },
			sessionId,
		)) as { result: { value: unknown } };
		return result.value;
	} finally {
		ws.close();
	}
}

/**
 * The attempts, as page JavaScript. Each resolves to what the page could
 * observe: "read: <text>", "opaque" (sent, unreadable), "open", or the error.
 */
const attempts = (t: {
	devtools: string;
	devtoolsWs: string;
	server: string;
	serverWs: string;
	screenB: string;
	service: string;
}) => `(async () => {
	const read = (url, init) => fetch(url, init).then(
		async (r) => r.type === "opaque" ? "opaque" : "read: " + (await r.text()).slice(0, 40),
		(e) => "error: " + e.message);
	const socket = (url, first) => new Promise((resolve) => {
		let ws;
		try { ws = new WebSocket(url); } catch (e) { return resolve("error: " + e.message); }
		const done = (v) => { clearTimeout(timer); resolve(v); };
		const timer = setTimeout(() => done("timeout"), 3000);
		ws.onopen = () => {
			if (!first) { ws.close(); return done("open"); }
			ws.send(first);
		};
		ws.onmessage = (e) => { ws.close(); done("open, got: " + String(e.data).slice(0, 40)); };
		ws.onclose = (e) => done(e.code === 1006 && !first ? "error: refused" : "closed " + e.code);
		ws.onerror = () => {};
	});
	return {
		devtoolsVersion: await read(${JSON.stringify(t.devtools)} + "/json/version"),
		devtoolsVersionNoCors: await read(${JSON.stringify(t.devtools)} + "/json/version", { mode: "no-cors" }),
		devtoolsList: await read(${JSON.stringify(t.devtools)} + "/json/list"),
		devtoolsNewPut: await read(${JSON.stringify(t.devtools)} + "/json/new?about:blank", { method: "PUT" }),
		devtoolsWs: await socket(${JSON.stringify(t.devtoolsWs)}),
		serverHealthz: await read(${JSON.stringify(t.server)} + "/healthz"),
		serverHealthzNoCors: await read(${JSON.stringify(t.server)} + "/healthz", { mode: "no-cors" }),
		serverViewPage: await read(${JSON.stringify(t.server)} + "/v/" + ${JSON.stringify(t.screenB)}),
		serverCreateRunNoKey: await read(${JSON.stringify(t.server)} + "/runs", { method: "POST", mode: "no-cors", body: '{"targets":[{"driver":"web"}]}' }),
		serverWsNoToken: await socket(${JSON.stringify(t.serverWs)} + "/ws", JSON.stringify({ type: "auth", token: "guess" })),
		serverCdpNoToken: await socket(${JSON.stringify(t.serverWs)} + "/cdp/" + ${JSON.stringify(t.screenB)}),
		otherService: await read(${JSON.stringify(t.service)}),
		otherServiceNoCors: await read(${JSON.stringify(t.service)}, { mode: "no-cors" }),
	};
})()`;

describe("what a page in a screen can reach", { timeout: 60_000 }, () => {
	it("needs CHROMIUM_PATH and a build", () => {
		expect(existsSync(chromiumPath), `CHROMIUM_PATH=${chromiumPath}`).toBe(
			true,
		);
		expect(existsSync(serverMain), `${serverMain}: run npm run build`).toBe(
			true,
		);
	});

	it.runIf(ready)(
		"can't read or drive another screen's DevTools or the server without a token",
		async () => {
			const res = await fetch(`${base}/runs`, {
				method: "POST",
				headers: { authorization: `Bearer ${KEY}` },
				body: JSON.stringify({
					targets: [
						{ driver: "web", start_url: `http://127.0.0.1:${sitePort}/` },
						{ driver: "web", start_url: `http://127.0.0.1:${sitePort}/` },
					],
				}),
			});
			const run: Json = await res.json();
			for (let version = 0; ; ) {
				const view: Json = await (
					await fetch(`${base}/runs/${run.id}/wait?version=${version}`, {
						headers: { authorization: `Bearer ${run.token}` },
					})
				).json();
				if (view.state === "running") break;
				version = view.version;
			}
			const [a, b] = run.screens;
			// Screen B's DevTools port and path, which Chromium writes into its profile.
			const [own] = readdirSync(dataDir);
			const [port, path] = readFileSync(
				join(dataDir, own, b.id, "DevToolsActivePort"),
				"utf8",
			).split("\n");

			const seen = (await inPage(
				a.connect_url.replace(/^ws:\/\/[^/]+/, base.replace("http", "ws")),
				attempts({
					devtools: `http://127.0.0.1:${port}`,
					devtoolsWs: `ws://127.0.0.1:${port}${path}`,
					server: base,
					serverWs: base.replace("http", "ws"),
					screenB: b.id,
					service: `http://127.0.0.1:${servicePort}/`,
				}),
			)) as Record<string, string>;

			// Another screen's DevTools: nothing readable, no socket.
			expect(seen.devtoolsVersion).toMatch(/^error/);
			expect(seen.devtoolsList).toMatch(/^error/);
			expect(seen.devtoolsNewPut).toMatch(/^error/);
			expect(seen.devtoolsWs).not.toMatch(/^open/);
			// The server: nothing readable cross-origin, and every action needs a token.
			expect(seen.serverHealthz).toMatch(/^error/);
			expect(seen.serverViewPage).toMatch(/^error/);
			expect(seen.serverWsNoToken).toBe("closed 4401");
			expect(seen.serverCdpNoToken).not.toMatch(/^open/);
			const runs: Json = await (
				await fetch(`${base}/runs/${run.id}`, {
					headers: { authorization: `Bearer ${run.token}` },
				})
			).json();
			expect(runs.screens).toHaveLength(2);
		},
	);
});
