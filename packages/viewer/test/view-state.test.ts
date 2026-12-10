import { describe, expect, it } from "vitest";
import {
	afterClose,
	controlButtons,
	handBack,
	isPasteKey,
	lostLeases,
	placeholderText,
	presenceText,
	type RunView,
	screenHint,
	screenLabel,
	statusText,
	timeLeftText,
	viewState,
	watchOnlyText,
} from "../src/view-state.js";

const run = (patch: Partial<RunView>): RunView => ({
	id: "r1",
	state: "queued",
	queue_position: null,
	reason: null,
	version: 1,
	screens: [],
	...patch,
});

describe("viewState", () => {
	it("follows a run from the queue to the end", () => {
		const states = [
			run({ state: "queued", queue_position: 3 }),
			run({ state: "reserving", queue_position: 1 }),
			run({ state: "booting" }),
			run({ state: "running" }),
			run({ state: "needs_human", reason: "captcha" }),
			run({ state: "running" }),
			run({ state: "completed" }),
		].map(viewState);
		expect(states).toEqual([
			{ kind: "queued", position: 3 },
			{ kind: "queued", position: 1 },
			{ kind: "booting" },
			{ kind: "live" },
			{ kind: "live", needsHuman: "captcha" },
			{ kind: "live" },
			{ kind: "finished", state: "completed" },
		]);
	});

	it("keeps needsHuman set when there is no reason", () => {
		expect(viewState(run({ state: "needs_human" }))).toEqual({
			kind: "live",
			needsHuman: "",
		});
	});

	it.each(["completed", "failed", "cancelled", "ended_by_human"] as const)(
		"%s is finished",
		(state) => {
			expect(viewState(run({ state }))).toEqual({ kind: "finished", state });
		},
	);
});

describe("statusText", () => {
	it.each([
		[
			{ kind: "queued", position: 1 },
			"Waiting for a free screen (1st in line)",
		],
		[
			{ kind: "queued", position: 2 },
			"Waiting for a free screen (2nd in line)",
		],
		[
			{ kind: "queued", position: 3 },
			"Waiting for a free screen (3rd in line)",
		],
		[
			{ kind: "queued", position: 11 },
			"Waiting for a free screen (11th in line)",
		],
		[
			{ kind: "queued", position: 22 },
			"Waiting for a free screen (22nd in line)",
		],
		[{ kind: "booting" }, "Starting the screen"],
		[{ kind: "live" }, "The agent is working"],
		[{ kind: "live", needsHuman: "captcha" }, "The agent needs help"],
		[{ kind: "finished", state: "completed" }, "Finished"],
		[{ kind: "finished", state: "failed" }, "Failed"],
		[{ kind: "finished", state: "cancelled" }, "Cancelled"],
		[{ kind: "finished", state: "ended_by_human" }, "Ended by a person"],
	] as const)("%o reads %s", (state, text) => {
		expect(statusText(state)).toBe(text);
	});
});

describe("lostLeases", () => {
	const screen = (id: string, holder: "agent" | "human") => ({
		id,
		state: "live",
		lease: { holder },
	});

	it("lists the held screens whose lease went back to the agent", () => {
		const live = run({
			state: "needs_human",
			screens: [
				screen("s1", "agent"),
				screen("s2", "human"),
				screen("s3", "agent"),
			],
		});
		expect(lostLeases(live, ["s1", "s2"])).toEqual(["s1"]);
		expect(lostLeases(live, [])).toEqual([]);
	});

	it("reports nothing once the run is finished", () => {
		const ended = run({ state: "completed", screens: [screen("s1", "agent")] });
		expect(lostLeases(ended, ["s1"])).toEqual([]);
	});
});

