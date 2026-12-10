// Starts the Slack bot in Socket Mode: it connects out to Slack, so it needs
// no public URL.
import { ScreenFarm } from "@screenfarm/sdk";
import { App } from "@slack/bolt";
import { registerBot } from "./bot.js";

const app = new App({
	token: process.env.SLACK_BOT_TOKEN,
	appToken: process.env.SLACK_APP_TOKEN,
	socketMode: true,
});
registerBot(
	app,
	new ScreenFarm({
		baseUrl: process.env.SCREENFARM_URL ?? "http://localhost:8080",
		apiKey: process.env.SCREENFARM_API_KEY,
	}),
);
await app.start();
console.log("the bot is connected to Slack");
