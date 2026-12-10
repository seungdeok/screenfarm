import { en, type Strings } from "./strings.js";

/** `RunView` from docs/spec/SPEC.md#8-httpws-api. */
export interface RunView {
	id: string;
	state:
		| "queued"
		| "reserving"
		| "booting"
		| "running"
		| "needs_human"
		| "completed"
		| "failed"
		| "cancelled"
		| "ended_by_human";
	queue_position: number | null;
	reason: string | null;
	version: number;
	screens: {
		id: string;
		state: string;
		lease: { holder: "agent" | "human" };
	}[];
}

export type ViewState =
	| { kind: "queued"; position: number }
	| { kind: "booting" }
	/**
	 * `needsHuman` is the reason, set while the run waits for a person.
	 * `person` is set once a person's input took a screen (ADR 0029).
	 */
	| { kind: "live"; needsHuman?: string; person?: true }
	| {
			kind: "finished";
			state: "completed" | "failed" | "cancelled" | "ended_by_human";
	  };

/** What the page shows for a run. */
export function viewState(run: RunView): ViewState {
	switch (run.state) {
		case "queued":
		case "reserving":
			return { kind: "queued", position: run.queue_position ?? 1 };
		case "booting":
			return { kind: "booting" };
		case "running":
			return { kind: "live" };
		case "needs_human":
			return {
				kind: "live",
				needsHuman: run.reason ?? "",
				...(run.screens.some((s) => s.lease.holder === "human") && {
					person: true,
				}),
			};
		default:
			return { kind: "finished", state: run.state };
	}
}

export function statusText(s: ViewState, t: Strings = en): string {
	switch (s.kind) {
		case "queued":
			return t.queued(s.position);
		case "booting":
			return t.booting;
		case "live":
			if (s.person) return t.personWorking;
			return s.needsHuman === undefined ? t.working : t.needsHelp;
		case "finished":
			return t[s.state];
	}
}

/** How long the server keeps a dropped control socket's lease (SPEC §7). */
const GRACE_MS = 10_000;

/**
 * What the page does when its socket closed with `code`, given when the
 * connection was first lost. Retrying is only for getting the session back
 * inside the server's grace; later, a newer tab may own the link (ADR 0015).
 */
export function afterClose(
	code: number,
	lostAt: number,
	now: number,
): "invalid" | "replaced" | "ended" | "inUse" | "released" | "retry" | "lost" {
	if (code === 4401) return "invalid";
	if (code === 4423) return "inUse";
	if (code === 4411) return "released";
	if (code === 4409) return "replaced";
	if (code === 4410) return "ended";
	return now - lostAt < GRACE_MS ? "retry" : "lost";
}

/**
 * The line above the screen: what touching it does, or, while a person works,
 * that the agent waits and where typing goes (ADR 0029).
 */
export function screenHint(
	s: ViewState,
	/** A touch screen: no keyboard reaches the screen, the text field types. */
	touch = false,
	t: Strings = en,
): string {
	if (s.kind !== "live") return "";
	if (s.person) {
		return `${t.agentWaits} ${touch ? t.tapHint : t.keyboardHint}`;
	}
	return s.needsHuman === undefined ? t.takeOverHint : t.helpHint;
}

/**
 * Ctrl+V or Cmd+V. The control page lets the browser paste instead of sending
 * the key, then sends the pasted text.
 */
export function isPasteKey(e: {
	key: string;
	ctrlKey: boolean;
	metaKey: boolean;
	altKey: boolean;
}): boolean {
	return (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "v";
}

/**
 * A screen's name, from its place among the run's `count` screens. The id
 * stays in the caption's tooltip.
 */
export function screenLabel(
	index: number,
	count: number,
	t: Strings = en,
): string {
	return count === 1 ? t.screen : t.screenN(index + 1);
}

/** What the screen area says before its first frame. */
export function placeholderText(s: ViewState, t: Strings = en): string {
	switch (s.kind) {
		case "queued":
			return t.waitingForScreen;
		case "booting":
			return t.starting;
		case "live":
			return t.loadingScreen;
		case "finished":
			return t.ended;
	}
}
