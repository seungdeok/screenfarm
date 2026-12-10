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
		| "cancelled";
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
	| { kind: "finished"; state: "completed" | "failed" | "cancelled" };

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

const FINISHED = {
	completed: "Finished",
	failed: "Failed",
	cancelled: "Cancelled",
};

/** 1st, 2nd, 3rd, 4th, … 11th, 12th, 13th, … 21st. */
function ordinal(n: number): string {
	const teen = n % 100 >= 11 && n % 100 <= 13;
	const suffix = teen ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
	return `${n}${suffix}`;
}

export function statusText(s: ViewState): string {
	switch (s.kind) {
		case "queued":
			return `Waiting for a free screen (${ordinal(s.position)} in line)`;
		case "booting":
			return "Starting the screen";
		case "live":
			return s.needsHuman === undefined
				? "The agent is working"
				: "The agent needs help";
		case "finished":
			return FINISHED[s.state];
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
): string {
	const parts = watching === undefined ? [] : [`${watching} watching`];
	if (holder === "human") {
		if (mine) parts.push("You are in control");
		else if (mode === "c") parts.push("Someone else is in control");
		else parts.push("A person is in control");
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
export function watchOnlyText(s: ViewState, mode: string | undefined): string {
	return mode !== "c" && s.kind === "live" && s.needsHuman !== undefined
		? "This link can only watch. To help, open the control link."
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
): string {
	if (mode !== "c" || s.kind !== "live") return "";
	if (mine) {
		const typing = touch
			? "Tap the screen to click on it. To type, use the field above."
			: "Your typing goes to this screen. Press Ctrl+Esc to stop. In Korean, Japanese or Chinese, the first Enter finishes the word and a second Enter goes to the screen.";
		return msLeft === undefined ? typing : `${typing} ${timeLeftText(msLeft)}`;
	}
	return holder === "human"
		? ""
		: "To use this screen, press Take control first.";
}

/**
 * When this page's control goes back to the agent, from the time left in ms.
 * Whole minutes round down, so the page never promises more time than there is.
 */
export function timeLeftText(ms: number): string {
	const s = Math.floor(ms / 1000);
	if (s <= 0) return "Control is going back to the agent now.";
	const [n, unit] = s < 60 ? [s, "second"] : [Math.floor(s / 60), "minute"];
	return `Control goes back to the agent in ${n} ${unit}${n === 1 ? "" : "s"}.`;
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
export function screenLabel(index: number, count: number): string {
	return count === 1 ? "Screen" : `Screen ${index + 1}`;
}

/** What the screen area says before its first frame. */
export function placeholderText(s: ViewState): string {
	switch (s.kind) {
		case "queued":
			return "Waiting for a screen…";
		case "booting":
			return "Starting…";
		case "live":
			return "Loading the screen…";
		case "finished":
			return "This run has ended.";
	}
}
