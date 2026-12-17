import type {
	Device,
	Frame,
	InputEvent,
	PageEvent,
	Screen,
	ScreenDriver,
} from "@screenfarm/core";
import { type Browser, devices, type Page, webkit } from "playwright-core";

const SIZE = { width: 1280, height: 800 };
/** After launch, like the web driver's attach limit. A new context and page take well under a second. */
const START_TIMEOUT_MS = 15_000;
/** One person's input is a few Playwright calls; a stuck one must not hold the rest. */
const INPUT_TIMEOUT_MS = 10_000;
/** Like the web driver's wait before it kills Chromium. */
const CLOSE_TIMEOUT_MS = 5_000;
/** For one key release after a stuck input. */
const KEY_UP_TIMEOUT_MS = 1_000;

/** `promise`, or a rejection after `ms`. The timer never keeps the process up. */
function withTimeout<T>(
	promise: Promise<T>,
	ms: number,
	what: string,
): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			const err = new Error(`${what} in time`);
			err.name = "TimeoutError";
			reject(err);
		}, ms).unref();
	});
	return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * The settings of a device in Playwright's list, or undefined for an unknown
 * name. The server checks targets with it, since this package owns Playwright.
 */
export function findDevice(name: string): Device | undefined {
	if (!Object.hasOwn(devices, name)) return undefined;
	const { defaultBrowserType, ...settings } = devices[name];
	return settings;
}

/**
 * Scrolls the element under (x, y) that can still scroll that way, else the
 * page. (x, y) is a point on the screen, so on a zoomed-out page it goes
 * through the visual viewport first. It runs in the page, so it uses
 * nothing from outside.
 */
function scrollAt({ x, y, dx, dy }: Record<string, number>) {
	// biome-ignore lint/suspicious/noExplicitAny: this package has no DOM types.
	const win = globalThis as any;
	const room = (d: number, pos: number, size: number, view: number) =>
		d > 0 ? pos + view < size : d < 0 && pos > 0;
	// biome-ignore lint/suspicious/noExplicitAny: an element, see above.
	const canScroll = (el: any) => {
		const style = win.getComputedStyle(el);
		return (
			(/auto|scroll/.test(style.overflowY) &&
				room(dy, el.scrollTop, el.scrollHeight, el.clientHeight)) ||
			(/auto|scroll/.test(style.overflowX) &&
				room(dx, el.scrollLeft, el.scrollWidth, el.clientWidth))
		);
	};
	const view = win.visualViewport;
	let el = win.document.elementFromPoint(
		x / view.scale + view.offsetLeft,
		y / view.scale + view.offsetTop,
	);
	while (el && !canScroll(el)) el = el.parentElement;
	(el ?? win.document.scrollingElement).scrollBy(dx, dy);
}

/** Modifier keys and their bits in `InputEvent.modifiers` (CDP's). */
const MODIFIERS = [
	["Alt", 1],
	["Control", 2],
	["Meta", 4],
	["Shift", 8],
] as const;
const BUTTONS: ReadonlySet<string> = new Set(["left", "middle", "right"]);
/** Shift+ArrowLeft selects one letter (grapheme) at a time. */
const SEGMENTER = new Intl.Segmenter();

type ScreencastFrame = {
	data: Buffer;
	timestamp: number;
	viewportWidth: number;
	viewportHeight: number;
};

/**
 * WebKit reports the frame's size in device pixels. The viewer's clicks are
 * in CSS pixels, so the size is divided by the device's scale. It follows a
 * viewport the agent resized.
 */
export function toFrame(f: ScreencastFrame, scale: number): Frame {
	return {
		data: f.data.toString("base64"),
		metadata: {
			deviceWidth: Math.round(f.viewportWidth / scale),
			deviceHeight: Math.round(f.viewportHeight / scale),
			offsetTop: 0,
			pageScaleFactor: 1,
		},
	};
}

/**
 * Plays one event on the page. Playwright keeps pressed keys on the page,
 * which the agent shares, so each event presses its modifier keys around
 * itself and leaves none held. A modifier key's own keyDown taps it.
 *
 * On a touch device a left press and release is one tap, on release, and the
 * rest of the mouse is ignored. Mobile WebKit refuses the wheel, so there
 * the wheel scrolls by script.
 */
