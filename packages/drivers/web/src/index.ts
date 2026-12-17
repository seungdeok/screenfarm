import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import type {
	Device,
	Frame,
	InputEvent,
	PageEvent,
	Screen,
	ScreenDriver,
} from "@screenfarm/core";
import { Cdp } from "./cdp.js";
import { type Chromium, launchChromium, stopChromium } from "./chromium.js";
import { Mux } from "./mux.js";

const ATTACH_TIMEOUT_MS = 15_000;

const INPUT_METHOD: Record<InputEvent["kind"], string> = {
	mouse: "Input.dispatchMouseEvent",
	wheel: "Input.dispatchMouseEvent",
	key: "Input.dispatchKeyEvent",
	text: "Input.insertText",
	composition: "Input.imeSetComposition",
};

// Chromium runs editing commands (Backspace, arrows, Enter...) off the
// Windows virtual key code, not `key`/`code`.
const KEY_CODES: Record<string, number> = {
	Backspace: 8,
	Tab: 9,
	Enter: 13,
	NumpadEnter: 13,
	Escape: 27,
	Space: 32,
	PageUp: 33,
	PageDown: 34,
	End: 35,
	Home: 36,
	ArrowLeft: 37,
	ArrowUp: 38,
	ArrowRight: 39,
	ArrowDown: 40,
	Delete: 46,
};
const keyCode = (code: string) =>
	KEY_CODES[code] ??
	(/^(Key[A-Z]|Digit\d)$/.test(code) ? code.charCodeAt(code.length - 1) : 0);

/** A CDP method and its params. */
type Call = [string, Record<string, unknown>];

/**
 * The CDP calls that make a page act as the device (ADR 0023). They cover
 * that page only; the browser window stays as it is.
 */
export function emulation(d: Device): Call[] {
	const { width, height } = d.viewport;
	const screen = d.screen ?? d.viewport;
	const calls: Call[] = [
		[
			"Emulation.setDeviceMetricsOverride",
			{
				width,
				height,
				deviceScaleFactor: d.deviceScaleFactor,
				mobile: d.isMobile,
				screenWidth: screen.width,
				screenHeight: screen.height,
			},
		],
		["Emulation.setUserAgentOverride", { userAgent: d.userAgent }],
	];
	if (d.hasTouch)
		calls.push([
			"Emulation.setTouchEmulationEnabled",
			{ enabled: true, maxTouchPoints: 5 },
		]);
	return calls;
}

/** What the driver keeps about a screen to play a human's input. */
export interface InputState {
	/** The mouse taps instead. */
	touch: boolean;
	/**
	 * The page's zoom from the latest frame. A phone shows a page without a
	 * viewport tag zoomed out, and CDP takes points in the page's CSS pixels.
	 */
	scale: number;
	/** A touch has started and not ended. */
	touching: boolean;
}

/**
 * The CDP call that plays a human's input, and notes a touch in `screen`.
 * On a touch screen a left press and release become a touch, which the page
 * also gets as a click, and the rest of the mouse is ignored.
 */
