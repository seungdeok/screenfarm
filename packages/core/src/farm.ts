import {
	decodeToken,
	encodeToken,
	isScreenScope,
	type Scope,
	type TokenClaims,
} from "./token.js";
import type {
	Effect,
	FarmDeps,
	Lease,
	Pool,
	ResourceVector,
	Run,
	RunState,
	Screen,
	ScreenRequest,
} from "./types.js";

type HumanLease = Extract<Lease, { holder: "human" }>;

const IDLE_TIMEOUT_MS = 10 * 60_000;
const RETENTION_MS = 60 * 60_000;
const RESERVATION_TIMEOUT_MS = 60_000;
const TOKEN_TTL_MS = 24 * 60 * 60_000;
const LEASE_TTL_MS = 10 * 60_000;
const LEASE_GRACE_MS = 10_000;

const ALLOWED: Record<RunState, readonly RunState[]> = {
	queued: ["reserving", "booting", "cancelled", "ended_by_human"],
	reserving: ["queued", "booting", "cancelled", "ended_by_human"],
	booting: ["running", "failed", "cancelled", "ended_by_human"],
	running: [
		"needs_human",
		"completed",
		"failed",
		"cancelled",
		"ended_by_human",
	],
	needs_human: [
		"running",
		"completed",
		"failed",
		"cancelled",
		"ended_by_human",
	],
	completed: [],
	failed: [],
	cancelled: [],
	ended_by_human: [],
};
/** `completed`, `failed`, `cancelled` and `ended_by_human`. */
export const isTerminal = (run: Readonly<Run>) =>
	ALLOWED[run.state].length === 0;
const isReleased = (screen: Screen) =>
	screen.state === "released" || screen.state === "failed";

export type FarmErrorCode =
	| "run_not_found"
	| "invalid_state"
	| "unsatisfiable"
	| "unauthorized"
	| "forbidden"
	| "lease_held"
	| "no_lease";

export interface TokenNeed {
	action:
		| "run:read"
		| "screen:view"
		| "needs_human"
		| "resume"
		| "complete"
		| "cancel"
		| "end"
		| "link"
		| "lease"
		| "input"
		| "cdp";
	/** Required by run actions. The token must be for this run. */
	runId?: string;
	/** Required by screen:view, lease, input and cdp. */
	screenId?: string;
	/** Required by input: the lease the caller holds on `screenId`. */
	leaseId?: string;
}

const READS: readonly TokenNeed["action"][] = ["run:read", "screen:view"];
const SCREEN_ACTIONS: readonly TokenNeed["action"][] = [
	"screen:view",
	"lease",
	"input",
	"cdp",
];
const GRANTS: Record<Scope, readonly TokenNeed["action"][] | "all"> = {
	"run:admin": "all",
	"run:view": READS,
	"screen:control": [...READS, "lease", "input", "resume", "end"],
	"screen:view": READS,
};

export class FarmError extends Error {
	constructor(readonly code: FarmErrorCode) {
		super(code);
	}
}

export class Farm {
	private readonly runs = new Map<string, Run>();
	private readonly screens = new Map<string, Screen>();

	constructor(
		private readonly pools: readonly Pool[],
		private readonly deps: FarmDeps,
	) {}

	getRun(id: string): Readonly<Run> | undefined {
		return this.runs.get(id);
	}

	getScreen(id: string): Readonly<Screen> | undefined {
		return this.screens.get(id);
	}

	/** 1-based position among `queued` and `reserving` runs. */
	queuePosition(runId: string): number | undefined {
		const i = this.queue().findIndex((r) => r.id === runId);
		return i < 0 ? undefined : i + 1;
	}

	submitRun(req: { targets: ScreenRequest[] }): {
		runId: string;
		effects: Effect[];
	} {
		const targets = req.targets.map((t) => ({
			...t,
			demand: t.demand ?? { web_slot: 1 },
		}));
		const empty = new Map(this.pools.map((p) => [p.id, { ...p.capacity }]));
		if (!this.place(targets, empty)) throw new FarmError("unsatisfiable");
		const now = this.deps.now();
		const run: Run = {
			id: this.deps.newId(),
			state: "queued",
			screenIds: [],
			queuedAt: now,
			lastActivityAt: now,
			version: 1,
		};
		for (const t of targets) {
			const screen: Screen = {
				id: this.deps.newId(),
				runIds: [run.id],
				driver: t.driver,
				state: "pending",
				demand: t.demand,
				pool: t.pool,
				startUrl: t.startUrl,
				lease: { holder: "agent" },
			};
			this.screens.set(screen.id, screen);
			run.screenIds.push(screen.id);
		}
		this.runs.set(run.id, run);
		return {
			runId: run.id,
			effects: [{ type: "run_changed", runId: run.id }, ...this.schedule()],
		};
	}

