import type { InputEvent } from "@screenfarm/core";
import { describe, expect, it } from "vitest";
import { iosInput, JpegSplitter, settled } from "../src/ios.js";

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
const fresh = () => ({ touching: false, wheel: { x: 0, y: 0 } });

describe("iosInput (ADR 0033)", () => {
	it("makes a press and release a tap, and a press, moves and release a swipe", () => {
		const s = fresh();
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
		const s = fresh();
		expect(iosInput(mouse("mousePressed", 1, 1, "right"), s)).toEqual({
			hid: [],
		});
		expect(s.touching).toBe(false);
	});

	it("turns the wheel into a drag of the same distance, the other way, that stops before it lifts", () => {
		const e: InputEvent = {
			kind: "wheel",
			x: 100,
			y: 400,
			deltaX: 0,
			deltaY: 30,
		};
		expect(iosInput(e, fresh())).toEqual({
			hid: [
				touch(100, 400, "DOWN"),
				touch(100, 390, "DOWN"),
				touch(100, 380, "DOWN"),
				touch(100, 370, "DOWN"),
			],
			thenLift: [touch(100, 370, "UP")],
		});
	});

	it("adds up small wheel steps, so a trackpad scrolls instead of tapping", () => {
		const s = fresh();
		const step = (deltaY: number): InputEvent => ({
			kind: "wheel",
			x: 100,
			y: 400,
			deltaX: 0,
			deltaY,
		});
		expect(iosInput(step(10), s)).toEqual({ hid: [] });
		expect(iosInput(step(10), s)).toEqual({ hid: [] });
		expect(iosInput(step(15), s)).toMatchObject({
			thenLift: [touch(100, 365, "UP")],
		});
		expect(iosInput(step(10), s)).toEqual({ hid: [] });
	});

	it("types the character a key gives, whatever the Mac's keyboard layout", () => {
		const s = fresh();
		const key_ = (
			type: "keyDown" | "keyUp",
			k: string,
			code: string,
			extra: { text?: string; modifiers?: number } = {},
		): InputEvent => ({
			kind: "key",
			type,
			key: k,
			code,
			modifiers: 0,
			...extra,
		});
		// A German keyboard's Z is where a US keyboard has Y.
		expect(iosInput(key_("keyDown", "z", "KeyY", { text: "z" }), s)).toEqual({
			hid: tap(29),
		});
		expect(iosInput(key_("keyUp", "z", "KeyY"), s)).toEqual({ hid: [] });
		expect(
			iosInput(key_("keyDown", "ü", "BracketLeft", { text: "ü" }), s),
		).toEqual({ paste: "ü" });
		// A shortcut has no text, and goes by the key's place.
		expect(iosInput(key_("keyDown", "c", "KeyC", { modifiers: 4 }), s)).toEqual(
			{ hid: [key(6, "DOWN")] },
		);
		expect(iosInput(key_("keyUp", "c", "KeyC", { modifiers: 4 }), s)).toEqual({
			hid: [key(6, "UP")],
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
		const s = fresh();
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
		expect(iosInput({ kind: "text", text: "aB 1!" }, fresh())).toEqual({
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
		expect(iosInput({ kind: "text", text: "é 한글" }, fresh())).toEqual({
			paste: "é 한글",
		});
	});

	it("leaves out composition, whose result comes as text", () => {
		expect(iosInput({ kind: "composition", text: "ㅎ" }, fresh())).toEqual({
			hid: [],
		});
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

describe("settled", () => {
	it("is quiet after three samples in a row under 20% of a core", () => {
		expect(settled([])).toBe(false);
		expect(settled([5, 5])).toBe(false);
		expect(settled([5, 5, 5])).toBe(true);
		expect(settled([300, 5, 19.9, 0])).toBe(true);
		expect(settled([5, 5, 25])).toBe(false);
		expect(settled([5, 25, 5, 5])).toBe(false);
	});
});
