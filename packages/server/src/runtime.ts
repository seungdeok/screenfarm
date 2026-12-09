import { setTimeout as sleep } from "node:timers/promises";
import {
	type Effect,
	type Farm,
	FarmError,
	isTerminal,
	type ScreenDriver,
} from "@screenfarm/core";

const TICK_MS = 1000;

/**
 * Applies the effects `Farm` returns, in order, and feeds driver results back
 * into it on a later turn of the event loop.
 */
export class Runtime {
	/** Screens handed to a driver and not stopped yet. */
	private readonly started = new Map<string, ScreenDriver>();
	/** Close functions of the /cdp and /pw pipes each run keeps open. They are activity. */
	private readonly pipes = new Map<string, Set<() => void>>();
	/** Called on every change of a run, including its screens' leases. */
	private readonly watchers = new Map<string, Set<() => void>>();
	private timer?: NodeJS.Timeout;
	/** Set once shutdown() starts. Nothing is applied after it. */
	private closed = false;

	constructor(
		readonly farm: Farm,
		private readonly drivers: Readonly<Record<string, ScreenDriver>>,
		/** How long shutdown() waits for each screen to stop. */
		private readonly stopCapMs = 5000,
	) {}

	start(): void {
		this.timer ??= setInterval(() => this.tick(), TICK_MS);
	}

	tick(): void {
		// An open /cdp or /pw pipe is activity.
		for (const runId of this.pipes.keys()) this.farm.touch(runId);
		this.apply(this.farm.tick());
	}

	/**
	 * The driver of the screen, if the screen exists. Own names only: a name
	 * like "constructor" must not find an Object.prototype member.
	 */
	driverOf(screenId: string): ScreenDriver | undefined {
		const screen = this.farm.getScreen(screenId);
		return screen && Object.hasOwn(this.drivers, screen.driver)
			? this.drivers[screen.driver]
			: undefined;
	}

	apply(effects: Effect[]): void {
		if (this.closed) return;
		for (const e of effects) {
			switch (e.type) {
				case "start_screen":
					this.startScreen(e.screenId);
					break;
				case "stop_screen":
					this.stopScreen(e.screenId);
					break;
				case "run_changed": {
					this.notify(e.runId);
					const run = this.farm.getRun(e.runId);
					if (run && isTerminal(run)) this.closeSockets(e.runId);
					break;
				}
				case "run_dropped":
					this.notify(e.runId);
					this.closeSockets(e.runId);
					break;
				case "lease_changed":
					this.notifyScreen(e.screenId);
					break;
			}
		}
	}

	/**
	 * Touches the run every tick while the /cdp or /pw pipe is open, and calls `close`
	 * when the run ends. Returns the function that forgets it.
	 */
	trackPipe(runId: string, close: () => void): () => void {
		this.setOf(this.pipes, runId).add(close);
		return () => this.forget(this.pipes, runId, close);
	}

	/** Calls `fn` on every change of the run. Returns the function that stops it. */
	watch(runId: string, fn: () => void): () => void {
		this.setOf(this.watchers, runId).add(fn);
		return () => this.forget(this.watchers, runId, fn);
	}

	/** How many callers watch the run. */
	watchCount(runId: string): number {
		return this.watchers.get(runId)?.size ?? 0;
	}

	/** Stops ticking, closes every pipe, and stops every screen, waiting at most the cap for each. */
	async shutdown(): Promise<void> {
		this.closed = true;
		clearInterval(this.timer);
		for (const runId of [...this.pipes.keys()]) this.closeSockets(runId);
		const started = [...this.started];
		this.started.clear();
		await Promise.all(
			started.map(([screenId, driver]) =>
				Promise.race([
					driver.stop(screenId).catch((err: Error) => {
						console.error(`screen ${screenId} failed to stop: ${err.message}`);
					}),
					sleep(this.stopCapMs, undefined, { ref: false }),
				]),
			),
		);
	}

	/** The `RunView` of docs/spec/SPEC.md#8-httpws-api. */
	view(id: string) {
		const run = this.farm.getRun(id);
		if (!run) throw new FarmError("run_not_found");
		return {
			id,
			state: run.state,
			queue_position: this.farm.queuePosition(id) ?? null,
			reason: run.reason ?? null,
			version: run.version,
			screens: run.screenIds.map((screenId) => {
				const screen = this.farm.getScreen(screenId);
				const lease = screen?.lease;
				return {
					id: screenId,
					state: screen?.state,
					lease:
						lease?.holder === "human"
							? { holder: "human", expires_at: lease.expiresAt }
							: { holder: "agent" },
				};
			}),
		};
	}

	private startScreen(screenId: string): void {
		const screen = this.farm.getScreen(screenId);
		const driver = this.driverOf(screenId);
		if (!screen || !driver) {
			this.later(() => this.farm.screenFailed(screenId));
			return;
		}
		this.started.set(screenId, driver);
		const failed = () => {
			this.started.delete(screenId);
			this.later(() => this.farm.screenFailed(screenId));
		};
		driver.start({ ...screen }, failed).then(
			// A screen can go live while its run is still booting, with no
			// effect from core. Its viewers still need to hear about it.
			() =>
				this.later(
					() => this.farm.screenLive(screenId),
					() => this.notifyScreen(screenId),
				),
			(err: Error) => {
				console.error(`screen ${screenId} failed to start: ${err.message}`);
				failed();
			},
		);
	}

	private stopScreen(screenId: string): void {
		const driver = this.started.get(screenId);
		if (!driver) return;
		this.started.delete(screenId);
		driver
			.stop(screenId)
			.catch((err: Error) =>
				console.error(`screen ${screenId} failed to stop: ${err.message}`),
			);
	}

	/** Calls into `Farm` on a later turn, so core is never re-entered. */
	private later(call: () => Effect[], then?: () => void): void {
		setImmediate(() => {
			if (this.closed) return;
			this.apply(call());
			then?.();
		});
	}

	private notify(runId: string): void {
		for (const fn of [...(this.watchers.get(runId) ?? [])]) fn();
	}

	private notifyScreen(screenId: string): void {
		for (const runId of this.farm.getScreen(screenId)?.runIds ?? []) {
			this.notify(runId);
		}
	}

	private closeSockets(runId: string): void {
		const closers = this.pipes.get(runId);
		this.pipes.delete(runId);
		for (const close of closers ?? []) close();
	}

	private setOf<T>(map: Map<string, Set<T>>, key: string): Set<T> {
		const set = map.get(key) ?? new Set();
		map.set(key, set);
		return set;
	}

	private forget<T>(map: Map<string, Set<T>>, key: string, value: T): void {
		const set = map.get(key);
		set?.delete(value);
		if (set?.size === 0) map.delete(key);
	}
}
