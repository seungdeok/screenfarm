import type { PageEvent, RunView } from "@screenfarm/core";

/** The most entries a run's log keeps; older ones go first (ADR 0040). */
export const MAX_LOG_ENTRIES = 1000;

export interface LogEntry {
	/** When it happened, as an ISO 8601 time. */
	at: string;
	kind: "state" | "screen" | "person" | "driver" | PageEvent["kind"];
	message: string;
}

/**
 * Each run's log in memory, until the run is removed (ADR 0040): what helps
 * debug it afterwards.
 */
export class RunLog {
	private readonly logs = new Map<string, LogEntry[]>();
	/** The view each run had at its last change, to tell what changed. */
	private readonly views = new Map<string, RunView>();

	constructor(private readonly now: () => number) {}

	add(runId: string, kind: LogEntry["kind"], message: string): void {
		const log = this.logs.get(runId) ?? [];
		this.logs.set(runId, log);
		log.push({ at: new Date(this.now()).toISOString(), kind, message });
		if (log.length > MAX_LOG_ENTRIES) log.shift();
	}

	/** Records what changed in a run since its last view. */
	changed(
		view: RunView,
		endedBecause: string | undefined,
		personOf: (screenId: string) => string,
	): void {
		const before = this.views.get(view.id);
		this.views.set(view.id, view);
		if (before?.state !== view.state) {
			const why = view.state === "needs_human" ? view.reason : endedBecause;
			const reason = why ? `: ${why}` : "";
			const from = before ? `${before.state} → ` : "";
			this.add(view.id, "state", `${from}${view.state}${reason}`);
		}
		for (const screen of view.screens) {
			const was = before?.screens.find((s) => s.id === screen.id);
			if (was?.state !== screen.state && screen.state in SCREEN_STATES) {
				this.add(
					view.id,
					"screen",
					`screen ${screen.id} ${SCREEN_STATES[screen.state]}`,
				);
			}
			if (was && was.lease.holder !== screen.lease.holder) {
				this.add(
					view.id,
					"person",
					screen.lease.holder === "human"
						? `${personOf(screen.id)} took screen ${screen.id}`
						: `screen ${screen.id} went back to the agent`,
				);
			}
		}
	}

	entries(runId: string): LogEntry[] {
		return this.logs.get(runId) ?? [];
	}

	forget(runId: string): void {
		this.logs.delete(runId);
		this.views.delete(runId);
	}
}

/** The screen states worth a line, and how the line says them. */
const SCREEN_STATES: Partial<
	Record<RunView["screens"][number]["state"], string>
> = { live: "is live", failed: "failed", released: "stopped" };
