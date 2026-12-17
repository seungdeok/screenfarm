import { setTimeout as sleep } from "node:timers/promises";
import {
	type Effect,
	type Farm,
	isTerminal,
	type PageEvent,
	type RunView,
	type ScreenDriver,
} from "@screenfarm/core";
import type { Recorder } from "./recorder.js";
import type { LogEntry, RunLog } from "./run-log.js";

const TICK_MS = 1000;

/**
 * Applies the effects `Farm` returns, in order, and feeds driver results back
 * into it on a later turn of the event loop.
 */
export class Runtime {
	/** Screens handed to a driver and not stopped yet. */
	private readonly started = new Map<string, ScreenDriver>();
	/** Stops still running. shutdown() waits for them. */
	private readonly stopping = new Set<Promise<void>>();
	/** Close functions of the /cdp, /pw and /adb pipes and /wda requests each run keeps open. They are activity. */
	private readonly pipes = new Map<string, Set<() => void>>();
	/** Called on every change of a run, including its screens' leases. */
	private readonly watchers = new Map<string, Set<() => void>>();
	private timer?: NodeJS.Timeout;
	/** Set once shutdown() starts. Nothing is applied after it. */
	private closed = false;

	constructor(
		readonly farm: Farm,
		private readonly drivers: Readonly<Record<string, ScreenDriver>>,
		/** Records every live screen (ADR 0040). */
		readonly recorder: Recorder,
		/** Each run's log (ADR 0040). */
		readonly log: RunLog,
		/** How long shutdown() waits for each screen to stop. */
		private readonly stopCapMs = 5000,
	) {}

	start(): void {
		this.timer ??= setInterval(() => this.tick(), TICK_MS);
		this.recorder.start();
	}

	tick(): void {
		// An open agent pipe (/cdp, /pw, /adb or a /wda request) is activity.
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
					const run = this.farm.getRun(e.runId);
					if (run) {
						this.log.changed(
							this.view(e.runId),
							run.endedBecause,
							(id) => this.farm.getScreen(id)?.occupant?.name ?? "A person",
						);
					}
					this.notify(e.runId);
					if (run && isTerminal(run)) this.closeSockets(e.runId);
					break;
				}
				case "run_dropped":
					this.notify(e.runId);
					this.closeSockets(e.runId);
					this.recorder.prune((id) => this.farm.getScreen(id) !== undefined);
					this.log.forget(e.runId);
					break;
			}
		}
	}

	/**
	 * Touches the run every tick while an agent pipe is open, and calls `close`
	 * when the run ends. Returns the function that forgets it.
	 */
	trackPipe(runId: string, close: () => void): () => void {
		if (this.closed) {
			close();
			return () => {};
		}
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
		this.recorder.close();
		for (const runId of [...this.pipes.keys()]) this.closeSockets(runId);
		for (const screenId of [...this.started.keys()]) this.stopScreen(screenId);
		await Promise.all(
			[...this.stopping].map((stopped) =>
				Promise.race([
					stopped,
					sleep(this.stopCapMs, undefined, { ref: false }),
				]),
			),
		);
	}

	/** The `RunView` of docs/spec/SPEC.md#8-httpws-api. */
	view(id: string): RunView {
		return this.farm.view(id);
	}

	private startScreen(screenId: string): void {
		const screen = this.farm.getScreen(screenId);
		const driver = this.driverOf(screenId);
		if (!screen || !driver) {
			this.later(() => this.farm.screenFailed(screenId));
			return;
		}
		this.started.set(screenId, driver);
		const failed = (kind: LogEntry["kind"], why: string) => {
			this.logScreen(screenId, kind, `screen ${screenId} ${why}`);
			this.started.delete(screenId);
			void this.recorder.stop(screenId);
			this.later(() => this.farm.screenFailed(screenId));
		};
		const exited = (code: number | null) =>
			failed("screen", code === null ? "exited" : `exited with code ${code}`);
		const pageEvent = (event: PageEvent) => {
			// A screen stopped meanwhile is no longer its runs'.
			if (this.started.get(screenId) === driver) {
				this.logScreen(
					screenId,
					event.kind,
					`screen ${screenId}: ${event.message}`,
				);
			}
		};
		driver.start({ ...screen }, exited, pageEvent).then(
			() =>
				this.later(() => {
					const effects = this.farm.screenLive(screenId);
					// Stopped meanwhile: there is nothing to record.
					if (this.started.get(screenId) === driver) {
						this.recorder.live(screenId, driver);
					}
					return effects;
				}),
			(err: Error) => {
				console.error(`screen ${screenId} failed to start: ${err.message}`);
				failed("driver", `failed to start: ${err.message}`);
			},
		);
	}

	private stopScreen(screenId: string): void {
		const driver = this.started.get(screenId);
		if (!driver) return;
		this.started.delete(screenId);
		void this.recorder.stop(screenId);
		const stopped = driver
			.stop(screenId)
			.catch((err: Error) => {
				console.error(`screen ${screenId} failed to stop: ${err.message}`);
				this.logScreen(
					screenId,
					"driver",
					`screen ${screenId} failed to stop: ${err.message}`,
				);
			})
			.finally(() => this.stopping.delete(stopped));
		this.stopping.add(stopped);
	}

	/** Adds a line to the log of every run of the screen. */
	private logScreen(
		screenId: string,
		kind: LogEntry["kind"],
		message: string,
	): void {
		for (const runId of this.farm.getScreen(screenId)?.runIds ?? []) {
			this.log.add(runId, kind, message);
		}
	}

	/** Calls into `Farm` on a later turn, so core is never re-entered. */
	private later(call: () => Effect[]): void {
		setImmediate(() => {
			if (this.closed) return;
			this.apply(call());
		});
	}

	private notify(runId: string): void {
		for (const fn of [...(this.watchers.get(runId) ?? [])]) fn();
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
