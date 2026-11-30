import {
	type Effect,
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
/** At most one presence message per run this often (ADR 0017). */
const PRESENCE_MS = 250;
/** A socket this far behind on control messages isn't reading them. */
const MAX_BUFFERED = 4 * 1024 * 1024;
const MAX_WHEEL_DELTA = 10_000;
const BUTTONS = ["none", "left", "middle", "right", "back", "forward"];

// Both lists are in docs/spec/SPEC.md#ws-messages; test/spec.test.ts keeps them in sync.
export const CLOSE_CODES = {
	unauthorized: 4401,
	replaced: 4409,
	run_ended: 4410,
} as const;
/** Every `code` of an `{type: "error"}` message. */
export const WS_ERROR_CODES = [
	"unauthorized",
	"forbidden",
	"lease_held",
	"no_lease",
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
	/** The last presence message this socket was sent. */
	presence?: string;
}

/** A message the client got wrong, answered with `{type: "error", code}`. */
class ViewerError extends Error {
	constructor(readonly code: "bad_message" | "no_lease" | "input_busy") {
		super(code);
	}
}
const badMessage = () => new ViewerError("bad_message");

/**
 * WS /ws (docs/spec/SPEC.md#ws-messages): run state, frames, the human lease
 * and input. The lease is bound to the socket that holds it (ADR 0009).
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
	/** The socket each human lease is bound to, by screen. */
	private readonly bound = new Map<string, Viewer>();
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
	/** Runs whose viewers joined or left since the last presence tick. */
	private readonly presenceDirty = new Set<string>();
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

	/** Starts pinging every 15s, flushing frames every 100ms and presence every 250ms. */
	start(): void {
		this.timers = [
			setInterval(() => this.ping(), PING_MS),
			setInterval(() => this.fanout.flush(), FLUSH_MS),
			setInterval(() => this.presence(), PRESENCE_MS),
		];
	}

	/** Tells each viewer of the runs whose viewers joined or left, if its counts changed. */
	presence(): void {
		for (const runId of this.presenceDirty) {
			for (const v of this.byRun.get(runId)?.viewers ?? []) {
				this.sendPresence(v);
			}
		}
		this.presenceDirty.clear();
	}

	private watching(screenId: string): number {
		return this.byScreen.get(screenId)?.size ?? 0;
	}

	/** Counts only, and only of the screens `v` can see. Nothing if they didn't change. */
	private sendPresence(v: Viewer): void {
		const msg = JSON.stringify({
			type: "presence",
			screens: v.screenIds.map((screenId) => ({
				screenId,
				watching: this.watching(screenId),
			})),
		});
		if (msg === v.presence) return;
		v.presence = msg;
		this.send(v, msg);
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
		// One socket per token (ADR 0015): the newest wins, before it says hello.
		for (const old of this.viewers) {
			if (
				old.claims?.jti !== claims.jti ||
				old.ws.readyState !== WebSocket.OPEN
			) {
				continue;
			}
			this.reject(old, CLOSE_CODES.replaced);
			// It stops counting and receiving now, not when its close completes.
			this.leave(old);
		}
		v.claims = claims;
		v.token = token;
		v.screenIds = claims.scr ? [claims.scr] : [...run.screenIds];
		const ended = isTerminal(run);
		const leases = ended ? [] : this.reattach(v);

		this.send(v, {
			type: "hello",
			scope: claims.scp,
			runId,
			screenIds: v.screenIds,
			...(leases[0] && { lease: leases[0] }),
		});
		this.send(v, { type: "run", run: this.runtime.view(runId) });
		if (ended) return v.ws.close(CLOSE_CODES.run_ended);
		this.join(v, runId);
		this.sendPresence(v);
		for (const lease of leases) this.send(v, { type: "lease", ...lease });
		this.syncStreams();
	}

	/** Takes over this token's leases: the same `jti` reconnected, or replaced its socket. */
	private reattach(v: Viewer): { screenId: string; leaseId: string }[] {
		const leases = [];
		for (const screenId of v.screenIds) {
			const lease = this.farm.getScreen(screenId)?.lease;
			if (lease?.holder !== "human" || lease.subject !== v.claims?.jti) {
				continue;
			}
			// Its own socket was replaced while holding the lease, which nobody
			// else sees change: rebind without a lease_changed for every viewer.
			const old = this.bound.get(screenId);
			if (
				old?.claims?.jti === lease.subject &&
				lease.graceUntil === undefined &&
				lease.expiresAt > this.now()
			) {
				this.bound.set(screenId, v);
				leases.push({ screenId, leaseId: lease.leaseId });
				continue;
			}
			try {
				const { leaseId, effects } = this.farm.leaseReattach(
					screenId,
					lease.subject,
				);
				this.bound.set(screenId, v);
				this.runtime.apply(effects);
				leases.push({ screenId, leaseId });
			} catch {
				// The lease expired or its grace ended: nothing to take over.
			}
		}
		return leases;
	}

	private join(v: Viewer, runId: string): void {
		let run = this.byRun.get(runId);
		if (!run) {
			const unwatch = this.runtime.watch(runId, () => this.changed(runId));
			run = { viewers: new Set(), unwatch };
			this.byRun.set(runId, run);
		}
		run.viewers.add(v);
		this.presenceDirty.add(runId);
		for (const screenId of v.screenIds) {
			const viewers = this.byScreen.get(screenId) ?? new Set();
			this.byScreen.set(screenId, viewers.add(v));
			const last = this.lastFrame.get(screenId);
			if (last) this.fanout.push(v.ws, screenId, last.msg);
		}
	}

	private leave(v: Viewer): void {
		const runId = v.claims?.run ?? "";
		const run = this.byRun.get(runId);
		if (!run?.viewers.delete(v)) return;
		this.presenceDirty.add(runId);
		if (run.viewers.size === 0) {
			run.unwatch();
			this.byRun.delete(runId);
		}
		for (const screenId of v.screenIds) {
			const viewers = this.byScreen.get(screenId);
			viewers?.delete(v);
			if (viewers?.size === 0) this.byScreen.delete(screenId);
		}
	}

	private handle(v: Viewer, msg: Record<string, unknown> | undefined) {
		try {
			const screenId = msg?.screenId;
			if (typeof screenId !== "string") throw badMessage();
			switch (msg?.type) {
				case "lease.acquire":
					return this.acquire(v, screenId);
				case "lease.release":
					return this.release(v, screenId, msg.leaseId);
				case "input":
					return this.input(v, screenId, msg.leaseId, msg.event);
			}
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

	private acquire(v: Viewer, screenId: string): void {
		const { jti } = this.farm.authorize(v.token, { action: "lease", screenId });
		let result: { leaseId: string; effects: Effect[] };
		try {
			result = this.farm.acquireLease(screenId, jti);
		} catch (err) {
			// This token holds it already: same lease, bound to this socket.
			if (!(err instanceof FarmError && err.code === "lease_held")) throw err;
			result = this.farm.leaseReattach(screenId, jti);
		}
		this.bound.set(screenId, v);
		this.runtime.apply(result.effects);
		this.send(v, { type: "lease", screenId, leaseId: result.leaseId });
	}

	private release(v: Viewer, screenId: string, leaseId: unknown): void {
		this.farm.authorize(v.token, { action: "lease", screenId });
		const effects = this.farm.releaseLease(
			screenId,
			this.boundLease(v, screenId, leaseId),
		);
		this.bound.delete(screenId);
		this.runtime.apply(effects);
	}

	private input(
		v: Viewer,
		screenId: string,
		leaseId: unknown,
		event: unknown,
	): void {
		const parsed = parseEvent(event);
		// Core checks the scope and that this token holds the lease; the
		// binding check makes sure it is this socket.
		this.farm.authorize(v.token, {
			action: "input",
			screenId,
			leaseId: typeof leaseId === "string" ? leaseId : undefined,
		});
		this.boundLease(v, screenId, leaseId);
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

	/** The lease id, if the screen's lease is bound to this socket. */
	private boundLease(v: Viewer, screenId: string, leaseId: unknown): string {
		if (typeof leaseId !== "string") throw badMessage();
		if (this.bound.get(screenId) !== v) throw new ViewerError("no_lease");
		return leaseId;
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
		// Forget bindings of leases that expired, ended their grace or were released.
		for (const [screenId, v] of this.bound) {
			const lease = this.farm.getScreen(screenId)?.lease;
			if (lease?.holder !== "human" || lease.subject !== v.claims?.jti) {
				this.bound.delete(screenId);
			}
		}
		this.syncStreams();
	}

	private disconnected(v: Viewer): void {
		this.viewers.delete(v);
		this.pending.delete(v);
		this.fanout.forget(v.ws);
		this.leave(v);
		for (const [screenId, holder] of this.bound) {
			if (holder !== v) continue;
			const lease = this.farm.getScreen(screenId)?.lease;
			if (lease?.holder !== "human") {
				this.bound.delete(screenId);
				continue;
			}
			this.bound.delete(screenId);
			try {
				this.runtime.apply(
					this.farm.leaseDisconnected(screenId, lease.leaseId),
				);
			} catch {
				// The lease lapsed already.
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
