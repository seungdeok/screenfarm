// A Slack bot that hands a ScreenFarm screen to people in a thread. One thread
// is one run. Mention the bot to start one, then in the thread:
//   link    your own control link, sent only to you
//   resume  the agent carries on after a person worked on the screen
//   free    frees the screen for another person's link
//   end     cancels the run
import { type Run, RunEndedError, type ScreenFarm } from "@screenfarm/sdk";
import type { App } from "@slack/bolt";
import { chromium } from "playwright-core";

const START_URL = "data:text/html,<label>One-time code <input id=otp></label>";

const ENDED: Record<string, string> = {
	completed: "The run is complete.",
	cancelled: "The run was cancelled.",
	ended_by_human: "A person ended the run from the screen.",
	failed: "The screen failed, so the run ended.",
};

type Say = (text: string) => Promise<unknown>;

export function registerBot(app: App, sf: ScreenFarm) {
	/** Runs by `channel/thread_ts`. In memory only: a restart forgets them. */
	const threads = new Map<string, Promise<Run>>();
	/** Event IDs already handled. Slack sends an event again when it misses the ack. */
	const seen = new Set<string>();

	app.event("app_mention", async ({ event, body, client }) => {
		// Bolt has acked by now. Everything below must be quick too: the run's
		// work goes on in the background, never in this handler.
		if (seen.has(body.event_id)) return;
		seen.add(body.event_id);
		// ponytail: the last 1000 events, plenty for Slack's few-minute retries.
		if (seen.size > 1000) seen.delete(seen.values().next().value as string);

		const { channel, user = "" } = event;
		const thread_ts = event.thread_ts ?? event.ts;
		const key = `${channel}/${thread_ts}`;
		const say: Say = (text) =>
			client.chat.postMessage({ channel, thread_ts, text });
		// Links go in last, after any formatting, so nothing rewrites them.
		const sendLink = async (run: Run) => {
			const info = await client.users.info({ user }).catch(() => undefined);
			const name =
				info?.user?.profile?.display_name || info?.user?.name || undefined;
			const url = await sf.createLink(run, {
				screenId: run.screens[0].id,
				name: name?.slice(0, 64),
			});
			await client.chat.postEphemeral({
				channel,
				thread_ts,
				user,
				text: `Your control link. It is yours only, don't share it: ${url}`,
			});
		};

		const command = event.text
			.replace(/<@[^>]+>/g, "")
			.trim()
			.toLowerCase();
		const pending = threads.get(key);
		try {
			if (!pending) {
				if (["link", "resume", "free", "end"].includes(command)) {
					await say("There is no run in this thread. Mention me to start one.");
					return;
				}
				const started = sf.createRun({
					targets: [{ driver: "web", startUrl: START_URL }],
				});
				// Set before any await, so a second mention can't start a second run.
				threads.set(key, started);
				started.catch(() => threads.delete(key));
				const run = await started;
				// The work runs on its own and ends the run, even if a post below fails.
				void work(sf, run, say).then((last) => {
					threads.delete(key);
					return say(last).catch(() => {});
				});
				await say(
					run.state === "queued"
						? `Started a run. It is queued at position ${run.queuePosition}. Mention me with \`link\` for your own control link.`
						: "Started a run. Mention me with `link` for your own control link.",
				);
				await sendLink(run);
				return;
			}
			const run = await pending;
			if (command === "link") {
				await sendLink(run);
			} else if (command === "resume") {
				await sf.resume(run);
				await say("The agent carries on.");
			} else if (command === "free") {
				await sf.releaseScreen(run, run.screens[0].id);
				await say("The screen is free. Anyone with a link can open it now.");
			} else if (command === "end") {
				// `complete` is refused while queued or booting; `cancel` works in any state.
				await sf.cancel(run);
			} else {
				await say(
					"This thread has a run. Mention me with `link`, `resume`, `free` or `end`.",
				);
			}
		} catch (err) {
			await say(`That didn't work: ${(err as Error).message}`).catch(() => {});
		}
	});
}

/**
 * The agent: a placeholder step that needs a person for a one-time code.
 * Ends the run, whatever happens, and returns what to tell the thread.
 */
async function work(sf: ScreenFarm, run: Run, say: Say): Promise<string> {
	try {
		await sf.waitUntilRunning(run);
		// connectUrl is full control of the browser: it never goes to Slack.
		const browser = await chromium.connectOverCDP(run.connectUrl);
		try {
			const page = browser.contexts()[0].pages()[0];
			await page.focus("#otp");
			await say(
				"A person is needed: type the one-time code on the screen, then mention me with `resume`.",
			);
			await sf.needsHuman(run, { reason: "enter the one-time code" });
			const code = await page.inputValue("#otp");
			await say(`The code field has ${code.length} characters.`);
		} finally {
			await browser.close();
		}
		await sf.complete(run);
		return ENDED.completed;
	} catch (err) {
		// Ended meanwhile (`end`, or a person on the screen): a step may fail
		// with some other error first.
		const now =
			err instanceof RunEndedError
				? err.run
				: await sf.getRun(run).catch(() => undefined);
		if (now && now.state in ENDED) return ENDED[now.state];
		await sf.cancel(run).catch(() => {});
		return `Something went wrong, so I cancelled the run: ${err}`;
	}
}
