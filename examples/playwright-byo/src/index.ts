// A Playwright script that drives a ScreenFarm screen, gets stuck on a code
// only a person has, asks for a human, and carries on once they are done.
import { ScreenFarm } from "@screenfarm/sdk";
import { chromium, webkit } from "playwright-core";
import { playHuman } from "./human.js";

const START_URL = "data:text/html,<label>One-time code <input id=otp></label>";

const sf = new ScreenFarm({
	baseUrl: process.env.SCREENFARM_URL ?? "http://localhost:8080",
	apiKey: process.env.SCREENFARM_API_KEY,
});

// SF_DRIVER=webkit runs it on a WebKit screen instead of Chromium.
const driver = process.env.SF_DRIVER === "webkit" ? "webkit" : "web";
const run = await sf.createRun({
	targets: [{ driver, startUrl: START_URL }],
});
console.log(`run ${run.id}, screen ${run.screens[0].id}`);
console.log(`control: ${run.controlUrl}`);

try {
	await sf.waitUntilRunning(run);
	const browser =
		driver === "webkit"
			? await webkit.connect(run.connectUrl)
			: await chromium.connectOverCDP(run.connectUrl);
	try {
		const page = browser.contexts()[0].pages()[0];
		await page.focus("#otp");

		// SF_AUTO_HUMAN=1 plays the human, so this runs unattended (CI).
		const human =
			process.env.SF_AUTO_HUMAN === "1"
				? playHuman(run.controlUrl, "123456")
				: undefined;
		// A human has control for at most 10 minutes. If they run out of time,
		// this resolves anyway; check the page and call needsHuman again.
		await Promise.all([
			sf.needsHuman(run, { reason: "enter the one-time code" }),
			human,
		]);
		console.log(`the human typed: ${await page.inputValue("#otp")}`);
	} finally {
		// Disconnects; the screen's browser stops when the run ends.
		await browser.close();
	}
	await sf.complete(run);
	console.log("completed");
} catch (err) {
	await sf.cancel(run).catch(() => {});
	throw err;
}
