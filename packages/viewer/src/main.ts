import { pickStrings, type Strings } from "./strings.js";
import {
	afterClose,
	isPasteKey,
	placeholderText,
	type RunView,
	screenHint,
	screenLabel,
	statusText,
	viewState,
} from "./view-state.js";

interface FrameMessage {
	screenId: string;
	data: string;
	metadata: { deviceWidth: number; deviceHeight: number };
}

interface ScreenView {
	/** Hidden until the first frame is drawn. */
	canvas: HTMLCanvasElement;
	/** Says what the screen waits for until then. */
	placeholder: HTMLElement;
	/** The metadata of the frame on the canvas, for input coordinates. */
	metadata?: FrameMessage["metadata"];
	/** What touching the screen does, or that a person is working on it. */
	hint: HTMLElement;
	/** The newest frame that hasn't been drawn yet. */
	next?: FrameMessage;
	drawing: boolean;
}

/** Bits of CDP's `modifiers`. */
const ALT = 1;
const CTRL = 2;
const META = 4;
const SHIFT = 8;
/** `MouseEvent.button` to CDP's button names. */
const BUTTONS = ["left", "middle", "right", "back", "forward"];
const MAX_WHEEL_DELTA = 10_000;
const MAX_CLICK_COUNT = 0xffff;
const RETRY_MS = 2000;

const el = (id: string) => document.getElementById(id) as HTMLElement;
const status = el("status");
const reason = el("reason");
const notice = el("notice");
const screensEl = el("screens");
/** A finger, not a mouse: the same test the stylesheet uses for its bigger targets. */
const touch = matchMedia("(pointer: coarse)");
const sendText = el("send-text") as HTMLFormElement;
const textField = el("text") as HTMLInputElement;
const endRun = el("end-run") as HTMLButtonElement;

const t = pickStrings(navigator.languages);
document.documentElement.lang = t.lang;
for (const e of document.querySelectorAll<HTMLElement>("[data-t]")) {
	e.textContent = t[e.dataset.t as keyof Strings] as string;
}

const token = readToken();
// Keep the token out of the address bar and history.
history.replaceState(null, "", location.pathname);

/**
 * The token from the URL fragment, kept in this tab's sessionStorage so a
 * reload (which no longer has it in the URL) still finds it, inside the
 * server's 10s grace.
 */
function readToken(): string {
	const key = `screenfarm-token:${location.pathname}`;
	const fromUrl = new URLSearchParams(location.hash.slice(1)).get("token");
	try {
		if (fromUrl) sessionStorage.setItem(key, fromUrl);
		return fromUrl ?? sessionStorage.getItem(key) ?? "";
	} catch {
		// Storage can be off. The link still works, a reload just won't.
		return fromUrl ?? "";
	}
}

const screens = new Map<string, ScreenView>();
let run: RunView | undefined;
let ws: WebSocket | undefined;
let retries = 0;
/** Set when reconnecting would do harm, or can't help. */
let stopped = false;
/** When the connection was lost, until a reconnect says hello again. */
let lostAt: number | undefined;
/** The socket is open and authenticated: input can go out. */
let ready = false;
/** Who has the screen open, when the server turned this page away (ADR 0029). */
let inUseBy: string | undefined;

/**
 * Sends input to the screen. The first input switches the screen to this
 * person (ADR 0029). False if it can't go out.
 */
function sendInput(screenId: string, event: object): boolean {
	if (!ready || ws?.readyState !== WebSocket.OPEN) return false;
	ws.send(JSON.stringify({ type: "input", screenId, event }));
	return true;
}

/** The notice for each way the page stops for good. */
const stoppedText = {
	invalid: () => t.invalidLink,
	replaced: () => t.replaced,
	lost: () => t.lost,
	inUse: () => (inUseBy ? t.inUse(inUseBy) : t.inUseNoName),
	released: () => t.released,
};

function show(message: string): void {
	notice.textContent = message;
	notice.hidden = message === "";
}

