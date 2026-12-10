import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { ScreenFarm } from "@screenfarm/sdk";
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

	it("gives a web screen and its popups a 1280x800 page, whatever the Chromium build", async () => {
		// scripts/smoke.sh runs this against the image, so it checks its Chromium.
		const sf = new ScreenFarm({ baseUrl: base, apiKey: key });
		const run = await sf.createRun({
			targets: [{ driver: "web", startUrl: "data:text/html,hi" }],
		});
		try {
			await sf.waitUntilRunning(run);
			// Plain CDP: Playwright's auto-attach would hold the popup paused.
			const ws = new WebSocket(run.connectUrl);
			await once(ws, "open");
			try {
				const replies = new Map<number, (result: Json) => void>();
				ws.on("message", (data) => {
					const msg = JSON.parse(String(data));
					replies.get(msg.id)?.(msg.result);
				});
				const send = (method: string, params = {}, sessionId?: string) =>
					new Promise<Json>((resolve) => {
						const id = replies.size + 1;
						replies.set(id, resolve);
						ws.send(JSON.stringify({ id, method, params, sessionId }));
					});
				const { targetInfos } = await send("Target.getTargets");
				const page = targetInfos.find((t: Json) => t.type === "page");
				const { sessionId } = await send("Target.attachToTarget", {
					targetId: page.targetId,
					flatten: true,
				});
				const evaluate = async (expression: string) =>
					(
						await send(
							"Runtime.evaluate",
							{ expression, returnByValue: true, userGesture: true },
							sessionId,
						)
					).result.value;
				expect(await evaluate("innerWidth + 'x' + innerHeight")).toBe(
					"1280x800",
				);
				await evaluate(
					"w = open('about:blank', '_blank', 'width=600,height=400'); 0",
				);
				// The driver sizes a popup right after it opens.
				await expect
					.poll(() => evaluate("w.innerWidth + 'x' + w.innerHeight"), {
						timeout: 5000,
					})
					.toBe("1280x800");
			} finally {
				ws.close();
			}
		} finally {
			await sf.cancel(run).catch(() => {});
		}
	});
});