	touch(runId: string): Effect[] {
		this.run(runId).lastActivityAt = this.deps.now();
		return [];
	}

	screenLive(screenId: string): Effect[] {
		const screen = this.screens.get(screenId);
		if (screen?.state !== "booting") return [];
		screen.state = "live";
		const effects: Effect[] = [];
		for (const run of this.runsOf(screen)) {
			if (
				run.state === "booting" &&
				run.screenIds.every((id) => this.screens.get(id)?.state === "live")
			) {
				effects.push(this.transition(run, "running"));
			}
		}
		return effects;
	}

	/** The screen failed to start, or its process exited. */
	screenFailed(screenId: string): Effect[] {
		const screen = this.screens.get(screenId);
		if (!screen || isReleased(screen)) return [];
		screen.state = "failed";
		const effects = this.runsOf(screen)
			.filter((run) => ALLOWED[run.state].includes("failed"))
			.flatMap((run) => this.end(run, "failed"));
		return [...effects, ...this.schedule()];
	}

	requestHuman(runId: string, reason: string): Effect[] {
		const run = this.run(runId);
		const effect = this.transition(run, "needs_human");
		run.reason = reason;
		return [effect];
	}

	resume(runId: string): Effect[] {
		const run = this.run(runId);
		// A lease returning to the agent may have resumed the run already.
		if (run.state === "running") return [];
		// Only a run waiting for a human resumes: a booting one goes running
		// only when its screens are live.
		if (run.state !== "needs_human") throw new FarmError("invalid_state");
		// Don't take control back from a person who holds a screen (ADR 0016).
		if (this.heldScreen(run)) throw new FarmError("lease_held");
		return this.backToRunning(run);
	}

	private backToRunning(run: Run): Effect[] {
		const effect = this.transition(run, "running");
		run.reason = undefined;
		return [effect];
	}

	/** Whether a human still holds any screen of the run. */
	private heldScreen(run: Run): boolean {
		return this.screensOf(run).some((s) => this.heldLease(s));
	}

	complete(runId: string): Effect[] {
		return [...this.end(this.run(runId), "completed"), ...this.schedule()];
	}

	cancel(runId: string): Effect[] {
		return [...this.end(this.run(runId), "cancelled"), ...this.schedule()];
	}

	/** A person ended the run from a control link (ADR 0027). */
	endByHuman(runId: string): Effect[] {
		return [...this.end(this.run(runId), "ended_by_human"), ...this.schedule()];
	}

	tick(): Effect[] {
		const now = this.deps.now();
		const effects: Effect[] = [];
		for (const screen of this.screens.values()) {
			effects.push(...this.settleLease(screen));
		}
		for (const run of [...this.runs.values()]) {
			if (!isTerminal(run)) {
				if (now - run.lastActivityAt >= IDLE_TIMEOUT_MS) {
					effects.push(...this.end(run, "cancelled"));
				}
			} else if (now - (run.endedAt ?? now) >= RETENTION_MS) {
				this.drop(run);
				effects.push({ type: "run_dropped", runId: run.id });
			}
		}
		return [...effects, ...this.schedule()];
	}

	/** Issues a token for 24 hours, or until `notAfter` if that is sooner. */
	issueToken(
		scp: Scope,
		runId: string,
		screenId?: string,
		notAfter = Number.POSITIVE_INFINITY,
	): string {
		const run = this.run(runId);
		const forScreen = isScreenScope(scp);
		if (forScreen && !(screenId && run.screenIds.includes(screenId))) {
			throw new FarmError("forbidden");
		}
		return encodeToken(this.deps, {
			v: 1,
			scp,
			run: runId,
			...(forScreen && { scr: screenId }),
			exp: Math.min(this.deps.now() + TOKEN_TTL_MS, notAfter),
			jti: this.deps.newId(),
		});
	}

