import type { Frame, InputEvent, Screen, ScreenDriver } from "@screenfarm/core";
import { Cdp } from "./cdp.js";
import { type Chromium, launchChromium, stopChromium } from "./chromium.js";

const ATTACH_TIMEOUT_MS = 15_000;

const INPUT_METHOD: Record<InputEvent["kind"], string> = {
	mouse: "Input.dispatchMouseEvent",
	wheel: "Input.dispatchMouseEvent",
	key: "Input.dispatchKeyEvent",
	text: "Input.insertText",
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

interface Live {
	chromium: Chromium;
	cdp: Cdp;
	/** The flat CDP session attached to the first page. */
	sessionId: string;
	subscribers: Set<(frame: Frame) => void>;
}

// ponytail: the screencast follows only the first page target. Popups and new
// tabs don't show up in the viewer (a documented limitation).
export class WebDriver implements ScreenDriver {
	private readonly screens = new Map<string, Live>();
	private readonly starting = new Set<string>();
	/** Screens whose stop() arrived while they were starting. */
	private readonly stopped = new Set<string>();

	constructor(
		private readonly opts: { chromiumPath: string; dataDir: string },
	) {}

	async start(
		screen: Screen,
		onExit: (code: number | null) => void,
	): Promise<void> {
		this.starting.add(screen.id);
		let chromium: Chromium | undefined;
		let cdp: Cdp | undefined;
		try {
			chromium = await launchChromium({
				...this.opts,
				screenId: screen.id,
				startUrl: screen.startUrl,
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
			const attached = Cdp.connect(launched.wsUrl).then(async (c) => {
				cdp = c;
				return this.attach(launched, c);
			});
			const live = await Promise.race([
				attached,
				new Promise<never>((_, reject) =>
					setTimeout(
						() => reject(new Error("chromium did not attach in time")),
						ATTACH_TIMEOUT_MS,
					).unref(),
				),
			]);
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
				if (p.sessionId === live.sessionId) gone();
			});
			live.cdp.on("Inspector.targetCrashed", (_, from) => {
				if (from === live.sessionId) gone();
			});
			live.cdp.send("Inspector.enable", {}, live.sessionId).catch(() => {});
		} catch (err) {
			cdp?.close();
			if (chromium) await stopChromium(chromium);
			throw err;
		} finally {
			this.starting.delete(screen.id);
			this.stopped.delete(screen.id);
		}
	}

	async stop(screenId: string): Promise<void> {
		const live = this.release(screenId);
		if (live) await stopChromium(live.chromium);
		else if (this.starting.has(screenId)) this.stopped.add(screenId);
	}

	/** The internal DevTools URL. The server pipes to it and never exposes it. */
	connectUrl(screenId: string): string {
		return this.live(screenId).chromium.wsUrl;
	}

	stream(screenId: string, onFrame: (frame: Frame) => void): () => void {
		const live = this.live(screenId);
		const send = (method: string, params = {}) =>
			live.cdp.send(method, params, live.sessionId).catch(() => {});
		live.subscribers.add(onFrame);
		if (live.subscribers.size === 1) {
			send("Page.startScreencast", { format: "jpeg", quality: 70 });
		}
		return () => {
			if (live.subscribers.delete(onFrame) && live.subscribers.size === 0) {
				send("Page.stopScreencast");
			}
		};
	}

	async input(screenId: string, event: InputEvent): Promise<void> {
		const { cdp, sessionId } = this.live(screenId);
		const { kind, ...params } = event;
		const extra =
			event.kind === "wheel"
				? { type: "mouseWheel" }
				: event.kind === "key"
					? { windowsVirtualKeyCode: keyCode(event.code) }
					: {};
		await cdp.send(INPUT_METHOD[kind], { ...params, ...extra }, sessionId);
	}

	/** Denies downloads and attaches to the first page. */
	private async attach(chromium: Chromium, cdp: Cdp): Promise<Live> {
		await cdp.send("Browser.setDownloadBehavior", { behavior: "deny" });
		const { targetInfos } = await cdp.send<{
			targetInfos: { targetId: string; type: string }[];
		}>("Target.getTargets");
		const page = targetInfos.find((t) => t.type === "page");
		if (!page) throw new Error("chromium has no page target");
		const { sessionId } = await cdp.send<{ sessionId: string }>(
			"Target.attachToTarget",
			{ targetId: page.targetId, flatten: true },
		);
		const live: Live = { chromium, cdp, sessionId, subscribers: new Set() };
		cdp.on("Page.screencastFrame", (params, from) => {
			if (from !== sessionId) return;
			cdp
				.send(
					"Page.screencastFrameAck",
					{ sessionId: params.sessionId },
					sessionId,
				)
				.catch(() => {});
			// Only the fields viewers get (docs/spec/SPEC.md#ws-messages).
			const { deviceWidth, deviceHeight, offsetTop, pageScaleFactor } =
				params.metadata;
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
		return live;
	}

	private live(screenId: string): Live {
		const live = this.screens.get(screenId);
		if (!live) throw new Error(`screen ${screenId} is not running`);
		return live;
	}
}
