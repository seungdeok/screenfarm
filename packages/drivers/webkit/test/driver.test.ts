import type { InputEvent, Screen } from "@screenfarm/core";
import type { Browser } from "playwright-core";
import { webkit } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebKitDriver } from "../src/index.js";

const never = () => new Promise<never>(() => {});
const noop = async () => {};

/** A browser whose page is `page`, or whose newPage waits until it closes. */
function fakeBrowser(page?: object) {
	let close = () => {};
	const closed = new Promise<never>((_, reject) => {
		close = () => reject(new Error("browser closed"));
	});
	closed.catch(() => {});
	const browser = {
		on: () => browser,
		newContext: async () => ({
			newPage: page ? async () => page : () => closed,
			on: () => {},
			pages: () => [],
		}),
		bind: async () => ({ endpoint: "/tmp/fake.sock" }),
		isConnected: () => true,
		close: vi.fn(async () => close()),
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

describe("WebKitDriver stop during start", () => {
	const tick = () => new Promise((r) => setImmediate(r));

	it("returns once a browser still launching has launched and closed", async () => {
		const browser = fakeBrowser();
		let launch = (_: Browser) => {};
		vi.mocked(webkit.launch).mockReturnValue(
			new Promise((r) => {
				launch = r;
			}),
		);
		const driver = new WebKitDriver();
		const failed = expect(driver.start(screen, () => {})).rejects.toThrow(
			/stopped while starting/,
		);
		let returned = false;
		const stopped = driver.stop(screen.id).then(() => {
			returned = true;
		});
		await tick();
		expect(returned).toBe(false);
		launch(browser as unknown as Browser);
		await stopped;
		expect(browser.close).toHaveBeenCalled();
		await failed;
	});

	it("closes a launched browser at once, which ends its start", async () => {
		const browser = fakeBrowser();
		const driver = new WebKitDriver();
		const failed = expect(driver.start(screen, () => {})).rejects.toThrow(
			/browser closed/,
		);
		await tick();
		await driver.stop(screen.id);
		expect(browser.close).toHaveBeenCalled();
		await failed;
	});
});