	/** The claims of a correctly signed, unexpired token. Its run may be gone. */
	claims(token: string): TokenClaims | undefined {
		const claims = decodeToken(this.deps, token);
		return claims && this.deps.now() < claims.exp ? claims : undefined;
	}

	/** Returns the token's claims if it may do `need`, or throws. */
	authorize(token: string, need: TokenNeed): TokenClaims {
		const claims = this.claims(token);
		if (!claims) throw new FarmError("unauthorized");
		const run = this.run(claims.run);
		const grants = GRANTS[claims.scp];
		const { screenId, leaseId } = need;
		const targetOk = SCREEN_ACTIONS.includes(need.action)
			? screenId !== undefined &&
				run.screenIds.includes(screenId) &&
				(claims.scr === undefined || claims.scr === screenId)
			: need.runId !== undefined;
		if (
			(need.runId !== undefined && need.runId !== run.id) ||
			(grants !== "all" && !grants.includes(need.action)) ||
			!targetOk
		) {
			throw new FarmError("forbidden");
		}
		if (!READS.includes(need.action) && isTerminal(run)) {
			throw new FarmError("invalid_state");
		}
		if (need.action === "input" && screenId !== undefined) {
			const lease = this.ownLease(this.leaseScreen(screenId), leaseId);
			if (lease.subject !== claims.jti) throw new FarmError("no_lease");
		}
		return claims;
	}

	acquireLease(
		screenId: string,
		subject: string,
	): { leaseId: string; effects: Effect[] } {
		const screen = this.leaseScreen(screenId);
		if (this.heldLease(screen)) throw new FarmError("lease_held");
		// A lapsed lease no tick has settled yet is simply replaced: the screen
		// goes straight to the new person, so the run doesn't resume (ADR 0016).
		const leaseId = this.deps.newId();
		screen.lease = {
			holder: "human",
			leaseId,
			subject,
			expiresAt: this.deps.now() + LEASE_TTL_MS,
		};
		return { leaseId, effects: [{ type: "lease_changed", screenId }] };
	}

	/** The same control token is back: it keeps the lease, and any grace ends. */
	leaseReattach(
		screenId: string,
		subject: string,
	): { leaseId: string; effects: Effect[] } {
		const lease = this.heldLease(this.leaseScreen(screenId));
		if (!lease) throw new FarmError("no_lease");
		if (lease.subject !== subject) throw new FarmError("lease_held");
		lease.graceUntil = undefined;
		return {
			leaseId: lease.leaseId,
			effects: [{ type: "lease_changed", screenId }],
		};
	}

	leaseDisconnected(screenId: string, leaseId: string): Effect[] {
		const lease = this.ownLease(this.leaseScreen(screenId), leaseId);
		lease.graceUntil ??= this.deps.now() + LEASE_GRACE_MS;
		return [{ type: "lease_changed", screenId }];
	}

	releaseLease(screenId: string, leaseId: string): Effect[] {
		const screen = this.leaseScreen(screenId);
		this.ownLease(screen, leaseId);
		return this.returnLease(screen);
	}

	/** The human lease still in force, if any. */
	private heldLease(screen: Screen): HumanLease | undefined {
		const { lease } = screen;
		const now = this.deps.now();
		return lease.holder === "human" &&
			now < lease.expiresAt &&
			now < (lease.graceUntil ?? Number.POSITIVE_INFINITY)
			? lease
			: undefined;
	}

	/** The lease in force on `screen`, which must be `leaseId`, or `no_lease`. */
	private ownLease(screen: Screen, leaseId: string | undefined): HumanLease {
		const lease = this.heldLease(screen);
		if (!lease || lease.leaseId !== leaseId) throw new FarmError("no_lease");
		return lease;
	}

	/** Hands an expired or abandoned human lease back to the agent. */
	private settleLease(screen: Screen): Effect[] {
		return screen.lease.holder === "human" && !this.heldLease(screen)
			? this.returnLease(screen)
			: [];
	}

	private returnLease(screen: Screen): Effect[] {
		screen.lease = { holder: "agent" };
		const effects: Effect[] = [{ type: "lease_changed", screenId: screen.id }];
		// The run resumes once its last held screen is back (ADR 0016).
		for (const run of this.runsOf(screen)) {
			if (run.state === "needs_human" && !this.heldScreen(run)) {
				effects.push(...this.backToRunning(run));
			}
		}
		return effects;
	}

