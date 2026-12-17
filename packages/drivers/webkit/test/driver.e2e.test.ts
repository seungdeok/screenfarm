import { existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Frame, InputEvent, PageEvent, Screen } from "@screenfarm/core";
import { webkit } from "playwright-core";
import { afterAll, describe, expect, it } from "vitest";
import { findDevice, WebKitDriver } from "../src/index.js";

// Runs a real WebKit, which crashes on launch on macOS 14 here: run it in the
// WebKit image (PLAYWRIGHT_BROWSERS_PATH=/ms-playwright). Skipped elsewhere.
const canRun =
	process.platform === "linux" && existsSync(webkit.executablePath());

const driver = new WebKitDriver();
const used = new Set<string>();
afterAll(async () => {
	// Also covers tests that failed before their own stop().
	await Promise.all([...used].map((id) => driver.stop(id)));
});

const PAGE = "data:text/html,<input id=i autofocus>";
const screen = (id: string, startUrl = PAGE, device?: string) => {
	used.add(id);
	return {
		id,
		startUrl,
		device: device ? findDevice(device) : undefined,
	} as Screen;
};
/** A page with no viewport tag: a phone lays it out at 980px and shows it zoomed out, like most older sites. A button and a scroll box sit away from the origin. */
const OLD_PAGE = `data:text/html,<body style="height:3000px;width:900px;margin:0"><button id=b style="position:absolute;left:400px;top:400px;width:200px;height:100px" onclick="window.c=(window.c||0)+1">tap</button><div id=s style="position:absolute;left:400px;top:600px;width:300px;height:200px;overflow:auto"><div style="height:2000px"></div></div>`;
/** A tall phone page that counts touches and clicks on its button. */
const PHONE_PAGE = `data:text/html,<meta name=viewport content="width=device-width"><body style="height:3000px;margin:0"><button id=b style="width:200px;height:80px" ontouchstart="window.t=(window.t||0)+1" onclick="window.c=(window.c||0)+1">tap</button>`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean | Promise<boolean>, ms = 5000) => {
	for (const end = Date.now() + ms; !(await ok()); await sleep(50)) {
		if (Date.now() > end) throw new Error("timed out");
	}
};
/** Playwright's profile and artifacts directories. */
const profiles = () =>
	readdirSync(tmpdir()).filter((f) =>
		/^(playwright_webkitdev_profile|playwright-artifacts)-/.test(f),
	);
/** Pids of the WebKit browser processes. */
const browsers = () =>
	readdirSync("/proc")
		.filter((d) => /^\d+$/.test(d))
		.filter((d) => {
			try {
				return readFileSync(`/proc/${d}/cmdline`, "utf8").includes(
					"MiniBrowser",
				);
			} catch {
				return false;
			}
		})
		.map(Number);
/** Runs `fn` against the screen's page as an agent would, over its socket. */
const asAgent = async <T>(id: string, fn: string): Promise<T> => {
	const browser = await webkit.connect(driver.connectUrl(id));
	try {
		const page = browser.contexts()[0].pages()[0];
		return (await page.evaluate(fn)) as T;
	} finally {
		await browser.close();
	}
};
const press = async (id: string, key: string, modifiers = 0) => {
	for (const type of ["keyDown", "keyUp"] as const) {
		const e: InputEvent = { kind: "key", type, key, code: "", modifiers };
		await driver.input(id, e);
	}
};

