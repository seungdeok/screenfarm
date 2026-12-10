import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
} from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Frame, Screen } from "@screenfarm/core";
import { afterAll, describe, expect, it } from "vitest";
import { Cdp } from "../src/cdp.js";
import { WebDriver } from "../src/index.js";

// Runs a real Chromium. verify.sh finds one; elsewhere set CHROMIUM_PATH.
const chromiumPath = process.env.CHROMIUM_PATH ?? "";
const dataDir = mkdtempSync(join(tmpdir(), "sf-driver-"));
const driver = new WebDriver({ chromiumPath, dataDir });
afterAll(async () => {
	// Also covers tests that failed before their own stop().
	await Promise.all(
		["a", "k", "t", "c", "p", "r", "s", "m", "n", "g", "l", "w", "v"].map(
			(id) => driver.stop(id),
		),
	);
	rmSync(dataDir, { recursive: true, force: true });
});

const PAGE = "data:text/html,<input id=i autofocus>";
const screen = (id: string, startUrl = PAGE) => ({ id, startUrl }) as Screen;
const profile = (id: string) => join(dataDir, id);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, ms = 5000) => {
	for (const end = Date.now() + ms; !ok(); await sleep(50)) {
		if (Date.now() > end) throw new Error("timed out");
	}
};
const pids = (id: string) => {
	try {
		return execFileSync("pgrep", ["-f", `user-data-dir=${profile(id)}`])
			.toString()
			.trim();
	} catch {
		return "";
	}
};
/** An agent's connection, as the server's /cdp bridge makes it. */
const agent = (id: string) => new Cdp(connect(driver.connectUrl(id)));
const evaluate = async (id: string, expression: string) => {
	const cdp = agent(id);
	try {
		const { targetInfos } = await cdp.send<{
			targetInfos: { targetId: string; type: string; url: string }[];
		}>("Target.getTargets");
		// The screen's own page, not the about:blank popup a test opened.
		const page = targetInfos.find(
			(t) => t.type === "page" && t.url !== "about:blank",
		);
		const { sessionId } = await cdp.send<{ sessionId: string }>(
			"Target.attachToTarget",
			{ targetId: page?.targetId, flatten: true },
		);
		const { result } = await cdp.send<{ result: { value: unknown } }>(
			"Runtime.evaluate",
			{ expression, returnByValue: true, awaitPromise: true },
			sessionId,
		);
		return result.value;
	} finally {
		cdp.close();
	}
};

