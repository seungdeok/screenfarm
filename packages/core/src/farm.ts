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
	Pool,
	ResourceVector,
	Run,
	RunState,
	RunView,
	Screen,
	ScreenRequest,
} from "./types.js";

const IDLE_TIMEOUT_MS = 10 * 60_000;
const RESERVATION_TIMEOUT_MS = 60_000;
const TOKEN_TTL_MS = 24 * 60 * 60_000;
/** How long a closed page's screen stays its link's (ADR 0029). */
const SCREEN_GRACE_MS = 10_000;
/** How long an open control page with no input counts as activity (ADR 0030). */
const PAGE_ACTIVITY_MS = 30 * 60_000;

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
	| "screen_in_use";

export interface TokenNeed {
	action:
		| "run:read"
		| "needs_human"
		| "resume"
		| "complete"
		| "cancel"
		| "end"
		| "link"
		| "release"
		| "input"
		| "cdp"
		| "recording"
		| "log"
		| "app";
	/** Required by run actions. The token must be for this run. */
	runId?: string;
	/** Required by screen actions. */
	screenId?: string;
}

const SCREEN_ACTIONS: readonly TokenNeed["action"][] = [
	"release",
	"input",
	"cdp",
	"recording",
	"app",
];
/** Actions allowed on a run that has ended: they change nothing. */
const READS: readonly TokenNeed["action"][] = ["run:read", "recording", "log"];
/**
 * Actions whose route checks the run's state itself, after a check of its
 * own: the app upload refuses another driver's screen first (ADR 0037).
 */
const ROUTE_CHECKS_STATE: readonly TokenNeed["action"][] = ["app"];
const GRANTS: Record<Scope, readonly TokenNeed["action"][] | "all"> = {
	"run:admin": "all",
	"screen:control": ["run:read", "input", "end"],
};

export class FarmError extends Error {
	constructor(readonly code: FarmErrorCode) {
		super(code);
	}
}

export class Farm {
	private readonly runs = new Map<string, Run>();
	private readonly screens = new Map<string, Screen>();

	private readonly retentionMs: number;

	constructor(
		private readonly pools: readonly Pool[],
		private readonly deps: FarmDeps,
		/** How long an ended run is kept. Defaults to 1 hour. */
		{ retentionMs = 60 * 60_000 }: { retentionMs?: number } = {},
	) {
		this.retentionMs = retentionMs;
	}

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