describe("afterClose", () => {
	it("stops on a refused, replaced or ended session", () => {
		expect(afterClose(4401, 0, 0)).toBe("invalid");
		expect(afterClose(4409, 0, 0)).toBe("replaced");
		expect(afterClose(4410, 0, 0)).toBe("ended");
	});

	it("retries only within the 10s grace from when the connection was lost", () => {
		expect(afterClose(1006, 1000, 1000)).toBe("retry");
		expect(afterClose(1006, 1000, 10_999)).toBe("retry");
		// Past the grace a newer tab may own the link: don't take it back.
		expect(afterClose(1006, 1000, 11_000)).toBe("lost");
	});
});

describe("presenceText", () => {
	it("says how many watch, and whether a person is in control", () => {
		expect(presenceText(1, "agent", false, "b")).toBe("1 watching");
		expect(presenceText(3, "human", false, "v")).toBe(
			"3 watching · A person is in control",
		);
		expect(presenceText(undefined, "agent", false, "b")).toBe("");
	});

	it("on a control page, tells someone else's control from this page's", () => {
		expect(presenceText(2, "human", false, "c")).toBe(
			"2 watching · Someone else is in control",
		);
		expect(presenceText(2, "human", true, "c")).toBe(
			"2 watching · You are in control",
		);
	});
});

describe("screenHint", () => {
	const live = { kind: "live", needsHuman: "x" } as const;

	it("on a control page, says when the screen takes this page's input", () => {
		expect(screenHint(live, "agent", false, "c")).toBe(
			"To use this screen, press Take control first.",
		);
		const typing =
			"Your typing goes to this screen. Press Ctrl+Esc to stop. In Korean, Japanese or Chinese, the first Enter finishes the word and a second Enter goes to the screen.";
		expect(screenHint(live, "human", true, "c")).toBe(typing);
		expect(screenHint(live, "human", true, "c", 300_000)).toBe(
			`${typing} Control goes back to the agent in 5 minutes.`,
		);
		// The time left is only for the page in control.
		expect(screenHint(live, "agent", false, "c", 300_000)).toBe(
			"To use this screen, press Take control first.",
		);
	});

	it("on a touch screen, says to tap to click and to type in the field", () => {
		expect(screenHint(live, "human", true, "c", undefined, true)).toBe(
			"Tap the screen to click on it. To type, use the field above.",
		);
		expect(screenHint(live, "human", true, "c", 300_000, true)).toBe(
			"Tap the screen to click on it. To type, use the field above. Control goes back to the agent in 5 minutes.",
		);
		expect(screenHint(live, "agent", false, "c", undefined, true)).toBe(
			"To use this screen, press Take control first.",
		);
	});

	it("says nothing while someone else is in control, off a live run, or off a control page", () => {
		expect(screenHint(live, "human", false, "c")).toBe("");
		expect(screenHint({ kind: "booting" }, "agent", false, "c")).toBe("");
		expect(
			screenHint({ kind: "finished", state: "completed" }, "agent", false, "c"),
		).toBe("");
		expect(screenHint(live, "agent", false, "b")).toBe("");
		expect(screenHint(live, "agent", false, "v")).toBe("");
	});
});

describe("controlButtons", () => {
	// While the run waits for a human, Done is the one way to hand back. Give
	// back to agent is for a takeover while the run is running.
	// The next step is the primary button: Take control while the agent needs
	// help, then Done.
	it.each([
		[true, false, { take: true, giveBack: false, done: true, primary: "take" }],
		[true, true, { take: false, giveBack: false, done: true, primary: "done" }],
		[false, false, { take: true, giveBack: false, done: false }],
		[false, true, { take: false, giveBack: true, done: false }],
	])("needsHuman %s, mine %s", (needsHuman, mine, buttons) => {
		expect(controlButtons(needsHuman, mine)).toEqual(buttons);
	});
});

