import {
	afterClose,
	controlButtons,
	handBack,
	isPasteKey,
	lostLeases,
	placeholderText,
	presenceText,
	type RunView,
	screenHint,
	screenLabel,
	statusText,
	viewState,
	watchOnlyText,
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
	/** Who watches and who is in control. */
	presence: HTMLElement;
	/** On a control page, whether the screen takes this page's input. */
	hint: HTMLElement;
	/** How many watch, from the last presence message. */
	watching?: number;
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
const handed = el("handed");
const watchOnly = el("watch-only");
const notice = el("notice");
const controls = el("controls");
const button = (id: string) => el(id) as HTMLButtonElement;
const take = button("take");
const release = button("release");
const done = button("done");
const screensEl = el("screens");
/** A finger, not a mouse: the same test the stylesheet uses for its bigger targets. */
const touch = matchMedia("(pointer: coarse)");
const sendText = el("send-text") as HTMLFormElement;
const textField = el("text") as HTMLInputElement;

/** "b" (board), "v" (view) or "c" (control). */
const mode = location.pathname.split("/").at(-2);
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
/** Leases this page holds: screenId → leaseId. */
const leases = new Map<string, string>();
let runId = "";
let run: RunView | undefined;
let ws: WebSocket | undefined;
let retries = 0;
/** Set when reconnecting would do harm, or can't help. */
let stopped = false;
/** When the connection was lost, until a reconnect says hello again. */
let lostAt: number | undefined;
/** The socket is open and authenticated: lease messages can go out. */
let ready = false;
/** Set when this page handed control back, until the run asks for a human again or ends. */
let handedBack: "sent" | "back" | undefined;

/** Sends input to a screen this page holds. False if it can't go out. */
function sendInput(screenId: string, event: object): boolean {
	const leaseId = leases.get(screenId);
	if (!leaseId || ws?.readyState !== WebSocket.OPEN) return false;
	ws.send(JSON.stringify({ type: "input", screenId, leaseId, event }));
	return true;
}

/** Sends a lease message, only on a ready socket. */
function sendLease(msg: object): boolean {
	if (!ready || ws?.readyState !== WebSocket.OPEN) return false;
	ws.send(JSON.stringify(msg));
	return true;
}

/** The notice for each way the page stops for good. */
const STOPPED = {
	invalid: "This link doesn't work any more. Ask for a new one.",
	replaced:
		"This link was opened in another tab or browser. Reload this page to use it here.",
	lost: "Lost the connection to the server. Reload the page to try again.",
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
				show("Can't reach the server. Trying again…");
				// For whoever runs the server: the page loaded, but /ws didn't open.
				console.warn(
					"ScreenFarm: the WebSocket didn't open. Behind a reverse proxy, allow WebSocket upgrades.",
				);
				notice.dataset.blocked = "1";
			}
			// Once right away, then every 2s: a reload or a blip lands inside the
			// server's 10s grace, so the lease comes back.
			setTimeout(connect, retries++ === 0 ? 0 : RETRY_MS);
			return;
		}
		stopped = true;
		leases.clear();
		if (!(next === "lost" && notice.dataset.blocked)) show(STOPPED[next]);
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
			runId = msg.runId as string;
			const ids = msg.screenIds as string[];
			for (const [i, id] of ids.entries()) {
				addScreen(id, screenLabel(i, ids.length));
			}
			// A reconnect took its lease back: hold it before the run says "human".
			if (msg.lease) {
				const { screenId, leaseId } = msg.lease as Record<string, string>;
				leases.set(screenId, leaseId);
			}
			break;
		}
		case "run":
			run = msg.run as RunView;
			break;
		case "lease":
			leases.set(msg.screenId as string, msg.leaseId as string);
			show("");
			break;
		case "presence":
			for (const p of msg.screens as { screenId: string; watching: number }[]) {
				const view = screens.get(p.screenId);
				if (view) view.watching = p.watching;
			}
			break;
		case "frame":
			frame(msg as unknown as FrameMessage);
			return;
		case "error":
			error(msg.code as string);
			break;
	}
	render();
}

/** This page's control went back to the agent: expiry, or grace over. */
const CONTROL_LOST =
	"Control went back to the agent. Take control again to continue.";

const ERRORS: Record<string, string> = {
	lease_held: "Someone else has control of this screen.",
	no_lease: CONTROL_LOST,
	input_busy:
		"The screen is slow to respond, so some of what you typed didn't arrive. Wait a moment and try again.",
};

function error(code: string): void {
	if (code === "no_lease") leases.clear();
	if (!ERRORS[code]) console.warn(`ScreenFarm: server error ${code}`);
	show(ERRORS[code] ?? "Something went wrong. Try again.");
}

