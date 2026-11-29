import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { waitForDevToolsUrl } from "../src/chromium.js";

const URL = "ws://127.0.0.1:41234/devtools/browser/0f3e-aa";

describe("waitForDevToolsUrl", () => {
	it("finds the URL among other stderr lines, even split across chunks", async () => {
		const stderr = new PassThrough();
		const url = waitForDevToolsUrl(stderr, 15_000);
		stderr.write("[1129/183000.1:WARNING] something noisy\nDevTools liste");
		stderr.write(`ning on ${URL}\nmore\n`);
		await expect(url).resolves.toBe(URL);
	});

	it("rejects after the timeout when the line never comes", async () => {
		vi.useFakeTimers();
		try {
			const stderr = new PassThrough();
			const url = waitForDevToolsUrl(stderr, 15_000);
			stderr.write("still starting\n");
			vi.advanceTimersByTime(15_000);
			await expect(url).rejects.toThrow(/15000ms/);
		} finally {
			vi.useRealTimers();
		}
	});

	it("rejects when stderr ends first, with what Chromium printed", async () => {
		const stderr = new PassThrough();
		const url = waitForDevToolsUrl(stderr, 15_000);
		stderr.end("cannot open display\n");
		await expect(url).rejects.toThrow(/cannot open display/);
	});
});
