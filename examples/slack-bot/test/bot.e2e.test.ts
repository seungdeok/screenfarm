import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { ScreenFarm } from "@screenfarm/sdk";
import { App, LogLevel, type Receiver } from "@slack/bolt";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { playHuman } from "../../playwright-byo/src/human.js";
import { registerBot } from "../src/bot.js";

// The bot against a real server and a fake Slack. smoke.sh points
// SCREENFARM_URL and SCREENFARM_API_KEY at the image. Without SCREENFARM_URL,
// vitest.e2e.config.ts leaves this test out.
const baseUrl = process.env.SCREENFARM_URL ?? "";
const apiKey = process.env.SCREENFARM_API_KEY ?? "";

/** Slack's Web API: answers every method with `ok` and records the call. */
async function fakeWebApi() {
	const calls: { method: string; args: Record<string, string> }[] = [];
	/** The bytes of each uploaded file, by file ID. */
	const uploads = new Map<string, Buffer>();
	let ts = 0;
	let files = 0;
	const names: Record<string, string> = { UALICE: "alice", UBOB: "bob" };
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk);
		const raw = Buffer.concat(chunks);
		const upload = /^\/upload\/(\w+)$/.exec(req.url ?? "");
		if (upload) {
			uploads.set(upload[1], raw);
			res.end("OK");
			return;
		}
		const method = (req.url ?? "").replace(/^\/api\//, "");
		const args = Object.fromEntries(new URLSearchParams(raw.toString()));
		calls.push({ method, args });
		const { port } = server.address() as AddressInfo;
		const file = `F${++files}`;
		const reply =
			method === "files.getUploadURLExternal"
				? {
						file_id: file,
						upload_url: `http://127.0.0.1:${port}/upload/${file}`,
					}
				: method === "auth.test"
					? { user_id: "UBOT", bot_id: "BBOT", team_id: "T1" }
					: method === "users.info"
						? { user: { name: names[args.user] } }
						: { ts: `2000000000.${String(++ts).padStart(6, "0")}` };
		res.setHeader("content-type", "application/json");
		res.end(JSON.stringify({ ok: true, ...reply }));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	return { calls, uploads, url: `http://127.0.0.1:${port}/api/`, server };
}

/**
 * Socket Mode's side of Slack: delivers events to Bolt, and delivers an
 * event again, with a retry number, if it isn't acked within 3 s, up to 3
 * times, like Slack does.
 */
class FakeSocketMode implements Receiver {
	private app?: App;
	/** Deliveries that weren't acked in time. */
	timeouts = 0;
	init(app: App) {
		this.app = app;
	}
	async start() {}
	async stop() {}
	/** Resolves when Bolt's handlers have returned. */
	deliver(body: Record<string, unknown>, retryNum = 0): Promise<void> {
		let acked = false;
		const timer = setTimeout(() => {
			if (acked) return;
			this.timeouts++;
			if (retryNum < 3) void this.deliver(body, retryNum + 1);
		}, 3_000);
		timer.unref();
		return (this.app as App).processEvent({
			body,
			retryNum,
			retryReason: retryNum ? "timeout" : undefined,
			ack: async () => {
				acked = true;
			},
		});
	}
}

let events = 0;
let messages = 0;
/** An `app_mention` event, as Slack sends it. */
function mention(user: string, text: string, thread_ts?: string) {
	const ts = `1700000000.${String(++messages).padStart(6, "0")}`;
	return {
		type: "event_callback",
		team_id: "T1",
		api_app_id: "A1",
		event_id: `Ev${++events}`,
		event_time: 1700000000,
		authorizations: [{ team_id: "T1", user_id: "UBOT", is_bot: true }],
		event: {
			type: "app_mention",
			user,
			text: `<@UBOT> ${text}`,
			ts,
			event_ts: ts,
			channel: "C1",
			...(thread_ts && { thread_ts }),
		},
	};
}

let slack: Awaited<ReturnType<typeof fakeWebApi>>;
let socket: FakeSocketMode;

beforeAll(async () => {
	slack = await fakeWebApi();
	socket = new FakeSocketMode();
	const app = new App({
		token: "xoxb-test",
		receiver: socket,
		clientOptions: { slackApiUrl: slack.url },
		logLevel: LogLevel.ERROR,
	});
	registerBot(app, new ScreenFarm({ baseUrl, apiKey }));
	await app.start();
});

