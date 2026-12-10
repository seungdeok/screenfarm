import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Frame, Screen } from "@screenfarm/core";
import { afterAll, describe, expect, it } from "vitest";
import { Cdp } from "../src/cdp.js";
import { WebDriver } from "../src/index.js";

// Runs a real Chromium. verify.sh finds one; elsewhere set CHROMIUM_PATH.
const chromiumPath = process.env.CHROMIUM_PATH ?? "";
const dataDir = mkdtempSync(join(tmpdir(), "sf-driver-"));
const driver = new WebDriver({ chromiumPath, dataDir });
afterAll(async () => {
	// Also covers tests that failed before their own stop().
	await Promise.all(
		["a", "k", "t", "c", "p", "r", "s", "m"].map((id) => driver.stop(id)),
	);
	rmSync(dataDir, { recursive: true, force: true });
});

const PAGE = "data:text/html,<input id=i autofocus>";
const screen = (id: string, startUrl = PAGE) => ({ id, startUrl }) as Screen;
const profile = (id: string) => join(dataDir, id);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, ms = 5000) => {
	for (const end = Date.now() + ms; !ok(); await sleep(50)) {
		if (Date.now() > end) throw new Error("timed out");
	}
};
const pids = (id: string) => {
	try {
		return execFileSync("pgrep", ["-f", `user-data-dir=${profile(id)}`])
			.toString()
			.trim();
	} catch {
		return "";
	}
};
const evaluate = async (id: string, expression: string) => {
	const cdp = await Cdp.connect(driver.connectUrl(id));
	try {
		const { targetInfos } = await cdp.send<{
			targetInfos: { targetId: string; type: string }[];
		}>("Target.getTargets");
		const page = targetInfos.find((t) => t.type === "page");
		const { sessionId } = await cdp.send<{ sessionId: string }>(
			"Target.attachToTarget",
			{ targetId: page?.targetId, flatten: true },
		);
		const { result } = await cdp.send<{ result: { value: unknown } }>(
			"Runtime.evaluate",
			{ expression, returnByValue: true },
			sessionId,
		);
		return result.value;
	} finally {
		cdp.close();
	}
};

describe("web driver against a real Chromium", () => {
	it("needs CHROMIUM_PATH", () => {
		expect(existsSync(chromiumPath), `CHROMIUM_PATH=${chromiumPath}`).toBe(
			true,
		);
	});

	it("starts with a private profile, streams frames on demand, and stops cleanly", async () => {
		const exits: unknown[] = [];
		await driver.start(screen("a"), (c) => exits.push(c));
		expect(statSync(profile("a")).mode & 0o777).toBe(0o700);
		expect(driver.connectUrl("a")).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\//);

		const frames: Frame[] = [];
		const unsubscribe = driver.stream("a", (f) => frames.push(f));
		await until(() => frames.length > 0);
		expect(frames[0].metadata.deviceWidth).toBe(1280);
		unsubscribe();

		await driver.stop("a");
		expect(existsSync(profile("a"))).toBe(false);
		expect(pids("a")).toBe("");
		expect(exits).toEqual([]);
		// The unsubscribe of a stopped screen is harmless.
		unsubscribe();
	});

	it("leaves nothing in the temp folder after a screen ends", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "sf-tmp-"));
		const saved = process.env.TMPDIR;
		process.env.TMPDIR = tmp;
		try {
			await driver.start(screen("m"), () => {});
			// Some of the folders show up a little after startup.
			await sleep(1500);
			await driver.stop("m");
			expect(readdirSync(tmp)).toEqual([]);
		} finally {
			if (saved === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = saved;
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("types text and edits it with Backspace and arrow keys", async () => {
		await driver.start(screen("k"), () => {});
		for (const end = Date.now() + 5000; Date.now() < end; await sleep(50)) {
			if ((await evaluate("k", "document.activeElement?.id")) === "i") break;
		}
		await driver.input("k", { kind: "text", text: "abc" });
		for (const [key, code] of [
			["ArrowLeft", "ArrowLeft"],
			["Backspace", "Backspace"],
		]) {
			for (const type of ["keyDown", "keyUp"] as const) {
				await driver.input("k", { kind: "key", type, key, code, modifiers: 0 });
			}
		}
		expect(await evaluate("k", "document.getElementById('i').value")).toBe(
			"ac",
		);
		await driver.stop("k");
	});

	it("a subscriber that throws doesn't stop the others", async () => {
		await driver.start(screen("t"), () => {});
		let good = 0;
		const off1 = driver.stream("t", () => {
			throw new Error("bad subscriber");
		});
		const off2 = driver.stream("t", () => good++);
		await until(() => good > 1);
		off1();
		off2();
		await driver.stop("t");
	});

	it("a crash reports the exit and removes the profile", async () => {
		const exits: unknown[] = [];
		await driver.start(screen("c"), (c) => exits.push(c));
		process.kill(Number(pids("c").split("\n")[0]), "SIGKILL");
		await until(() => exits.length === 1);
		await until(() => !existsSync(profile("c")));
	});

	it("closing the screen's page reports an exit and stops Chromium", async () => {
		const exits: unknown[] = [];
		await driver.start(screen("p"), (c) => exits.push(c));
		const cdp = await Cdp.connect(driver.connectUrl("p"));
		const { targetInfos } = await cdp.send<{
			targetInfos: { targetId: string; type: string }[];
		}>("Target.getTargets");
		const page = targetInfos.find((t) => t.type === "page");
		await cdp.send("Target.closeTarget", { targetId: page?.targetId });
		cdp.close();
		await until(() => exits.length === 1);
		await until(() => pids("p") === "" && !existsSync(profile("p")));
		expect(() => driver.connectUrl("p")).toThrow(/not running/);
	});

	it("a crash of only the screen's page reports an exit", async () => {
		const exits: unknown[] = [];
		await driver.start(screen("r"), (c) => exits.push(c));
		const cdp = await Cdp.connect(driver.connectUrl("r"));
		const { targetInfos } = await cdp.send<{
			targetInfos: { targetId: string; type: string }[];
		}>("Target.getTargets");
		const page = targetInfos.find((t) => t.type === "page");
		const { sessionId } = await cdp.send<{ sessionId: string }>(
			"Target.attachToTarget",
			{ targetId: page?.targetId, flatten: true },
		);
		cdp.send("Page.crash", {}, sessionId).catch(() => {});
		await until(() => exits.length === 1);
		cdp.close();
		await until(() => pids("r") === "" && !existsSync(profile("r")));
	});

	it("stop during start leaves no Chromium and no profile behind", async () => {
		const exits: unknown[] = [];
		const started = driver.start(screen("s"), (c) => exits.push(c));
		await sleep(10);
		await driver.stop("s");
		await started.catch(() => {});
		await sleep(300);
		expect(pids("s")).toBe("");
		expect(existsSync(profile("s"))).toBe(false);
		expect(exits).toEqual([]);
	});
});
