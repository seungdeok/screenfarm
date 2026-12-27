# Slack bot example: hand a screen to people in a thread

A Slack bot starts a ScreenFarm run when someone mentions it, gives each person in the thread their own control link, and lets an agent ask them for help. One thread is one run. It uses [`@slack/bolt`](https://docs.slack.dev/tools/bolt-js/) in Socket Mode, so it needs no public URL.

The agent is a placeholder: it opens a page with a one-time code field, asks a person to type the code, and reports how many characters it got. Put your own steps in `work()` in [`src/bot.ts`](src/bot.ts).

## Set up the Slack app

1. Create an app at <https://api.slack.com/apps>.
2. **Socket Mode**: turn it on. Create an app-level token with the `connections:write` scope. That is `SLACK_APP_TOKEN` (`xapp-...`).
3. **OAuth & Permissions**: add the bot scopes `app_mentions:read`, `chat:write`, `files:write` and `users:read`. Install the app to your workspace. The bot token is `SLACK_BOT_TOKEN` (`xoxb-...`).
4. **Event Subscriptions**: turn them on and subscribe to the bot event `app_mention`.
5. Invite the bot to a channel: `/invite @your-bot`.

## Run it

Start a ScreenFarm server, then, from the repo root:

```sh
npm run build
SLACK_BOT_TOKEN=xoxb-... SLACK_APP_TOKEN=xapp-... \
SCREENFARM_URL=http://localhost:8080 SCREENFARM_API_KEY=<your key> \
  npm start -w @screenfarm/example-slack-bot
```

`SCREENFARM_URL` must be an address the people in the channel can open too: the links are built on it when the server has no `PUBLIC_URL` ([ADR 0026](../../docs/adr/0026-links-follow-the-request-host-when-public-url-is-unset.md)).

## Use it

- `@bot log in to the example site` starts a run in a new thread. The bot answers in the thread and sends you a control link that only you can see.
- `@bot link` in the thread sends you your own control link.
- When the agent needs a person, the bot says so in the thread. Open your link and type on the screen: your first click or key makes the screen yours, and the agent waits.
- `@bot resume` gives the screen back to the agent.
- `@bot free` frees the screen when someone left their page open, so another person's link can open it.
- `@bot end` cancels the run. A person can also end it from the control page, while they have the screen open ([ADR 0027](../../docs/adr/0027-a-person-with-the-control-link-can-end-the-run.md)).
- `@bot screenshot`, `@bot video` and `@bot log` post the screen's newest frame, its recording or the run's log to the thread as a file. They also work after the run ended, until the server removes it, an hour later by default (`RUN_RETENTION_MINUTES`, [ADR 0040](../../docs/adr/0040-the-server-keeps-each-run-s-recording-and-log-in-memory-until-the-run-is-removed.md)).

## What a bot like this has to get right

1. **Never post `connect_url` to Slack.** It is full control of the screen's browser. Only the bot's own Playwright uses it.
2. **Answer Slack fast and don't hold the handler for the whole run.** Slack sends an event again when it doesn't get the ack in time. Bolt acks `app_mention` before your handler runs, but a slash command or a button is acked by your code. Start the run's work in the background, and handle each event ID once: a redelivered event must not start a second run.
3. **Give each person their own control link, in a message only they see** (`chat.postEphemeral`). One person at a time has a screen open; a second person who opens a link is told who has it and sees nothing of the screen ([ADR 0029](../../docs/adr/0029-one-person-per-screen-and-the-screen-switches-between-agent-and-person-by-itself.md)). Name the link after the person, so the others know who to ask. A link keeps its screen while its page is open; `releaseScreen` frees it.
4. **The screen switches by itself.** A person's first input makes it theirs and pauses the run. `resume`, when someone tells the agent to carry on, gives it back. There is no time limit on the person. Call `waitUntilRunning` before each step of the agent.
5. **`complete` is refused while the run is queued or booting.** To close a run in any state, use `cancel`.
6. **A run with no activity is cancelled.** Activity is an API call with the run's admin token, an open `/cdp` or `/pw` connection, or a control page that has a screen open, for a while after the person's last input ([ADR 0030](../../docs/adr/0030-an-open-control-page-counts-as-activity-for-up-to-30-minutes-after-its-last-input.md)). The SDK long-polls while it waits ([SPEC](../../docs/spec/SPEC.md#run-states)).
7. **Restarting ScreenFarm ends every run and link.** This bot keeps its threads in memory, so restarting the bot forgets them too.
8. **If the bot runs messages through formatting or secret masking, add the links after it.** Tokens in links can look like secrets and get masked or broken.

The live view follows the newest open page, so the agent can open popups and new tabs ([ADR 0028](../../docs/adr/0028-the-live-view-follows-the-newest-page.md)).

## How it is tested

[`test/bot.e2e.test.ts`](test/bot.e2e.test.ts) runs the bot through Bolt against a real server, with a fake Slack: a fake Socket Mode connection that delivers events, waits 3 s for the ack and delivers them again like Slack does, and a fake Web API that records every post. It plays the human the way the [Playwright example](../playwright-byo/README.md) does. CI runs it in `scripts/smoke.sh`; locally:

```sh
SCREENFARM_URL=http://localhost:8080 SCREENFARM_API_KEY=<your key> \
  npx vitest run --config vitest.e2e.config.ts examples/slack-bot
```