function connect(): void {
	const socket = new WebSocket(
		new URL("../ws", location.href.replace(/^http/, "ws")),
	);
	ws = socket;
	let opened = false;
	socket.onopen = () => {
		opened = true;
		if (notice.dataset.blocked) show("");
		delete notice.dataset.blocked;
		socket.send(JSON.stringify({ type: "auth", token }));
	};
	socket.onmessage = (e) => receive(JSON.parse(String(e.data)));
	socket.onclose = (e) => {
		ready = false;
		render();
		if (stopped) return;
		lostAt ??= Date.now();
		const next = afterClose(e.code, lostAt, Date.now());
		// The run ended, and its final state is already on the page.
		if (next === "ended") return;
		if (next === "retry") {
			if (!opened) {
				show(t.cantReach);
				// For whoever runs the server: the page loaded, but /ws didn't open.
				console.warn(
					"ScreenFarm: the WebSocket didn't open. Behind a reverse proxy, allow WebSocket upgrades.",
				);
				notice.dataset.blocked = "1";
			}
			// Once right away, then every 2s: a reload or a blip lands inside the
			// server's 10s grace, so the screen stays this page's.
			setTimeout(connect, retries++ === 0 ? 0 : RETRY_MS);
			return;
		}
		stopped = true;
		if (!(next === "lost" && notice.dataset.blocked)) show(stoppedText[next]());
		render();
	};
}

function receive(msg: Record<string, unknown>): void {
	switch (msg.type) {
		case "hello": {
			// Only a server that authenticated us resets the backoff, not one that
			// accepts the upgrade and then drops it.
			retries = 0;
			lostAt = undefined;
			ready = true;
			const ids = msg.screenIds as string[];
			for (const [i, id] of ids.entries()) {
				addScreen(id, screenLabel(i, ids.length, t));
			}
			break;
		}
		case "run":
			run = msg.run as RunView;
			break;
		case "frame":
			frame(msg as unknown as FrameMessage);
			return;
		case "error":
			// The close (4423) that follows says so; this only tells who.
			if (msg.code === "screen_in_use") {
				inUseBy = typeof msg.name === "string" ? msg.name : undefined;
				return;
			}
			error(msg.code as string);
			break;
	}
	render();
}

function error(code: string): void {
	if (code !== "input_busy") console.warn(`ScreenFarm: server error ${code}`);
	show(code === "input_busy" ? t.inputBusy : t.somethingWrong);
}

function render(): void {
	if (!run) return;
	const state = viewState(run);
	status.textContent = statusText(state, t);
	document.title = `${status.textContent} · ScreenFarm`;
	const needsHuman = state.kind === "live" ? state.needsHuman : undefined;
	reason.textContent = needsHuman === undefined ? "" : needsHuman || t.noReason;
	reason.hidden = needsHuman === undefined;

	for (const view of screens.values()) {
		view.placeholder.textContent = placeholderText(state, t);
		// A stopped page can still show a live run; it takes no input any more.
		view.hint.textContent = stopped ? "" : screenHint(state, touch.matches, t);
	}
	// The last frame stays up after the run ends; dimmed, it doesn't look live.
	screensEl.classList.toggle("ended", state.kind === "finished");
	// A phone has no keyboard that reaches the screen, so it types here.
	sendText.hidden = stopped || !touch.matches || state.kind !== "live";
	endRun.hidden = stopped || state.kind === "finished";
}

function addScreen(screenId: string, label: string): void {
	if (screens.has(screenId)) return;
	const figure = document.createElement("figure");
	const placeholder = document.createElement("p");
	placeholder.className = "placeholder";
	placeholder.textContent = run ? placeholderText(viewState(run), t) : "";
	const canvas = document.createElement("canvas");
	canvas.setAttribute("aria-label", label);
	canvas.hidden = true;
	const caption = document.createElement("figcaption");
	caption.textContent = label;
	caption.title = screenId;
	const hint = document.createElement("p");
	hint.className = "hint";
	hint.setAttribute("aria-live", "polite");
	figure.append(hint, placeholder, canvas, caption);
	screensEl.append(figure);
	const view: ScreenView = { canvas, placeholder, hint, drawing: false };
	screens.set(screenId, view);
	listen(screenId, view);
}

