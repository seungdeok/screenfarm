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
	/** `web` is Chromium. `webkit` is WebKit, the Safari engine; the server must allow it (`MAX_WEBKIT_SCREENS`). */
	driver: "web" | "webkit";
	pool?: string;
	/** The page the screen opens first. */
	startUrl?: string;
}

export interface ScreenStatus {
	id: string;
	state: string;
	lease: { holder: "agent" | "human"; expiresAt?: number };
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
	viewUrl: string;
	controlUrl: string;
	/**
	 * Where Playwright attaches to the screen's browser:
	 * `chromium.connectOverCDP(connectUrl)` for a `web` screen, and
	 * `webkit.connect(connectUrl)` for a `webkit` screen, with the same
	 * Playwright major.minor version as the server.
	 */
	connectUrl: string;
}

/** A new run. Pass it, or just `{id, token}`, to the other methods. */
export interface Run extends RunStatus, ScreenLinks {
	/** The run's admin token. Treat it, and `connectUrl`, like a password. */
	token: string;
	/** The board page, which shows every screen of the run. */
	boardUrl: string;
	screens: (ScreenStatus & ScreenLinks)[];
}

export type RunRef = Pick<Run, "id" | "token">;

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

	/** Submits a run. It may be queued; the links work at once either way. */
	async createRun(req: { targets: Target[] }): Promise<Run> {
		const body = {
			targets: req.targets.map((t) => ({
				driver: t.driver,
				pool: t.pool,
				start_url: t.startUrl,
			})),
			agent: { type: "external" },
		};
		// biome-ignore lint/suspicious/noExplicitAny: the API's JSON.
		const run: any = await this.call("POST", "/runs", this.opts.apiKey, body);
		return {
			...toStatus(run),
			token: run.token,
			boardUrl: run.board_url,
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
	 * Waits until the run's screens are live, however long it is queued. The
	 * long-poll also keeps the run from being reaped as idle meanwhile.
	 * Throws `RunEndedError` if the run ends first.
	 */
	async waitUntilRunning(run: RunRef): Promise<RunStatus> {
		return this.waitFor(
			run,
			await this.getRun(run),
			(s) => s.state === "running" || s.state === "needs_human",
			Number.POSITIVE_INFINITY,
		);
	}

	/**
	 * Asks for a human and waits until the run is `running` again: the human
	 * released control or pressed Done.
	 *
	 * A human holds control for at most 10 minutes. Then control goes back to
	 * the script and this resolves, even if they weren't done. A script that is
	 * still blocked should call `needsHuman` again.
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
	 * Issues one more link to the run, with its own token. A link is one
	 * session: opening it again elsewhere closes the older page. Give each
	 * person their own link. `screenId` is required for the screen scopes.
	 */
	async createLink(
		run: RunRef,
		link: {
			scope: "run:view" | "screen:view" | "screen:control";
			screenId?: string;
		},
	): Promise<string> {
		const body = { scope: link.scope, screen_id: link.screenId };
		const res = await this.call(
			"POST",
			`/runs/${run.id}/links`,
			run.token,
			body,
		);
		return (res as { url: string }).url;
	}

	async complete(run: RunRef): Promise<RunStatus> {
		return toStatus(
			await this.call("POST", `/runs/${run.id}/complete`, run.token),
		);
	}

	async cancel(run: RunRef): Promise<RunStatus> {
		return toStatus(await this.call("DELETE", `/runs/${run.id}`, run.token));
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

	private async call(
		method: string,
		path: string,
		token?: string,
		body?: unknown,
	): Promise<unknown> {
		const res = await this.fetch(this.baseUrl + path, {
			method,
			headers: {
				...(token && { authorization: `Bearer ${token}` }),
				...(body !== undefined && { "content-type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			// A redirect could carry the token to another host.
			redirect: "error",
		});
		const text = await res.text();
		let json: unknown;
		try {
			json = JSON.parse(text);
		} catch {
			// Not ours: a proxy's error page, say.
		}
		if (res.ok) return json;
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
	const { holder, expires_at } = s.lease;
	return {
		id: s.id,
		state: s.state,
		lease: {
			holder,
			...(expires_at !== undefined && { expiresAt: expires_at }),
		},
	};
}

// biome-ignore lint/suspicious/noExplicitAny: maps the API's JSON.
function toLinks(r: any): ScreenLinks {
	return {
		viewUrl: r.view_url,
		controlUrl: r.control_url,
		connectUrl: r.connect_url,
	};
}
