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
/** Where the screen's input sits, in its 1280x800 page. */
const INPUT = { x: 1220, y: 740 };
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
const createRun = (startUrl: string) =>
	api("POST", "/runs", KEY, {
		targets: [{ driver: "web", start_url: startUrl }],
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

	it("shows a queued run's board, which starts by itself and the agent goes to work", async () => {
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
		);
		expect(b.state).toBe("queued");
		runs.b = b;

		const board = await open("board-b", b.board_url);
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

	it("takes control on the /c page, types into the screen, and Done resumes the run", async () => {
		const b = runs.b;
		await api("POST", `/runs/${b.id}/needs-human`, b.token, {
			reason: "type hi",
		});
		const control = await open("control-b", b.control_url);
		await until(
			() => control.text("status"),
			(t) => t === "The agent needs help",
		);
		expect(await control.text("reason")).toContain("type hi");
		// A view link can't help, and says so; the control page doesn't need to.
		const watcher = await open("view-b-asking", b.view_url);
		await until(
			() => watcher.text("watch-only"),
			(t) => t === "This link can only watch. To help, open the control link.",
		);
		expect(
			await control.evaluate("document.getElementById('watch-only').hidden"),
		).toBe(true);
		// Leave, so it isn't counted as watching in the tests after this one.
		await watcher.send("Page.navigate", { url: "about:blank" });

		/** Clicks the screen's input through the canvas. */
		const clickInput = async () => {
			const rect = await control.evaluate(`(() => {
				const canvas = document.querySelector("canvas");
				canvas.scrollIntoView({ block: "end" });
				return canvas.getBoundingClientRect().toJSON();
			})()`);
			// Near the right edge, past the text, so the caret goes to the end.
			const x = rect.left + (rect.width * (INPUT.x + 20)) / 1280;
			const y = rect.top + (rect.height * (INPUT.y + 8)) / 800;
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
		const holdsControl = () =>
			until(
				() =>
					control.evaluate(
						"document.getElementById('take').hidden && !document.getElementById('done').hidden && document.getElementById('release').hidden",
					),
				(held) => held === true,
			);

		const hint = () =>
			control.evaluate("document.querySelector('.hint').textContent");
		await until(
			hint,
			(t) => t === "To use this screen, press Take control first.",
		);

		const textFormHidden = () =>
			control.evaluate("document.getElementById('send-text').hidden");
		expect(await textFormHidden()).toBe(true);
		const primary = () =>
			control.evaluate(
				"[...document.querySelectorAll('#controls .primary')].map((b) => b.id)",
			);
		expect(await primary()).toEqual(["take"]);

		await control.evaluate("document.getElementById('take').click()");
		await holdsControl();
		expect(await textFormHidden()).toBe(false);
		expect(await primary()).toEqual(["done"]);
		await until(
			hint,
			(t) =>
				t.includes("Ctrl+Esc") &&
				/Control goes back to the agent in (9|10) minutes\./.test(t),
		);
		await until(control.canvasWidth, (w) => w === 1280);
		await typeIntoScreen("hi");
		await screenValue("hi");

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

		// A reload lands inside the 10s grace and gets the lease back: the token
		// survives in sessionStorage, though not in the address bar.
		await control.evaluate("window.beforeReload = true");
		await control.send("Page.reload");
		await until(
			() =>
				control.evaluate(
					"window.beforeReload === undefined && document.getElementById('take').hidden",
				),
			(held) => held === true,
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

		// Korean through an IME: nothing goes out while a letter is composed,
		// then the finished letter goes once. Keys an IME takes have keyCode 229.
		await clickInput();
		const imeKey = async (key: string, during: () => Promise<unknown>) => {
			const ev = { key, windowsVirtualKeyCode: 229 };
			await control.send("Input.dispatchKeyEvent", { type: "keyDown", ...ev });
			await during();
			await control.send("Input.dispatchKeyEvent", { type: "keyUp", ...ev });
		};
		for (const text of ["ㅎ", "하", "한"]) {
			await imeKey(text, () =>
				control.send("Input.imeSetComposition", {
					text,
					selectionStart: 1,
					selectionEnd: 1,
				}),
			);
		}
		// The first Enter only finishes the letter; the second reaches the screen.
		await imeKey("Enter", () =>
			control.send("Input.insertText", { text: "한" }),
		);
		await screenValue("hijklm한");
		const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
		await control.send("Input.dispatchKeyEvent", { type: "keyDown", ...enter });
		await control.send("Input.dispatchKeyEvent", { type: "keyUp", ...enter });
		await screenValue("hijklm한!");

		await control.evaluate("document.getElementById('done').click()");
		await until(
			() => state(b),
			(s) => s === "running",
		);
		await until(
			() => control.text("status"),
			(t) => t === "The agent is working",
		);
		await until(
			() => control.text("handed"),
			(t) =>
				t.trim() === "Control is back with the agent. You can close this tab.",
		);
		expect(await hint()).toBe("");
	});

	it("moves a link to the page that opened it last; the first page says so and stays put", async () => {
		const b = runs.b;
		const first = await open("board-b-first", b.board_url);
		await until(
			() => first.text("status"),
			(t) => t === "The agent is working",
		);
		const second = await open("board-b-second", b.board_url);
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
	});

	it("shows how many watch a screen, and that someone else is in control before taking over", async () => {
		const b = runs.b;
		const link = async (scope: string) =>
			(
				await api("POST", `/runs/${b.id}/links`, b.token, {
					scope,
					screen_id: b.screens[0].id,
				})
			).url as string;
		const presence = (page: { evaluate: (e: string) => Promise<Json> }) =>
			page.evaluate("document.querySelector('figure .presence')?.textContent");

		const viewA = await open("view-b-a", await link("screen:view"));
		const viewB = await open("view-b-b", await link("screen:view"));
		// The control page and the second board page from the tests above are open too.
		for (const page of [viewA, viewB]) {
			await until(
				() => presence(page),
				(t) => t === "4 watching",
			);
		}
		const mine = await open("control-b-mine", await link("screen:control"));
		await until(
			() => presence(mine),
			(t) => t === "5 watching",
		);
		await mine.evaluate("document.getElementById('take').click()");
		await until(
			() => presence(mine),
			(t) => t === "5 watching · You are in control",
		);
		const theirs = await open("control-b-theirs", await link("screen:control"));
		await until(
			() => presence(theirs),
			(t) => t === "6 watching · Someone else is in control",
		);
		await until(
			() => presence(viewA),
			(t) => t === "6 watching · A person is in control",
		);

		// A reload gets the lease back in hello: the holder is never told it is someone else.
		await mine.send("Page.enable");
		await mine.send("Page.addScriptToEvaluateOnNewDocument", {
			source: `window.seen = [];
				new MutationObserver(() => {
					const t = document.querySelector("figure .presence")?.textContent;
					if (t && window.seen.at(-1) !== t) window.seen.push(t);
				}).observe(document, { subtree: true, childList: true, characterData: true });`,
		});
		await mine.evaluate("window.beforeReload = true");
		await mine.send("Page.reload");
		await until(
			() =>
				mine.evaluate(
					"window.beforeReload === undefined && document.querySelector('figure .presence')?.textContent",
				),
			(t) => t === "6 watching · You are in control",
		);
		const seen: string[] = await mine.evaluate("window.seen");
		expect(seen.length).toBeGreaterThan(0);
		expect(seen.filter((t) => t.includes("Someone else"))).toEqual([]);
	});

	it("dims the screen once the run has ended", async () => {
		const b = runs.b;
		const view = await open("view-b", b.view_url);
		await until(view.canvasWidth, (w) => w === 1280);
		const ended = () =>
			view.evaluate(
				"document.getElementById('screens').classList.contains('ended')",
			);
		expect(await ended()).toBe(false);
		await api("POST", `/runs/${b.id}/complete`, b.token);
		await until(
			() => view.text("status"),
			(t) => t === "Finished",
		);
		expect(await ended()).toBe(true);
	});

	it("speaks Korean to a browser set to Korean, English to one set to English", async () => {
		const c = await createRun("data:text/html,<p>run C</p>");
		const words = (page: { evaluate: (e: string) => Promise<Json> }) =>
			page.evaluate(
				"[document.documentElement.lang, document.getElementById('take').textContent]",
			);
		const ko = await open("board-c-ko", c.board_url, "ko-KR");
		await until(
			() => ko.text("status"),
			(t) => t === "에이전트가 일하는 중이에요",
		);
		expect(await words(ko)).toEqual(["ko", "조작하기"]);
		const en = await open("view-c-en", c.view_url, "en-US");
		await until(
			() => en.text("status"),
			(t) => t === "The agent is working",
		);
		expect(await words(en)).toEqual(["en", "Take control"]);
	});
});
