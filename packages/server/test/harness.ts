import type {
	Frame,
	InputEvent,
	PageEvent,
	Screen,
	ScreenDriver,
} from "@screenfarm/core";
import { afterEach, expect, vi } from "vitest";
import { WebSocket } from "ws";
import { type ServerOptions, startServer } from "../src/http.js";

export const MIN = 60_000;
export const KEY = "test-api-key-0123456789abcdef0123456789";
export const PUBLIC = "https://farm.example";

export class FakeDriver implements ScreenDriver {
	/** What connectUrl() returns. */
	cdpUrl = "";
	readonly inputs: { screenId: string; event: InputEvent }[] = [];
	/** The frame subscribers of each screen. */
	readonly streams = new Map<string, Set<(frame: Frame) => void>>();
	readonly started: string[] = [];
	/** The screen each start() got. */
	readonly screens = new Map<string, Screen>();
	readonly exits = new Map<string, (code: number | null) => void>();
	readonly stopped: string[] = [];
	/** start() rejects. */
	failStart = false;
	/**
	 * start() waits for finishStart(), or for stop(), which rejects it like
	 * WebDriver does.
	 */
	holdStart = false;
	/** stop() never resolves. */
	hangStop = false;
	/** stop() waits for finishStop(), like a Chromium that takes a while to exit. */
	holdStop = false;
	private readonly stopping = new Map<string, () => void>();
	/** input() waits for settleInputs(), like Chromium on a busy page. */
	holdInput = false;
	/** input() throws before returning a promise. */
	throwInput = false;
	/** input() rejects with this, like the web driver when the browser is backed up. */
	failInput?: Error;
	private readonly heldInputs: (() => void)[] = [];
	private readonly starting = new Map<string, (err?: Error) => void>();
	readonly pageEvents = new Map<string, (event: PageEvent) => void>();
	async start(
		screen: Screen,
		onExit: (code: number | null) => void,
		onPageEvent: (event: PageEvent) => void,
	) {
		this.started.push(screen.id);
		this.pageEvents.set(screen.id, onPageEvent);
		this.screens.set(screen.id, screen);
		this.exits.set(screen.id, onExit);
		if (this.failStart) throw new Error("no chromium");
		if (this.holdStart) {
			await new Promise<void>((resolve, reject) =>
				this.starting.set(screen.id, (err) => (err ? reject(err) : resolve())),
			);
		}
	}
	async stop(screenId: string) {
		this.stopped.push(screenId);
		this.starting.get(screenId)?.(new Error("stopped while starting"));
		if (this.hangStop) await new Promise(() => {});
		if (this.holdStop) {
			await new Promise<void>((resolve) =>
				this.stopping.set(screenId, resolve),
			);
		}
	}
	/** Lets a held stop() finish. */
	finishStop(screenId: string) {
		this.stopping.get(screenId)?.();
	}
	/** Lets a held start() succeed. */
	finishStart(screenId: string) {
		this.starting.get(screenId)?.();
	}
	connectUrl() {
		return this.cdpUrl;
	}
	stream(screenId: string, onFrame: (frame: Frame) => void) {
		const subs = this.streams.get(screenId) ?? new Set();
		this.streams.set(screenId, subs.add(onFrame));
		return () => {
			subs.delete(onFrame);
			if (subs.size === 0) this.streams.delete(screenId);
		};
	}
	/** Sends a page event as the screen's driver would. */
	emitPage(screenId: string, event: PageEvent) {
		this.pageEvents.get(screenId)?.(event);
	}
	/** Sends a frame to the screen's subscribers. */
	emit(
		screenId: string,
		{ width = 800, height = 600, data = "anBlZw==" } = {},
	) {
		const frame = {
			data,
			metadata: {
				deviceWidth: width,
				deviceHeight: height,
				offsetTop: 0,
				pageScaleFactor: 1,
			},
		};
		for (const s of this.streams.get(screenId) ?? []) s(frame);
	}
	input(screenId: string, event: InputEvent): Promise<void> {
		if (this.throwInput) throw new Error("input threw");
		if (this.failInput) return Promise.reject(this.failInput);
		this.inputs.push({ screenId, event });
		if (!this.holdInput) return Promise.resolve();
		return new Promise<void>((resolve) => this.heldInputs.push(resolve));
	}
	/** Lets every held input() resolve. */
	settleInputs() {
		for (const resolve of this.heldInputs.splice(0)) resolve();
	}
}

