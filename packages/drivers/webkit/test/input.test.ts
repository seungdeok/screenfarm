import type { InputEvent } from "@screenfarm/core";
import { describe, expect, it } from "vitest";
import { applyInput, findDevice, toFrame } from "../src/index.js";

/** A page whose mouse and keyboard record their calls. */
function fakePage() {
	const calls: unknown[][] = [];
	const rec =
		(name: string) =>
		async (...args: unknown[]) => {
			calls.push([name, ...args]);
		};
	const page = {
		mouse: {
			move: rec("move"),
			down: rec("down"),
			up: rec("up"),
			wheel: rec("wheel"),
		},
		keyboard: {
			// Like Playwright's US layout, it doesn't know every key.
			down: async (k: string) => {
				if (k === "é") throw new Error(`Unknown key: "${k}"`);
				calls.push(["keyDown", k]);
			},
			up: async (k: string) => {
				if (k === "é") throw new Error(`Unknown key: "${k}"`);
				calls.push(["keyUp", k]);
			},
			insertText: rec("insertText"),
			press: rec("press"),
		},
		touchscreen: { tap: rec("tap") },
		evaluate: rec("evaluate"),
	};
	return { page, calls };
}

const mouse = (
	type: "mousePressed" | "mouseReleased" | "mouseMoved",
	extra: Partial<{
		button: string;
		clickCount: number;
		modifiers: number;
	}> = {},
): InputEvent => ({
	kind: "mouse",
	type,
	x: 10,
	y: 20,
	button: "left",
	clickCount: 1,
	modifiers: 0,
	...extra,
});
const key = (
	type: "keyDown" | "keyUp",
	k: string,
	modifiers = 0,
	text?: string,
): InputEvent => ({ kind: "key", type, key: k, code: "", modifiers, text });

async function run(...events: InputEvent[]) {
	const { page, calls } = fakePage();
	for (const e of events) await applyInput(page, e);
	return calls;
}

/** Like run(), on a phone screen. */
async function runOnPhone(...events: InputEvent[]) {
	const { page, calls } = fakePage();
	const phone = { hasTouch: true, isMobile: true };
	for (const e of events) await applyInput(page, e, phone);
	return calls;
}

describe("applyInput", () => {
	it("moves then presses and releases with the button and click count", async () => {
		const calls = await run(
			mouse("mousePressed", { clickCount: 2 }),
			mouse("mouseReleased", { button: "right" }),
			mouse("mouseMoved", { button: "none" }),
		);
		expect(calls).toEqual([
			["move", 10, 20],
			["down", { button: "left", clickCount: 2 }],
			["move", 10, 20],
			["up", { button: "right", clickCount: 1 }],
			["move", 10, 20],
		]);
	});

	it("ignores back and forward buttons", async () => {
		const calls = await run(
			mouse("mousePressed", { button: "back" }),
			mouse("mouseReleased", { button: "forward" }),
		);
		expect(calls).toEqual([]);
	});

	it("types a composition over the last one and leaves it selected", async () => {
		const calls = await run(
			{ kind: "composition", text: "하" },
			{ kind: "composition", text: "がく" },
			{ kind: "composition", text: "" },
		);
		expect(calls).toEqual([
			["insertText", "하"],
			["press", "Shift+ArrowLeft"],
			["insertText", "がく"],
			["press", "Shift+ArrowLeft"],
			["press", "Shift+ArrowLeft"],
			["insertText", ""],
		]);
	});

	it("scrolls at the pointer", async () => {
		const calls = await run({
			kind: "wheel",
			x: 5,
			y: 6,
			deltaX: 0,
			deltaY: 300,
		});
		expect(calls).toEqual([
			["move", 5, 6],
			["wheel", 0, 300],
		]);
	});

	it("presses each event's modifier keys around it, so none stay held after", async () => {
		const calls = await run(
			mouse("mousePressed", { modifiers: 8 | 2 }),
			key("keyDown", "a", 0),
		);
		expect(calls).toEqual([
			["keyDown", "Control"],
			["keyDown", "Shift"],
			["move", 10, 20],
			["down", { button: "left", clickCount: 1 }],
			["keyUp", "Shift"],
			["keyUp", "Control"],
			["keyDown", "a"],
		]);
	});

	it("taps a modifier key on its keyDown and ignores its keyUp", async () => {
		const calls = await run(
			key("keyDown", "Shift", 8),
			key("keyDown", "A", 8),
			key("keyUp", "A", 8),
			key("keyUp", "Shift", 0),
		);
		expect(calls).toEqual([
			["keyDown", "Shift"],
			["keyUp", "Shift"],
			["keyDown", "Shift"],
			["keyDown", "A"],
			["keyUp", "Shift"],
			["keyDown", "Shift"],
			["keyUp", "A"],
			["keyUp", "Shift"],
		]);
	});

	it("types a key Playwright doesn't know as its text", async () => {
		const calls = await run(
			key("keyDown", "é", 0, "é"),
			key("keyUp", "é", 0, "é"),
		);
		expect(calls).toEqual([["insertText", "é"]]);
	});

	it("still fails an unknown key that has no text", async () => {
		await expect(run(key("keyDown", "é"))).rejects.toThrow("Unknown key");
	});

	it("inserts text as is", async () => {
		const calls = await run({ kind: "text", text: "é 한글" });
		expect(calls).toEqual([["insertText", "é 한글"]]);
	});
});