function render(): void {
	if (!run) return;
	const state = viewState(run);
	status.textContent = statusText(state);
	document.title = `${status.textContent} · ScreenFarm`;
	const needsHuman = state.kind === "live" ? state.needsHuman : undefined;
	reason.textContent =
		needsHuman === undefined
			? ""
			: needsHuman || "The agent didn't say what it needs.";
	reason.hidden = needsHuman === undefined;

	handedBack = handBack(handedBack, state);
	handed.hidden = handedBack === undefined;
	const watchOnlyLine = watchOnlyText(state, mode);
	watchOnly.textContent = watchOnlyLine;
	watchOnly.hidden = !watchOnlyLine;

	// A lease the server handed back to the agent lapsed: expiry, or grace over.
	for (const screenId of lostLeases(run, leases.keys())) {
		leases.delete(screenId);
		show(CONTROL_LOST);
	}
	for (const [screenId, view] of screens) {
		view.placeholder.textContent = placeholderText(state);
		const lease = run.screens.find((s) => s.id === screenId)?.lease;
		const holder = lease?.holder;
		const held = leases.has(screenId);
		view.presence.textContent = presenceText(view.watching, holder, held, mode);
		// A stopped page can still show a live run; it takes no input any more.
		// After handing back, the person is done: don't invite them back in.
		view.hint.textContent =
			stopped || handedBack !== undefined
				? ""
				: screenHint(
						state,
						holder,
						held,
						mode,
						// expires_at is the server's clock; a few seconds of skew only shifts the count.
						lease?.expires_at === undefined
							? undefined
							: lease.expires_at - Date.now(),
						touch.matches,
					);
	}
	const buttons = controlButtons(needsHuman !== undefined, leases.size > 0);
	// The last frame stays up after the run ends; dimmed, it doesn't look live.
	screensEl.classList.toggle("ended", state.kind === "finished");
	// Until the run leaves needs_human, the buttons would offer what was just done.
	controls.hidden =
		stopped || mode !== "c" || state.kind !== "live" || handedBack === "sent";
	take.hidden = !buttons.take;
	release.hidden = !buttons.giveBack;
	done.hidden = !buttons.done;
	take.classList.toggle("primary", buttons.primary === "take");
	done.classList.toggle("primary", buttons.primary === "done");
	sendText.hidden = leases.size === 0;
	// While reconnecting, a lease message would be lost; wait for the socket.
	take.disabled = release.disabled = done.disabled = !ready;
}

function addScreen(screenId: string, label: string): void {
	if (screens.has(screenId)) return;
	const figure = document.createElement("figure");
	const placeholder = document.createElement("p");
	placeholder.className = "placeholder";
	placeholder.textContent = run ? placeholderText(viewState(run)) : "";
	const canvas = document.createElement("canvas");
	canvas.setAttribute("aria-label", label);
	canvas.hidden = true;
	const caption = document.createElement("figcaption");
	caption.textContent = label;
	caption.title = screenId;
	const presence = document.createElement("p");
	presence.className = "presence";
	presence.setAttribute("aria-live", "polite");
	const hint = document.createElement("p");
	hint.className = "hint";
	figure.append(hint, placeholder, canvas, caption, presence);
	screensEl.append(figure);
	const view: ScreenView = {
		canvas,
		placeholder,
		presence,
		hint,
		drawing: false,
	};
	screens.set(screenId, view);
	if (mode === "c") listen(screenId, view);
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

/** Sends the canvas's input to the screen while this page holds its lease. */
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
		// Ctrl+Esc gives the keyboard back to the page, so Tab reaches the buttons.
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
	keys.addEventListener("compositionend", (e) => {
		if (e.data) send({ kind: "text", text: e.data });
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

take.addEventListener("click", () => {
	handedBack = undefined;
	for (const screenId of screens.keys()) {
		sendLease({ type: "lease.acquire", screenId });
	}
});

/** Hands every lease this page holds back to the agent. Needs a ready socket. */
function releaseAll(): void {
	if (!ready) return;
	for (const [screenId, leaseId] of leases) {
		sendLease({ type: "lease.release", screenId, leaseId });
	}
	if (leases.size > 0) handedBack = "sent";
	leases.clear();
	render();
}

release.addEventListener("click", releaseAll);

// For a phone, which has no keyboard for the screen, and for typing in one go.
sendText.addEventListener("submit", (e) => {
	e.preventDefault();
	// A control page is for one screen, so it holds at most one lease.
	const [screenId] = leases.keys();
	if (
		screenId &&
		textField.value &&
		sendInput(screenId, { kind: "text", text: textField.value })
	) {
		textField.value = "";
	}
});

done.addEventListener("click", async () => {
	// Releasing the run's last held screen resumes it (ADR 0016). Resume
	// explicitly only if this page held nothing.
	if (!ready) return;
	if (leases.size > 0) return releaseAll();
	const res = await fetch(new URL(`../runs/${runId}/resume`, location.href), {
		method: "POST",
		headers: { authorization: `Bearer ${token}` },
	});
	if (res.ok) {
		handedBack = "sent";
		return render();
	}
	const code = await res.json().then(
		(body) => body?.error?.code,
		() => undefined,
	);
	show(
		code === "lease_held"
			? "Someone else is still using a screen. Wait until they're done."
			: "Couldn't hand control back to the agent. Try again.",
	);
});

// Counts the time left down while this page holds a screen.
setInterval(() => {
	if (leases.size > 0) render();
}, 1000);

if (token) connect();
else show("This link is incomplete. Open the full link you were given.");
