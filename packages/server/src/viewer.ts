import {
	type Farm,
	FarmError,
	type Frame,
	type InputEvent,
	isTerminal,
	type TokenClaims,
} from "@screenfarm/core";
import { WebSocket } from "ws";
import { Fanout } from "./fanout.js";
import type { Runtime } from "./runtime.js";

const AUTH_TIMEOUT_MS = 5000;
/** Inputs handed to a screen's driver and not settled yet, at most (ADR 0021). */
const MAX_INPUT_IN_FLIGHT = 32;
/** At most one log line about the socket caps this often. */
const LIMIT_LOG_MS = 10_000;
/** At most one `input_busy` per socket this often for a backed-up browser. */
const BUSY_NOTICE_MS = 1000;
/** How long a refused client gets to finish the close handshake. */
const TERMINATE_AFTER_MS = 1000;
const PING_MS = 15_000;
const FLUSH_MS = 100;
/** A socket this far behind on control messages isn't reading them. */
const MAX_BUFFERED = 4 * 1024 * 1024;
const MAX_WHEEL_DELTA = 10_000;
/** An IME composes a few letters at a time; WebKit selects each one with a key press. */
const MAX_COMPOSITION = 256;
const BUTTONS = ["none", "left", "middle", "right", "back", "forward"];

// Both lists are in docs/spec/SPEC.md#ws-messages; test/spec.test.ts keeps them in sync.
export const CLOSE_CODES = {
	unauthorized: 4401,
	replaced: 4409,
	run_ended: 4410,
	released: 4411,
	screen_in_use: 4423,
} as const;
/** Every `code` of an `{type: "error"}` message. */
export const WS_ERROR_CODES = [
	"unauthorized",
	"forbidden",
	"screen_in_use",
	"bad_message",
	"invalid_state",
	"input_busy",
] as const;
type WsErrorCode = (typeof WS_ERROR_CODES)[number];

/** ADR 0019: waiting sockets can't take an authenticated socket's place. */
export interface ViewerLimits {
	/** Authenticated /ws sockets. */
	maxSockets: number;
	/** Sockets waiting for `auth`. The longest-waiting one makes room for a new one. */
	maxPending: number;
}

interface Viewer {
	ws: WebSocket;
	/** Answered the last ping. */
	alive: boolean;
	token: string;
	/** Set once the socket has authenticated. */
	claims?: TokenClaims;
	/** The screens this token may see. */
	screenIds: string[];
	/** When this socket was last told the browser is backed up. */
	busyNoticeAt?: number;
}

/** A message the client got wrong, answered with `{type: "error", code}`. */
class ViewerError extends Error {
	constructor(readonly code: "bad_message" | "input_busy") {
		super(code);
	}
}
const badMessage = () => new ViewerError("bad_message");

/**
 * WS /ws (docs/spec/SPEC.md#ws-messages): run state, frames and input for
 * the one control link that has each screen open (ADR 0029).
 */
export class Viewers {
	private readonly viewers = new Set<Viewer>();
	private limitHits = { refused: 0, evicted: 0 };
	private inputFailures = { all: 0, backedUp: 0 };
	private inputFailureLoggedAt = Number.NEGATIVE_INFINITY;
	private limitLoggedAt = Number.NEGATIVE_INFINITY;
	/** Inputs each screen's driver hasn't settled yet. */
	private readonly inputsInFlight = new Map<string, number>();
	/** Sockets that haven't authenticated yet, oldest first. */
	private readonly pending = new Set<Viewer>();
	/** Authenticated viewers by run. Each of these runs has one runtime watch. */
	private readonly byRun = new Map<
		string,
		{ viewers: Set<Viewer>; unwatch: () => void }
	>();
	/** Authenticated viewers by the screens they see. */
	private readonly byScreen = new Map<string, Set<Viewer>>();
	/** One driver stream per live screen that has a viewer. */
	private readonly streams = new Map<string, () => void>();
	/**
	 * The last frame of each streamed screen: its size clamps input, and a
	 * viewer that joins gets it at once, since a static page sends no more.
	 */
	private readonly lastFrame = new Map<
		string,
		{ metadata: Frame["metadata"]; msg: string }
	>();
	private readonly fanout = new Fanout();
	private readonly farm: Farm;
	private readonly limits: ViewerLimits;
	private timers: NodeJS.Timeout[] = [];

