import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { type AddressInfo, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Screen } from "@screenfarm/core";
import { WebDriver } from "@screenfarm/driver-web";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Runs the built server and real Chromiums. verify.sh finds one; elsewhere set CHROMIUM_PATH.
const chromiumPath = process.env.CHROMIUM_PATH ?? "";
const serverMain = join(import.meta.dirname, "../../server/dist/index.js");
const KEY = "e2e-key-0123456789abcdef0123456789abcdef";
/**
 * Where the screen's input sits. The page is 1280 wide, but how tall depends
 * on the Chromium build (600 on some, 800 on others), so the input stays in
 * the lower part of a 600 px page.
 */
const INPUT = { x: 1220, y: 540 };
const dataDir = mkdtempSync(join(tmpdir(), "sf-viewer-"));
// Opens the viewer pages, like a person's browser would.
const browser = new WebDriver({ chromiumPath, dataDir });
const pages: string[] = [];
/** CDP clients to close before the browsers stop. */
const clients: (() => void)[] = [];

// biome-ignore lint/suspicious/noExplicitAny: test reads arbitrary JSON.
type Json = any;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean) {
	let last: T | undefined;
	for (const end = Date.now() + 20_000; Date.now() < end; await sleep(100)) {
		last = await read();
		if (ok(last)) return last;
	}
	throw new Error(`timed out, last value: ${JSON.stringify(last)}`);
}

/**
 * A minimal CDP client: on the built-in WebSocket for a server's connect_url,
 * or on a local screen's Unix socket of NUL-ended JSON (ADR 0025).
 */
function cdp(url: string) {
	return new Promise<{
		send: (
			method: string,
			params?: object,
			sessionId?: string,
		) => Promise<Json>;
		close: () => void;
	}>((resolve, reject) => {
		const pending = new Map<number, (m: Json) => void>();
		let id = 0;
		const onText = (text: string) => {
			const m = JSON.parse(text);
			pending.get(m.id)?.(m);
			pending.delete(m.id);
		};
		const ready = (write: (text: string) => void, close: () => void) =>
			resolve({
				send: (method, params = {}, sessionId) =>
					new Promise((ok, fail) => {
						pending.set(++id, (m) =>
							m.error ? fail(new Error(m.error.message)) : ok(m.result),
						);
						write(JSON.stringify({ id, method, params, sessionId }));
					}),
				close,
			});
		if (url.startsWith("/")) {
			const socket = connect(url);
			socket.setEncoding("utf8");
			let buffered = "";
			socket.on("data", (chunk: string) => {
				buffered += chunk;
				for (
					let end = buffered.indexOf("\0");
					end !== -1;
					end = buffered.indexOf("\0")
				) {
					onText(buffered.slice(0, end));
					buffered = buffered.slice(end + 1);
				}
			});
			socket.on("error", () => reject(new Error(`cdp: ${url}`)));
			socket.on("connect", () =>
				ready(
					(text) => socket.write(`${text}\0`),
					() => socket.destroy(),
				),
			);
			return;
		}
		const ws = new WebSocket(url);
		ws.onmessage = (e) => onText(String(e.data));
		ws.onerror = () => reject(new Error(`cdp: ${url}`));
		ws.onopen = () =>
			ready(
				(text) => ws.send(text),
				() => ws.close(),
			);
	});
}

/** The first page behind a DevTools socket, with `evaluate` and `send`. */
async function attach(url: string) {
	const client = await cdp(url);
	const { targetInfos } = await client.send("Target.getTargets");
	const page = targetInfos.find((t: Json) => t.type === "page");
	const { sessionId } = await client.send("Target.attachToTarget", {
		targetId: page.targetId,
		flatten: true,
	});
	const send = (method: string, params?: object) =>
		client.send(method, params, sessionId);
	const evaluate = async (expression: string) =>
		(await send("Runtime.evaluate", { expression, returnByValue: true })).result
			.value;
	return { send, evaluate, close: client.close };
}

/**
 * Opens `url` in its own Chromium, as a viewer would, with the browser's
 * language set to `locale` (not the host's, which may be anything).
 */
