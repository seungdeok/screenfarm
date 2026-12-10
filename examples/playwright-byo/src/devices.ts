// One run with four screens: Chromium and WebKit, each as a desktop and as a
// phone. It prints each screen's control link, checks each page's width, and
// ends the run.
import { ScreenFarm, type Target } from "@screenfarm/sdk";
import { chromium, webkit } from "playwright-core";

const sf = new ScreenFarm({
	baseUrl: process.env.SCREENFARM_URL ?? "http://localhost:8080",
	apiKey: process.env.SCREENFARM_API_KEY,
});

const startUrl =
	"data:text/html,<meta name=viewport content='width=device-width'><h1>Hello</h1>";
const targets: Target[] = [
	{ driver: "web", startUrl },
	{ driver: "web", startUrl, device: "Pixel 7" },
	{ driver: "webkit", startUrl },
	{ driver: "webkit", startUrl, device: "iPhone 15" },
];
// The page width each screen should have, in CSS pixels.
const widths = [1280, 412, 1280, 393];

const run = await sf.createRun({ targets });
for (const [i, screen] of run.screens.entries()) {
	console.log(
		`control (${targets[i].driver} ${targets[i].device ?? "desktop"}): ${screen.controlUrl}`,
	);
}

try {
	await sf.waitUntilRunning(run);
	for (const [i, screen] of run.screens.entries()) {
		const { driver, device = "desktop" } = targets[i];
		const browser =
			driver === "webkit"
				? await webkit.connect(screen.connectUrl)
				: await chromium.connectOverCDP(screen.connectUrl);
		try {
			const page = browser.contexts()[0].pages()[0];
			const width = await page.evaluate("innerWidth");
			console.log(`${driver} ${device}: ${width} px wide`);
			if (width !== widths[i]) throw new Error(`expected ${widths[i]} px`);
		} finally {
			await browser.close();
		}
	}
	// Leave the screens up to look at, when someone is there to press Enter.
	if (process.stdin.isTTY) {
		console.log("Open the control links, then press Enter to end the run.");
		await new Promise((r) => process.stdin.once("data", r));
		process.stdin.pause();
	}
	await sf.complete(run);
	console.log("completed");
} catch (err) {
	await sf.cancel(run).catch(() => {});
	throw err;
}