afterAll(() => {
	slack?.server.close();
});

/** What the bot posted in a thread, in order. */
const thread = (ts: string) =>
	slack.calls
		.filter((c) => c.method === "chat.postMessage" && c.args.thread_ts === ts)
		.map((c) => c.args.text);
/** The control link the bot sent to `user` alone, once it has. */
const linkFor = (user: string, ts: string) =>
	vi.waitFor(
		() => {
			const call = slack.calls.find(
				(c) =>
					c.method === "chat.postEphemeral" &&
					c.args.user === user &&
					c.args.thread_ts === ts,
			);
			const url = /http\S+#token=\S+/.exec(call?.args.text ?? "")?.[0];
			expect(url).toBeDefined();
			return url as string;
		},
		{ timeout: 10_000 },
	);
const posts = (ts: string, text: RegExp) =>
	vi.waitFor(() => expect(thread(ts).join("\n")).toMatch(text), {
		timeout: 30_000,
	});

describe("the Slack bot against a real server", { timeout: 60_000 }, () => {
	it("runs a thread: one run, a link per person, a human, resume, complete", async () => {
		const start = mention("UALICE", "log in to the example site");
		const ts = start.event.ts;
		// The handler returns before the run is done: nobody has typed the code yet.
		await socket.deliver(start);
		// An ack lost on the way: Slack sends the same event again.
		await socket.deliver(start, 1);

		const alice = await linkFor("UALICE", ts);
		await socket.deliver(mention("UBOB", "link", ts));
		const bob = await linkFor("UBOB", ts);
		expect(bob).not.toBe(alice);

		await posts(ts, /A person is needed/);
		await playHuman(alice, "123456");
		await socket.deliver(mention("UALICE", "resume", ts));
		await posts(ts, /The run is complete\./);

		// Each message once, though Slack sent the first event twice. The agent's
		// reply and the bot's answer to `resume` may come in either order.
		const said = thread(ts);
		expect(said.toSorted()).toEqual([
			expect.stringMatching(/^A person is needed/),
			expect.stringMatching(/^Started a run\./),
			"The agent carries on.",
			"The code field has 6 characters.",
			"The run is complete.",
		]);
		// Every link was sent to one person, never posted to the thread.
		expect(said.join("\n")).not.toMatch(/#token=/);
		// connect_url never reaches Slack.
		expect(JSON.stringify(slack.calls)).not.toMatch(/\/cdp\/|\/pw\//);
		expect(socket.timeouts).toBe(0);

		// After the run, the thread can still see what happened on the screen.
		for (const command of ["screenshot", "video", "log"]) {
			await socket.deliver(mention("UBOB", command, ts));
		}
		const posted = await vi.waitFor(
			() => {
				const done = slack.calls.filter(
					(c) =>
						c.method === "files.completeUploadExternal" &&
						c.args.thread_ts === ts,
				);
				expect(done).toHaveLength(3);
				return done.flatMap(
					(c) => JSON.parse(c.args.files) as { id: string; title: string }[],
				);
			},
			{ timeout: 30_000 },
		);
		const file = (title: string) => {
			const f = posted.find((p) => p.title === title);
			return slack.uploads.get(f?.id ?? "") ?? Buffer.alloc(0);
		};
		// JPEG's start of image, MP4's first box, and the run's last state change.
		expect(file("Screenshot").includes(Buffer.from([0xff, 0xd8, 0xff]))).toBe(
			true,
		);
		expect(file("Recording").includes("ftyp")).toBe(true);
		expect(file("Log").toString()).toMatch(
			/state: running → completed: the agent's program completed it/,
		);
	});

	it("ends a run with `end`, whatever state it is in", async () => {
		const start = mention("UALICE", "start");
		const ts = start.event.ts;
		await socket.deliver(start);
		await socket.deliver(mention("UALICE", "end", ts));
		await posts(ts, /The run was cancelled\./);
		await socket.deliver(mention("UALICE", "link", ts));
		await posts(ts, /There is no run in this thread/);
		expect(socket.timeouts).toBe(0);
	});
});