describe("applyInput on a touch device", () => {
	it("turns a left press and release into one tap on release, and ignores the rest of the mouse", async () => {
		const calls = await runOnPhone(
			mouse("mouseMoved", { button: "none" }),
			mouse("mousePressed"),
			mouse("mouseReleased"),
			mouse("mousePressed", { button: "right" }),
			mouse("mouseReleased", { button: "right" }),
		);
		expect(calls).toEqual([["tap", 10, 20]]);
	});

	it("scrolls by script on mobile WebKit, which refuses the wheel", async () => {
		const calls = await runOnPhone({
			kind: "wheel",
			x: 5,
			y: 6,
			deltaX: 0,
			deltaY: 300,
		});
		expect(calls).toEqual([
			["evaluate", expect.any(Function), { x: 5, y: 6, dx: 0, dy: 300 }],
		]);
	});

	it("keeps keys and text as they are", async () => {
		expect(
			await runOnPhone(key("keyDown", "a"), { kind: "text", text: "hi" }),
		).toEqual([
			["keyDown", "a"],
			["insertText", "hi"],
		]);
	});
});

describe("findDevice", () => {
	it("gives a Playwright device's settings without its browser type", () => {
		expect(findDevice("iPhone 15")).toEqual({
			viewport: { width: 393, height: 659 },
			screen: { width: 393, height: 852 },
			deviceScaleFactor: 3,
			userAgent: expect.stringContaining("iPhone"),
			isMobile: true,
			hasTouch: true,
		});
	});

	it("knows no other names", () => {
		expect(findDevice("Nokia 3310")).toBeUndefined();
		expect(findDevice("toString")).toBeUndefined();
		expect(findDevice("__proto__")).toBeUndefined();
	});
});

describe("toFrame", () => {
	it("sizes a frame in CSS pixels, not the device pixels WebKit reports", () => {
		const frame = (viewportWidth: number, viewportHeight: number) => ({
			data: Buffer.from("jpeg"),
			timestamp: 1,
			viewportWidth,
			viewportHeight,
		});
		expect(toFrame(frame(1179, 1977), 3)).toEqual({
			data: Buffer.from("jpeg").toString("base64"),
			metadata: {
				deviceWidth: 393,
				deviceHeight: 659,
				offsetTop: 0,
				pageScaleFactor: 1,
			},
		});
		// It follows a viewport the agent resized.
		expect(toFrame(frame(900, 1500), 3).metadata).toMatchObject({
			deviceWidth: 300,
			deviceHeight: 500,
		});
		expect(toFrame(frame(1280, 800), 1).metadata).toMatchObject({
			deviceWidth: 1280,
			deviceHeight: 800,
		});
	});
});