	constructor(
		private readonly runtime: Runtime,
		private readonly now: () => number,
		limits: Partial<ViewerLimits> = {},
	) {
		this.farm = runtime.farm;
		this.limits = { maxSockets: 1000, maxPending: 100, ...limits };
	}

	/** Starts pinging every 15s and flushing frames every 100ms. */
	start(): void {
		this.timers = [
			setInterval(() => this.ping(), PING_MS),
			setInterval(() => this.fanout.flush(), FLUSH_MS),
		];
	}

	/**
	 * Counts a refused auth or an evicted waiting socket, and logs the counts at
	 * most every 10s, so an operator can tell a flood from churn.
	 */
	private limitHit(kind: "refused" | "evicted"): void {
		this.limitHits[kind]++;
		const now = this.now();
		if (now - this.limitLoggedAt < LIMIT_LOG_MS) return;
		const { refused, evicted } = this.limitHits;
		console.warn(
			`/ws limits: ${refused} auth(s) refused at the ${this.limits.maxSockets}-socket cap or with a link still closing, ${evicted} waiting socket(s) evicted at the ${this.limits.maxPending}-socket waiting cap`,
		);
		this.limitHits = { refused: 0, evicted: 0 };
		this.limitLoggedAt = now;
	}

	close(): void {
		for (const timer of this.timers) clearInterval(timer);
		for (const v of this.viewers) v.ws.terminate();
	}

	connect(ws: WebSocket): void {
		// A Set keeps insertion order, so the first one has waited longest.
		if (this.pending.size >= this.limits.maxPending) {
			const [oldest] = this.pending;
			this.pending.delete(oldest);
			oldest.ws.terminate();
			this.limitHit("evicted");
		}
		const v: Viewer = { ws, alive: true, token: "", screenIds: [] };
		this.viewers.add(v);
		this.pending.add(v);
		const timer = setTimeout(() => this.reject(v), AUTH_TIMEOUT_MS);
		ws.on("pong", () => {
			v.alive = true;
		});
		// "close" follows every "error" and does the cleanup.
		ws.on("error", () => {});
		ws.on("close", () => {
			clearTimeout(timer);
			this.disconnected(v);
		});
		ws.on("message", (data) => {
			// Messages can still arrive after we started closing.
			if (ws.readyState !== WebSocket.OPEN) return;
			const msg = parse(String(data));
			if (v.claims) return this.handle(v, msg);
			clearTimeout(timer);
			this.auth(v, msg);
		});
	}

	/**
	 * Terminates sockets that didn't answer the last ping, closes those whose
	 * token expired, and pings the rest.
	 */
	ping(): void {
		const now = this.now();
		for (const v of this.viewers) {
			if (!v.alive) {
				v.ws.terminate();
			} else if (v.claims && v.claims.exp <= now) {
				this.reject(v);
			} else {
				v.alive = false;
				v.ws.ping();
			}
		}
	}

	/** Closes (4401 unless told), and drops the socket if the client doesn't finish closing. */
	private reject(v: Viewer, code: number = CLOSE_CODES.unauthorized): void {
		v.ws.close(code);
		setTimeout(() => v.ws.terminate(), TERMINATE_AFTER_MS).unref();
	}