export async function applyInput(
	page: {
		mouse: Pick<Page["mouse"], "move" | "down" | "up" | "wheel">;
		keyboard: Pick<Page["keyboard"], "down" | "up" | "insertText" | "press">;
		touchscreen: Pick<Page["touchscreen"], "tap">;
		evaluate: Page["evaluate"];
	},
	event: InputEvent,
	device?: Pick<Device, "hasTouch" | "isMobile">,
): Promise<void> {
	if (event.kind === "mouse" && device?.hasTouch) {
		if (event.type === "mouseReleased" && event.button === "left")
			await page.touchscreen.tap(event.x, event.y);
		return;
	}
	switch (event.kind) {
		case "wheel":
			if (device?.isMobile) {
				const { x, y, deltaX: dx, deltaY: dy } = event;
				return page.evaluate(scrollAt, { x, y, dx, dy });
			}
			await page.mouse.move(event.x, event.y);
			return page.mouse.wheel(event.deltaX, event.deltaY);
		case "text":
			return page.keyboard.insertText(event.text);
		case "composition": {
			// Playwright has no IME. The composed text is typed over the previous
			// one and left selected, so the next composition or the finished text
			// replaces it, and "" deletes it.
			await page.keyboard.insertText(event.text);
			const letters = [...SEGMENTER.segment(event.text)].length;
			for (let i = 0; i < letters; i++) {
				await page.keyboard.press("Shift+ArrowLeft");
			}
			return;
		}
		case "mouse":
			// Playwright has no back or forward button.
			if (event.type !== "mouseMoved" && !BUTTONS.has(event.button)) return;
			break;
		case "key":
			if (MODIFIERS.some(([k]) => k === event.key)) {
				if (event.type === "keyDown") {
					await page.keyboard.down(event.key);
					await page.keyboard.up(event.key);
				}
				return;
			}
	}
	const pressed: string[] = [];
	try {
		for (const [key, bit] of MODIFIERS) {
			if ((event.modifiers & bit) === 0) continue;
			pressed.push(key);
			await page.keyboard.down(key);
		}
		if (event.kind === "mouse") {
			await page.mouse.move(event.x, event.y);
			if (event.type === "mouseMoved") return;
			const opts = {
				button: event.button as "left" | "middle" | "right",
				clickCount: event.clickCount,
			};
			if (event.type === "mousePressed") await page.mouse.down(opts);
			else await page.mouse.up(opts);
			return;
		}
		try {
			if (event.type === "keyDown") await page.keyboard.down(event.key);
			else await page.keyboard.up(event.key);
		} catch (err) {
			// Playwright knows only US layout keys. Type the others as their text.
			if (!event.text) throw err;
			if (event.type === "keyDown") await page.keyboard.insertText(event.text);
		}
	} finally {
		for (const key of pressed.reverse()) await page.keyboard.up(key);
	}
}

interface Live {
	browser: Browser;
	/** The page in front: screencast and input go there. */
	page: Page;
	/** Open pages of the screen's context, oldest first. */
	pages: Page[];
	/** The screen's device. Every page of its context acts as it. */
	device?: Device;
	/** The `browser.bind()` Unix socket the server bridges /pw to. */
	endpoint: string;
	subscribers: Set<(frame: Frame) => void>;
	/** Inputs run one after another, since each is several Playwright calls. */
	inputs: Promise<unknown>;
	/** Screencast starts and stops, in order. */
	screencast: Promise<unknown>;
}

function cast(live: Live, call: () => Promise<unknown>): void {
	live.screencast = live.screencast.then(call).catch(() => {});
}

function startCast(live: Live, page: Page): void {
	const scale = live.device?.deviceScaleFactor ?? 1;
	cast(live, () =>
		page.screencast.start({
			size: live.device?.viewport ?? SIZE,
			quality: 60,
			onFrame: (f) => {
				if (page !== live.page) return;
				const frame = toFrame(f, scale);
				for (const s of live.subscribers) {
					// One broken viewer must not stop the others or crash the server.
					try {
						s(frame);
					} catch (err) {
						console.error("screencast subscriber failed", err);
					}
				}
			},
		}),
	);
}

/** Moves the live view to the newest open page (ADR 0028). */
function follow(live: Live): void {
	const front = live.pages.at(-1);
	if (!front || front === live.page) return;
	if (live.subscribers.size > 0) {
		const old = live.page;
		cast(live, () => old.screencast.stop());
		startCast(live, front);
	}
	live.page = front;
}

