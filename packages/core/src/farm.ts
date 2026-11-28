import type {
	Effect,
	FarmDeps,
	Pool,
	ResourceVector,
	Run,
	RunState,
	Screen,
	ScreenRequest,
} from "./types.js";

const IDLE_TIMEOUT_MS = 10 * 60_000;
const RETENTION_MS = 60 * 60_000;

const ALLOWED: Record<RunState, readonly RunState[]> = {
	queued: ["reserving", "booting", "cancelled"],
	reserving: ["queued", "booting", "cancelled"],
	booting: ["running", "failed", "cancelled"],
	running: ["needs_human", "completed", "failed", "cancelled"],
	needs_human: ["running", "completed", "failed", "cancelled"],
	completed: [],
	failed: [],
	cancelled: [],
};
const isTerminal = (run: Run) => ALLOWED[run.state].length === 0;
const isReleased = (screen: Screen) =>
	screen.state === "released" || screen.state === "failed";

export type FarmErrorCode = "run_not_found" | "invalid_state";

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

	submitRun(req: { targets: ScreenRequest[] }): {
		runId: string;
		effects: Effect[];
	} {
		const now = this.deps.now();
		const run: Run = {
			id: this.deps.newId(),
			state: "queued",
			screenIds: [],
			queuedAt: now,
			lastActivityAt: now,
			version: 1,
		};
		for (const t of req.targets) {
			const screen: Screen = {
				id: this.deps.newId(),
				runIds: [run.id],
				driver: t.driver,
				state: "pending",
				demand: t.demand ?? { web_slot: 1 },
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
		const effect = this.transition(run, "running");
		run.reason = undefined;
		return [effect];
	}

	complete(runId: string): Effect[] {
		return [...this.end(this.run(runId), "completed"), ...this.schedule()];
	}

	cancel(runId: string): Effect[] {
		return [...this.end(this.run(runId), "cancelled"), ...this.schedule()];
	}

	tick(): Effect[] {
		const now = this.deps.now();
		const effects: Effect[] = [];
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

	// ponytail: strict FIFO, the head starts only when all of it fits now, and
	// nothing behind it may pass. Gang reservation with a timeout and backfill
	// (ADR 0008) replaces this.
	private schedule(): Effect[] {
		const effects: Effect[] = [];
		const queue = [...this.runs.values()]
			.filter((r) => r.state === "queued")
			.sort((a, b) => a.queuedAt - b.queuedAt);
		for (const run of queue) {
			const free = this.free();
			const grants = new Map<Screen, Pool>();
			for (const screen of run.screenIds.map((id) => this.screen(id))) {
				const pool = this.pools.find(
					(p) =>
						(screen.pool
							? p.id === screen.pool
							: p.drivers.includes(screen.driver)) &&
						take(free.get(p.id) ?? {}, screen.demand),
				);
				if (!pool) return effects;
				grants.set(screen, pool);
			}
			effects.push(this.transition(run, "booting"));
			for (const [screen, pool] of grants) {
				screen.poolId = pool.id;
				screen.state = "booting";
				effects.push({ type: "start_screen", screenId: screen.id });
			}
		}
		return effects;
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
		for (const screen of run.screenIds.map((id) => this.screen(id))) {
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
		for (const screen of run.screenIds.map((id) => this.screen(id))) {
			screen.runIds = screen.runIds.filter((id) => id !== run.id);
			if (screen.runIds.length === 0) this.screens.delete(screen.id);
		}
	}

	private transition(run: Run, to: RunState): Effect {
		if (!ALLOWED[run.state].includes(to)) throw new FarmError("invalid_state");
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