describe("watchOnlyText", () => {
	const asking = { kind: "live", needsHuman: "x" } as const;

	it("on a view link or board, says only the control link can help while the run asks", () => {
		const text = "This link can only watch. To help, open the control link.";
		expect(watchOnlyText(asking, "v")).toBe(text);
		expect(watchOnlyText(asking, "b")).toBe(text);
	});

	it("says nothing on a control page, or when the run isn't asking", () => {
		expect(watchOnlyText(asking, "c")).toBe("");
		expect(watchOnlyText({ kind: "live" }, "v")).toBe("");
		expect(watchOnlyText({ kind: "booting" }, "b")).toBe("");
		expect(watchOnlyText({ kind: "finished", state: "completed" }, "v")).toBe(
			"",
		);
	});
});

describe("handBack", () => {
	const asking = { kind: "live", needsHuman: "x" } as const;
	const running = { kind: "live" } as const;

	it("waits for the run to leave needs_human, then stays until it asks again", () => {
		expect(handBack("sent", asking)).toBe("sent");
		expect(handBack("sent", running)).toBe("back");
		expect(handBack("back", running)).toBe("back");
		// Once the run has ended, "Finished" says it all.
		expect(
			handBack("back", { kind: "finished", state: "completed" }),
		).toBeUndefined();
		expect(handBack("back", asking)).toBeUndefined();
		expect(handBack(undefined, running)).toBeUndefined();
	});
});

describe("timeLeftText", () => {
	it("says in whole minutes, rounded down, when control goes back to the agent", () => {
		expect(timeLeftText(600_000)).toBe(
			"Control goes back to the agent in 10 minutes.",
		);
		expect(timeLeftText(599_000)).toBe(
			"Control goes back to the agent in 9 minutes.",
		);
		expect(timeLeftText(119_999)).toBe(
			"Control goes back to the agent in 1 minute.",
		);
	});

	it("counts seconds in the last minute", () => {
		expect(timeLeftText(59_900)).toBe(
			"Control goes back to the agent in 59 seconds.",
		);
		expect(timeLeftText(1_500)).toBe(
			"Control goes back to the agent in 1 second.",
		);
		expect(timeLeftText(0)).toBe("Control is going back to the agent now.");
		expect(timeLeftText(-5_000)).toBe(
			"Control is going back to the agent now.",
		);
	});
});

describe("isPasteKey", () => {
	const key = (
		k: string,
		mods: Partial<Record<"ctrlKey" | "metaKey" | "altKey", boolean>> = {},
	) => ({
		key: k,
		ctrlKey: false,
		metaKey: false,
		altKey: false,
		...mods,
	});

	it("is Ctrl+V or Cmd+V, either case", () => {
		expect(isPasteKey(key("v", { ctrlKey: true }))).toBe(true);
		expect(isPasteKey(key("v", { metaKey: true }))).toBe(true);
		expect(isPasteKey(key("V", { ctrlKey: true }))).toBe(true);
	});

	it("is not a plain v, Alt+Ctrl+V, or another shortcut", () => {
		expect(isPasteKey(key("v"))).toBe(false);
		expect(isPasteKey(key("v", { ctrlKey: true, altKey: true }))).toBe(false);
		expect(isPasteKey(key("c", { ctrlKey: true }))).toBe(false);
	});
});

describe("screenLabel", () => {
	it("is just Screen when the run has one, and numbers them when it has more", () => {
		expect(screenLabel(0, 1)).toBe("Screen");
		expect(screenLabel(0, 3)).toBe("Screen 1");
		expect(screenLabel(2, 3)).toBe("Screen 3");
	});
});

describe("placeholderText", () => {
	it("says what the screen is waiting for before its first frame", () => {
		expect(placeholderText({ kind: "queued", position: 2 })).toBe(
			"Waiting for a screen…",
		);
		expect(placeholderText({ kind: "booting" })).toBe("Starting…");
		expect(placeholderText({ kind: "live" })).toBe("Loading the screen…");
		expect(placeholderText({ kind: "live", needsHuman: "x" })).toBe(
			"Loading the screen…",
		);
		expect(placeholderText({ kind: "finished", state: "completed" })).toBe(
			"This run has ended.",
		);
	});
});