export class WebKitDriver implements ScreenDriver {
	private readonly screens = new Map<string, Live>();
	/** Starts in progress, settled once each has started or cleaned up. */
	private readonly starting = new Map<string, Promise<unknown>>();
	/** The browser of each start in progress, once it has launched. */
	private readonly launched = new Map<string, Browser>();
	/** Screens whose stop() arrived while they were starting. */
	private readonly stopped = new Set<string>();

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
		let browser: Browser | undefined;
		try {
			// The server handles signals and stops every screen itself.
			browser = await webkit.launch({
				headless: true,
				handleSIGINT: false,
				handleSIGTERM: false,
				handleSIGHUP: false,
			});
			if (this.stopped.has(screen.id))
				throw new Error("stopped while starting");
			this.launched.set(screen.id, browser);
			// Only a registered screen reports its exit. A failed start rejects
			// instead, and stop() unregisters the screen before closing it.
			browser.on("disconnected", () => {
				if (this.release(screen.id)) onExit(null);
			});
			// Closing the browser below also closes a context or page made late.
			const launched = browser;
			const { context, page, endpoint } = await withTimeout(
				(async () => {
					const context = await launched.newContext({
						...(screen.device ?? { viewport: SIZE }),
						acceptDownloads: false,
					});
					// Before the first page, so its start URL's errors are reported too.
					context.on("page", (p) => {
						p.on("console", (m) => {
							if (m.type() === "error")
								onPageEvent({ kind: "console", message: m.text() });
						});
						p.on("pageerror", (err) =>
							onPageEvent({ kind: "exception", message: String(err) }),
						);
						p.on("crash", () =>
							onPageEvent({ kind: "crash", message: "a page crashed" }),
						);
					});
					const page = await context.newPage();
					// Like Chromium's start URL: the screen is live before the page
					// loads, and a page that fails to load shows its error.
					if (screen.startUrl) page.goto(screen.startUrl).catch(() => {});
					const { endpoint } = await launched.bind(`screenfarm-${screen.id}`);
					return { context, page, endpoint };
				})(),
				START_TIMEOUT_MS,
				"webkit did not start",
			);
			if (this.stopped.has(screen.id))
				throw new Error("stopped while starting");
			// A crash before the screen is registered would never reach onExit.
			if (!browser.isConnected())
				throw new Error("browser exited while starting");
			const live: Live = {
				browser,
				page,
				pages: [],
				device: screen.device,
				endpoint,
				subscribers: new Set(),
				inputs: Promise.resolve(),
				screencast: Promise.resolve(),
			};
			this.screens.set(screen.id, live);
			// The live view follows the newest open page of the screen's context.
			const track = (p: Page) => {
				// A popup keeps the size it asked for, but on a phone it fills the
				// screen like the other pages.
				if (screen.device && p !== page)
					p.setViewportSize(screen.device.viewport).catch(() => {});
				live.pages.push(p);
				p.once("close", () => {
					live.pages = live.pages.filter((x) => x !== p);
					follow(live);
				});
				follow(live);
			};
			// Pages that opened while starting are already in the context.
			context.on("page", track);
			for (const p of context.pages()) track(p);
		} catch (err) {
			// A stuck WebKit may never close. Playwright kills it when the server exits.
			if (browser)
				await withTimeout(
					browser.close(),
					CLOSE_TIMEOUT_MS,
					"webkit did not close",
				).catch(() => {});
			throw err;
		}
	}

	/** Closing the browser also removes its profile and its socket. */
	async stop(screenId: string): Promise<void> {
		const live = this.release(screenId);
		if (live) return live.browser.close();
		const starting = this.starting.get(screenId);
		if (!starting) return;
		// The start closes its browser itself. Closing a launched one now ends
		// the rest of the start at once.
		this.stopped.add(screenId);
		this.launched
			.get(screenId)
			?.close()
			.catch(() => {});
		await starting;
	}

	/** The internal socket path. The server bridges to it and never exposes it. */
	connectUrl(screenId: string): string {
		return this.live(screenId).endpoint;
	}

	stream(screenId: string, onFrame: (frame: Frame) => void): () => void {
		const live = this.live(screenId);
		live.subscribers.add(onFrame);
		if (live.subscribers.size === 1) startCast(live, live.page);
		return () => {
			if (live.subscribers.delete(onFrame) && live.subscribers.size === 0) {
				const { page } = live;
				cast(live, () => page.screencast.stop());
			}
		};
	}

	input(screenId: string, event: InputEvent): Promise<void> {
		const live = this.live(screenId);
		const done = live.inputs.then(() => {
			const { page } = live;
			return withTimeout(
				applyInput(page, event, live.device),
				INPUT_TIMEOUT_MS,
				"input did not finish",
			).catch(async (err: Error) => {
				// The stuck input may hold modifier keys, and Playwright keeps them
				// on the page. Release them before the next input runs.
				if (err.name === "TimeoutError")
					for (const [key] of MODIFIERS)
						await withTimeout(
							page.keyboard.up(key),
							KEY_UP_TIMEOUT_MS,
							"key up did not finish",
						).catch(() => {});
				throw err;
			});
		});
		live.inputs = done.catch(() => {});
		return done;
	}

	/** Unregisters a running screen. */
	private release(screenId: string): Live | undefined {
		const live = this.screens.get(screenId);
		this.screens.delete(screenId);
		return live;
	}

	private live(screenId: string): Live {
		const live = this.screens.get(screenId);
		if (!live) throw new Error(`screen ${screenId} is not running`);
		return live;
	}
}