	private auth(v: Viewer, msg: Record<string, unknown> | undefined) {
		const token =
			msg?.type === "auth" && typeof msg.token === "string" ? msg.token : "";
		const runId = this.farm.claims(token)?.run;
		let claims: TokenClaims;
		try {
			if (!runId) throw new FarmError("unauthorized");
			claims = this.farm.authorize(token, { action: "run:read", runId });
			// Only a control link opens a screen: there are no watch links (ADR 0029).
			if (claims.scp !== "screen:control") throw new FarmError("forbidden");
		} catch {
			return this.reject(v);
		}
		const run = this.farm.getRun(runId);
		if (!run) return this.reject(v);
		// Every authenticated socket counts, closing ones too, except the open
		// one this auth replaces. A token may have one more still closing: past
		// that, a link reconnecting faster than its closes finish would pile up.
		let counted = 0;
		let mine = 0;
		for (const o of this.viewers) {
			if (!o.claims) continue;
			if (o.claims.jti === claims.jti) {
				mine++;
				if (o.ws.readyState === WebSocket.OPEN) continue;
			}
			counted++;
		}
		if (mine >= 2 || counted >= this.limits.maxSockets) {
			this.limitHit("refused");
			return v.ws.terminate();
		}
		this.pending.delete(v);
		const ended = isTerminal(run);
		const screenId = claims.scr ?? "";
		if (!ended) {
			// One person per screen (ADR 0029): another link has it, so this one
			// learns only who, and gets nothing of the screen.
			try {
				this.farm.openScreen(screenId, claims);
			} catch {
				const name = this.farm.getScreen(screenId)?.occupant?.name;
				this.send(v, {
					type: "error",
					code: "screen_in_use",
					...(name !== undefined && { name }),
				});
				return this.reject(v, CLOSE_CODES.screen_in_use);
			}
		}
		// One socket per token (ADR 0015): the newest wins, before it says hello.
		for (const old of this.viewers) {
			if (old.claims?.jti !== claims.jti) continue;
			if (old.ws.readyState === WebSocket.OPEN) {
				this.reject(old, CLOSE_CODES.replaced);
			}
			// It stops receiving now, not when its close completes. One still
			// closing must not start the grace later, while this one has the screen.
			this.leave(old);
		}
		v.claims = claims;
		v.token = token;
		v.screenIds = [screenId];

		this.send(v, {
			type: "hello",
			scope: claims.scp,
			runId,
			screenIds: v.screenIds,
		});
		this.send(v, { type: "run", run: this.runtime.view(runId) });
		if (ended) return v.ws.close(CLOSE_CODES.run_ended);
		this.join(v, runId);
		this.syncStreams();
	}

	private join(v: Viewer, runId: string): void {
		let run = this.byRun.get(runId);
		if (!run) {
			const unwatch = this.runtime.watch(runId, () => this.changed(runId));
			run = { viewers: new Set(), unwatch };
			this.byRun.set(runId, run);
		}
		run.viewers.add(v);
		for (const screenId of v.screenIds) {
			const viewers = this.byScreen.get(screenId) ?? new Set();
			this.byScreen.set(screenId, viewers.add(v));
			const last = this.lastFrame.get(screenId);
			if (last) this.fanout.push(v.ws, screenId, last.msg);
		}
	}

	/** Stops sending to `v`. False if it had already left, or never joined. */
	private leave(v: Viewer): boolean {
		const runId = v.claims?.run ?? "";
		const run = this.byRun.get(runId);
		if (!run?.viewers.delete(v)) return false;
		if (run.viewers.size === 0) {
			run.unwatch();
			this.byRun.delete(runId);
		}
		for (const screenId of v.screenIds) {
			const viewers = this.byScreen.get(screenId);
			viewers?.delete(v);
			if (viewers?.size === 0) this.byScreen.delete(screenId);
		}
		return true;
	}

	private handle(v: Viewer, msg: Record<string, unknown> | undefined) {
		try {
			const screenId = msg?.screenId;
			if (typeof screenId !== "string") throw badMessage();
			if (msg?.type === "input") return this.input(v, screenId, msg.event);
			throw badMessage();
		} catch (err) {
			let code: WsErrorCode = "bad_message";
			if (err instanceof ViewerError) code = err.code;
			else if (err instanceof FarmError) {
				// A removed run, or (never, for these messages) an unsatisfiable one.
				code =
					err.code === "run_not_found" || err.code === "unsatisfiable"
						? "invalid_state"
						: err.code;
			}
			this.sendError(v, code);
		}
	}

