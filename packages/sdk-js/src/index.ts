/**
 * A small client for the ScreenFarm API (docs/spec/SPEC.md#8-httpws-api).
 * It uses `fetch` only. Use an https `baseUrl` unless the server is on
 * localhost: the API key and run tokens travel in its headers.
 */

const LONG_POLL_MS = 25_000;
const TERMINAL = ["completed", "failed", "cancelled", "ended_by_human"];

export type RunState =
	| "queued"
	| "reserving"
	| "booting"
	| "running"
	| "needs_human"
	| "completed"
	| "failed"
	| "cancelled"
	/** A person with the control link ended it. */
	| "ended_by_human";

export interface Target {
	/**
	 * `web` is Chromium. `webkit` is WebKit, the Safari engine; the server must
	 * allow it (`MAX_WEBKIT_SCREENS`). `ios` is an iOS Simulator and `android` an
	 * Android Emulator, on the server's device host (`MAX_IOS_SCREENS`,
	 * `MAX_ANDROID_SCREENS`). An `android` target takes no `startUrl` or `device`.
	 */
	driver: "web" | "webkit" | "ios" | "android";
	pool?: string;
	/** The page the screen opens first. */
	startUrl?: string;
	/**
	 * Start the screen as this device from Playwright's device list, such as
	 * `"iPhone 15"` or `"Pixel 7"`. Without it, the screen is a 1280×800 desktop.
	 */
	device?: string;
}

export interface ScreenStatus {
	id: string;
	state: string;
	/** `human` from a person's first input on the screen until `resume` (ADR 0029). */
	lease: { holder: "agent" | "human" };
}

/** A run's state, as `GET /runs/:id` returns it. */
export interface RunStatus {
	id: string;
	state: RunState;
	/** 1-based, while the run is queued. */
	queuePosition: number | null;
	/** Why the run asked for a human. */
	reason: string | null;
	version: number;
	screens: ScreenStatus[];
}

export interface ScreenLinks {
	/**
	 * The page where one person at a time sees the screen and works on it.
	 * Their first click or key pauses the run until you call `resume`.
	 */
	controlUrl: string;
	/**
	 * Where Playwright attaches to the screen's browser:
	 * `chromium.connectOverCDP(connectUrl)` for a `web` screen, and
	 * `webkit.connect(connectUrl)` for a `webkit` screen, with the same
	 * Playwright major.minor version as the server. For an `ios` screen it is
	 * the base URL of its WebDriver server, and for an `android` screen it is
	 * what `adbTunnel` from `@screenfarm/sdk/adb` takes.
	 */
	connectUrl: string;
}

/** A new run. Pass it, or just `{id, token}`, to the other methods. */
export interface Run extends RunStatus, ScreenLinks {
	/** The run's admin token. Treat it, and `connectUrl`, like a password. */
	token: string;
	screens: (ScreenStatus & ScreenLinks)[];
}

export type RunRef = Pick<Run, "id" | "token">;

/** An entry of a run's log (docs/spec/SPEC.md#8-httpws-api). */
export interface LogEntry {
	/** When it happened, as an ISO 8601 time. */
	at: string;
	/** What it is about: `state`, `screen`, `person`, `driver`, or what a page did. */
	kind: string;
	message: string;
}

/** The API answered with `{error: {code, message}}`. */
export class ScreenFarmError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly status: number,
	) {
		super(message);
		this.name = "ScreenFarmError";
	}
}

/** The run ended (completed, failed, cancelled or ended by a person) while we were waiting. */
export class RunEndedError extends Error {
	constructor(readonly run: RunStatus) {
		super(`run ${run.id} ended: ${run.state}`);
		this.name = "RunEndedError";
	}
}

/** No human finished within `timeoutMs`. The run is left as it is. */
export class NeedsHumanTimeoutError extends Error {
	constructor(readonly run: RunStatus) {
		super(`no human finished on run ${run.id} in time`);
		this.name = "NeedsHumanTimeoutError";
	}
}

export interface ScreenFarmOptions {
	/** Where the server is, for example `http://localhost:8080`. */
	baseUrl: string;
	/** `SCREENFARM_API_KEY`. Only `createRun` needs it. */
	apiKey?: string;
	/** For tests. */
	fetch?: typeof fetch;
	/** For tests. */
	now?: () => number;
}

export class ScreenFarm {
	private readonly baseUrl: string;
	private readonly fetch: typeof fetch;
	private readonly now: () => number;

	constructor(private readonly opts: ScreenFarmOptions) {
		this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
		// A bare `fetch` reference loses its `this` in browsers.
		this.fetch = opts.fetch ?? ((...args) => fetch(...args));
		this.now = opts.now ?? Date.now;
	}

