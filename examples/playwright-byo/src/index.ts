// A Playwright script that drives a ScreenFarm screen, gets stuck on a code
// only a person has, asks for a human, and carries on once they are done.
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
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

		// The person types on the control page, then tells the agent to carry
		// on: here with Enter, in a chat bot with a new instruction. Telling it
		// is resume, which gives the screen back. SF_AUTO_HUMAN=1 plays the
		// person, so this runs unattended (CI).
		const human =
			process.env.SF_AUTO_HUMAN === "1"
				? playHuman(run.controlUrl, "123456")
				: askToCarryOn();
		await Promise.all([
			sf.needsHuman(run, { reason: "enter the one-time code" }),
			human.then(() => sf.resume(run)),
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

/** Waits for Enter, the way a chat bot would wait for a new instruction. */
async function askToCarryOn() {
	const rl = createInterface({ input: stdin, output: stdout });
	await rl.question(
		"Type the code on the control page, then press Enter here.\n",
	);
	rl.close();
}
