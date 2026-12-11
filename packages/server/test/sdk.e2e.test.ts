import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { ScreenFarm } from "@screenfarm/sdk";
import { chromium, devices } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

// biome-ignore lint/suspicious/noExplicitAny: test reads arbitrary JSON.
type Json = any;

// The SDK and the example against a real server and Chromium. It starts the
// built server itself, unless SCREENFARM_URL (and SCREENFARM_API_KEY) point at
// one. verify.sh finds a Chromium; elsewhere set CHROMIUM_PATH.
const chromiumPath = process.env.CHROMIUM_PATH ?? "";
const external = process.env.SCREENFARM_URL;
const serverMain = join(import.meta.dirname, "../dist/index.js");
const exampleMain = join(
	import.meta.dirname,
	"../../../examples/playwright-byo/dist/index.js",
);
const TEST_KEY = "e2e-key-0123456789abcdef0123456789";
const key = external ? (process.env.SCREENFARM_API_KEY ?? "") : TEST_KEY;

/** Only what the children need: no secrets from the developer's shell. */
const baseEnv = Object.fromEntries(
	["PATH", "HOME", "TMPDIR"].flatMap((k) =>
		process.env[k] === undefined ? [] : [[k, process.env[k] as string]],
	),
);

/** Every child still running, so afterAll can stop it even after a timeout. */
const children = new Set<ChildProcess>();
function start(main: string, env: Record<string, string>, quiet = false) {
	const child = spawn(process.execPath, [main], {
		env: { ...baseEnv, ...env },
		stdio: ["ignore", quiet ? "pipe" : "inherit", "inherit"],
	});
	children.add(child);
	child.once("exit", () => children.delete(child));
	return child;
}

let server: ChildProcess | undefined;
let base = external ?? "";

async function until(ok: () => boolean | Promise<boolean>, what: string) {
	for (const end = Date.now() + 10_000; !(await ok()); ) {
		if (Date.now() > end) throw new Error(`timed out: ${what}`);
		await new Promise((r) => setTimeout(r, 100));
	}
}
/**
 * Types `text` on the screen as the person on the control page, into the page
 * the live view shows, then waits for a frame. Callers poll for the result.
 */
