import type { InputEvent } from "@screenfarm/core";
import { describe, expect, it } from "vitest";
import { iosInput, JpegSplitter } from "../src/ios.js";

const mouse = (
	type: "mousePressed" | "mouseReleased" | "mouseMoved",
	x: number,
	y: number,
	button = "left",
): InputEvent => ({
	kind: "mouse",
	type,
	x,
	y,
	button,
	clickCount: 1,
	modifiers: 0,
});
const touch = (x: number, y: number, direction: "DOWN" | "UP") => ({
	press: { action: { touch: { point: { x, y } } }, direction },
});
const key = (keycode: number, direction: "DOWN" | "UP") => ({
	press: { action: { key: { keycode } }, direction },
});
const tap = (keycode: number) => [key(keycode, "DOWN"), key(keycode, "UP")];
const SHIFT = 225;

describe("iosInput (ADR 0033)", () => {
	it("makes a press and release a tap, and a press, moves and release a swipe", () => {
		const s = { touching: false };
		expect(iosInput(mouse("mouseMoved", 1, 1), s)).toEqual({ hid: [] });
		expect(iosInput(mouse("mousePressed", 10, 20), s)).toEqual({
			hid: [touch(10, 20, "DOWN")],
		});
		expect(iosInput(mouse("mouseMoved", 10, 60), s)).toEqual({
			hid: [touch(10, 60, "DOWN")],
		});
		expect(iosInput(mouse("mouseReleased", 10, 90), s)).toEqual({
			hid: [touch(10, 90, "UP")],
		});
		expect(iosInput(mouse("mouseReleased", 10, 90), s)).toEqual({ hid: [] });
	});

	it("ignores buttons but the left one", () => {
		const s = { touching: false };
		expect(iosInput(mouse("mousePressed", 1, 1, "right"), s)).toEqual({
			hid: [],
		});
		expect(s.touching).toBe(false);
	});

	it("turns the wheel into a swipe of the same distance, the other way", () => {
		const e: InputEvent = {
			kind: "wheel",
			x: 100,
			y: 400,
			deltaX: 0,
			deltaY: 120,
		};
		expect(iosInput(e, { touching: false })).toEqual({
			hid: [
				{
					swipe: {
						start: { x: 100, y: 400 },
						end: { x: 100, y: 280 },
						delta: 10,
					},
				},
			],
		});
	});

	it("presses the HID key of a key's code, and holds a modifier as its own key", () => {
		const down = (code: string): InputEvent => ({
			kind: "key",
			type: "keyDown",
			key: "",
			code,
			modifiers: 0,
		});
		const s = { touching: false };
		expect(iosInput(down("KeyA"), s)).toEqual({ hid: [key(4, "DOWN")] });
		expect(iosInput(down("ShiftLeft"), s)).toEqual({
			hid: [key(SHIFT, "DOWN")],
		});
		expect(iosInput(down("Backspace"), s)).toEqual({ hid: [key(42, "DOWN")] });
		expect(
			iosInput({ ...down("Enter"), type: "keyUp" } as InputEvent, s),
		).toEqual({ hid: [key(40, "UP")] });
		expect(iosInput(down("Lang1"), s)).toEqual({ hid: [] });
	});

	it("types text that a US keyboard has, with Shift where it needs it", () => {
		expect(
			iosInput({ kind: "text", text: "aB 1!" }, { touching: false }),
		).toEqual({
			hid: [
				...tap(4),
				key(SHIFT, "DOWN"),
				...tap(5),
				key(SHIFT, "UP"),
				...tap(44),
				...tap(30),
				key(SHIFT, "DOWN"),
				...tap(30),
				key(SHIFT, "UP"),
			],
		});
	});

	it("pastes any other text", () => {
		expect(
			iosInput({ kind: "text", text: "é 한글" }, { touching: false }),
		).toEqual({ paste: "é 한글" });
	});

	it("leaves out composition, whose result comes as text", () => {
		expect(
			iosInput({ kind: "composition", text: "ㅎ" }, { touching: false }),
		).toEqual({ hid: [] });
	});
});

describe("JpegSplitter", () => {
	const jpeg = (n: number) =>
		Buffer.from([0xff, 0xd8, n, 0xff, 0x00, n, 0xff, 0xd9]);

	it("returns each whole image, across chunks", () => {
		const s = new JpegSplitter();
		const both = Buffer.concat([jpeg(1), jpeg(2)]);
		expect(s.push(both.subarray(0, 5))).toEqual([]);
		expect(s.push(both.subarray(5, 11))).toEqual([jpeg(1)]);
		expect(s.push(both.subarray(11))).toEqual([jpeg(2)]);
	});
});