function frame(msg: FrameMessage): void {
	const view = screens.get(msg.screenId);
	if (!view) return;
	view.next = msg;
	if (!view.drawing) void draw(view);
}

/** Draws frames one at a time. A frame that is overtaken before its turn is skipped. */
async function draw(view: ScreenView): Promise<void> {
	view.drawing = true;
	while (view.next) {
		const msg = view.next;
		view.next = undefined;
		try {
			const binary = atob(msg.data);
			const bytes = new Uint8Array(binary.length);
			for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
			const bitmap = await createImageBitmap(
				new Blob([bytes], { type: "image/jpeg" }),
			);
			const { canvas } = view;
			if (canvas.width !== bitmap.width) canvas.width = bitmap.width;
			if (canvas.height !== bitmap.height) canvas.height = bitmap.height;
			canvas.classList.toggle("portrait", bitmap.height > bitmap.width);
			canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
			canvas.hidden = false;
			view.placeholder.hidden = true;
			bitmap.close();
			view.metadata = msg.metadata;
		} catch {
			// A frame that doesn't decode is dropped; the next one replaces it.
		}
	}
	view.drawing = false;
}

/** Sends the canvas's input to the screen. */
function listen(screenId: string, view: ScreenView): void {
	const { canvas } = view;
	canvas.tabIndex = 0;
	// A canvas never starts IME composition (Korean, Japanese, Chinese), so a
	// mouse click gives the keyboard to this unseen text box over the screen.
	const keys = document.createElement("textarea");
	keys.className = "keys";
	keys.tabIndex = -1;
	keys.spellcheck = false;
	keys.autocapitalize = "off";
	keys.setAttribute("autocomplete", "off");
	keys.setAttribute("aria-label", canvas.getAttribute("aria-label") ?? "");
	canvas.before(keys);
	/** What the screen shows of the letter an IME is composing in `keys`. */
	let composed = "";
	const send = (event: object) => sendInput(screenId, event);
	const modifiers = (e: MouseEvent | KeyboardEvent) =>
		(e.altKey ? ALT : 0) |
		(e.ctrlKey ? CTRL : 0) |
		(e.metaKey ? META : 0) |
		(e.shiftKey ? SHIFT : 0);
	/** Canvas pixels to the page's CSS pixels. Pointer input waits for a frame. */
	const point = (e: MouseEvent) => {
		const m = view.metadata;
		return (
			m && {
				x: (e.offsetX / canvas.clientWidth) * m.deviceWidth,
				y: (e.offsetY / canvas.clientHeight) * m.deviceHeight,
			}
		);
	};
	const mouse = (type: string, e: MouseEvent, clickCount: number) => {
		const p = point(e);
		const sent =
			p &&
			send({
				kind: "mouse",
				type,
				...p,
				button: type === "mouseMoved" ? "none" : (BUTTONS[e.button] ?? "none"),
				clickCount,
				modifiers: modifiers(e),
			});
		if (sent) e.preventDefault();
	};
	// `detail` counts clicks on mouse events, so double clicks work. It is 0 on
	// pointer events.
	const clicks = (e: MouseEvent) =>
		Math.min(Math.max(e.detail, 1), MAX_CLICK_COUNT);
	canvas.addEventListener("pointerdown", (e) => {
		// Touch focuses the canvas, so a phone's keyboard doesn't pop up.
		if (e.pointerType === "mouse") keys.focus({ preventScroll: true });
		else canvas.focus();
		// A drag that ends outside the canvas still sends its release.
		canvas.setPointerCapture(e.pointerId);
	});
	canvas.addEventListener("mousedown", (e) => {
		// Otherwise the browser moves focus from the text box to the canvas.
		e.preventDefault();
		// The click would end the screen's composition there, so finish it here
		// first: the IME commits on blur, and compositionend sends the letter.
		if (composed) {
			keys.blur();
			keys.focus({ preventScroll: true });
		}
		mouse("mousePressed", e, clicks(e));
	});
	canvas.addEventListener("mouseup", (e) =>
		mouse("mouseReleased", e, clicks(e)),
	);
	// Hover moves matter to pages, but one per animation frame is enough.
	let move: PointerEvent | undefined;
	canvas.addEventListener("pointermove", (e) => {
		if (!move) {
			requestAnimationFrame(() => {
				if (move) mouse("mouseMoved", move, 0);
				move = undefined;
			});
		}
		move = e;
	});
	canvas.addEventListener("contextmenu", (e) => e.preventDefault());
	canvas.addEventListener(
		"wheel",
		(e) => {
			const p = point(e);
			const clamp = (d: number) =>
				Math.max(-MAX_WHEEL_DELTA, Math.min(MAX_WHEEL_DELTA, d));
			const sent =
				p &&
				send({
					kind: "wheel",
					...p,
					deltaX: clamp(e.deltaX),
					deltaY: clamp(e.deltaY),
				});
			if (sent) e.preventDefault();
		},
		{ passive: false },
	);
	const key = (type: string) => (e: KeyboardEvent) => {
		// Ctrl+Esc gives the keyboard back to the page, so Tab leaves the screen.
		if (e.key === "Escape" && e.ctrlKey) {
			if (type === "keyDown") (e.target as HTMLElement).blur();
			return;
		}
		// The IME takes this key; the finished text goes out at compositionend.
		if (e.isComposing || e.keyCode === 229) return;
		// Let the browser paste; the paste event sends the text.
		if (isPasteKey(e)) return;
		// A printable key types its character, unless it is a shortcut.
		const types =
			type === "keyDown" && e.key.length === 1 && !e.ctrlKey && !e.metaKey;
		const sent = send({
			kind: "key",
			type,
			key: e.key,
			code: e.code,
			...(types && { text: e.key }),
			modifiers: modifiers(e),
		});
		if (sent) e.preventDefault();
	};
	for (const target of [canvas, keys] as HTMLElement[]) {
		target.addEventListener("paste", (e) => {
			const text = e.clipboardData?.getData("text/plain");
			if (text && send({ kind: "text", text })) e.preventDefault();
		});
		target.addEventListener("keydown", key("keyDown"));
		target.addEventListener("keyup", key("keyUp"));
	}
	// The screen shows the letter being composed, and the finished text
	// replaces it. An empty compositionend (the letter erased) clears it,
	// unless it is clear already: a second "" would delete a selection there.
	keys.addEventListener("compositionupdate", (e) => {
		composed = e.data;
		send({ kind: "composition", text: e.data });
	});
	keys.addEventListener("compositionend", (e) => {
		if (e.data) send({ kind: "text", text: e.data });
		else if (composed) send({ kind: "composition", text: "" });
		composed = "";
		keys.value = "";
	});
	// Text that comes without a key press: an emoji picker, dictation.
	keys.addEventListener("input", (e) => {
		const { data, inputType, isComposing } = e as InputEvent;
		// compositionend sends composed text.
		if (isComposing || inputType.includes("Composition")) return;
		if (data) send({ kind: "text", text: data });
		keys.value = "";
	});
}

// For a phone, which has no keyboard for the screen.
sendText.addEventListener("submit", (e) => {
	e.preventDefault();
	// A control page is for one screen.
	const [screenId] = screens.keys();
	if (
		screenId &&
		textField.value &&
		sendInput(screenId, { kind: "text", text: textField.value })
	) {
		textField.value = "";
	}
});

// Ends the whole run for everyone (ADR 0027). The run update arrives over /ws.
endRun.addEventListener("click", async () => {
	if (!run || !confirm(t.confirmEnd)) return;
	endRun.disabled = true;
	try {
		const res = await fetch(new URL(`../runs/${run.id}/end`, location.href), {
			method: "POST",
			headers: { authorization: `Bearer ${token}` },
		});
		// 409: the run ended a moment ago; its final state comes over /ws.
		if (res.status === 409) return;
		if (!res.ok) throw new Error(`end: ${res.status}`);
		run = (await res.json()) as RunView;
		render();
	} catch (err) {
		console.warn("ScreenFarm:", err);
		show(t.somethingWrong);
	} finally {
		endRun.disabled = false;
	}
});

if (token) connect();
else show(t.incompleteLink);