	private leaseScreen(id: string): Screen {
		const screen = this.screens.get(id);
		if (!screen) throw new FarmError("run_not_found");
		return screen;
	}

	private schedule(): Effect[] {
		const now = this.deps.now();
		const effects: Effect[] = [];
		for (const run of this.queue()) {
			if (
				run.reservingSince !== undefined &&
				now - run.reservingSince >= RESERVATION_TIMEOUT_MS
			) {
				effects.push(this.requeue(run, now));
			}
		}

		/** The head's screens that hold nothing. Their keys are contested. */
		let waiting: Screen[] | undefined;
		let free = new Map<string, ResourceVector>();
		for (const run of this.queue()) {
			const screens = this.screensOf(run);
			if (!waiting) {
				// The head: worked out again from scratch on every pass (ADR 0014).
				for (const s of screens) s.poolId = undefined;
				free = this.free();
				const fit = this.place(screens, free);
				if (fit) {
					screens.forEach((s, i) => {
						s.poolId = fit[i].id;
					});
					effects.push(...this.allocate(run, screens));
					continue;
				}
				const empty = new Map(this.pools.map((p) => [p.id, { ...p.capacity }]));
				const target = this.place(screens, empty) ?? [];
				screens.forEach((s, i) => {
					const pool = target[i];
					if (pool && take(free.get(pool.id) ?? {}, s.demand))
						s.poolId = pool.id;
				});
				waiting = screens.filter((s) => !s.poolId);
				if (run.state === "queued" && waiting.length < screens.length) {
					effects.push(this.transition(run, "reserving"));
				}
				continue;
			}
			// Behind the head: all at once, on no contested key, which is every
			// demand key of a waiting head screen in every pool it may use. A
			// contested key reads as -1 free, so no demand for it fits, not even 0.
			const open = new Map([...free].map(([id, v]) => [id, { ...v }]));
			for (const s of waiting) {
				for (const p of this.allowedPools(s)) {
					const pool = open.get(p.id);
					if (pool) for (const k of Object.keys(s.demand)) pool[k] = -1;
				}
			}
			const fit = this.place(screens, open);
			if (fit) {
				screens.forEach((s, i) => {
					s.poolId = fit[i].id;
				});
				free = this.free();
				effects.push(...this.allocate(run, screens));
			}
		}
		return effects;
	}

	/** Starts every screen of a run whose resources are all reserved. */
	private allocate(run: Run, screens: Screen[]): Effect[] {
		const effects = [this.transition(run, "booting")];
		for (const screen of screens) {
			screen.state = "booting";
			effects.push({ type: "start_screen", screenId: screen.id });
		}
		return effects;
	}

	// ponytail: a head that keeps timing out goes to the tail every time, so it
	// can be pushed back again and again. Keep its queue position on timeout, or
	// add aging, if that starves real runs.
	private requeue(run: Run, now: number): Effect {
		for (const screen of this.screensOf(run)) screen.poolId = undefined;
		run.queuedAt = now;
		// Re-insert so the stable sort in queue() puts it behind same-ms runs.
		this.runs.delete(run.id);
		this.runs.set(run.id, run);
		return this.transition(run, "queued");
	}

	/** `queued` and `reserving` runs, oldest first. */
	private queue(): Run[] {
		return [...this.runs.values()]
			.filter((r) => r.state === "queued" || r.state === "reserving")
			.sort((a, b) => a.queuedAt - b.queuedAt);
	}

	/** Pools that run the screen's driver, and only its named pool if it names one. */
	private allowedPools(screen: { driver: string; pool?: string }): Pool[] {
		return this.pools.filter(
			(p) =>
				p.drivers.includes(screen.driver) &&
				(!screen.pool || p.id === screen.pool),
		);
	}