	private input(v: Viewer, screenId: string, event: unknown): void {
		const parsed = parseEvent(event);
		// Core checks the scope and that this link has the screen open.
		this.farm.authorize(v.token, { action: "input", screenId });
		// A pointer passing over the screen isn't touching it: while the agent
		// works, it would only get in the agent's way (ADR 0029).
		if (
			parsed.kind === "mouse" &&
			parsed.type === "mouseMoved" &&
			this.farm.getScreen(screenId)?.lease.holder !== "human"
		) {
			return;
		}
		const size = this.lastFrame.get(screenId)?.metadata;
		const pointer = parsed.kind === "mouse" || parsed.kind === "wheel";
		const driver = this.runtime.driverOf(screenId);
		if (
			(pointer && !size) ||
			this.farm.getScreen(screenId)?.state !== "live" ||
			!driver
		) {
			throw new FarmError("invalid_state");
		}
		const inFlight = this.inputsInFlight.get(screenId) ?? 0;
		if (inFlight >= MAX_INPUT_IN_FLIGHT) throw new ViewerError("input_busy");
		// A person's input switches the screen to them, before it lands (ADR 0029).
		this.runtime.apply(this.farm.takeOver(screenId));
		this.inputsInFlight.set(screenId, inFlight + 1);
		// A driver that throws instead of rejecting still settles the count.
		Promise.resolve()
			.then(() => driver.input(screenId, size ? clamp(parsed, size) : parsed))
			.catch((err: Error) => this.inputFailed(v, err))
			.finally(() => {
				const left = (this.inputsInFlight.get(screenId) ?? 1) - 1;
				if (left > 0) this.inputsInFlight.set(screenId, left);
				else this.inputsInFlight.delete(screenId);
			});
	}

	/**
	 * Logs failed inputs at most every 10s with a count, since a holder sending
	 * fast to a browser that stopped reading fails every one. When the web
	 * driver's DevTools socket is backed up (ADR 0021), the holder is told why
	 * with `input_busy`, at most once a second.
	 */
	private inputFailed(v: Viewer, err: Error): void {
		const backedUp = err.message === "cdp backed up";
		this.inputFailures.all++;
		if (backedUp) this.inputFailures.backedUp++;
		const now = this.now();
		if (
			backedUp &&
			!(now - (v.busyNoticeAt ?? Number.NEGATIVE_INFINITY) < BUSY_NOTICE_MS)
		) {
			v.busyNoticeAt = now;
			this.sendError(v, "input_busy");
		}
		if (now - this.inputFailureLoggedAt < LIMIT_LOG_MS) return;
		// Counts only: driver errors can name screens.
		const { all, backedUp: full } = this.inputFailures;
		console.error(
			`${all} input(s) to a screen's browser failed, ${full} of them because its DevTools socket was backed up`,
		);
		this.inputFailures = { all: 0, backedUp: 0 };
		this.inputFailureLoggedAt = now;
	}

	/** Runs once per change of a run that has viewers. */
	private changed(runId: string): void {
		const run = this.farm.getRun(runId);
		const msg =
			run && JSON.stringify({ type: "run", run: this.runtime.view(runId) });
		for (const v of this.byRun.get(runId)?.viewers ?? []) {
			if (msg) this.send(v, msg);
			if (!run || isTerminal(run)) v.ws.close(CLOSE_CODES.run_ended);
		}
		this.syncStreams();
	}

	/** Closes the pages of the link the script freed `screenId` from (ADR 0029). */
	release(screenId: string, jti: string): void {
		for (const v of this.byScreen.get(screenId) ?? []) {
			if (v.claims?.jti !== jti) continue;
			this.reject(v, CLOSE_CODES.released);
			this.leave(v);
		}
		this.syncStreams();
	}

	private disconnected(v: Viewer): void {
		this.viewers.delete(v);
		this.pending.delete(v);
		this.fanout.forget(v.ws);
		// A replaced socket left already: its link has the screen on a newer one.
		if (this.leave(v) && v.claims) {
			for (const screenId of v.screenIds) {
				// The screen may be gone with its run.
				if (this.farm.getScreen(screenId)) {
					this.farm.leaveScreen(screenId, v.claims.jti);
				}
			}
		}
		this.syncStreams();
	}