	/**
	 * Submits a run. It may be queued; the links work at once either way.
	 * `label` (at most 64 characters) names its control links: a person who
	 * finds a screen in use is told who has it.
	 */
	async createRun(req: { targets: Target[]; label?: string }): Promise<Run> {
		const body = {
			targets: req.targets.map((t) => ({
				driver: t.driver,
				pool: t.pool,
				start_url: t.startUrl,
				device: t.device,
			})),
			label: req.label,
			agent: { type: "external" },
		};
		// biome-ignore lint/suspicious/noExplicitAny: the API's JSON.
		const run: any = await this.call("POST", "/runs", this.opts.apiKey, body);
		return {
			...toStatus(run),
			token: run.token,
			...toLinks(run),
			screens: run.screens.map((s: object) => ({
				...toScreen(s),
				...toLinks(s),
			})),
		};
	}

	async getRun(run: RunRef): Promise<RunStatus> {
		return toStatus(await this.call("GET", `/runs/${run.id}`, run.token));
	}

	/**
	 * Waits until the run is `running`: its screens are live and no person is
	 * working on them. Call it before each step of the agent, since a person
	 * who clicks or types on a screen pauses the run until `resume` (ADR 0029).
	 * ScreenFarm can't stop the agent itself. The long-poll also keeps the run
	 * from being reaped as idle meanwhile. Throws `RunEndedError` if the run
	 * ends first.
	 */
	async waitUntilRunning(run: RunRef): Promise<RunStatus> {
		return this.waitFor(
			run,
			await this.getRun(run),
			(s) => s.state === "running",
			Number.POSITIVE_INFINITY,
		);
	}

	/**
	 * Gives every screen back to the agent and moves the run to `running`, for
	 * example when someone gives the agent a new instruction. The person's page
	 * stays open; touching the screen again pauses the run again.
	 */
	async resume(run: RunRef): Promise<RunStatus> {
		return toStatus(
			await this.call("POST", `/runs/${run.id}/resume`, run.token),
		);
	}

	/**
	 * Asks for a human and waits until the run is `running` again, which is
	 * when someone calls `resume`. There is no time limit on the person.
	 *
	 * Throws `RunEndedError` if the run ends meanwhile, and
	 * `NeedsHumanTimeoutError` after `timeoutMs`. A timeout leaves the run as it
	 * is: still waiting for a human. Calling `needsHuman` again then keeps
	 * waiting on that same request.
	 */
	async needsHuman(
		run: RunRef,
		opts: { reason: string; timeoutMs?: number },
	): Promise<RunStatus> {
		const { timeoutMs = Number.POSITIVE_INFINITY } = opts;
		if (!(timeoutMs >= 0)) {
			throw new TypeError(`timeoutMs must be 0 or more, not ${timeoutMs}`);
		}
		const deadline = this.now() + timeoutMs;
		let asked: RunStatus;
		try {
			asked = toStatus(
				await this.call("POST", `/runs/${run.id}/needs-human`, run.token, {
					reason: opts.reason,
				}),
			);
		} catch (err) {
			// The run already waits for a human, e.g. after a timeout: keep waiting.
			if (!(err instanceof ScreenFarmError && err.code === "invalid_state")) {
				throw err;
			}
			asked = await this.getRun(run);
			if (asked.state !== "needs_human") throw err;
		}
		return this.waitFor(run, asked, (s) => s.state === "running", deadline);
	}

	/**
	 * Issues one more control link to a screen, with its own token. Give each
	 * person their own link: one person at a time has a screen open, and a
	 * person who finds it in use is told `name` (at most 64 characters).
	 */
	async createLink(
		run: RunRef,
		link: { screenId: string; name?: string },
	): Promise<string> {
		const body = { screen_id: link.screenId, name: link.name };
		const res = await this.call(
			"POST",
			`/runs/${run.id}/links`,
			run.token,
			body,
		);
		return (res as { url: string }).url;
	}

	/**
	 * Frees a screen for another link while its page may still be open: that
	 * page closes. A link keeps its screen until its page closes, its token
	 * expires, or this is called (ADR 0029).
	 */
	async releaseScreen(run: RunRef, screenId: string): Promise<RunStatus> {
		return toStatus(
			await this.call(
				"POST",
				`/runs/${run.id}/screens/${encodeURIComponent(screenId)}/release`,
				run.token,
			),
		);
	}

	async complete(run: RunRef): Promise<RunStatus> {
		return toStatus(
			await this.call("POST", `/runs/${run.id}/complete`, run.token),
		);
	}

	async cancel(run: RunRef): Promise<RunStatus> {
		return toStatus(await this.call("DELETE", `/runs/${run.id}`, run.token));
	}