	/**
	 * A pool for each screen so that all of them fit in `free` at once, or
	 * undefined if there is none. Exact: a depth-first search over each screen's
	 * allowed pools, heaviest screens first, that remembers the free states that
	 * already failed at each depth. Its cost is at most screens × reachable free
	 * states × pools (ADR 0013).
	 */
	private place(
		screens: readonly {
			driver: string;
			pool?: string;
			demand: ResourceVector;
		}[],
		free: Map<string, ResourceVector>,
	): Pool[] | undefined {
		const weight = (d: ResourceVector) =>
			Object.values(d).reduce<number>((a, n = 0) => a + n, 0);
		const order = screens
			.map((s, i) => ({ s, i, pools: this.allowedPools(s) }))
			.sort((a, b) => weight(b.s.demand) - weight(a.s.demand));
		// Pools with the same drivers and capacity that no screen names are
		// interchangeable: a state is the same whichever of them holds what.
		const named = new Set(screens.map((s) => s.pool));
		const kind = new Map(
			this.pools.map((p) => [
				p.id,
				named.has(p.id) ? p.id : JSON.stringify([p.drivers, p.capacity]),
			]),
		);
		const slot = (id: string, state: Map<string, ResourceVector>) =>
			`${kind.get(id)}=${JSON.stringify(state.get(id))}`;
		const placed: Pool[] = [];
		const failed = new Set<string>();
		const search = (
			depth: number,
			state: Map<string, ResourceVector>,
		): boolean => {
			if (depth === order.length) return true;
			const key = `${depth}|${[...state.keys()].map((id) => slot(id, state)).sort()}`;
			if (failed.has(key)) return false;
			const { s, i, pools } = order[depth];
			const tried = new Set<string>();
			for (const pool of pools) {
				const same = slot(pool.id, state);
				if (tried.has(same)) continue;
				tried.add(same);
				const next = new Map([...state].map(([id, v]) => [id, { ...v }]));
				if (!take(next.get(pool.id) ?? {}, s.demand)) continue;
				placed[i] = pool;
				if (search(depth + 1, next)) return true;
			}
			failed.add(key);
			return false;
		};
		return search(0, free) ? placed : undefined;
	}

	/** Capacity minus the demand of every screen still holding resources. */
	private free(): Map<string, ResourceVector> {
		const free = new Map(this.pools.map((p) => [p.id, { ...p.capacity }]));
		for (const s of this.screens.values()) {
			if (s.poolId && !isReleased(s)) {
				const pool = free.get(s.poolId) ?? {};
				for (const [k, n = 0] of Object.entries(s.demand)) {
					pool[k] = (pool[k] ?? 0) - n;
				}
			}
		}
		return free;
	}

	private end(run: Run, state: RunState): Effect[] {
		const changed = this.transition(run, state);
		run.endedAt = this.deps.now();
		const effects: Effect[] = [];
		for (const screen of this.screensOf(run)) {
			if (isReleased(screen) || !this.runsOf(screen).every(isTerminal)) {
				continue;
			}
			if (screen.state !== "pending") {
				effects.push({ type: "stop_screen", screenId: screen.id });
			}
			screen.state = "released";
		}
		effects.push(changed);
		return effects;
	}

	private drop(run: Run): void {
		this.runs.delete(run.id);
		for (const screen of this.screensOf(run)) {
			screen.runIds = screen.runIds.filter((id) => id !== run.id);
			if (screen.runIds.length === 0) this.screens.delete(screen.id);
		}
	}

	private transition(run: Run, to: RunState): Effect {
		if (!ALLOWED[run.state].includes(to)) throw new FarmError("invalid_state");
		run.reservingSince = to === "reserving" ? this.deps.now() : undefined;
		run.state = to;
		run.version++;
		return { type: "run_changed", runId: run.id };
	}

	private run(id: string): Run {
		const run = this.runs.get(id);
		if (!run) throw new FarmError("run_not_found");
		return run;
	}

	private screen(id: string): Screen {
		const screen = this.screens.get(id);
		if (!screen) throw new Error(`screen ${id} missing`);
		return screen;
	}

	private screensOf(run: Run): Screen[] {
		return run.screenIds.map((id) => this.screen(id));
	}

	private runsOf(screen: Screen): Run[] {
		return screen.runIds.map((id) => this.run(id));
	}
}

/** Subtracts `demand` from `free` if it fits, and returns whether it did. */
function take(free: ResourceVector, demand: ResourceVector): boolean {
	const entries = Object.entries(demand);
	if (entries.some(([k, n = 0]) => (free[k] ?? 0) < n)) return false;
	for (const [k, n = 0] of entries) free[k] = (free[k] ?? 0) - n;
	return true;
}
