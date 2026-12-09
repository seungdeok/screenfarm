// Records the README demo from the real server and Chromium, using only the
// local build and local pages: docs/images/demo.gif, board.png and control.png.
// Usage: npm run build && CHROMIUM_PATH=<chrome-headless-shell> node scripts/record-demo.ts
// Needs ffmpeg on PATH (or FFMPEG=<path>).
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Screen } from "@screenfarm/core";
import { WebDriver } from "@screenfarm/driver-web";

const root = join(import.meta.dirname, "..");
const out = join(root, "docs", "images");
const chromiumPath = process.env.CHROMIUM_PATH ?? "";
const ffmpeg = process.env.FFMPEG ?? "ffmpeg";
const KEY = "demo-key-0123456789abcdef0123456789abcdef";
/** The viewer window, and the GIF's frame rate. */
const VIEW = { width: 960, height: 780 };
const FPS = 10;
/** A CDP call that takes longer than this fails instead of hanging the script. */
const CDP_TIMEOUT_MS = 10_000;

// biome-ignore lint/suspicious/noExplicitAny: CDP and API JSON.
type Json = any;

/** The screened page: a small sign-in step that asks for a one-time code. */
const SIGN_IN = `data:text/html,${encodeURIComponent(`<!doctype html>
<title>Sign in</title>
<style>
	body { margin: 0; font: 18px/1.4 system-ui, sans-serif; background: #eef1f6; color: #1a1a1a; }
	form { zoom: 1.5; width: 420px; margin: 60px auto; padding: 32px 36px; background: #fff; border-radius: 12px; box-shadow: 0 4px 24px #0002; }
	h1 { margin: 0 0 8px; font-size: 28px; }
	p { margin: 0 0 20px; color: #555; }
	input { box-sizing: border-box; width: 100%; padding: 12px; font-size: 28px; letter-spacing: 8px; text-align: center; border: 2px solid #b8c2d6; border-radius: 8px; }
	button { width: 100%; margin-top: 16px; padding: 12px; font-size: 18px; color: #fff; background: #2557d6; border: 0; border-radius: 8px; }
</style>
<form onsubmit="return false">
	<h1>Sign in</h1>
	<p>Enter the 6-digit code we sent to your phone.</p>
	<input id="code" inputmode="numeric" maxlength="6" autocomplete="off">
	<button>Verify</button>
</form>`)}`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean) {
	let last: T | undefined;
	for (const end = Date.now() + 30_000; Date.now() < end; await sleep(50)) {
		last = await read();
		if (ok(last)) return last;
	}
	throw new Error(`timed out, last value: ${JSON.stringify(last)}`);
}

/** A minimal CDP client on the built-in WebSocket, attached to the first page. */
async function attach(url: string) {
	const ws = new WebSocket(url);
	const pending = new Map<number, (m: Json) => void>();
	let id = 0;
	ws.onmessage = (e) => {
		const m = JSON.parse(String(e.data));
		pending.get(m.id)?.(m);
		pending.delete(m.id);
	};
	ws.onclose = () => {
		for (const reply of pending.values())
			reply({ error: { message: "closed" } });
		pending.clear();
	};
	await new Promise((resolve, reject) => {
		ws.onopen = resolve;
		ws.onerror = () => reject(new Error(`cdp: ${url}`));
	});
	const call = (method: string, params = {}, sessionId?: string) =>
		new Promise<Json>((ok, fail) => {
			const callId = ++id;
			const timer = setTimeout(() => {
				pending.delete(callId);
				fail(new Error(`cdp ${method}: no reply in ${CDP_TIMEOUT_MS} ms`));
			}, CDP_TIMEOUT_MS);
			pending.set(callId, (m) => {
				clearTimeout(timer);
				if (m.error) fail(new Error(`cdp ${method}: ${m.error.message}`));
				else ok(m.result);
			});
			ws.send(JSON.stringify({ id: callId, method, params, sessionId }));
		});
	const { targetInfos } = await call("Target.getTargets");
	const page = targetInfos.find((t: Json) => t.type === "page");
	const { sessionId } = await call("Target.attachToTarget", {
		targetId: page.targetId,
		flatten: true,
	});
	const send = (method: string, params = {}) => call(method, params, sessionId);
	const evaluate = async (expression: string) =>
		(await send("Runtime.evaluate", { expression, returnByValue: true })).result
			.value;
	return { send, evaluate, close: () => ws.close() };
}

const work = mkdtempSync(join(tmpdir(), "sf-demo-"));
const browser = new WebDriver({ chromiumPath, dataDir: join(work, "viewer") });
let server: ChildProcess | undefined;
let viewerOpen = false;

try {
	const probe = createServer().listen(0, "127.0.0.1");
	await once(probe, "listening");
	const { port } = probe.address() as AddressInfo;
	probe.close();
	server = spawn(
		process.execPath,
		[join(root, "packages/server/dist/index.js")],
		{
			env: {
				...process.env,
				PORT: String(port),
				MAX_WEB_SCREENS: "1",
				SCREENFARM_API_KEY: KEY,
				CHROMIUM_PATH: chromiumPath,
				DATA_DIR: join(work, "server"),
			},
			stdio: "inherit",
		},
	);
	const base = `http://localhost:${port}`;
	const api = async (
		method: string,
		path: string,
		token: string,
		body?: unknown,
	) =>
		(
			await fetch(base + path, {
				method,
				headers: { authorization: `Bearer ${token}` },
				body: body === undefined ? undefined : JSON.stringify(body),
			})
		).json() as Promise<Json>;
	const createRun = (startUrl: string) =>
		api("POST", "/runs", KEY, {
			targets: [{ driver: "web", start_url: startUrl }],
		});
	const state = async (run: Json) =>
		(await api("GET", `/runs/${run.id}`, run.token)).state;
	await until(
		() =>
			fetch(`${base}/healthz`).then(
				(r) => r.ok,
				() => false,
			),
		(ok) => ok,
	);

	// Run A takes the only screen, so run B waits in the queue.
	const a = await createRun("data:text/html,<p>Another run</p>");
	await until(
		() => state(a),
		(s) => s === "running",
	);
	const b = await createRun(SIGN_IN);

	await browser.start(
		{ id: "viewer", startUrl: b.board_url } as Screen,
		() => {},
	);
	viewerOpen = true;
	const viewer = await attach(browser.connectUrl("viewer"));
	await viewer.send("Emulation.setDeviceMetricsOverride", {
		...VIEW,
		deviceScaleFactor: 1,
		mobile: false,
	});
	const text = (id: string) =>
		viewer.evaluate(
			`document.getElementById(${JSON.stringify(id)})?.textContent`,
		);
	const canvasWidth = () =>
		viewer.evaluate("document.querySelector('canvas')?.width");
	await until(
		() => text("status"),
		(t) => t === "Waiting for a free screen (1st in line)",
	);

	// Screenshots at a steady rate, until `recording` is cleared. A navigation
	// pauses them: a capture across a page load can lose its reply.
	const frames: { t: number; data: string; status: string }[] = [];
	let recording = true;
	let paused: Promise<void> | undefined;
	let capturing = Promise.resolve();
	const recorder = (async () => {
		while (recording) {
			if (paused) {
				await paused;
				continue;
			}
			const t = performance.now();
			capturing = (async () => {
				const { data } = await viewer.send("Page.captureScreenshot", {
					format: "png",
				});
				frames.push({ t, data, status: await text("status") });
			})();
			await capturing;
			await sleep(Math.max(0, 1000 / FPS - (performance.now() - t)));
		}
	})();
	/** Opens `url` in the viewer, with the recorder paused until it has loaded. */
	const navigate = async (url: string) => {
		let resume = () => {};
		paused = new Promise((r) => {
			resume = r;
		});
		await capturing;
		await viewer.send("Page.navigate", { url });
		await until(
			() =>
				viewer
					.evaluate("document.readyState === 'complete' && location.pathname")
					.catch(() => undefined),
			(path) => path === new URL(url).pathname,
		);
		paused = undefined;
		resume();
	};
	const still = async (name: string) => {
		const { data } = await viewer.send("Page.captureScreenshot", {
			format: "png",
		});
		writeFileSync(join(out, name), Buffer.from(data, "base64"));
	};

	// Part 1: the queued board starts its screen, then the agent works, by itself.
	await sleep(2000);
	await api("POST", `/runs/${a.id}/complete`, a.token);
	await until(
		() => text("status"),
		(t) => t === "The agent is working",
	);
	await until(canvasWidth, (w) => w === 1280);
	await sleep(2000);
	await still("board.png");

	// Part 2: the script asks for a human; they take control on the /c page.
	await api("POST", `/runs/${b.id}/needs-human`, b.token, {
		reason: "Enter the code",
	});
	await navigate(b.control_url);
	await until(
		() => text("status"),
		(t) => t === "The agent needs help",
	);
	await until(canvasWidth, (w) => w === 1280);
	await sleep(2000);
	await viewer.evaluate("document.getElementById('take').click()");
	await until(
		() => viewer.evaluate("document.getElementById('take').hidden"),
		(held) => held === true,
	);
	await sleep(600);

	// Click the code field through the canvas, then type the code.
	const screen = await attach(b.connect_url);
	const field = await screen.evaluate(
		"document.getElementById('code').getBoundingClientRect().toJSON()",
	);
	const rect = await viewer.evaluate(
		"document.querySelector('canvas').getBoundingClientRect().toJSON()",
	);
	const x = rect.left + (rect.width * (field.left + field.width / 2)) / 1280;
	const y = rect.top + (rect.height * (field.top + field.height / 2)) / 800;
	for (const type of ["mousePressed", "mouseReleased"]) {
		await viewer.send("Input.dispatchMouseEvent", {
			type,
			x,
			y,
			button: "left",
			clickCount: 1,
		});
	}
	for (const ch of "123456") {
		const key = { key: ch, code: `Digit${ch}` };
		await viewer.send("Input.dispatchKeyEvent", {
			type: "keyDown",
			text: ch,
			...key,
		});
		await viewer.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
		await sleep(180);
	}
	await until(
		() => screen.evaluate("document.getElementById('code').value"),
		(v) => v === "123456",
	);
	screen.close();
	await sleep(1500);
	await still("control.png");

	await viewer.evaluate("document.getElementById('done').click()");
	await until(
		() => state(b),
		(s) => s === "running",
	);
	await until(
		() => text("status"),
		(t) => t === "The agent is working",
	);
	await sleep(2000);
	recording = false;
	await recorder;
	viewer.close();

	// Each frame lasts until the next one was taken, so the GIF keeps real time,
	// except that starting the screen, which takes a fraction of a second, is held long
	// enough to read.
	const dir = join(work, "frames");
	mkdirSync(dir);
	const list = frames.map((f, i) => {
		const file = join(dir, `${String(i).padStart(4, "0")}.png`);
		writeFileSync(file, Buffer.from(f.data, "base64"));
		const next = frames[i + 1]?.t ?? f.t + 1000 / FPS;
		const ms =
			f.status === "Starting the screen"
				? Math.max(next - f.t, 400)
				: next - f.t;
		return `file '${file}'\nduration ${(ms / 1000).toFixed(3)}`;
	});
	writeFileSync(join(dir, "list.txt"), `${list.join("\n")}\n`);
	execFileSync(ffmpeg, [
		"-y",
		"-loglevel",
		"error",
		"-f",
		"concat",
		"-safe",
		"0",
		"-i",
		join(dir, "list.txt"),
		"-vf",
		`fps=${FPS},split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4`,
		"-loop",
		"0",
		join(out, "demo.gif"),
	]);
	console.log(
		`${frames.length} frames, ${((frames.at(-1)?.t ?? 0) - frames[0].t) / 1000}s`,
	);
} finally {
	if (viewerOpen) await browser.stop("viewer");
	if (server) {
		server.kill("SIGTERM");
		if (server.exitCode === null) await once(server, "exit");
	}
	rmSync(work, { recursive: true, force: true });
}