describe("web driver against a real Chromium", { timeout: 20_000 }, () => {
	it("needs CHROMIUM_PATH", () => {
		expect(existsSync(chromiumPath), `CHROMIUM_PATH=${chromiumPath}`).toBe(
			true,
		);
	});

	it("starts with a private profile, streams frames on demand, and stops cleanly", async () => {
		const exits: unknown[] = [];
		await driver.start(screen("a"), (c) => exits.push(c));
		expect(statSync(profile("a")).mode & 0o777).toBe(0o700);
		const socketPath = driver.connectUrl("a");
		expect(socketPath).toMatch(/^\/tmp\/sf-cdp-\w+\/a\.sock$/);
		expect(statSync(dirname(socketPath)).mode & 0o777).toBe(0o700);

		const frames: Frame[] = [];
		const unsubscribe = driver.stream("a", (f) => frames.push(f));
		await until(() => frames.length > 0);
		expect(frames[0].metadata.deviceWidth).toBe(1280);
		expect(frames[0].metadata.deviceHeight).toBe(800);
		// The page itself, whatever window Chromium's build makes (#151).
		expect(await evaluate("a", "innerWidth + 'x' + innerHeight")).toBe(
			"1280x800",
		);
		unsubscribe();

		await driver.stop("a");
		expect(existsSync(profile("a"))).toBe(false);
		expect(existsSync(socketPath)).toBe(false);
		expect(pids("a")).toBe("");
		expect(exits).toEqual([]);
		// The unsubscribe of a stopped screen is harmless.
		unsubscribe();
	});

	it("leaves nothing in the temp folder after a screen ends", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "sf-tmp-"));
		const saved = process.env.TMPDIR;
		process.env.TMPDIR = tmp;
		try {
			await driver.start(screen("m"), () => {});
			// Some of the folders show up a little after startup.
			await sleep(1500);
			await driver.stop("m");
			expect(readdirSync(tmp)).toEqual([]);
		} finally {
			if (saved === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = saved;
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("types text and edits it with Backspace and arrow keys", async () => {
		await driver.start(screen("k"), () => {});
		for (const end = Date.now() + 5000; Date.now() < end; await sleep(50)) {
			if ((await evaluate("k", "document.activeElement?.id")) === "i") break;
		}
		await driver.input("k", { kind: "text", text: "abc" });
		for (const [key, code] of [
			["ArrowLeft", "ArrowLeft"],
			["Backspace", "Backspace"],
		]) {
			for (const type of ["keyDown", "keyUp"] as const) {
				await driver.input("k", { kind: "key", type, key, code, modifiers: 0 });
			}
		}
		expect(await evaluate("k", "document.getElementById('i').value")).toBe(
			"ac",
		);
		await driver.stop("k");
	});

	it("a subscriber that throws doesn't stop the others", async () => {
		await driver.start(screen("t"), () => {});
		let good = 0;
		const off1 = driver.stream("t", () => {
			throw new Error("bad subscriber");
		});
		const off2 = driver.stream("t", () => good++);
		await until(() => good > 1);
		off1();
		off2();
		await driver.stop("t");
	});

	it("a crash reports the exit and removes the profile", async () => {
		const exits: unknown[] = [];
		await driver.start(screen("c"), (c) => exits.push(c));
		process.kill(Number(pids("c").split("\n")[0]), "SIGKILL");
		await until(() => exits.length === 1);
		await until(() => !existsSync(profile("c")));
	});

	it("closing the screen's page reports an exit and stops Chromium", async () => {
		const exits: unknown[] = [];
		await driver.start(screen("p"), (c) => exits.push(c));
		const cdp = agent("p");
		const { targetInfos } = await cdp.send<{
			targetInfos: { targetId: string; type: string }[];
		}>("Target.getTargets");
		const page = targetInfos.find((t) => t.type === "page");
		await cdp.send("Target.closeTarget", { targetId: page?.targetId });
		cdp.close();
		await until(() => exits.length === 1);
		await until(() => pids("p") === "" && !existsSync(profile("p")));
		expect(() => driver.connectUrl("p")).toThrow(/not running/);
	});

	it("a crash of only the screen's page reports an exit", async () => {
		const exits: unknown[] = [];
		await driver.start(screen("r"), (c) => exits.push(c));
		const cdp = agent("r");
		const { targetInfos } = await cdp.send<{
			targetInfos: { targetId: string; type: string }[];
		}>("Target.getTargets");
		const page = targetInfos.find((t) => t.type === "page");
		const { sessionId } = await cdp.send<{ sessionId: string }>(
			"Target.attachToTarget",
			{ targetId: page?.targetId, flatten: true },
		);
		// Chromium refuses while the start page is still loading, so ask until it crashes.
		for (const end = Date.now() + 5000; !exits.length; await sleep(200)) {
			if (Date.now() > end) throw new Error("timed out");
			cdp.send("Page.crash", {}, sessionId).catch(() => {});
		}
		cdp.close();
		await until(() => pids("r") === "" && !existsSync(profile("r")));
	});

	it("serves DevTools on no TCP port, only over its pipe", async () => {
		await driver.start(screen("n"), () => {});
		// Chromium writes this file whenever it listens for DevTools on TCP.
		expect(existsSync(join(profile("n"), "DevToolsActivePort"))).toBe(false);
		const args = execFileSync("ps", [
			"-o",
			"args=",
			"-p",
			pids("n").split("\n")[0],
		]).toString();
		expect(args).toContain("--remote-debugging-pipe");
		expect(args).not.toContain("--remote-debugging-port");
		let listening = "";
		try {
			listening = execFileSync("lsof", [
				"-a",
				"-iTCP",
				"-sTCP:LISTEN",
				"-p",
				pids("n").split("\n").join(","),
			]).toString();
		} catch {
			// lsof exits 1 when it finds nothing.
		}
		expect(listening).toBe("");
		await driver.stop("n");
	});

	it("lets a new agent replace the one before it", async () => {
		await driver.start(screen("g"), () => {});
		const first = agent("g");
		await first.send("Browser.getVersion");
		const second = agent("g");
		await expect(second.send("Browser.getVersion")).resolves.toHaveProperty(
			"product",
		);
		await expect(first.send("Browser.getVersion")).rejects.toThrow(/closed/);
		second.close();
		await driver.stop("g");
	});

	it("an agent that leaves doesn't leave the page paused on its interception", async () => {
		const site = createServer((_, res) => {
			res.end("ok");
		});
		site.listen(0, "127.0.0.1");
		await new Promise((r) => site.once("listening", r));
		const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
		try {
			await driver.start(screen("l", url), () => {});
			const first = agent("l");
			const { targetInfos } = await first.send<{
				targetInfos: { targetId: string; type: string }[];
			}>("Target.getTargets");
			const page = targetInfos.find((t) => t.type === "page");
			const { sessionId } = await first.send<{ sessionId: string }>(
				"Target.attachToTarget",
				{ targetId: page?.targetId, flatten: true },
			);
			const all = { patterns: [{ urlPattern: "*" }] };
			// On the page, and browser-wide on the agent's own connection.
			await first.send("Fetch.enable", all, sessionId);
			await first.send("Fetch.enable", all);
			await first.send("Browser.grantPermissions", {
				permissions: ["geolocation"],
			});
			first.close();
			await sleep(100);
			const read = evaluate(
				"l",
				`fetch(${JSON.stringify(url)}).then((r) => r.text())`,
			);
			const timeout = sleep(5000).then(() => "paused");
			expect(await Promise.race([read, timeout])).toBe("ok");
			expect(
				await evaluate(
					"l",
					"navigator.permissions.query({ name: 'geolocation' }).then((p) => p.state)",
				),
			).toBe("prompt");
			await driver.stop("l");
		} finally {
			site.close();
		}
	});

	it("stop during start leaves no Chromium and no profile behind", async () => {
		const exits: unknown[] = [];
		const started = driver.start(screen("s"), (c) => exits.push(c));
		await sleep(10);
		await driver.stop("s");
		await started.catch(() => {});
		await sleep(300);
		expect(pids("s")).toBe("");
		expect(existsSync(profile("s"))).toBe(false);
		expect(exits).toEqual([]);
	});

	it("sizes the page again after an agent that set its own size leaves", async () => {
		await driver.start(screen("v"), () => {});
		const cdp = agent("v");
		const { targetInfos } = await cdp.send<{
			targetInfos: { targetId: string; type: string }[];
		}>("Target.getTargets");
		const page = targetInfos.find((t) => t.type === "page");
		const { sessionId } = await cdp.send<{ sessionId: string }>(
			"Target.attachToTarget",
			{ targetId: page?.targetId, flatten: true },
		);
		// What Puppeteer's default viewport or Playwright's setViewportSize does.
		const params = {
			width: 800,
			height: 600,
			deviceScaleFactor: 0,
			mobile: false,
		};
		await cdp.send("Emulation.setDeviceMetricsOverride", params, sessionId);
		const { result } = await cdp.send<{ result: { value: unknown } }>(
			"Runtime.evaluate",
			{ expression: "innerWidth + 'x' + innerHeight", returnByValue: true },
			sessionId,
		);
		expect(result.value).toBe("800x600");
		cdp.close();
		for (const end = Date.now() + 5000; ; await sleep(50)) {
			const size = await evaluate("v", "innerWidth + 'x' + innerHeight");
			if (size === "1280x800") break;
			if (Date.now() > end) throw new Error(`page is ${size}`);
		}
		await driver.stop("v");
	});

	it("follows a popup the page opens, and goes back when it closes", async () => {
		// A full-page button that opens a 600x400 popup with an input, unless one
		// is open: a click that reaches it before the view moves does nothing.
		const opener = `data:text/html,<body style=margin:0><button style=width:100vw;height:100vh onclick="if(window.w&&!w.closed)return;w=window.open('about:blank','_blank','width=600,height=400');w.document.write('<input id=i style=width:100px>')">open</button>`;
		const exits: unknown[] = [];
		await driver.start(screen("w", opener), (c) => exits.push(c));
		const frames: Frame[] = [];
		const off = driver.stream("w", (f) => frames.push(f));
		await until(() => frames.at(-1)?.metadata.deviceWidth === 1280);
		const click = async (x: number, y: number) => {
			for (const type of ["mousePressed", "mouseReleased"] as const) {
				await driver.input("w", {
					kind: "mouse",
					type,
					x,
					y,
					button: "left",
					clickCount: 1,
					modifiers: 0,
				});
			}
		};
		await click(640, 400);

		// The popup gets the screen's 1280x800 page, not the 600x400 it asked
		// for (#151). The driver sizes it before the live view moves to it.
		const popupShown = async () => {
			for (const end = Date.now() + 5000; ; await sleep(50)) {
				const size = await evaluate(
					"w",
					"!w.closed && w.innerWidth + 'x' + w.innerHeight",
				);
				if (size === "1280x800") return;
				if (Date.now() > end) throw new Error(`popup is ${size}`);
			}
		};
		await popupShown();
		// The view moves right after the popup is sized; until then the click and
		// the text reach the opener, which ignores them.
		const typed = () => evaluate("w", "w.document.getElementById('i').value");
		for (const end = Date.now() + 5000; (await typed()) !== "hi"; ) {
			if (Date.now() > end) throw new Error("input never reached the popup");
			await click(20, 10);
			await driver.input("w", { kind: "text", text: "hi" });
		}

		// Closing the popup brings back the screen's page: a click there opens a
		// new popup. Until the driver sees the old one gone, a click can fail.
		await evaluate("w", "w.close()");
		for (const end = Date.now() + 5000; !(await evaluate("w", "!w.closed")); ) {
			if (Date.now() > end)
				throw new Error("the screen's page didn't come back");
			await click(640, 400).catch(() => {});
			await sleep(100);
		}
		expect(exits).toEqual([]);

		// The screen is still its first page: closing it with a popup open ends it.
		await popupShown();
		off();
		const cdp = agent("w");
		const { targetInfos } = await cdp.send<{
			targetInfos: { targetId: string; type: string; url: string }[];
		}>("Target.getTargets");
		const first = targetInfos.find((t) => t.url.startsWith("data:"));
		await cdp.send("Target.closeTarget", { targetId: first?.targetId });
		cdp.close();
		await until(() => exits.length === 1);
	});
});