describe.skipIf(!canRun)("webkit driver against a real WebKit", () => {
	it("starts on a socket, streams frames on demand, and stops cleanly", async () => {
		const before = profiles();
		const exits: unknown[] = [];
		await driver.start(screen("a"), (c) => exits.push(c));
		const created = profiles().filter((p) => !before.includes(p));
		expect(created).toHaveLength(2);
		expect(browsers()).toHaveLength(1);
		const socket = driver.connectUrl("a");
		expect(existsSync(socket)).toBe(true);

		const frames: Frame[] = [];
		const unsubscribe = driver.stream("a", (f) => frames.push(f));
		await until(() => frames.length > 0);
		expect(frames[0].metadata).toEqual({
			deviceWidth: 1280,
			deviceHeight: 800,
			offsetTop: 0,
			pageScaleFactor: 1,
		});
		unsubscribe();

		await driver.stop("a");
		expect(profiles().filter((p) => created.includes(p))).toEqual([]);
		expect(existsSync(socket)).toBe(false);
		expect(browsers()).toEqual([]);
		expect(exits).toEqual([]);
		// The unsubscribe of a stopped screen is harmless.
		unsubscribe();
	});

	it("types text, Hangul and edits with Backspace, arrows and Shift", async () => {
		await driver.start(screen("k"), () => {});
		await until(
			async () =>
				// The start URL may still be loading.
				(await asAgent<string>("k", "document.activeElement?.id").catch(
					() => "",
				)) === "i",
		);
		await driver.input("k", { kind: "text", text: "abc" });
		await press("k", "ArrowLeft");
		await press("k", "Backspace");
		await driver.input("k", { kind: "text", text: "한글" });
		await press("k", "Shift", 8);
		await press("k", "X", 8);
		expect(
			await asAgent<string>("k", "document.getElementById('i').value"),
		).toBe("a한글Xc");

		// The letter being composed shows, and the finished one replaces it.
		const value = () =>
			asAgent<string>("k", "document.getElementById('i').value");
		await driver.input("k", { kind: "composition", text: "ㅎ" });
		await driver.input("k", { kind: "composition", text: "하" });
		expect(await value()).toBe("a한글X하c");
		await driver.input("k", { kind: "text", text: "한" });
		expect(await value()).toBe("a한글X한c");
		// An erased letter leaves nothing behind.
		await driver.input("k", { kind: "composition", text: "ㅎ" });
		await driver.input("k", { kind: "composition", text: "" });
		expect(await value()).toBe("a한글X한c");
		await driver.input("k", { kind: "text", text: "!" });
		expect(await value()).toBe("a한글X한!c");
		await driver.stop("k");
	});

	it("starts as an iPhone 15: frames in CSS pixels, taps, and a wheel that scrolls", async () => {
		await driver.start(screen("i", PHONE_PAGE, "iPhone 15"), () => {});
		await until(
			async () =>
				(await asAgent<boolean>("i", "!!document.getElementById('b')").catch(
					() => false,
				)) === true,
		);
		expect(
			await asAgent("i", "[innerWidth, innerHeight, devicePixelRatio]"),
		).toEqual([393, 659, 3]);

		const frames: Frame[] = [];
		const off = driver.stream("i", (f) => frames.push(f));
		await until(() => frames.length > 0);
		expect(frames[0].metadata).toMatchObject({
			deviceWidth: 393,
			deviceHeight: 659,
		});
		off();

		for (const type of ["mousePressed", "mouseReleased"] as const) {
			await driver.input("i", {
				kind: "mouse",
				type,
				x: 50,
				y: 30,
				button: "left",
				clickCount: 1,
				modifiers: 0,
			});
		}
		await until(async () => (await asAgent<number>("i", "window.c ?? 0")) > 0);
		expect(await asAgent("i", "[window.t, window.c]")).toEqual([1, 1]);

		await driver.input("i", {
			kind: "wheel",
			x: 100,
			y: 300,
			deltaX: 0,
			deltaY: 500,
		});
		await until(async () => (await asAgent<number>("i", "scrollY")) > 0);
		await driver.stop("i");
	});

	it("taps and scrolls what is under the pointer on a zoomed-out page", async () => {
		await driver.start(screen("z", OLD_PAGE, "iPhone 15"), () => {});
		await until(
			async () =>
				(await asAgent<boolean>("z", "!!document.getElementById('b')").catch(
					() => false,
				)) === true,
		);
		// WebKit's frames don't carry the page's zoom, so ask the page.
		const scale = await asAgent<number>("z", "visualViewport.scale");
		expect(scale).toBeLessThan(1);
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
			async () => ((await asAgent("z", "window.c ?? 0")) as number) > 0,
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
				((await asAgent(
					"z",
					"document.getElementById('s').scrollTop",
				)) as number) > 0,
		);
		expect(await asAgent("z", "scrollY")).toBe(0);
		await driver.stop("z");
	});

	it("a popup on a phone screen is a phone page too, and gets taps", async () => {
		// A tap on the page opens one popup; the page keeps it as window.w.
		const opener = `data:text/html,<meta name=viewport content="width=device-width"><button style="width:100%;height:300px" onclick="if(!window.w){window.w=open('','','width=600,height=400');w.document.write('<meta name=viewport content=width=device-width><button ontouchstart=window.t=1 onclick=window.c=1 style=width:200px;height:80px>tap</button>')}">open</button>`;
		await driver.start(screen("o", opener, "iPhone 15"), () => {});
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
			return await asAgent<boolean>("o", "!!window.w").catch(() => false);
		});
		// The popup gets the phone's page, not the 600x400 it asked for.
		await until(
			async () => (await asAgent<number>("o", "window.w.innerWidth")) === 393,
		);
		expect(await asAgent("o", "window.w.ontouchstart === null")).toBe(true);
		// The view moves to the popup once it opens; until then a tap can land
		// on the page behind it.
		await until(async () => {
			await tap(50, 30);
			return (await asAgent<number>("o", "window.w.c ?? 0")) === 1;
		});
		expect(await asAgent("o", "window.w.t")).toBe(1);
		await driver.stop("o");
	});

	it("denies downloads, so a page can't write files", async () => {
		const before = profiles();
		const link =
			"data:text/html,<a id=d href='data:text/plain,hi' download='x.txt' style='position:absolute;left:0;top:0;width:200px;height:200px'>get</a>";
		await driver.start(screen("d", link), () => {});
		const artifacts = profiles().filter(
			(p) => !before.includes(p) && p.startsWith("playwright-artifacts"),
		);
		expect(artifacts).toHaveLength(1);
		for (const type of ["mousePressed", "mouseReleased"] as const) {
			await driver.input("d", {
				kind: "mouse",
				type,
				x: 50,
				y: 50,
				button: "left",
				clickCount: 1,
				modifiers: 0,
			});
		}
		await sleep(1000);
		expect(readdirSync(join(tmpdir(), artifacts[0]))).toEqual([]);
		await driver.stop("d");
	});

	it("reports a page's console errors and uncaught exceptions from the start (ADR 0041)", async () => {
		const events: PageEvent[] = [];
		await driver.start(
			screen(
				"e",
				"data:text/html,<script>console.log('fine');console.error('bad');throw new Error('boom')</script>",
			),
			() => {},
			(e) => events.push(e),
		);
		await until(() => events.length > 1);
		expect(events).toEqual([
			{ kind: "console", message: "bad" },
			{ kind: "exception", message: "Error: boom" },
		]);
		await driver.stop("e");
	});

	it("a subscriber that throws doesn't stop the others", async () => {
		await driver.start(
			screen(
				"t",
				"data:text/html,<p id=p></p><script>setInterval(()=>p.textContent=Date.now(),30)</script>",
			),
			() => {},
		);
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
		const before = profiles();
		const exits: unknown[] = [];
		await driver.start(screen("c"), (c) => exits.push(c));
		const created = profiles().filter((p) => !before.includes(p));
		for (const pid of browsers()) process.kill(pid, "SIGKILL");
		await until(() => exits.length === 1);
		await until(() => !profiles().some((p) => created.includes(p)));
		expect(() => driver.connectUrl("c")).toThrow(/not running/);
	});

	// While WebKit launches, and while its context and page are made.
	it.each([0, 40, 80])(
		"stop %i ms into a start returns once no WebKit and no profile are left",
		async (ms) => {
			const id = `s${ms}`;
			const before = profiles();
			const exits: unknown[] = [];
			driver.start(screen(id), (c) => exits.push(c)).catch(() => {});
			await sleep(ms);
			await driver.stop(id);
			expect(browsers()).toEqual([]);
			expect(profiles().filter((p) => !before.includes(p))).toEqual([]);
			expect(exits).toEqual([]);
		},
	);

	it("follows a popup the page opens, and goes back when it closes", async () => {
		// A static page with an input and a button that opens an animated popup.
		const opener = `data:text/html,<input id=i style=width:100px><button style=position:absolute;top:100px;width:100%;height:600px onclick="w=window.open('about:blank');w.document.write('<input id=i style=width:100px><p id=p></p><script>setInterval(()=>p.textContent=Date.now(),30)</script>')">open</button>`;
		const exits: unknown[] = [];
		await driver.start(screen("w", opener), (c) => exits.push(c));
		const frames: Frame[] = [];
		const off = driver.stream("w", (f) => frames.push(f));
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
		await until(async () =>
			asAgent<boolean>("w", "!!document.querySelector('button')").catch(
				() => false,
			),
		);
		await click(640, 400);

		// The live view shows the popup now: its animation streams frames.
		const before = frames.length;
		await until(() => frames.length > before + 5);
		await click(20, 10);
		await driver.input("w", { kind: "text", text: "hi" });
		expect(
			await asAgent<string>("w", "w.document.getElementById('i').value"),
		).toBe("hi");

		// Closing the popup brings back the screen's page, and its input.
		await asAgent("w", "w.close()");
		await until(
			async () => (await asAgent<number>("w", "w.closed ? 1 : 0")) === 1,
		);
		await sleep(500);
		const shown = frames.length;
		await click(20, 10);
		await driver.input("w", { kind: "text", text: "back" });
		// The typing changes the first page, so its frames come again.
		await until(() => frames.length > shown);
		expect(
			await asAgent<string>("w", "document.getElementById('i').value"),
		).toBe("back");
		off();
		expect(exits).toEqual([]);
		await driver.stop("w");
	});
});