export interface Reply {
	status: number;
	// biome-ignore lint/suspicious/noExplicitAny: test reads arbitrary JSON.
	body: any;
}

const apps: { shutdown(): Promise<void> }[] = [];
afterEach(async () => {
	await Promise.all(apps.splice(0).map((a) => a.shutdown()));
});

export async function setup(
	maxWebScreens = 4,
	stopCapMs?: number,
	options: Partial<ServerOptions> & {
		maxWebkitScreens?: number;
		maxIosScreens?: number;
		maxAndroidScreens?: number;
		/** Leave the webkit driver out, to test a server that has none. */
		noWebkitDriver?: boolean;
		/** PUBLIC_URL. Defaults to PUBLIC; `undefined` leaves it unset. */
		publicUrl?: string;
		maxRecordingBytes?: number;
		runRetentionMs?: number;
	} = {},
) {
	let t = 1_000_000;
	const driver = new FakeDriver();
	const webkit = new FakeDriver();
	const {
		maxWebkitScreens = 0,
		maxIosScreens = 0,
		maxAndroidScreens = 0,
		noWebkitDriver = false,
		publicUrl,
		maxRecordingBytes = 256 * 1024 * 1024,
		runRetentionMs = 60 * MIN,
		...serverOptions
	} = { publicUrl: PUBLIC, ...options };
	const app = await startServer({
		...serverOptions,
		stopCapMs,
		config: {
			port: 0,
			publicUrl,
			apiKey: KEY,
			tokenSecret: "s".repeat(32),
			maxWebScreens,
			maxWebkitScreens,
			maxIosScreens,
			maxAndroidScreens,
			maxRecordingBytes,
			runRetentionMs,
			// The fake driver starts no Chromium.
			chromiumPath: "",
			dataDir: "",
		},
		drivers: {
			...(noWebkitDriver ? { web: driver } : { web: driver, webkit }),
			...serverOptions.drivers,
		},
		now: () => t,
		host: "127.0.0.1",
	});
	apps.push(app);

	const api = async (
		method: string,
		path: string,
		opts: { token?: string; body?: unknown } = {},
	): Promise<Reply> => {
		const res = await fetch(app.url + path, {
			method,
			headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {},
			body:
				opts.body === undefined || typeof opts.body === "string"
					? (opts.body as string | undefined)
					: JSON.stringify(opts.body),
		});
		return { status: res.status, body: await res.json() };
	};
	const submit = (body: unknown = { targets: [{ driver: "web" }] }) =>
		api("POST", "/runs", { token: KEY, body });
	const state = async (id: string, token: string) =>
		(await api("GET", `/runs/${id}`, { token })).body.state;
	const becomes = (id: string, token: string, want: string) =>
		vi.waitFor(async () => expect(await state(id, token)).toBe(want));
	/** Submits a one-screen run and waits until it is `running`. */
	const running = async () => {
		const { body } = await submit();
		await becomes(body.id, body.token, "running");
		return body;
	};
	/** Opens a `connect_url` against the real listener instead of PUBLIC_URL. */
	const open = (connectUrl: string) =>
		new WebSocket(connectUrl.replace(PUBLIC.replace("http", "ws"), app.wsUrl));
	/** The HTTP status a refused /cdp or /pw upgrade got. */
	const upgradeStatus = (connectUrl: string) =>
		new Promise<number>((resolve, reject) => {
			const ws = open(connectUrl);
			ws.on("unexpected-response", (req, res) => {
				resolve(res.statusCode ?? 0);
				req.destroy();
			});
			ws.on("open", () => {
				ws.close();
				reject(new Error("upgrade was accepted"));
			});
		});
	return {
		app,
		driver,
		webkit,
		open,
		upgradeStatus,
		api,
		submit,
		state,
		becomes,
		running,
		advance: (ms: number) => {
			t += ms;
		},
	};
}