async function open(id: string, url: string, locale = "en-US") {
	await browser.start({ id, startUrl: "about:blank" } as Screen, () => {});
	pages.push(id);
	const page = await attach(browser.connectUrl(id));
	clients.push(page.close);
	await page.send("Emulation.setUserAgentOverride", {
		userAgent: await page.evaluate("navigator.userAgent"),
		acceptLanguage: locale,
	});
	await page.send("Page.navigate", { url });
	const text = (elementId: string) =>
		page.evaluate(
			`document.getElementById(${JSON.stringify(elementId)}).textContent`,
		);
	const canvasWidth = () =>
		page.evaluate("document.querySelector('canvas')?.width");
	return { ...page, text, canvasWidth };
}

let server: ChildProcess | undefined;
let base = "";
const api = async (
	method: string,
	path: string,
	token?: string,
	body?: unknown,
) => {
	const res = await fetch(base + path, {
		method,
		headers: token ? { authorization: `Bearer ${token}` } : {},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return res.json() as Promise<Json>;
};
const createRun = (startUrl: string, label?: string) =>
	api("POST", "/runs", KEY, {
		targets: [{ driver: "web", start_url: startUrl }],
		label,
	});
const state = async (run: Json) =>
	(await api("GET", `/runs/${run.id}`, run.token)).state;

beforeAll(async () => {
	if (!existsSync(chromiumPath) || !existsSync(serverMain)) return;
	const probe = createServer().listen(0, "127.0.0.1");
	await once(probe, "listening");
	const { port } = probe.address() as AddressInfo;
	probe.close();
	await once(probe, "close");
	server = spawn(process.execPath, [serverMain], {
		env: {
			...process.env,
			PORT: String(port),
			MAX_WEB_SCREENS: "1",
			SCREENFARM_API_KEY: KEY,
			CHROMIUM_PATH: chromiumPath,
		},
		stdio: "inherit",
	});
	base = `http://localhost:${port}`;
	await until(
		() =>
			fetch(`${base}/healthz`).then(
				(r) => r.ok,
				() => false,
			),
		(ok) => ok,
	);
});

afterAll(async () => {
	for (const close of clients) close();
	await Promise.all(pages.map((id) => browser.stop(id)));
	if (server) {
		server.kill("SIGTERM");
		if (server.exitCode === null) await once(server, "exit");
	}
	rmSync(dataDir, { recursive: true, force: true });
});

describe("viewer pages against the real server", { timeout: 30_000 }, () => {
	it("needs CHROMIUM_PATH and a built server", () => {
		expect(existsSync(chromiumPath), `CHROMIUM_PATH=${chromiumPath}`).toBe(
			true,
		);
		expect(existsSync(serverMain), `${serverMain}: run npm run build`).toBe(
			true,
		);
	});

	const runs: Json = {};

	it("shows a queued run's control page, which starts by itself and the agent goes to work", async () => {
		const a = await createRun("data:text/html,<p>run A</p>");
		await until(
			() => state(a),
			(s) => s === "running",
		);
		// A small input far from the origin, and no autofocus: typing only lands
		// if the click is scaled to the right spot.
		const b = await createRun(
			// Enter adds "!", so a test sees which Enters reach the screen.
			`data:text/html,<input id=i onkeydown="if(event.key==='Enter')this.value+='!'" style="position:absolute;left:${INPUT.x}px;top:${INPUT.y}px;width:24px">`,
			"alice",
		);
		expect(b.state).toBe("queued");
		runs.b = b;

		const board = await open("control-b", b.control_url);
		runs.page = board;
		await until(
			() => board.text("status"),
			(t) => t === "Waiting for a free screen (1st in line)",
		);
		// The token left the address bar.
		expect(await board.evaluate("location.href")).not.toContain("token");
		// No frame yet: a placeholder that says why, not a black canvas.
		expect(
			await board.evaluate(`[...document.querySelectorAll("figure")].map((f) => ({
				placeholder: f.querySelector(".placeholder")?.hidden === false
					? f.querySelector(".placeholder").textContent
					: null,
				canvasHidden: f.querySelector("canvas").hidden,
				label: f.querySelector("figcaption").textContent,
				title: f.querySelector("figcaption").title,
			}))`),
		).toEqual([
			{
				placeholder: "Waiting for a screen…",
				canvasHidden: true,
				label: "Screen",
				title: b.screens[0].id,
			},
		]);
		// Record every status the page shows from here on.
		await board.evaluate(`
			window.seen = [];
			const status = document.getElementById("status");
			new MutationObserver(() => seen.push(status.textContent))
				.observe(status, { childList: true, characterData: true, subtree: true });
		`);

		await api("POST", `/runs/${a.id}/complete`, a.token);
		await until(
			() => board.text("status"),
			(t) => t === "The agent is working",
		);
		await until(board.canvasWidth, (w) => w === 1280);
		expect(
			await board.evaluate(
				"[document.querySelector('.placeholder').hidden, document.querySelector('canvas').hidden]",
			),
		).toEqual([true, false]);
		const seen: string[] = await board.evaluate("window.seen");
		expect(seen.indexOf("Starting the screen")).toBeGreaterThanOrEqual(0);
		expect(seen.indexOf("Starting the screen")).toBeLessThan(
			seen.indexOf("The agent is working"),
		);
	});

	it("switches to the person on their first input, and back to the agent on resume", async () => {
		const b = runs.b;
		const control = runs.page;
		await api("POST", `/runs/${b.id}/needs-human`, b.token, {
			reason: "type hi",
		});
		await until(
			() => control.text("status"),
			(t) => t === "The agent needs help",
		);
		expect(await control.text("reason")).toContain("type hi");

		/** Clicks the screen's input through the canvas. */
		const clickInput = async () => {
			const rect = await control.evaluate(`(() => {
				const canvas = document.querySelector("canvas");
				canvas.scrollIntoView({ block: "end" });
				const r = canvas.getBoundingClientRect();
				// The canvas holds one page pixel per pixel, so its size is the page's.
				return { left: r.left, top: r.top, width: r.width, height: r.height,
					pageWidth: canvas.width, pageHeight: canvas.height };
			})()`);
			// Near the right edge, past the text, so the caret goes to the end.
			const x = rect.left + (rect.width * (INPUT.x + 20)) / rect.pageWidth;
			const y = rect.top + (rect.height * (INPUT.y + 8)) / rect.pageHeight;
			for (const type of ["mousePressed", "mouseReleased"]) {
				await control.send("Input.dispatchMouseEvent", {
					type,
					x,
					y,
					button: "left",
					clickCount: 1,
				});
			}
		};
		/** Clicks the screen's input, then types `text`. */
		const typeIntoScreen = async (text: string) => {
			await clickInput();
			for (const ch of text) {
				const key = { key: ch, code: `Key${ch.toUpperCase()}` };
				await control.send("Input.dispatchKeyEvent", {
					type: "keyDown",
					text: ch,
					...key,
				});
				await control.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
			}
		};
		/** Waits until the screen's input holds `want`, read through connect_url. */
		const screenValue = async (want: string) => {
			const screen = await attach(b.connect_url);
			try {
				await until(
					() => screen.evaluate("document.getElementById('i').value"),
					(v) => v === want,
				);
			} finally {
				screen.close();
			}
		};
		const hint = (): Promise<string> =>
			control.evaluate("document.querySelector('.hint').textContent");

		// No control buttons, only End: the page says what touching the screen does.
		expect(
			await control.evaluate(
				"[...document.querySelectorAll('button')].filter((b) => b.checkVisibility()).map((b) => b.id)",
			),
		).toEqual(["end-run"]);
		await until(hint, (t) => t === "Click or type on the screen to help.");
		// The text field is for touch screens only.
		expect(
			await control.evaluate("document.getElementById('send-text').hidden"),
		).toBe(true);

		await until(control.canvasWidth, (w) => w === 1280);
		await typeIntoScreen("hi");
		await screenValue("hi");
		await until(
			() => control.text("status"),
			(t) => t === "A person is working",
		);
		await until(
			hint,
			(t) =>
				t.startsWith("The agent waits until it gets a new instruction.") &&
				t.includes("Ctrl+Esc"),
		);
		// The run says a person is working, with no reason of its own.
		expect(await api("GET", `/runs/${b.id}`, b.token)).toMatchObject({
			state: "needs_human",
			screens: [{ lease: { holder: "human" } }],
		});

		// Ctrl+Esc leaves the screen without typing into it.
		const esc = { key: "Escape", code: "Escape", modifiers: 2 };
		await control.send("Input.dispatchKeyEvent", { type: "keyDown", ...esc });
		await control.send("Input.dispatchKeyEvent", { type: "keyUp", ...esc });
		expect(
			await control.evaluate(
				"document.querySelector('figure').contains(document.activeElement)",
			),
		).toBe(false);
		await screenValue("hi");

		// A reload lands inside the 10s grace and keeps the screen: the token
		// survives in sessionStorage, though not in the address bar.
		await control.evaluate("window.beforeReload = true");
		await control.send("Page.reload");
		await until(
			() =>
				control.evaluate(
					"window.beforeReload === undefined && document.getElementById('status').textContent",
				),
			(t) => t === "A person is working",
		);
		expect(await control.evaluate("location.href")).not.toContain("token");
		expect(
			await control.evaluate("document.getElementById('notice').hidden"),
		).toBe(true);
		await until(control.canvasWidth, (w) => w === 1280);
		await typeIntoScreen("j");
		await screenValue("hij");

		// A paste on the screen types the clipboard's text.
		await control.evaluate(`
			const data = new DataTransfer();
			data.setData("text/plain", "k");
			document.querySelector("canvas").dispatchEvent(
				new ClipboardEvent("paste", { clipboardData: data, bubbles: true }),
			);
		`);
		await screenValue("hijk");

		// So does the text field, for a phone's keyboard.
		await control.evaluate(`
			document.getElementById("text").value = "lm";
			document.getElementById("send-text").requestSubmit();
		`);
		await screenValue("hijklm");
		expect(
			await control.evaluate("document.getElementById('text').value"),
		).toBe("");

		// Korean through an IME: the letter being composed shows on the screen,
		// then the finished letter replaces it. Keys an IME takes have keyCode 229.
		await clickInput();
		const imeKey = async (key: string, during: () => Promise<unknown>) => {
			const ev = { key, windowsVirtualKeyCode: 229 };
			await control.send("Input.dispatchKeyEvent", { type: "keyDown", ...ev });
			await during();
			await control.send("Input.dispatchKeyEvent", { type: "keyUp", ...ev });
		};
		const compose = (text: string) =>
			imeKey(text, () =>
				control.send("Input.imeSetComposition", {
					text,
					selectionStart: text.length,
					selectionEnd: text.length,
				}),
			);
		await compose("ㅎ");
		await compose("하");
		await screenValue("hijklm하");
		await compose("한");
		// The first Enter only finishes the letter; the second reaches the screen.
		await imeKey("Enter", () =>
			control.send("Input.insertText", { text: "한" }),
		);
		await screenValue("hijklm한");
		const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
		await control.send("Input.dispatchKeyEvent", { type: "keyDown", ...enter });
		await control.send("Input.dispatchKeyEvent", { type: "keyUp", ...enter });
		await screenValue("hijklm한!");
		// A click on the screen mid-letter finishes it once.
		await compose("하");
		await typeIntoScreen("o");
		await screenValue("hijklm한!하o");
		// An erased letter leaves nothing behind.
		await compose("ㅎ");
		await screenValue("hijklm한!하oㅎ");
		await compose("");
		await screenValue("hijklm한!하o");

		// The program gives the screen back, as on a new instruction.
		await api("POST", `/runs/${b.id}/resume`, b.token);
		await until(
			() => control.text("status"),
			(t) => t === "The agent is working",
		);
		await until(
			hint,
			(t) =>
				t ===
				"If you click or type on the screen, the agent stops and waits for you.",
		);

		// Touching the screen while the agent works pauses the run again.
		await typeIntoScreen("n");

		await until(
			() => state(b),
			(s) => s === "needs_human",
		);
		await until(
			() => control.text("status"),
			(t) => t === "A person is working",
		);
		await api("POST", `/runs/${b.id}/resume`, b.token);
		await until(
			() => control.text("status"),
			(t) => t === "The agent is working",
		);
	});

	it("moves a link to the page that opened it last; the first page says so and stays put", async () => {
		const b = runs.b;
		const first = runs.page;
		const second = await open("control-b-second", b.control_url);
		await until(
			() => first.text("notice"),
			(t) =>
				t ===
				"This link was opened in another tab or browser. Reload this page to use it here.",
		);
		// Longer than the page's 2s retry: neither page takes the session back.
		await sleep(3000);
		expect(await first.text("notice")).toBe(
			"This link was opened in another tab or browser. Reload this page to use it here.",
		);
		expect(
			await second.evaluate("document.getElementById('notice').hidden"),
		).toBe(true);
		expect(await second.text("status")).toBe("The agent is working");
		runs.page = second;
	});

	it("turns a second person away from a screen in use, and tells them who has it", async () => {
		const b = runs.b;
		const { url } = await api("POST", `/runs/${b.id}/links`, b.token, {
			screen_id: b.screens[0].id,
			name: "bob",
		});
		const bob = await open("control-b-bob", url);
		await until(
			() => bob.text("notice"),
			(t) =>
				t === "alice is using this screen. Reload the page to try again later.",
		);
		// Nothing of the screen reaches them.
		expect(
			await bob.evaluate("document.querySelectorAll('canvas').length"),
		).toBe(0);
		// Longer than the page's 2s retry: it doesn't try again by itself.
		await sleep(3000);
		expect(await bob.text("notice")).toBe(
			"alice is using this screen. Reload the page to try again later.",
		);
		await until(
			() => runs.page.text("status"),
			(t) => t === "The agent is working",
		);
	});

	it("dims the screen once the run has ended", async () => {
		const b = runs.b;
		const page = runs.page;
		await until(page.canvasWidth, (w) => w === 1280);
		const ended = () =>
			page.evaluate(
				"document.getElementById('screens').classList.contains('ended')",
			);
		expect(await ended()).toBe(false);
		await api("POST", `/runs/${b.id}/complete`, b.token);
		await until(
			() => page.text("status"),
			(t) => t === "Finished",
		);
		expect(await ended()).toBe(true);
	});

	it("speaks Korean to a browser set to Korean, English to one set to English", async () => {
		const c = await createRun("data:text/html,<p>run C</p>");
		// The only screen goes to C, so D waits in line.
		const d = await createRun("data:text/html,<p>run D</p>");
		const lang = (page: { evaluate: (e: string) => Promise<Json> }) =>
			page.evaluate("document.documentElement.lang");
		const ko = await open("control-c-ko", c.control_url, "ko-KR");
		await until(
			() => ko.text("status"),
			(t) => t === "AI가 진행 중이에요",
		);
		expect(await lang(ko)).toBe("ko");
		const en = await open("control-d-en", d.control_url, "en-US");
		await until(
			() => en.text("status"),
			(t) => t === "Waiting for a free screen (1st in line)",
		);
		expect(await lang(en)).toBe("en");
		await api("DELETE", `/runs/${d.id}`, d.token);
		await api("DELETE", `/runs/${c.id}`, c.token);
	});

	it("ends the run from the End button, only once the person confirms", async () => {
		const e = await createRun("data:text/html,<p>run E</p>");
		const page = await open("control-e", e.control_url);
		const shown = () =>
			page.evaluate("!document.getElementById('end-run').hidden");
		await until(
			() => page.text("status"),
			(t) => t === "The agent is working",
		);
		expect(await shown()).toBe(true);
		const press = (answer: boolean) =>
			page.evaluate(
				`window.confirm = () => ${answer}; document.getElementById('end-run').click()`,
			);

		const version = async () =>
			(await api("GET", `/runs/${e.id}`, e.token)).version;
		const before = await version();
		await press(false);
		await sleep(500);
		// Any change to the run would have bumped its version.
		expect(await version()).toBe(before);

		await press(true);
		await until(
			() => page.text("status"),
			(t) => t === "Ended by a person",
		);
		expect(await state(e)).toBe("ended_by_human");
		expect(await shown()).toBe(false);
	});
});
