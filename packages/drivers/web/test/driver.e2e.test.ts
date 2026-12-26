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
import type { Device, Frame, PageEvent, Screen } from "@screenfarm/core";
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
		[
			"a",
			"k",
			"t",
			"c",
			"p",
			"r",
			"s",
			"m",
			"n",
			"g",
			"l",
			"w",
			"v",
			"d",
			"z",
			"o",
			"u",
			"x",
			"e",
			"y",
			"i",
		].map((id) => driver.stop(id)),
	);
	rmSync(dataDir, { recursive: true, force: true });
});

const PAGE = "data:text/html,<input id=i autofocus>";
const screen = (id: string, startUrl = PAGE) => ({ id, startUrl }) as Screen;
const profile = (id: string) => join(dataDir, id);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Playwright's Pixel 7. This package doesn't depend on Playwright. */
const PIXEL_7: Device = {
	viewport: { width: 412, height: 839 },
	screen: { width: 412, height: 915 },
	deviceScaleFactor: 2.625,
	userAgent:
		"Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.8154.6 Mobile Safari/537.36",
	isMobile: true,
	hasTouch: true,
};
/** A page with no viewport tag: a phone lays it out at 980px and shows it zoomed out, like most older sites. A button and a scroll box sit away from the origin. */
const OLD_PAGE = `data:text/html,<body style="height:3000px;width:900px;margin:0"><button id=b style="position:absolute;left:400px;top:400px;width:200px;height:100px" onclick="window.c=(window.c||0)+1">tap</button><div id=s style="position:absolute;left:400px;top:600px;width:300px;height:200px;overflow:auto"><div style="height:2000px"></div></div>`;
/** A tall phone page that counts touches and clicks on its button. */
const PHONE_PAGE = `data:text/html,<meta name=viewport content="width=device-width"><body style="height:3000px;margin:0"><button id=b style="width:200px;height:80px" ontouchstart="window.t=(window.t||0)+1" onclick="window.c=(window.c||0)+1">tap</button>`;
const until = async (ok: () => boolean | Promise<boolean>, ms = 5000) => {
	for (const end = Date.now() + ms; !(await ok()); await sleep(50)) {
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

	it("starts as a Pixel 7: frames in CSS pixels, taps, and a wheel that scrolls", async () => {
		await driver.start(
			{ id: "d", startUrl: PHONE_PAGE, device: PIXEL_7 } as Screen,
			() => {},
		);
		await until(async () => {
			const v = await evaluate("d", "!!document.getElementById('b')").catch(
				() => false,
			);
			return v === true;
		});
		expect(
			await evaluate(
				"d",
				"[innerWidth, innerHeight, devicePixelRatio, navigator.userAgent.includes('Pixel 7')]",
			),
		).toEqual([412, 839, 2.625, true]);

		const frames: Frame[] = [];
		const off = driver.stream("d", (f) => frames.push(f));
		await until(() => frames.length > 0);
		expect(frames[0].metadata).toMatchObject({
			deviceWidth: 412,
			deviceHeight: 839,
		});
		off();

		for (const type of ["mousePressed", "mouseReleased"] as const) {
			await driver.input("d", {
				kind: "mouse",
				type,
				x: 50,
				y: 30,
				button: "left",
				clickCount: 1,
				modifiers: 0,
			});
		}
		await until(
			async () => ((await evaluate("d", "window.c ?? 0")) as number) > 0,
		);
		expect(await evaluate("d", "[window.t, window.c]")).toEqual([1, 1]);

		await driver.input("d", {
			kind: "wheel",
			x: 100,
			y: 300,
			deltaX: 0,
			deltaY: 500,
		});
		await until(async () => ((await evaluate("d", "scrollY")) as number) > 0);
		await driver.stop("d");
	});

	it("taps and scrolls what is under the pointer on a zoomed-out page", async () => {
		await driver.start(
			{ id: "z", startUrl: OLD_PAGE, device: PIXEL_7 } as Screen,
			() => {},
		);
		await until(
			async () =>
				(await evaluate("z", "!!document.getElementById('b')").catch(
					() => false,
				)) === true,
		);
		let scale = 0;
		const off = driver.stream("z", (f) => {
			scale = f.metadata.pageScaleFactor;
		});
		await until(() => scale > 0 && scale < 1);
		for (const type of ["mousePressed", "mouseReleased"] as const) {
			await driver.input("z", {
				kind: "mouse",
				type,
				x: 500 * scale,
				y: 450 * scale,
				button: "left",
				clickCount: 1,
				modifiers: 0,
			});
		}
		await until(
			async () => ((await evaluate("z", "window.c ?? 0")) as number) > 0,
		);
		// The wheel over the scroll box scrolls the box, not the page.
		await driver.input("z", {
			kind: "wheel",
			x: 550 * scale,
			y: 700 * scale,
			deltaX: 0,
			deltaY: 100,
		});
		await until(
			async () =>
				((await evaluate(
					"z",
					"document.getElementById('s').scrollTop",
				)) as number) > 0,
		);
		expect(await evaluate("z", "scrollY")).toBe(0);
		off();
		await driver.stop("z");
	});

	it("taps what is under the pointer on a zoomed-in page moved off its corner (#202)", async () => {
		await driver.start(
			{
				id: "i",
				startUrl: `data:text/html,<meta name=viewport content="width=device-width,initial-scale=2"><body style="margin:0;height:2000px" onclick="window.c=[event.clientX,event.clientY]">`,
				device: PIXEL_7,
			} as Screen,
			() => {},
		);
		let scale = 0;
		const off = driver.stream("i", (f) => {
			scale = f.metadata.pageScaleFactor;
		});
		// The first frames can come before the page's zoom.
		await until(() => scale === 2, 10_000);
		// The wheel moves the zoomed-in view across the page, once the page
		// takes it.
		const moved = async () =>
			((await evaluate("i", "visualViewport.offsetTop")) as number) > 0;
		for (const end = Date.now() + 5000; !(await moved()); await sleep(200)) {
			if (Date.now() > end) throw new Error("the view never moved");
			await driver.input("i", {
				kind: "wheel",
				x: 100,
				y: 100,
				deltaX: 120,
				deltaY: 150,
			});
		}
		const [left, top] = (await evaluate(
			"i",
			"[visualViewport.offsetLeft, visualViewport.offsetTop]",
		)) as number[];
		expect(left).toBeGreaterThan(0);
		for (const type of ["mousePressed", "mouseReleased"] as const) {
			await driver.input("i", {
				kind: "mouse",
				type,
				x: 40,
				y: 60,
				button: "left",
				clickCount: 1,
				modifiers: 0,
			});
		}
		await until(async () => (await evaluate("i", "window.c")) !== undefined);
		// The page point under the pointer: where the view is, plus the frame's
		// point at the page's zoom.
		expect(await evaluate("i", "window.c")).toEqual([
			left + 40 / scale,
			top + 60 / scale,
		]);
		off();
		await driver.stop("i");
	});

	it("a popup on a phone screen is a phone page too, and gets taps", async () => {
		// A tap on the page opens one popup; the page keeps it as window.w.
		const opener = `data:text/html,<meta name=viewport content="width=device-width"><button style="width:100%;height:300px" onclick="if(!window.w){window.w=open('','','width=600,height=400');w.document.write('<meta name=viewport content=width=device-width><button ontouchstart=window.t=1 onclick=window.c=1 style=width:200px;height:80px>tap</button>')}">open</button>`;
		await driver.start(
			{ id: "o", startUrl: opener, device: PIXEL_7 } as Screen,
			() => {},
		);
		const tap = async (x: number, y: number) => {
			for (const type of ["mousePressed", "mouseReleased"] as const) {
				await driver.input("o", {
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
		await until(async () => {
			await tap(100, 100);
			return (await evaluate("o", "!!window.w").catch(() => false)) === true;
		});
		// The popup gets the phone's page, not the 600x400 it asked for.
		await until(
			async () => (await evaluate("o", "window.w.innerWidth")) === 412,
		);
		// The view moves to the popup right after it is set up; until then a
		// tap can land on the page behind it.
		await until(async () => {
			await tap(50, 30);
			return (await evaluate("o", "window.w.c")) === 1;
		});
		expect(await evaluate("o", "window.w.t")).toBe(1);
		await driver.stop("o");
	});

	for (const [id, device] of [
		["u", PIXEL_7],
		["x", undefined],
	] as const) {
		it(`a popup and a new tab make their first request as the ${device ? "device" : "desktop"} screen`, async () => {
			// The first User-Agent each path gets.
			const seen: Record<string, string | undefined> = {};
			const site = createServer((req, res) => {
				const path = req.url ?? "";
				seen[path] ??= req.headers["user-agent"];
				res.setHeader("content-type", "text/html");
				res.end(
					"<meta name=viewport content=width=device-width><a id=a href=/tab target=_blank style=display:block;height:300px>tab</a>",
				);
			});
			site.listen(0, "127.0.0.1");
			await new Promise((r) => site.once("listening", r));
			const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
			try {
				await driver.start({ id, startUrl: url, device } as Screen, () => {});
				const page = agent(id);
				let sessionId = "";
				await until(async () => {
					const { targetInfos } = await page.send<{
						targetInfos: { targetId: string; url: string }[];
					}>("Target.getTargets");
					const t = targetInfos.find((t) => t.url === url);
					if (!t) return false;
					({ sessionId } = await page.send<{ sessionId: string }>(
						"Target.attachToTarget",
						{ targetId: t.targetId, flatten: true },
					));
					return true;
				});
				await until(async () => {
					const { result } = await page.send<{ result: { value: unknown } }>(
						"Runtime.evaluate",
						{
							expression: "!!document.getElementById('a')",
							returnByValue: true,
						},
						sessionId,
					);
					return result.value === true;
				});
				// A person's click on the link opens a new tab.
				for (const type of ["mousePressed", "mouseReleased"] as const) {
					await driver.input(id, {
						kind: "mouse",
						type,
						x: 50,
						y: 50,
						button: "left",
						clickCount: 1,
						modifiers: 0,
					});
				}
				await page.send(
					"Runtime.evaluate",
					{ expression: "open('/popup')", userGesture: true },
					sessionId,
				);
				// A context the agent makes isn't emulated, but has the device's user
				// agent unless the agent sets its own.
				const { browserContextId } = await page.send<{
					browserContextId: string;
				}>("Target.createBrowserContext");
				await page.send("Target.createTarget", {
					url: `${url}context`,
					browserContextId,
				});
				await until(
					() => !!seen["/popup"] && !!seen["/tab"] && !!seen["/context"],
				);
				page.close();
				// The screen's own page is the device's from the start.
				const ua = device?.userAgent ?? seen["/"];
				expect(seen["/"]).toBe(ua);
				expect(seen["/popup"]).toBe(ua);
				expect(seen["/tab"]).toBe(ua);
				expect(seen["/context"]).toBe(ua);
				await driver.stop(id);
			} finally {
				site.close();
			}
		});
	}

	it("reports a page's failed loads from the start, and not its console (ADR 0041)", async () => {
		const events: PageEvent[] = [];
		await driver.start(
			screen(
				"e",
				"data:text/html,<img src=http://127.0.0.1:1/x.png><script>console.error('quiet');throw new Error('quiet too')</script>",
			),
			() => {},
			(e) => events.push(e),
		);
		await until(() => events.length > 0);
		await sleep(500);
		expect(events).toEqual([
			{
				kind: "network",
				message:
					"Failed to load resource: net::ERR_UNSAFE_PORT (http://127.0.0.1:1/x.png)",
			},
		]);
		await driver.stop("e");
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

	it("comes back to a crashed page once it is reloaded (#203)", async () => {
		await driver.start(screen("y"), () => {});
		const off = driver.stream("y", () => {});
		const cdp = agent("y");
		try {
			const page = async (url?: string) => {
				const { targetId } = url
					? await cdp.send<{ targetId: string }>("Target.createTarget", {
							url,
						})
					: ((
							await cdp.send<{
								targetInfos: { targetId: string; type: string }[];
							}>("Target.getTargets")
						).targetInfos.find((t) => t.type === "page") as {
							targetId: string;
						});
				const { sessionId } = await cdp.send<{ sessionId: string }>(
					"Target.attachToTarget",
					{ targetId, flatten: true },
				);
				return sessionId;
			};
			const first = await page();
			const second = await page(PAGE);
			const typed = async (sessionId: string) =>
				(
					await cdp.send<{ result: { value: string } }>(
						"Runtime.evaluate",
						{
							expression: "document.getElementById('i').value",
							returnByValue: true,
						},
						sessionId,
					)
				).result.value;
			/** Types until the text reaches the page of `sessionId`: the one in the live view. */
			const reaches = async (sessionId: string) => {
				await cdp.send(
					"Runtime.evaluate",
					{ expression: "document.getElementById('i').value=''" },
					sessionId,
				);
				for (const end = Date.now() + 5000; !(await typed(sessionId)); ) {
					if (Date.now() > end) throw new Error("text never reached the page");
					await driver.input("y", { kind: "text", text: "x" });
					await sleep(100);
				}
			};
			await reaches(second);
			// Crashed, the newest page leaves the live view to the one before it.
			// Page.crash never answers.
			cdp.send("Page.crash", {}, second).catch(() => {});
			await reaches(first);
			// Reloaded, it comes back.
			await cdp.send("Page.reload", {}, second);
			await until(async () => (await typed(second).catch(() => "")) === "");
			await reaches(second);
		} finally {
			off();
			cdp.close();
			await driver.stop("y");
		}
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

	// Before Chromium has launched, and while it attaches.
	it.each([10, 100, 250])(
		"stop %i ms into a start returns once no Chromium and no profile are left",
		async (ms) => {
			const id = `s${ms}`;
			const exits: unknown[] = [];
			const started = driver.start(screen(id), (c) => exits.push(c));
			started.catch(() => {});
			await sleep(ms);
			await driver.stop(id);
			expect(pids(id)).toBe("");
			expect(existsSync(profile(id))).toBe(false);
			expect(exits).toEqual([]);
		},
	);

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
