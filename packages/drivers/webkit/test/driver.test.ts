import type { InputEvent, Screen } from "@screenfarm/core";
import type { Browser } from "playwright-core";
import { webkit } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebKitDriver } from "../src/index.js";

const never = () => new Promise<never>(() => {});
const noop = async () => {};

/** A browser whose page is `page`, or whose newPage never settles without one. */
function fakeBrowser(page?: object) {
	const browser = {
		on: () => browser,
		newContext: async () => ({
			newPage: page ? async () => page : never,
			on: () => {},
			pages: () => [],
		}),
		bind: async () => ({ endpoint: "/tmp/fake.sock" }),
		isConnected: () => true,
		close: vi.fn(noop),
	};
	vi.spyOn(webkit, "launch").mockResolvedValue(browser as unknown as Browser);
	return browser;
}

const screen = { id: "s1" } as Screen;
const text = (t: string): InputEvent => ({ kind: "text", text: t });

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("WebKitDriver time limits", () => {
	it("fails a start that hangs and closes what it made", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const browser = fakeBrowser();
		const started = new WebKitDriver().start(screen, () => {});
		const failed = expect(started).rejects.toThrow(/did not start in time/);
		await vi.advanceTimersByTimeAsync(15_000);
		await failed;
		expect(browser.close).toHaveBeenCalled();
	});

	it("still fails a hung start when the browser won't close either", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const browser = fakeBrowser();
		browser.close.mockImplementation(never);
		const started = new WebKitDriver().start(screen, () => {});
		const failed = expect(started).rejects.toThrow(/did not start in time/);
		await vi.advanceTimersByTimeAsync(15_000 + 5_000);
		await failed;
	});

	it("gives up on an input that hangs, so the next one still runs", async () => {
		const typed: string[] = [];
		const page = {
			keyboard: {
				up: noop,
				insertText: (t: string) => {
					if (t === "stuck") return never();
					typed.push(t);
					return Promise.resolve();
				},
			},
		};
		fakeBrowser(page);
		const driver = new WebKitDriver();
		await driver.start(screen, () => {});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const stuck = driver.input(screen.id, text("stuck"));
		const gaveUp = expect(stuck).rejects.toThrow(
			/input did not finish in time/,
		);
		const next = driver.input(screen.id, text("next"));
		await vi.advanceTimersByTimeAsync(10_000);
		await gaveUp;
		await next;
		expect(typed).toEqual(["next"]);
	});

	it("releases the modifier keys of an input that hangs before the next one", async () => {
		const calls: string[] = [];
		const rec =
			(name: string) =>
			async (...args: unknown[]) => {
				calls.push([name, ...args].join(" "));
			};
		const page = {
			mouse: { move: rec("move"), down: never, up: rec("mouseUp") },
			keyboard: {
				down: rec("down"),
				up: rec("up"),
				insertText: rec("insertText"),
			},
		};
		fakeBrowser(page);
		const driver = new WebKitDriver();
		await driver.start(screen, () => {});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const shiftClick: InputEvent = {
			kind: "mouse",
			type: "mousePressed",
			x: 1,
			y: 2,
			button: "left",
			clickCount: 1,
			modifiers: 8,
		};
		const stuck = driver.input(screen.id, shiftClick);
		const gaveUp = expect(stuck).rejects.toThrow(/did not finish in time/);
		const next = driver.input(screen.id, text("a"));
		await vi.advanceTimersByTimeAsync(10_000);
		await gaveUp;
		await next;
		expect(calls).toEqual([
			"down Shift",
			"move 1 2",
			"up Alt",
			"up Control",
			"up Meta",
			"up Shift",
			"insertText a",
		]);
	});
});