	/**
	 * The screen's recording as fragmented MP4 (ADR 0040). It is kept until the
	 * run is removed, by default 1 hour after it ends (RUN_RETENTION_MINUTES).
	 */
	async recording(run: RunRef, screenId: string): Promise<Uint8Array> {
		return this.bytes(
			`/runs/${run.id}/screens/${encodeURIComponent(screenId)}/recording`,
			run.token,
		);
	}

	/**
	 * The screen's newest frame as a JPEG, or with `at` the frame `at` ms after
	 * the screen went live, cut from its recording (ADR 0040).
	 */
	async screenshot(
		run: RunRef,
		screenId: string,
		opts: { at?: number } = {},
	): Promise<Uint8Array> {
		const query = opts.at === undefined ? "" : `?at=${opts.at}`;
		return this.bytes(
			`/runs/${run.id}/screens/${encodeURIComponent(screenId)}/screenshot${query}`,
			run.token,
		);
	}

	/**
	 * Installs an app on an iOS or Android screen, and resolves once it is
	 * installed; start it with your own tools (ADR 0037). `app` is a zip of one
	 * Simulator `.app` with type `application/zip`, or an `.apk` with type
	 * `application/vnd.android.package-archive`. From a path, use
	 * `installApp` of `@screenfarm/sdk/app`.
	 */
	async installApp(run: RunRef, screenId: string, app: Blob): Promise<void> {
		await this.request(
			"PUT",
			`/runs/${run.id}/screens/${encodeURIComponent(screenId)}/app`,
			run.token,
			app,
		);
	}

	/** The run's log, oldest entry first (ADR 0040). */
	async log(run: RunRef): Promise<LogEntry[]> {
		const res = await this.call("GET", `/runs/${run.id}/log`, run.token);
		return (res as { entries: LogEntry[] }).entries;
	}

	/** Long-polls `/wait` from `status` until `done`, the run ends, or `deadline`. */
	private async waitFor(
		run: RunRef,
		status: RunStatus,
		done: (s: RunStatus) => boolean,
		deadline: number,
	): Promise<RunStatus> {
		for (;;) {
			if (done(status)) return status;
			if (TERMINAL.includes(status.state)) throw new RunEndedError(status);
			const left = deadline - this.now();
			if (left <= 0) throw new NeedsHumanTimeoutError(status);
			const timeout = Math.ceil(Math.min(LONG_POLL_MS, left));
			const query = `version=${status.version}&timeout_ms=${timeout}`;
			status = toStatus(
				await this.call("GET", `/runs/${run.id}/wait?${query}`, run.token),
			);
		}
	}

	private async bytes(path: string, token: string): Promise<Uint8Array> {
		const res = await this.request("GET", path, token);
		return new Uint8Array(await res.arrayBuffer());
	}

	private async call(
		method: string,
		path: string,
		token?: string,
		body?: unknown,
	): Promise<unknown> {
		return (await this.request(method, path, token, body)).json();
	}

	/** Sends the request, and throws the server's error unless it answers 2xx. */
	private async request(
		method: string,
		path: string,
		token?: string,
		body?: unknown,
	): Promise<Response> {
		const raw = body instanceof Blob;
		const res = await this.fetch(this.baseUrl + path, {
			method,
			headers: {
				...(token && { authorization: `Bearer ${token}` }),
				...(body !== undefined && {
					"content-type": raw ? body.type : "application/json",
				}),
			},
			body: body === undefined || raw ? body : JSON.stringify(body),
			// A redirect could carry the token to another host.
			redirect: "error",
		});
		if (res.ok) return res;
		let json: unknown;
		try {
			json = JSON.parse(await res.text());
		} catch {
			// Not ours: a proxy's error page, say.
		}
		const error = (json as { error?: { code?: string; message?: string } })
			?.error;
		throw new ScreenFarmError(
			error?.code ?? "http_error",
			error?.message ?? `HTTP ${res.status}`,
			res.status,
		);
	}
}

// biome-ignore lint/suspicious/noExplicitAny: maps the API's JSON.
function toStatus(r: any): RunStatus {
	return {
		id: r.id,
		state: r.state,
		queuePosition: r.queue_position,
		reason: r.reason,
		version: r.version,
		screens: r.screens.map(toScreen),
	};
}

// biome-ignore lint/suspicious/noExplicitAny: maps the API's JSON.
function toScreen(s: any): ScreenStatus {
	return { id: s.id, state: s.state, lease: { holder: s.lease.holder } };
}

// biome-ignore lint/suspicious/noExplicitAny: maps the API's JSON.
function toLinks(r: any): ScreenLinks {
	return {
		controlUrl: r.control_url,
		connectUrl: r.connect_url,
	};
}
