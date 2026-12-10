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
		lease: { holder: "agent" | "human"; expires_at?: number };
	}[];
}

export type ViewState =
	| { kind: "queued"; position: number }
	| { kind: "booting" }
	/** `needsHuman` is the reason, set while the run waits for a person. */
	| { kind: "live"; needsHuman?: string }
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
			return { kind: "live", needsHuman: run.reason ?? "" };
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
			return s.needsHuman === undefined ? t.working : t.needsHelp;
		case "finished":
			return t[s.state];
	}
}

/**
 * The screens in `held` whose lease went back to the agent (it expired or its
 * grace ended). Nothing once the run is finished: then the lease is moot.
 */
export function lostLeases(run: RunView, held: Iterable<string>): string[] {
	if (viewState(run).kind === "finished") return [];
	const back = new Set(
		run.screens.filter((s) => s.lease.holder !== "human").map((s) => s.id),
	);
	return [...held].filter((id) => back.has(id));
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
): "invalid" | "replaced" | "ended" | "retry" | "lost" {
	if (code === 4401) return "invalid";
	if (code === 4409) return "replaced";
	if (code === 4410) return "ended";
	return now - lostAt < GRACE_MS ? "retry" : "lost";
}

/**
 * A screen's presence line: how many watch it (this page included) and who is
 * in control. On a control page, someone else's control shows before Take
 * control is pressed (ADR 0017).
 */
export function presenceText(
	watching: number | undefined,
	holder: "agent" | "human" | undefined,
	mine: boolean,
	mode: string | undefined,
	t: Strings = en,
): string {
	const parts = watching === undefined ? [] : [t.watching(watching)];
	if (holder === "human") {
		if (mine) parts.push(t.youInControl);
		else if (mode === "c") parts.push(t.someoneElseInControl);
		else parts.push(t.personInControl);
	}
	return parts.join(" · ");
}

/**
 * Which control-page buttons show. While the run waits for a human, Done is the
 * one way to hand back: with a screen held it releases it, which resumes the
 * run; with none it resumes the run (ADR 0016).
 */
export function controlButtons(
	needsHuman: boolean,
	mine: boolean,
): {
	take: boolean;
	giveBack: boolean;
	done: boolean;
	/** The next step, shown as the filled button. */
	primary?: "take" | "done";
} {
	return {
		take: !mine,
		giveBack: mine && !needsHuman,
		done: needsHuman,
		...(needsHuman && { primary: mine ? "done" : "take" }),
	};
}

/** On a view link or board while the run asks for a person: this page can't help. */
export function watchOnlyText(
	s: ViewState,
	mode: string | undefined,
	t: Strings = en,
): string {
	return mode !== "c" && s.kind === "live" && s.needsHuman !== undefined
		? t.watchOnly
		: "";
}

/**
 * After this page hands control back: "sent" until the run leaves needs_human,
 * then "back" until the run asks for a human again or ends.
 */
export function handBack(
	prev: "sent" | "back" | undefined,
	s: ViewState,
): "sent" | "back" | undefined {
	if (prev === undefined || s.kind === "finished") return undefined;
	const asking = s.kind === "live" && s.needsHuman !== undefined;
	if (!asking) return "back";
	return prev === "sent" ? "sent" : undefined;
}

/**
 * The line by a screen on a control page: whether the screen takes this page's
 * input, and how to get the keyboard back. Nothing while someone else has it.
 */
export function screenHint(
	s: ViewState,
	holder: "agent" | "human" | undefined,
	mine: boolean,
	mode: string | undefined,
	/** Until this page's control goes back to the agent, when it has it. */
	msLeft?: number,
	/** A touch screen: no keyboard reaches the screen, the text field types. */
	touch = false,
	t: Strings = en,
): string {
	if (mode !== "c" || s.kind !== "live") return "";
	if (mine) {
		const typing = touch ? t.tapHint : t.keyboardHint;
		return msLeft === undefined
			? typing
			: `${typing} ${timeLeftText(msLeft, t)}`;
	}
	return holder === "human" ? "" : t.takeFirst;
}

/**
 * When this page's control goes back to the agent, from the time left in ms.
 * Whole minutes round down, so the page never promises more time than there is.
 */
export function timeLeftText(ms: number, t: Strings = en): string {
	const s = Math.floor(ms / 1000);
	if (s <= 0) return t.backNow;
	return s < 60 ? t.seconds(s) : t.minutes(Math.floor(s / 60));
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
