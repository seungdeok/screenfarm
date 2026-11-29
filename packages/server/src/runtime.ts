import { setTimeout as sleep } from "node:timers/promises";
import {
	type Effect,
	type Farm,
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
	/** Close functions of the /cdp pipes each run keeps open. */
	private readonly sockets = new Map<string, Set<() => void>>();
	/** Called on every `run_changed` and `run_dropped` of a run. */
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
		// An open /cdp pipe is activity.
		for (const runId of this.sockets.keys()) this.farm.touch(runId);
		this.apply(this.farm.tick());
	}

	driver(name: string): ScreenDriver | undefined {
		return this.drivers[name];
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
					break;
			}
		}
	}

	/**
	 * Touches the run every tick while the pipe is open, and calls `close` when
	 * the run ends. Returns the function that forgets it.
	 */
	track(runId: string, close: () => void): () => void {
		this.setOf(this.sockets, runId).add(close);
		return () => this.forget(this.sockets, runId, close);
	}

	/** Calls `fn` on the run's next change. Returns the function that stops it. */
	watch(runId: string, fn: () => void): () => void {
		this.setOf(this.watchers, runId).add(fn);
		return () => this.forget(this.watchers, runId, fn);
	}

	/** How many callers wait on the run's next change. */
	watchCount(runId: string): number {
		return this.watchers.get(runId)?.size ?? 0;
	}

	/** Stops ticking, closes every pipe, and stops every screen, waiting at most the cap for each. */
	async shutdown(): Promise<void> {
		this.closed = true;
		clearInterval(this.timer);
		for (const runId of [...this.sockets.keys()]) this.closeSockets(runId);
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

	private startScreen(screenId: string): void {
		const screen = this.farm.getScreen(screenId);
		const driver = screen && this.driver(screen.driver);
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
			() => this.later(() => this.farm.screenLive(screenId)),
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
	private later(call: () => Effect[]): void {
		setImmediate(() => {
			if (!this.closed) this.apply(call());
		});
	}

	private notify(runId: string): void {
		const fns = this.watchers.get(runId);
		this.watchers.delete(runId);
		for (const fn of fns ?? []) fn();
	}

	private closeSockets(runId: string): void {
		const closers = this.sockets.get(runId);
		this.sockets.delete(runId);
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