export function inputCall(
	event: InputEvent,
	screen: InputState,
): Call | undefined {
	if (event.kind !== "mouse" && event.kind !== "wheel") {
		const { kind, ...params } = event;
		const extra =
			event.kind === "key"
				? { windowsVirtualKeyCode: keyCode(event.code) }
				: event.kind === "composition"
					? // The caret after the composed text, as an IME leaves it.
						{
							selectionStart: event.text.length,
							selectionEnd: event.text.length,
						}
					: {};
		return [INPUT_METHOD[kind], { ...params, ...extra }];
	}
	const x = event.x / screen.scale;
	const y = event.y / screen.scale;
	if (event.kind === "mouse" && screen.touch) {
		if (event.button !== "left" || event.type === "mouseMoved") return;
		if (event.type === "mousePressed") {
			screen.touching = true;
			return [
				"Input.dispatchTouchEvent",
				{ type: "touchStart", touchPoints: [{ x, y }] },
			];
		}
		if (!screen.touching) return;
		screen.touching = false;
		return ["Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }];
	}
	const { kind, ...params } = event;
	const extra = kind === "wheel" ? { type: "mouseWheel" } : {};
	return [INPUT_METHOD[kind], { ...params, ...extra, x, y }];
}

interface Live {
	chromium: Chromium;
	cdp: Cdp;
	/** The agent's way in: a Unix socket in the driver's 0700 socket dir. */
	agents: Server;
	socketPath: string;
	/** The flat CDP session of the screen's first page. It ends with it. */
	firstSession: string;
	/** The session of the page in front: screencast and input go there. */
	sessionId: string;
	/** Open page targets, oldest first, each with its session once attached. */
	pages: Map<string, string | undefined>;
	/** Sessions of pages whose renderer crashed: the live view skips them until they reload. */
	crashed: Set<string>;
	subscribers: Set<(frame: Frame) => void>;
	input: InputState;
}

/**
 * Chromium's own error log of a page: failed loads and browser errors. Not
 * the Runtime domain, which a page can notice (ADR 0041).
 */
const LOG = { method: "Log.enable", params: {} };

const SCREENCAST = { format: "jpeg", quality: 70 };

/**
 * The screen's page size. `--window-size` sets the window, and how much of it
 * is page depends on the Chromium build (ADR 0032).
 */
const PAGE_SIZE = {
	width: 1280,
	height: 800,
	deviceScaleFactor: 0,
	mobile: false,
};
/** Gives a page the screen's size, or makes it act as the screen's device. */
const resize = (cdp: Cdp, sessionId: string, device?: Device) =>
	Promise.all(
		(device
			? emulation(device)
			: [["Emulation.setDeviceMetricsOverride", PAGE_SIZE] as Call]
		).map(([method, params]) => cdp.send(method, params, sessionId)),
	);

/**
 * Target discovery, so the live view can follow new pages. The mux turns it
 * off when an agent leaves and sends this again after (ADR 0028).
 */
const DISCOVER = {
	method: "Target.setDiscoverTargets",
	params: { discover: true },
};

/**
 * Moves the live view to the newest open page (ADR 0028). The driver's
 * sessions are its own, so the agent's connection is untouched.
 */
function follow(live: Live): void {
	const front =
		[...live.pages.values()].findLast(
			(s) => s !== undefined && !live.crashed.has(s),
		) ?? live.firstSession;
	if (front === live.sessionId) return;
	const send = (method: string, sessionId: string, params = {}) =>
		live.cdp.send(method, params, sessionId).catch(() => {});
	if (live.subscribers.size > 0) {
		send("Page.stopScreencast", live.sessionId);
		send("Page.startScreencast", front, SCREENCAST);
	}
	// A touch ends on the page it started on, and the new page's zoom comes
	// with its first frame.
	if (live.input.touching) {
		send("Input.dispatchTouchEvent", live.sessionId, {
			type: "touchEnd",
			touchPoints: [],
		});
		live.input.touching = false;
	}
	live.input.scale = 1;
	live.sessionId = front;
}

export class WebDriver implements ScreenDriver {
	private readonly screens = new Map<string, Live>();
	/** Starts in progress, settled once each has started or cleaned up. */
	private readonly starting = new Map<string, Promise<unknown>>();
	/** The Chromium of each start in progress, once it has launched. */
	private readonly launched = new Map<string, Chromium>();
	/** Screens whose stop() arrived while they were starting. */
	private readonly stopped = new Set<string>();

	/**
	 * Where agent sockets go: a short path, since a Unix socket's is capped
	 * near 104 bytes and a profile path can be longer. mkdtemp makes it 0700.
	 * Made at the first start and removed when the process exits.
	 */
	private socketDir?: string;

	constructor(
		private readonly opts: { chromiumPath: string; dataDir: string },
	) {}

	start(
		screen: Screen,
		onExit: (code: number | null) => void,
		onPageEvent: (event: PageEvent) => void = () => {},
	): Promise<void> {
		const started = this.launch(screen, onExit, onPageEvent);
		const settled = started
			.catch(() => {})
			.finally(() => {
				if (this.starting.get(screen.id) !== settled) return;
				this.starting.delete(screen.id);
				this.launched.delete(screen.id);
				this.stopped.delete(screen.id);
			});
		this.starting.set(screen.id, settled);
		return started;
	}

	private async launch(
		screen: Screen,
		onExit: (code: number | null) => void,
		onPageEvent: (event: PageEvent) => void,
	): Promise<void> {
		let chromium: Chromium | undefined;
		let cdp: Cdp | undefined;
		let agents: Server | undefined;
		try {
			chromium = await launchChromium({
				...this.opts,
				screenId: screen.id,
				// A device screen opens the start URL once it is emulated, below.
				startUrl: screen.device ? undefined : screen.startUrl,
				// The driver emulates a popup or new tab only after it opens, so its
				// first request gets the device's user agent from here (#158).
				userAgent: screen.device?.userAgent,
				// Only a registered screen reports its exit. A failed start rejects
				// instead, and stop() unregisters the screen before killing it.
				onExit: (code) => {
					const live = this.release(screen.id);
					if (!live) return;
					stopChromium(live.chromium).catch(() => {});
					onExit(code);
				},
			});
			const launched = chromium;
			if (this.stopped.has(screen.id)) {
				throw new Error("stopped while starting");
			}
			this.launched.set(screen.id, launched);
			// The browser keeps downloads denied, also after an agent leaves.
			const deny = {
				method: "Browser.setDownloadBehavior",
				params: { behavior: "deny" },
			};
			const mux = new Mux(launched.toBrowser, launched.fromBrowser, [
				deny,
				DISCOVER,
			]);
			cdp = new Cdp(mux.open());
			const live = await Promise.race([
				this.attach(screen, launched, cdp, mux, onPageEvent),
				new Promise<never>((_, reject) =>
					setTimeout(
						() => reject(new Error("chromium did not attach in time")),
						ATTACH_TIMEOUT_MS,
					).unref(),
				),
			]);
			agents = live.agents;
			if (this.stopped.has(screen.id))
				throw new Error("stopped while starting");
			this.screens.set(screen.id, live);
			// The screen is its first page. If that page closes or its renderer
			// crashes, stop Chromium: the exit above then reports the screen failed.
			const gone = () => {
				if (this.screens.get(screen.id) === live)
					stopChromium(live.chromium).catch(() => {});
			};
			live.cdp.on("Target.detachedFromTarget", (p) => {
				if (p.sessionId === live.firstSession) gone();
			});
			live.cdp.on("Inspector.targetCrashed", (_, from) => {
				if (from === live.firstSession) gone();
			});
			live.cdp.send("Inspector.enable", {}, live.firstSession).catch(() => {});
		} catch (err) {
			cdp?.close();
			agents?.close();
			if (chromium) await stopChromium(chromium);
			throw err;
		}
	}

	async stop(screenId: string): Promise<void> {
		const live = this.release(screenId);
		if (live) return stopChromium(live.chromium);
		const starting = this.starting.get(screenId);
		if (!starting) return;
		// The start stops its Chromium and removes the profile itself. Killing
		// a launched one now ends its attach at once.
		this.stopped.add(screenId);
		const launched = this.launched.get(screenId);
		if (launched) void stopChromium(launched).catch(() => {});
		await starting;
	}

	/** The internal socket path. The server bridges /cdp to it and never exposes it. */
	connectUrl(screenId: string): string {
		return this.live(screenId).socketPath;
	}

	stream(screenId: string, onFrame: (frame: Frame) => void): () => void {
		const live = this.live(screenId);
		const send = (method: string, params = {}) =>
			live.cdp.send(method, params, live.sessionId).catch(() => {});
		live.subscribers.add(onFrame);
		if (live.subscribers.size === 1) {
			send("Page.startScreencast", SCREENCAST);
		}
		return () => {
			if (live.subscribers.delete(onFrame) && live.subscribers.size === 0) {
				send("Page.stopScreencast");
			}
		};
	}

	async input(screenId: string, event: InputEvent): Promise<void> {
		const { cdp, sessionId, input } = this.live(screenId);
		const call = inputCall(event, input);
		if (call) await cdp.send(call[0], call[1], sessionId);
	}

	/**
	 * Denies downloads, attaches to the first page, watches for new pages so
	 * the live view can follow them, then lets agents in. A device screen's
	 * pages act as the device, and its first page opens the start URL once
	 * it does.
	 */
	private async attach(
		screen: Screen,
		chromium: Chromium,
		cdp: Cdp,
		mux: Mux,
		onPageEvent: (event: PageEvent) => void,
	): Promise<Live> {
		await cdp.send("Browser.setDownloadBehavior", { behavior: "deny" });
		const { targetInfos } = await cdp.send<{
			targetInfos: {
				targetId: string;
				type: string;
				browserContextId: string;
			}[];
		}>("Target.getTargets");
		const page = targetInfos.find((t) => t.type === "page");
		if (!page) throw new Error("chromium has no page target");
		const { sessionId } = await cdp.send<{ sessionId: string }>(
			"Target.attachToTarget",
			{ targetId: page.targetId, flatten: true },
		);
		const { device } = screen;
		await resize(cdp, sessionId, device);
		/** The sessions whose log the driver reads. */
		const logged = new Set([sessionId]);
		cdp.on("Log.entryAdded", ({ entry }, from) => {
			if (entry.level !== "error" || !logged.has(from)) return;
			onPageEvent({
				kind: entry.source === "network" ? "network" : "browser",
				message: entry.url ? `${entry.text} (${entry.url})` : entry.text,
			});
		});
		// Also sends what the start URL on the command line has logged so far.
		await cdp.send(LOG.method, LOG.params, sessionId);
		// Like the start URL on the command line: the screen is live before the
		// page loads.
		if (device && screen.startUrl)
			cdp
				.send("Page.navigate", { url: screen.startUrl }, sessionId)
				.catch(() => {});
		// Only after the driver's own attach, so the mux can tell whose it is.
		if (!this.socketDir) {
			const dir = mkdtempSync("/tmp/sf-cdp-");
			this.socketDir = dir;
			process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
		}
		const socketPath = join(this.socketDir, `${screen.id}.sock`);
		const agents = createServer((socket) => mux.connect(socket, true));
		// An accept that fails (EMFILE) must not take the server down.
		agents.on("error", () => {});
		agents.listen(socketPath);
		await once(agents, "listening");
		// A start that timed out has closed `cdp` by now.
		if (cdp.closed) {
			agents.close();
			rmSync(socketPath, { force: true });
			throw new Error("cdp closed");
		}
		const live: Live = {
			chromium,
			cdp,
			agents,
			socketPath,
			firstSession: sessionId,
			sessionId,
			pages: new Map([[page.targetId, sessionId]]),
			crashed: new Set(),
			subscribers: new Set(),
			input: { touch: device?.hasTouch ?? false, scale: 1, touching: false },
		};
		/** Pages in the screen's context: the ones the driver sizes. */
		const sized = new Set([page.targetId]);
		// An agent's own size override goes with its session, and Chromium then
		// drops the driver's too. Set it again.
		mux.onAgentLeft = () => {
			for (const [targetId, s] of live.pages) {
				if (s && sized.has(targetId)) resize(cdp, s, device).catch(() => {});
			}
		};
		cdp.on("Target.targetCreated", ({ targetInfo: t }) => {
			// A prerendered page has a subtype and isn't on screen.
			if (t.type !== "page" || t.subtype || live.pages.has(t.targetId)) return;
			live.pages.set(t.targetId, undefined);
			cdp
				.send<{ sessionId: string }>("Target.attachToTarget", {
					targetId: t.targetId,
					flatten: true,
				})
				.then(async ({ sessionId }) => {
					logged.add(sessionId);
					cdp.send(LOG.method, LOG.params, sessionId).catch(() => {});
					// For Inspector.targetReloadedAfterCrash.
					cdp.send("Inspector.enable", {}, sessionId).catch(() => {});
					// A context the agent made keeps the agent's own viewport.
					if (t.browserContextId === page.browserContextId) {
						sized.add(t.targetId);
						await resize(cdp, sessionId, device).catch(() => {});
					}
					if (!live.pages.has(t.targetId)) return;
					live.pages.set(t.targetId, sessionId);
					follow(live);
				})
				.catch(() => live.pages.delete(t.targetId));
		});
		const closed = ({ targetId }: { targetId: string }) => {
			sized.delete(targetId);
			const session = live.pages.get(targetId) ?? "";
			logged.delete(session);
			live.crashed.delete(session);
			if (live.pages.delete(targetId)) follow(live);
		};
		cdp.on("Target.targetDestroyed", closed);
		cdp.on("Target.targetCrashed", (params) => {
			if (!live.pages.has(params.targetId)) return;
			onPageEvent({
				kind: "crash",
				message: `a page crashed: ${params.status}`,
			});
			const session = live.pages.get(params.targetId);
			if (session) live.crashed.add(session);
			follow(live);
		});
		cdp.on("Inspector.targetReloadedAfterCrash", (_, from) => {
			if (live.crashed.delete(from)) follow(live);
		});
		cdp.send(DISCOVER.method, DISCOVER.params).catch(() => {});
		cdp.on("Page.screencastFrame", (params, from) => {
			if (from !== live.sessionId) return;
			cdp
				.send("Page.screencastFrameAck", { sessionId: params.sessionId }, from)
				.catch(() => {});
			// Only the fields viewers get (docs/spec/SPEC.md#ws-messages).
			const { deviceWidth, deviceHeight, offsetTop, pageScaleFactor } =
				params.metadata;
			if (pageScaleFactor > 0) live.input.scale = pageScaleFactor;
			const frame: Frame = {
				data: params.data,
				metadata: { deviceWidth, deviceHeight, offsetTop, pageScaleFactor },
			};
			for (const s of live.subscribers) {
				// One broken viewer must not stop the others or crash the server.
				try {
					s(frame);
				} catch (err) {
					console.error("screencast subscriber failed", err);
				}
			}
		});
		return live;
	}

	/** Unregisters a running screen and closes its CDP connection. */
	private release(screenId: string): Live | undefined {
		const live = this.screens.get(screenId);
		if (!live) return;
		this.screens.delete(screenId);
		live.cdp.close();
		live.agents.close();
		rmSync(live.socketPath, { force: true });
		return live;
	}

	private live(screenId: string): Live {
		const live = this.screens.get(screenId);
		if (!live) throw new Error(`screen ${screenId} is not running`);
		return live;
	}
}