	/** Streams every live screen that has a viewer, and nothing else. */
	private syncStreams(): void {
		const wanted = [...this.byScreen.keys()].filter(
			(id) => this.farm.getScreen(id)?.state === "live",
		);
		for (const [screenId, stop] of this.streams) {
			if (wanted.includes(screenId)) continue;
			stop();
			this.streams.delete(screenId);
			this.lastFrame.delete(screenId);
		}
		for (const screenId of wanted) {
			const driver = this.runtime.driverOf(screenId);
			if (this.streams.has(screenId) || !driver) continue;
			try {
				const stop = driver.stream(screenId, (f) => this.frame(screenId, f));
				this.streams.set(screenId, stop);
			} catch (err) {
				console.error(
					`screen ${screenId} has no stream: ${(err as Error).message}`,
				);
			}
		}
	}

	private frame(screenId: string, frame: Frame): void {
		// Serialized once for every viewer of the screen.
		const msg = JSON.stringify({ type: "frame", screenId, ...frame });
		this.lastFrame.set(screenId, { metadata: frame.metadata, msg });
		for (const v of this.byScreen.get(screenId) ?? []) {
			this.fanout.push(v.ws, screenId, msg);
		}
	}

	private sendError(v: Viewer, code: WsErrorCode): void {
		this.send(v, { type: "error", code });
	}

	private send(v: Viewer, msg: object | string): void {
		const { ws } = v;
		if (ws.readyState !== WebSocket.OPEN) return;
		if (ws.bufferedAmount > MAX_BUFFERED) {
			ws.terminate();
			return;
		}
		ws.send(typeof msg === "string" ? msg : JSON.stringify(msg));
	}
}

function parse(text: string): Record<string, unknown> | undefined {
	try {
		const msg = JSON.parse(text);
		return typeof msg === "object" && msg !== null ? msg : undefined;
	} catch {
		return undefined;
	}
}

/** Rebuilds the event from its known fields only, or throws `bad_message`. */
function parseEvent(event: unknown): InputEvent {
	const e = (typeof event === "object" && event) || {};
	const field = (k: string) => (e as Record<string, unknown>)[k];
	const num = (k: string, max = Number.MAX_VALUE) => {
		const n = field(k);
		if (typeof n !== "number" || !(Math.abs(n) <= max)) throw badMessage();
		return n;
	};
	const int = (k: string) => {
		const n = num(k);
		if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw badMessage();
		return n;
	};
	const str = (k: string) => {
		const s = field(k);
		if (typeof s !== "string") throw badMessage();
		return s;
	};
	const oneOf = <T extends string>(k: string, values: readonly T[]) => {
		const s = str(k);
		if (!values.includes(s as T)) throw badMessage();
		return s as T;
	};
	switch (field("kind")) {
		case "mouse":
			return {
				kind: "mouse",
				type: oneOf("type", ["mousePressed", "mouseReleased", "mouseMoved"]),
				x: num("x"),
				y: num("y"),
				button: oneOf("button", BUTTONS),
				clickCount: int("clickCount"),
				modifiers: int("modifiers"),
			};
		case "wheel":
			return {
				kind: "wheel",
				x: num("x"),
				y: num("y"),
				deltaX: num("deltaX", MAX_WHEEL_DELTA),
				deltaY: num("deltaY", MAX_WHEEL_DELTA),
			};
		case "key":
			return {
				kind: "key",
				type: oneOf("type", ["keyDown", "keyUp"]),
				key: str("key"),
				code: str("code"),
				...(field("text") !== undefined && { text: str("text") }),
				modifiers: int("modifiers"),
			};
		case "text":
			return { kind: "text", text: str("text") };
		case "composition": {
			const text = str("text");
			if (text.length > MAX_COMPOSITION) throw badMessage();
			return { kind: "composition", text };
		}
	}
	throw badMessage();
}

/** Clamps mouse and wheel coordinates into the frame. */
function clamp(event: InputEvent, size: Frame["metadata"]): InputEvent {
	if (event.kind !== "mouse" && event.kind !== "wheel") return event;
	const within = (n: number, max: number) => Math.min(Math.max(n, 0), max);
	return {
		...event,
		x: within(event.x, size.deviceWidth - 1),
		y: within(event.y, size.deviceHeight - 1),
	};
}
