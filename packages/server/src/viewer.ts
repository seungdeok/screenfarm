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
/** How long a refused client gets to finish the close handshake. */
const TERMINATE_AFTER_MS = 1000;
const PING_MS = 15_000;
const FLUSH_MS = 100;
/** A socket this far behind on control messages isn't reading them. */
const MAX_BUFFERED = 4 * 1024 * 1024;
const MAX_WHEEL_DELTA = 10_000;
const BUTTONS = ["none", "left", "middle", "right", "back", "forward"];

// Both lists are in docs/spec/SPEC.md#ws-messages; test/spec.test.ts keeps them in sync.
export const CLOSE_CODES = { unauthorized: 4401, run_ended: 4410 } as const;
/** Every `code` of an `{type: "error"}` message. */
export const WS_ERROR_CODES = [
	"unauthorized",
	"forbidden",
	"lease_held",
	"lease_moved",
	"no_lease",
	"bad_message",
	"invalid_state",
] as const;
type WsErrorCode = (typeof WS_ERROR_CODES)[number];

export interface ViewerLimits {
	/** Open /ws sockets in all, authenticated or not. */
	maxSockets: number;
	/** Authenticated sockets per token `jti`. */
	maxPerToken: number;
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
}

/** A message the client got wrong, answered with `{type: "error", code}`. */
class ViewerError extends Error {
	constructor(readonly code: "bad_message" | "no_lease") {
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
	private readonly farm: Farm;
	private readonly limits: ViewerLimits;
	private timers: NodeJS.Timeout[] = [];

	constructor(
		private readonly runtime: Runtime,
		private readonly now: () => number,
		limits: Partial<ViewerLimits> = {},
	) {
		this.farm = runtime.farm;
		this.limits = { maxSockets: 1000, maxPerToken: 8, ...limits };
	}

	/** Starts pinging every 15s and flushing frames every 100ms. */
	start(): void {
		this.timers = [
			setInterval(() => this.ping(), PING_MS),
			setInterval(() => this.fanout.flush(), FLUSH_MS),
		];
	}

	close(): void {
		for (const timer of this.timers) clearInterval(timer);
		for (const v of this.viewers) v.ws.terminate();
	}

	connect(ws: WebSocket): void {
		if (this.viewers.size >= this.limits.maxSockets) {
			ws.terminate();
			return;
		}
		const v: Viewer = { ws, alive: true, token: "", screenIds: [] };
		this.viewers.add(v);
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

	/** Closes with 4401, and drops the socket if the client doesn't finish closing. */
	private reject(v: Viewer): void {
		v.ws.close(CLOSE_CODES.unauthorized);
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
		const sameToken = [...this.viewers].filter(
			(o) => o.claims?.jti === claims.jti,
		).length;
		if (!run || sameToken >= this.limits.maxPerToken) return this.reject(v);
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
		for (const lease of leases) this.send(v, { type: "lease", ...lease });
		this.syncStreams();
	}

	/** Takes over this token's leases: the same `jti` reconnected, or opened another tab. */
	private reattach(v: Viewer): { screenId: string; leaseId: string }[] {
		const leases = [];
		for (const screenId of v.screenIds) {
			const lease = this.farm.getScreen(screenId)?.lease;
			if (lease?.holder !== "human" || lease.subject !== v.claims?.jti) {
				continue;
			}
			try {
				const { leaseId, effects } = this.farm.leaseReattach(
					screenId,
					lease.subject,
				);
				this.bind(screenId, v);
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
		if (run?.viewers.delete(v) && run.viewers.size === 0) {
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
			// This token holds it already, from another tab: same lease, new socket.
			if (!(err instanceof FarmError && err.code === "lease_held")) throw err;
			result = this.farm.leaseReattach(screenId, jti);
		}
		this.bind(screenId, v);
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
		driver
			.input(screenId, size ? clamp(parsed, size) : parsed)
			.catch((err: Error) =>
				console.error(`input to screen ${screenId} failed: ${err.message}`),
			);
	}

	/** The lease id, if the screen's lease is bound to this socket. */
	private boundLease(v: Viewer, screenId: string, leaseId: unknown): string {
		if (typeof leaseId !== "string") throw badMessage();
		if (this.bound.get(screenId) !== v) throw new ViewerError("no_lease");
		return leaseId;
	}

	/**
	 * Binds the screen's lease to `v`. An older socket of the same token is told
	 * and closed. A different token only gets here once the old lease lapsed.
	 */
	private bind(screenId: string, v: Viewer): void {
		const old = this.bound.get(screenId);
		this.bound.set(screenId, v);
		if (old && old !== v && old.claims?.jti === v.claims?.jti) {
			this.sendError(old, "lease_moved");
			old.ws.close();
		}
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
		this.fanout.forget(v.ws);
		this.leave(v);
		for (const [screenId, holder] of this.bound) {
			if (holder !== v) continue;
			const lease = this.farm.getScreen(screenId)?.lease;
			if (lease?.holder !== "human") {
				this.bound.delete(screenId);
				continue;
			}
			// Another open tab of the same token keeps the lease at once.
			const heir = [...(this.byScreen.get(screenId) ?? [])].find(
				(o) => o.claims?.jti === v.claims?.jti,
			);
			if (heir) {
				this.bound.set(screenId, heir);
				this.send(heir, { type: "lease", screenId, leaseId: lease.leaseId });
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