	/** The `RunView` of docs/spec/SPEC.md#8-httpws-api. */
	view(runId: string): RunView {
		return this.viewOf(this.run(runId), this.positions());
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
				device: t.device,
				lease: { holder: "agent" },
			};
			this.screens.set(screen.id, screen);
			run.screenIds.push(screen.id);
		}
		// A new run isn't in `before`, so it stays at version 1.
		const effects = this.step(() => {
			this.runs.set(run.id, run);
			return this.schedule();
		});
		return {
			runId: run.id,
			effects: [{ type: "run_changed", runId: run.id }, ...effects],
		};
	}

	touch(runId: string): Effect[] {
		this.run(runId).lastActivityAt = this.deps.now();
		return [];
	}

	screenLive(screenId: string): Effect[] {
		const screen = this.screens.get(screenId);
		if (screen?.state !== "booting") return [];
		return this.step(() => {
			screen.state = "live";
			for (const run of this.runsOf(screen)) {
				if (
					run.state === "booting" &&
					run.screenIds.every((id) => this.screens.get(id)?.state === "live")
				) {
					this.transition(run, "running");
				}
			}
			return [];
		});
	}

	/** The screen failed to start, or its process exited. */
	screenFailed(screenId: string): Effect[] {
		const screen = this.screens.get(screenId);
		if (!screen || isReleased(screen)) return [];
		return this.step(() => {
			screen.state = "failed";
			const effects = this.runsOf(screen)
				.filter((run) => ALLOWED[run.state].includes("failed"))
				.flatMap((run) => this.end(run, "failed", `screen ${screenId} failed`));
			return [...effects, ...this.schedule()];
		});
	}

	requestHuman(runId: string, reason: string): Effect[] {
		const run = this.run(runId);
		return this.step(() => {
			this.transition(run, "needs_human");
			run.reason = reason;
			return [];
		});
	}

	/** The agent carries on: every screen goes back to it (ADR 0029). */
	resume(runId: string): Effect[] {
		const run = this.run(runId);
		if (run.state === "running") return [];
		// Only a run waiting for a human resumes: a booting one goes running
		// only when its screens are live.
		if (run.state !== "needs_human") throw new FarmError("invalid_state");
		return this.step(() => {
			for (const screen of this.screensOf(run))
				screen.lease = { holder: "agent" };
			this.transition(run, "running");
			run.reason = undefined;
			return [];
		});
	}

	complete(runId: string): Effect[] {
		const run = this.run(runId);
		return this.step(() => [
			...this.end(run, "completed", "the agent's program completed it"),
			...this.schedule(),
		]);
	}

	cancel(runId: string): Effect[] {
		const run = this.run(runId);
		return this.step(() => [
			...this.end(run, "cancelled", "the agent's program cancelled it"),
			...this.schedule(),
		]);
	}

	/** A person ended the run from a control link (ADR 0027). */
	endByHuman(runId: string): Effect[] {
		const run = this.run(runId);
		return this.step(() => [
			...this.end(
				run,
				"ended_by_human",
				"a person ended it from a control link",
			),
			...this.schedule(),
		]);
	}

	tick(): Effect[] {
		return this.step(() => {
			const now = this.deps.now();
			const effects: Effect[] = [];
			for (const screen of this.screens.values()) {
				if (!this.inUse(screen)) screen.occupant = undefined;
				const { occupant } = screen;
				// An open page, not one in its grace, keeps its runs alive (ADR 0030).
				if (occupant && occupant.graceUntil === undefined) {
					const until = Math.min(now, occupant.activeAt + PAGE_ACTIVITY_MS);
					for (const run of this.runsOf(screen)) {
						run.lastActivityAt = Math.max(run.lastActivityAt, until);
					}
				}
			}
			for (const run of [...this.runs.values()]) {
				if (!isTerminal(run)) {
					if (now - run.lastActivityAt >= IDLE_TIMEOUT_MS) {
						effects.push(
							...this.end(
								run,
								"cancelled",
								`nothing happened for ${IDLE_TIMEOUT_MS / 60_000} minutes`,
							),
						);
					}
				} else if (now - (run.endedAt ?? now) >= this.retentionMs) {
					this.drop(run);
					effects.push({ type: "run_dropped", runId: run.id });
				}
			}
			return [...effects, ...this.schedule()];
		});
	}

	/** Issues a token for 24 hours, or until `notAfter` if that is sooner. */
	issueToken(
		scp: Scope,
		runId: string,
		screenId?: string,
		{
			notAfter = Number.POSITIVE_INFINITY,
			name,
		}: {
			notAfter?: number;
			/** The link's display name (ADR 0029). */
			name?: string;
		} = {},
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
			...(name !== undefined && { name }),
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
		const { screenId } = need;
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
		if (
			!READS.includes(need.action) &&
			!ROUTE_CHECKS_STATE.includes(need.action) &&
			isTerminal(run)
		) {
			throw new FarmError("invalid_state");
		}
		// Only the link that has the screen open types into it, or ends the run
		// from it: not a link turned away, nor one for another screen.
		const own =
			need.action === "input"
				? screenId
				: need.action === "end" && claims.scp === "screen:control"
					? claims.scr
					: null;
		if (
			own !== null &&
			this.screens.get(own ?? "")?.occupant?.subject !== claims.jti
		) {
			throw new FarmError("forbidden");
		}
		return claims;
	}

	/**
	 * A control link opens the screen. It has the screen until its page closes
	 * and the grace ends; meanwhile another link gets `screen_in_use` (ADR 0029).
	 */
	openScreen(screenId: string, link: { jti: string; name?: string }): void {
		const screen = this.leaseScreen(screenId);
		const { occupant } = screen;
		if (occupant?.subject === link.jti) {
			occupant.graceUntil = undefined;
			return;
		}
		if (this.inUse(screen)) throw new FarmError("screen_in_use");
		screen.occupant = {
			subject: link.jti,
			activeAt: this.deps.now(),
			...(link.name !== undefined && { name: link.name }),
		};
	}

	/**
	 * The script frees a screen whose page may still be open, for another
	 * link (ADR 0029). Returns the link that had it, to close its page.
	 */
	releaseScreen(screenId: string): string | undefined {
		const screen = this.leaseScreen(screenId);
		const subject = screen.occupant?.subject;
		screen.occupant = undefined;
		return subject;
	}

	/** The link's page closed: the screen stays its own for the grace. */
	leaveScreen(screenId: string, subject: string): void {
		const { occupant } = this.leaseScreen(screenId);
		if (occupant?.subject !== subject) return;
		occupant.graceUntil ??= this.deps.now() + SCREEN_GRACE_MS;
	}

	/**
	 * A person's input: the screen becomes theirs, and a running run waits
	 * until someone calls resume (ADR 0029).
	 */
	takeOver(screenId: string): Effect[] {
		const screen = this.leaseScreen(screenId);
		const runs = this.runsOf(screen);
		if (runs.some((r) => r.state !== "running" && r.state !== "needs_human")) {
			throw new FarmError("invalid_state");
		}
		if (screen.occupant) screen.occupant.activeAt = this.deps.now();
		if (screen.lease.holder === "human") return [];
		return this.step(() => {
			screen.lease = { holder: "human" };
			for (const run of runs) {
				if (run.state === "running") this.transition(run, "needs_human");
			}
			return [];
		});
	}

	/** Whether a link has the screen open, or its grace hasn't ended. */
	private inUse(screen: Screen): boolean {
		const grace = screen.occupant?.graceUntil;
		return (
			screen.occupant !== undefined &&
			(grace === undefined || this.deps.now() < grace)
		);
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
				this.requeue(run, now);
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
					this.transition(run, "reserving");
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
		this.transition(run, "booting");
		return screens.map((screen) => {
			screen.state = "booting";
			return { type: "start_screen", screenId: screen.id };
		});
	}

	private requeue(run: Run, now: number): void {
		for (const screen of this.screensOf(run)) screen.poolId = undefined;
		run.queuedAt = now;
		// Re-insert so the stable sort in queue() puts it behind same-ms runs.
		this.runs.delete(run.id);
		this.runs.set(run.id, run);
		this.transition(run, "queued");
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

	private end(run: Run, state: RunState, because: string): Effect[] {
		this.transition(run, state);
		run.endedAt = this.deps.now();
		run.endedBecause = because;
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
		return effects;
	}

	private drop(run: Run): void {
		this.runs.delete(run.id);
		for (const screen of this.screensOf(run)) {
			screen.runIds = screen.runIds.filter((id) => id !== run.id);
			if (screen.runIds.length === 0) this.screens.delete(screen.id);
		}
	}

	private transition(run: Run, to: RunState): void {
		if (!ALLOWED[run.state].includes(to)) throw new FarmError("invalid_state");
		run.reservingSince = to === "reserving" ? this.deps.now() : undefined;
		run.state = to;
	}

	/**
	 * Makes a change, then bumps the version of every run whose RunView it
	 * changed and adds a `run_changed` for it (ADR 0038). Every public call
	 * that changes a run goes through here.
	 */
	private step(change: () => Effect[]): Effect[] {
		const before = this.shown();
		const effects = change();
		for (const [run, view] of this.shown()) {
			const was = before.get(run);
			if (was === undefined || was === view) continue;
			run.version++;
			effects.push({ type: "run_changed", runId: run.id });
		}
		return effects;
	}

	/** What each run's RunView shows, but its version. */
	private shown(): Map<Run, string> {
		const positions = this.positions();
		return new Map(
			[...this.runs.values()].map((run) => {
				const { version: _, ...view } = this.viewOf(run, positions);
				return [run, JSON.stringify(view)];
			}),
		);
	}

	/** 1-based positions among `queued` and `reserving` runs. */
	private positions(): Map<Run, number> {
		return new Map(this.queue().map((run, i) => [run, i + 1]));
	}

	private viewOf(run: Run, positions: Map<Run, number>): RunView {
		return {
			id: run.id,
			state: run.state,
			queue_position: positions.get(run) ?? null,
			reason: run.reason ?? null,
			version: run.version,
			screens: this.screensOf(run).map((screen) => ({
				id: screen.id,
				state: screen.state,
				lease: { holder: screen.lease.holder },
			})),
		};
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