async function typeOnScreen(controlUrl: string, text: string) {
	const token = new URL(controlUrl).hash.replace(/^#token=/, "");
	const ws = new WebSocket(new URL("../ws", controlUrl.replace(/^http/, "ws")));
	try {
		await once(ws, "open");
		const next = (type: string) =>
			new Promise<Json>((resolve) => {
				const on = (data: unknown) => {
					const msg = JSON.parse(String(data));
					if (msg.type !== type) return;
					ws.off("message", on);
					resolve(msg);
				};
				ws.on("message", on);
			});
		const hello = next("hello");
		ws.send(JSON.stringify({ type: "auth", token }));
		const [screenId] = (await hello).screenIds;
		const frame = next("frame");
		ws.send(
			JSON.stringify({
				type: "input",
				screenId,
				event: { kind: "text", text },
			}),
		);
		await frame;
	} finally {
		ws.close();
	}
}

/** Whether a process with `screenId` in its command line (its Chromium profile) runs. */
const chromiumRuns = (screenId: string) =>
	spawnSync("pgrep", ["-f", screenId]).status === 0;

beforeAll(async () => {
	if (external || !existsSync(chromiumPath) || !existsSync(serverMain)) return;
	const probe = createServer().listen(0, "127.0.0.1");
	await once(probe, "listening");
	const { port } = probe.address() as AddressInfo;
	probe.close();
	await once(probe, "close");
	server = start(serverMain, {
		PORT: String(port),
		SCREENFARM_API_KEY: TEST_KEY,
		CHROMIUM_PATH: chromiumPath,
	});
	base = `http://localhost:${port}`;
	await until(
		() =>
			fetch(`${base}/healthz`).then(
				(r) => r.ok,
				() => false,
			),
		"the server didn't come up",
	);
});

afterAll(async () => {
	// The example first, even if it is stopped, then the server, which stops
	// its Chromiums on SIGTERM.
	for (const child of children) if (child !== server) child.kill("SIGKILL");
	if (server && children.has(server)) {
		const exited = once(server, "exit");
		server.kill("SIGTERM");
		await exited;
	}
});

describe("the SDK and the Playwright example against a real server", {
	timeout: 60_000,
}, () => {
	it("needs a server: CHROMIUM_PATH and a build, or SCREENFARM_URL", () => {
		if (!external) {
			expect(existsSync(chromiumPath), `CHROMIUM_PATH=${chromiumPath}`).toBe(
				true,
			);
			expect(existsSync(serverMain), `${serverMain}: run npm run build`).toBe(
				true,
			);
		}
		expect(existsSync(exampleMain), `${exampleMain}: run npm run build`).toBe(
			true,
		);
	});

	it("runs the example with SF_AUTO_HUMAN=1: needsHuman, a human's input, then complete", async () => {
		// createRun → waitUntilRunning → connectOverCDP → needsHuman →
		// input over /ws, which makes the screen the person's → resume → complete.
		const example = start(
			exampleMain,
			{ SCREENFARM_URL: base, SCREENFARM_API_KEY: key, SF_AUTO_HUMAN: "1" },
			true,
		);
		const exited = once(example, "exit");
		let out = "";
		const screenLine = new Promise<string>((resolve) => {
			example.stdout?.on("data", (d) => {
				out += d;
				const match = /screen (\S+)/.exec(out);
				if (match) resolve(match[1]);
			});
		});
		const screenId = await Promise.race([
			screenLine,
			exited.then(() => {
				throw new Error(`the example exited early:\n${out}`);
			}),
		]);

		if (server) {
			// Prove the "Chromium is gone" check below can fail: pause the example
			// right after createRun, so the run can't end, and see the screen's
			// Chromium come up. The server boots it without the example.
			example.kill("SIGSTOP");
			await until(
				() => chromiumRuns(screenId),
				"the screen's Chromium never ran",
			);
			example.kill("SIGCONT");
		}

		const [code] = await exited;
		expect(code, out).toBe(0);
		expect(out).toMatch(/control: http\S+\/c\/\S+#token=sf1\./);
		// The human's input landed in the screen, read back through Playwright.
		expect(out).toContain("the human typed: 123456");
		expect(out).toContain("completed");

		// The run ended, so its screen's Chromium is gone. Only checkable here.
		if (server) {
			await until(
				() => !chromiumRuns(screenId),
				`Chromium for ${screenId} still runs`,
			);
		}
	});

	it("gives Playwright a popup the page opens, at 1280x800, and the live view follows it", async () => {
		// scripts/smoke.sh runs this against the image, so it checks its Chromium.
		const sf = new ScreenFarm({ baseUrl: base, apiKey: key });
		const opener = `data:text/html,<button onclick="open('about:blank','_blank','width=600,height=400').document.write('<input id=i>')">open</button>`;
		const run = await sf.createRun({
			targets: [{ driver: "web", startUrl: opener }],
		});
		try {
			await sf.waitUntilRunning(run);
			const browser = await chromium.connectOverCDP(run.connectUrl);
			try {
				const page = browser.contexts()[0].pages()[0];
				const size = "innerWidth + 'x' + innerHeight";
				expect(await page.evaluate(size)).toBe("1280x800");
				// Before #153 the popup never reached Playwright and the click hung.
				const [popup] = await Promise.all([
					page.waitForEvent("popup", { timeout: 5000 }),
					page.click("button", { timeout: 5000 }),
				]);
				expect(await page.evaluate("1 + 1")).toBe(2);
				// The driver sizes a popup right after it opens.
				await expect
					.poll(() => popup.evaluate(size), { timeout: 5000 })
					.toBe("1280x800");
				await popup.focus("#i");
				// The person's text lands in the popup: the live view moved to it.
				await expect
					.poll(
						async () => {
							await typeOnScreen(run.controlUrl, "x");
							return popup.inputValue("#i");
						},
						{ timeout: 10_000 },
					)
					.toMatch(/^x+$/);
				await sf.resume(run);
			} finally {
				await browser.close();
			}
		} finally {
			await sf.cancel(run).catch(() => {});
		}
	});

	it("gives Playwright a popup on a Pixel 7 screen, a Pixel 7 from its first request (a regression guard: Playwright holds the popup, so this passed before #158 too)", async () => {
		const sf = new ScreenFarm({ baseUrl: base, apiKey: key });
		const opener = "data:text/html,<p>opener";
		const run = await sf.createRun({
			targets: [{ driver: "web", device: "Pixel 7", startUrl: opener }],
		});
		try {
			await sf.waitUntilRunning(run);
			const browser = await chromium.connectOverCDP(run.connectUrl);
			try {
				const context = browser.contexts()[0];
				const agents: string[] = [];
				await context.route("https://popup.test/", (route) => {
					agents.push(route.request().headers()["user-agent"]);
					return route.fulfill({
						contentType: "text/html",
						body: "<meta name=viewport content=width=device-width>",
					});
				});
				const page = context.pages()[0];
				const [popup] = await Promise.all([
					page.waitForEvent("popup", { timeout: 5000 }),
					// Playwright evaluates with a user gesture, so the popup is allowed.
					page.evaluate("open('https://popup.test/'), 1"),
				]);
				await popup.waitForLoadState();
				expect(agents[0]).toBe(devices["Pixel 7"].userAgent);
				// The driver sizes a popup right after it opens.
				await expect
					.poll(() => popup.evaluate("innerWidth"), { timeout: 5000 })
					.toBe(412);
			} finally {
				await browser.close();
			}
		} finally {
			await sf.cancel(run).catch(() => {});
		}
	});
});
