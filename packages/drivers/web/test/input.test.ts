import type { Device, InputEvent } from "@screenfarm/core";
import { describe, expect, it } from "vitest";
import { emulation, inputCall } from "../src/index.js";

const pixel7: Device = {
	viewport: { width: 412, height: 839 },
	screen: { width: 412, height: 915 },
	deviceScaleFactor: 2.625,
	userAgent: "Pixel 7 UA",
	isMobile: true,
	hasTouch: true,
};

const mouse = (
	type: "mousePressed" | "mouseReleased" | "mouseMoved",
	button = "left",
): InputEvent => ({
	kind: "mouse",
	type,
	x: 10,
	y: 20,
	button,
	clickCount: 1,
	modifiers: 0,
});

describe("emulation", () => {
	it("sets the page's size, scale, user agent and touch", () => {
		expect(emulation(pixel7)).toEqual([
			[
				"Emulation.setDeviceMetricsOverride",
				{
					width: 412,
					height: 839,
					deviceScaleFactor: 2.625,
					mobile: true,
					screenWidth: 412,
					screenHeight: 915,
				},
			],
			["Emulation.setUserAgentOverride", { userAgent: "Pixel 7 UA" }],
			[
				"Emulation.setTouchEmulationEnabled",
				{ enabled: true, maxTouchPoints: 5 },
			],
		]);
	});

	it("uses the viewport as the screen when the device has none, and leaves touch off without it", () => {
		const calls = emulation({
			...pixel7,
			screen: undefined,
			hasTouch: false,
		});
		expect(calls[0][1]).toMatchObject({ screenWidth: 412, screenHeight: 839 });
		expect(calls.map(([m]) => m)).not.toContain(
			"Emulation.setTouchEmulationEnabled",
		);
	});
});

const desktop = () => ({ touch: false, scale: 1, touching: false });
const phone = (scale = 1) => ({ touch: true, scale, touching: false });

describe("inputCall", () => {
	it("passes the mouse, wheel and keys as they are on a desktop", () => {
		expect(inputCall(mouse("mousePressed"), desktop())).toEqual([
			"Input.dispatchMouseEvent",
			{
				type: "mousePressed",
				x: 10,
				y: 20,
				button: "left",
				clickCount: 1,
				modifiers: 0,
			},
		]);
		expect(
			inputCall({ kind: "wheel", x: 1, y: 2, deltaX: 0, deltaY: 5 }, desktop()),
		).toEqual([
			"Input.dispatchMouseEvent",
			{ type: "mouseWheel", x: 1, y: 2, deltaX: 0, deltaY: 5 },
		]);
		expect(
			inputCall(
				{ kind: "key", type: "keyDown", key: "a", code: "KeyA", modifiers: 0 },
				desktop(),
			),
		).toEqual([
			"Input.dispatchKeyEvent",
			{
				type: "keyDown",
				key: "a",
				code: "KeyA",
				modifiers: 0,
				windowsVirtualKeyCode: 65,
			},
		]);
	});

	it("turns a left press and release into a touch on a touch screen", () => {
		const screen = phone();
		expect(inputCall(mouse("mousePressed"), screen)).toEqual([
			"Input.dispatchTouchEvent",
			{ type: "touchStart", touchPoints: [{ x: 10, y: 20 }] },
		]);
		expect(inputCall(mouse("mouseReleased"), screen)).toEqual([
			"Input.dispatchTouchEvent",
			{ type: "touchEnd", touchPoints: [] },
		]);
		expect(inputCall(mouse("mouseMoved", "none"), screen)).toBeUndefined();
		expect(inputCall(mouse("mousePressed", "right"), screen)).toBeUndefined();
		// The wheel still scrolls.
		expect(
			inputCall(
				{ kind: "wheel", x: 1, y: 2, deltaX: 0, deltaY: 5 },
				screen,
			)?.[0],
		).toBe("Input.dispatchMouseEvent");
	});

	it("ends a touch only after it started one", () => {
		const screen = phone();
		expect(inputCall(mouse("mouseReleased"), screen)).toBeUndefined();
		inputCall(mouse("mousePressed"), screen);
		expect(inputCall(mouse("mouseReleased"), screen)?.[1]).toMatchObject({
			type: "touchEnd",
		});
		expect(inputCall(mouse("mouseReleased"), screen)).toBeUndefined();
	});

	it("maps the viewer's points onto a zoomed-out page's CSS pixels", () => {
		// A page without a viewport tag lays out at 980px and shows at 0.4.
		expect(inputCall(mouse("mousePressed"), phone(0.4))?.[1]).toEqual({
			type: "touchStart",
			touchPoints: [{ x: 25, y: 50 }],
		});
		expect(
			inputCall(
				{ kind: "wheel", x: 10, y: 20, deltaX: 0, deltaY: 5 },
				phone(0.4),
			)?.[1],
		).toMatchObject({ x: 25, y: 50, deltaY: 5 });
		expect(
			inputCall(mouse("mousePressed"), { ...desktop(), scale: 0.5 })?.[1],
		).toMatchObject({ x: 20, y: 40 });
	});
});
