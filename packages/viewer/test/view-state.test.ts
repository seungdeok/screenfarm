import { describe, expect, it } from "vitest";
import {
	afterClose,
	isPasteKey,
	placeholderText,
	type RunView,
	screenHint,
	screenLabel,
	statusText,
	viewState,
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

	it("says a person is working once a screen's lease is theirs (ADR 0029)", () => {
		const screen = (holder: "agent" | "human") => ({
			id: "s1",
			state: "live",
			lease: { holder },
		});
		expect(
			viewState(run({ state: "needs_human", screens: [screen("human")] })),
		).toEqual({ kind: "live", needsHuman: "", person: true });
		expect(
			viewState(run({ state: "needs_human", screens: [screen("agent")] })),
		).toEqual({ kind: "live", needsHuman: "" });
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
		[{ kind: "live", needsHuman: "", person: true }, "A person is working"],
		[{ kind: "finished", state: "completed" }, "Finished"],
		[{ kind: "finished", state: "failed" }, "Failed"],
		[{ kind: "finished", state: "cancelled" }, "Cancelled"],
		[{ kind: "finished", state: "ended_by_human" }, "Ended by a person"],
	] as const)("%o reads %s", (state, text) => {
		expect(statusText(state)).toBe(text);
	});
});

describe("afterClose", () => {
	it("stops on a refused, replaced, ended or taken session", () => {
		expect(afterClose(4401, 0, 0)).toBe("invalid");
		expect(afterClose(4423, 0, 0)).toBe("inUse");
		expect(afterClose(4411, 0, 0)).toBe("released");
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

describe("screenHint", () => {
	const typing =
		"Your typing goes to this screen. Press Ctrl+Esc to stop. In Korean, Japanese or Chinese, the first Enter finishes the word and a second Enter goes to the screen.";

	it("says that touching the screen stops the agent while it works", () => {
		expect(screenHint({ kind: "live" })).toBe(
			"If you click or type on the screen, the agent stops and waits for you.",
		);
	});

	it("asks for help when the agent asked, and the screen is still the agent's", () => {
		expect(screenHint({ kind: "live", needsHuman: "x" })).toBe(
			"Click or type on the screen to help.",
		);
	});

	it("while a person works, says the agent waits and where typing goes", () => {
		const person = { kind: "live", needsHuman: "", person: true } as const;
		expect(screenHint(person)).toBe(
			`The agent waits until it gets a new instruction. ${typing}`,
		);
		expect(screenHint(person, true)).toBe(
			"The agent waits until it gets a new instruction. Tap the screen to click on it. To type, use the field above.",
		);
	});

	it("says nothing off a live run", () => {
		expect(screenHint({ kind: "booting" })).toBe("");
		expect(screenHint({ kind: "finished", state: "completed" })).toBe("");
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
