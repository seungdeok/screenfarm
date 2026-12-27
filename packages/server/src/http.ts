import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import {
	createServer,
	type IncomingHttpHeaders,
	type IncomingMessage,
	request,
	type ServerResponse,
	STATUS_CODES,
} from "node:http";
import { type AddressInfo, connect } from "node:net";
import { type Duplex, pipeline } from "node:stream";
import {
	type DeviceKind,
	Farm,
	FarmError,
	type FarmErrorCode,
	type Hello,
	isTerminal,
	MAX_CHANNEL_BYTES,
	type Pool,
	type ScreenDriver,
	type ScreenPort,
	type ScreenRequest,
	type TokenNeed,
} from "@screenfarm/core";
import { findDevice } from "@screenfarm/driver-webkit";
import { root as viewerRoot } from "@screenfarm/viewer";
import { createWebSocketStream, WebSocketServer } from "ws";
import type { Config } from "./config.js";
import { type InstallApp, LABEL } from "./device-host.js";
import { bridge, MAX_AGENT_MESSAGE } from "./pw.js";
import { Recorder } from "./recorder.js";
import { RunLog } from "./run-log.js";
import { Runtime } from "./runtime.js";
import { safeEqual, signer } from "./signer.js";
import { type ViewerLimits, Viewers } from "./viewer.js";

const MAX_BODY = 64 * 1024;
/** The driver whose screens agents reach through /pw instead of /cdp (ADR 0022). */
const WEBKIT = "webkit";
const MAX_WAIT_MS = 30_000;
/** Keeps the submit check's search small (ADR 0013). */
const MAX_TARGETS = 16;
/** A Host header: dot-separated labels or a bracketed IPv6 address, then an optional port. */
const HOST =
	/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.?|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;
/** Headers that say a proxy forwarded the request. */
const PROXY_HEADERS = ["x-forwarded-proto", "x-forwarded-host", "forwarded"];
/** The longest display name of a link (ADR 0029). */
const MAX_NAME = 64;

/** The run actions that are only a token check and a `Farm` call. */
const RUN_ACTIONS = new Map<
	string,
	[
		"resume" | "complete" | "cancel" | "end",
		"resume" | "complete" | "cancel" | "endByHuman",
	]
>([
	["POST resume", ["resume", "resume"]],
	["POST complete", ["complete", "complete"]],
	["DELETE ", ["cancel", "cancel"]],
	["POST end", ["end", "endByHuman"]],
]);

/**
 * Every error code the HTTP API sends, with its status
 * (docs/spec/SPEC.md#error-codes; test/spec.test.ts keeps the two in sync).
 */
export const ERROR_STATUS = {
	bad_request: 400,
	unauthorized: 401,
	forbidden: 403,
	run_not_found: 404,
	not_found: 404,
	invalid_state: 409,
	screen_in_use: 409,
	payload_too_large: 413,
	unsatisfiable: 422,
	install_failed: 422,
	install_timeout: 408,
	internal: 500,
	bad_gateway: 502,
	not_recorded: 404,
	recording_unavailable: 503,
} as const satisfies Record<FarmErrorCode, number> & Record<string, number>;
type ErrorCode = keyof typeof ERROR_STATUS;

const FARM_MESSAGES: Record<FarmErrorCode, string> = {
	run_not_found: "No such run, or it ended and was removed.",
	invalid_state: "The run or screen is not in a state that allows this.",
	unsatisfiable: "The run can't fit in the pools, even when they are empty.",
	unauthorized: "Missing, invalid or expired credentials.",
	forbidden: "This token does not allow that.",
	screen_in_use: "Someone else has this screen open.",
};

/** Viewer files under /assets: compiled scripts and the static stylesheet. */
const ASSETS: Record<string, [dir: string, type: string]> = {
	".js": ["dist", "text/javascript; charset=utf-8"],
	".css": ["public", "text/css; charset=utf-8"],
};

class HttpError extends Error {
	constructor(
		readonly code: ErrorCode,
		message: string,
	) {
		super(message);
	}
}

const badRequest = (message: string) => new HttpError("bad_request", message);

export interface ServerOptions {
	config: Config;
	drivers: Readonly<Record<string, ScreenDriver>>;
	/** Defaults to `Date.now`. */
	now?: () => number;
	/** The ffmpeg that records screens. Without it, only their newest frames are kept (ADR 0040). */
	ffmpeg?: string;
	/** Defaults to every interface. */
	host?: string;
	/** How long shutdown waits for each screen to stop. Defaults to 5s. */
	stopCapMs?: number;
	/** Caps on viewer sockets. Tests lower them. */
	viewerLimits?: Partial<ViewerLimits>;
	/**
	 * What the device host says it can run, from its newest hello. A run that
	 * needs a kind it can't run is unsatisfiable.
	 */
	deviceKinds?: () => Omit<Hello, "type"> | undefined;
	/** A stream of bytes to a device screen's port, through the device host. */
	tunnel?: (screenId: string, port: ScreenPort) => Promise<Duplex>;
	/** Sends an app to the device host to install on a screen. */
	install?: InstallApp;
	/** The app upload's limits (ADR 0037). Tests lower them. */
	appLimits?: Partial<typeof APP_LIMITS>;
	/** How long a request other than an app upload has to arrive, as Node's default: 5 minutes. Tests lower it. */
	requestMs?: number;
}

/** The app upload's limits (ADR 0037). */
const APP_LIMITS = { maxBytes: 1024 ** 3, totalMs: 10 * 60_000 };

/** The content type each kind of device screen takes its app as. */
const APP_TYPES: Record<DeviceKind, string> = {
	ios: "application/zip",
	android: "application/vnd.android.package-archive",
};

export interface Server {
	/** Where the server listens, as http:// and ws:// URLs. */
	url: string;
	wsUrl: string;
	runtime: Runtime;
	viewers: Viewers;
	/** Stops listening, closes every socket and stops every screen. */
	shutdown(): Promise<void>;
}

export async function startServer(opts: ServerOptions): Promise<Server> {
	const { config } = opts;
	const now = opts.now ?? Date.now;
	/** The pool of a device kind, unless it is off. */
	const devicePool = (kind: DeviceKind, max: number): Pool[] =>
		max === 0 || !opts.drivers[kind]
			? []
			: [{ id: kind, capacity: { [`${kind}_slot`]: max }, drivers: [kind] }];
	const farm = new Farm(
		[
			{
				id: "web",
				capacity: { web_slot: config.maxWebScreens },
				drivers: ["web"],
			},
			// Without a webkit driver, a webkit run gets 422, not a screen that fails.
			...(config.maxWebkitScreens > 0 && opts.drivers[WEBKIT]
				? [
						{
							id: WEBKIT,
							capacity: { webkit_slot: config.maxWebkitScreens },
							drivers: [WEBKIT],
						},
					]
				: []),
			...devicePool("ios", config.maxIosScreens),
			...devicePool("android", config.maxAndroidScreens),
		],
		{
			now,
			newId: randomUUID,
			...signer(config.tokenSecret),
		},
		{ retentionMs: config.runRetentionMs },
	);
	const recorder = new Recorder({
		ffmpeg: opts.ffmpeg,
		now,
		maxBytes: config.maxRecordingBytes,
	});
	const runtime = new Runtime(
		farm,
		opts.drivers,
		recorder,
		new RunLog(now),
		opts.stopCapMs,
	);
	/**
	 * Where links point: PUBLIC_URL, or else the address the request came in on
	 * (ADR 0026). The server speaks only plain HTTP, so that address is http.
	 */
	const baseOf = (req: IncomingMessage) => {
		if (config.publicUrl) return config.publicUrl;
		// Behind a TLS proxy the links would be http:// and ws://, so a token could
		// go out in cleartext. The headers are only a signal, never a value.
		if (PROXY_HEADERS.some((h) => h in req.headers)) {
			throw badRequest(
				"This request came through a proxy. Set PUBLIC_URL to its external URL.",
			);
		}
		const host = req.headers.host ?? "";
		const url = HOST.test(host) ? URL.parse(`http://${host}`) : null;
		// The URL parser turns names like `0x7f.1` into an IPv4 address. Accept a
		// name only if it is left as written.
		const name = host.replace(/:\d+$/, "").toLowerCase();
		if (!url || (!host.startsWith("[") && url.hostname !== name)) {
			throw badRequest(
				"The Host header must be a host name or address, with an optional port.",
			);
		}
		return url.origin;
	};
	const wsOf = (base: string) => base.replace(/^http/, "ws");
	const viewerPage = await readFile(new URL("public/index.html", viewerRoot));
	const pageHeaders = (base: string) => ({
		"content-type": "text/html; charset=utf-8",
		"cache-control": "no-store",
		"content-security-policy": [
			"default-src 'self'",
			`connect-src 'self' ${new URL(wsOf(base)).origin}`,
			"img-src 'self'",
			"base-uri 'none'",
			"form-action 'none'",
			"frame-ancestors 'none'",
		].join("; "),
		// The token is in the fragment, which is never sent, but don't leak the path either.
		"referrer-policy": "no-referrer",
		"x-content-type-options": "nosniff",
		"x-frame-options": "DENY",
	});

	/** Authorizes the bearer token for `action` on run `runId`. Admin calls are activity. */
	const authorize = (
		req: IncomingMessage,
		action: TokenNeed["action"],
		runId: string,
		screenId?: string,
	) => {
		const claims = farm.authorize(bearer(req), { action, runId, screenId });
		if (claims.scp === "run:admin") farm.touch(runId);
		return claims;
	};

	const viewers = new Viewers(runtime, now, opts.viewerLimits);
	// Viewer messages are small. Frames only go the other way.
	const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY });
	const agentWss = new WebSocketServer({
		noServer: true,
		maxPayload: MAX_AGENT_MESSAGE,
		perMessageDeflate: false,
	});
	// An adb packet is at most about 1 MiB.
	const adbWss = new WebSocketServer({
		noServer: true,
		maxPayload: MAX_CHANNEL_BYTES * 4,
		perMessageDeflate: false,
	});

	/** How an agent reaches a screen: /pw for WebKit, /wda for iOS, /adb for Android, /cdp for the rest. */
	const agentRouteOf = (driver: string | undefined) =>
		driver === WEBKIT
			? "pw"
			: driver === "ios"
				? "wda"
				: driver === "android"
					? "adb"
					: "cdp";

	/**
	 * A screen's `connect_url`. An iOS screen's is WebDriverAgent's base URL,
	 * with the token in the path (ADR 0033); the others are WebSockets.
	 */
	const connectUrl = (
		base: string,
		driver: string | undefined,
		screenId: string,
		token: string,
	) =>
		driver === "ios"
			? `${base}/wda/${screenId}/${token}`
			: `${wsOf(base)}/${agentRouteOf(driver)}/${screenId}?token=${token}`;

	/** A screen's control link (ADR 0029). Tokens are base64url and dots, so they need no URL encoding. */
	const controlUrl = (
		base: string,
		runId: string,
		screenId: string,
		opts?: { notAfter?: number; name?: string },
	) =>
		`${base}/c/${screenId}#token=${farm.issueToken("screen:control", runId, screenId, opts)}`;

	const createRun = (body: unknown, base: string) => {
		const { targets, label } = parseRun(body);
		for (const { driver } of targets) {
			if (!Object.hasOwn(LABEL, driver)) continue;
			const can = opts.deviceKinds?.()?.[driver as DeviceKind];
			if (can?.available === false) {
				throw new HttpError(
					"unsatisfiable",
					`The device host can't run ${LABEL[driver as DeviceKind]} screens right now: ${can.reason}`,
				);
			}
		}
		const { runId, effects } = farm.submitRun({ targets });
		runtime.apply(effects);
		const token = farm.issueToken("run:admin", runId);
		const view = runtime.view(runId);
		const screens = view.screens.map((s) => ({
			...s,
			control_url: controlUrl(base, runId, s.id, { name: label }),
			connect_url: connectUrl(base, farm.getScreen(s.id)?.driver, s.id, token),
		}));
		return {
			...view,
			token,
			control_url: screens[0].control_url,
			connect_url: screens[0].connect_url,
			screens,
		};
	};

	/** One more control link, which expires no later than the admin token that asked for it. */
	const createLink = (
		runId: string,
		body: unknown,
		notAfter: number,
		base: string,
	) => {
		const { scope, screen_id, name } = (body ?? {}) as Record<string, unknown>;
		// Asking for a removed scope must not hand out a control link (ADR 0029).
		if (scope !== undefined && scope !== "screen:control") {
			throw badRequest("scope must be screen:control, the only link there is");
		}
		if (typeof screen_id !== "string") {
			throw badRequest("screen_id is required");
		}
		return {
			url: controlUrl(base, runId, screen_id, {
				notAfter,
				name: parseName(name),
			}),
			screen_id,
		};
	};

	const wait = async (
		res: ServerResponse,
		id: string,
		query: URLSearchParams,
	) => {
		const version = query.get("version") ?? "";
		const timeout = query.get("timeout_ms") ?? String(MAX_WAIT_MS);
		if (!/^\d+$/.test(version) || !/^\d+$/.test(timeout)) {
			throw badRequest("version and timeout_ms must be non-negative integers");
		}
		if (farm.getRun(id)?.version === Number(version)) {
			await new Promise<void>((resolve) => {
				const done = () => {
					stop();
					clearTimeout(timer);
					resolve();
				};
				const stop = runtime.watch(id, done);
				const timer = setTimeout(done, Math.min(Number(timeout), MAX_WAIT_MS));
				res.once("close", done);
			});
			if (res.destroyed) return;
		}
		send(res, 200, runtime.view(id));
	};

	const handle = async (req: IncomingMessage, res: ServerResponse) => {
		const url = URL.parse(req.url ?? "/", "http://localhost");
		if (!url) throw badRequest("Malformed request target.");
		const [first, id, action, ...rest] = url.pathname.slice(1).split("/");
		const route = `${req.method} ${first}`;

		if (route === "GET healthz" && !id) {
			return send(res, 200, { ok: true, recording_bytes: recorder.bytes });
		}
		if (route === "POST runs" && !id) {
			if (!safeEqual(bearer(req), config.apiKey)) {
				throw new FarmError("unauthorized");
			}
			const base = baseOf(req);
			return send(res, 202, createRun(await readJson(req), base));
		}
		if (route === "GET c" && id && !action) {
			res.writeHead(200, pageHeaders(baseOf(req)));
			return res.end(viewerPage);
		}
		if (route === "GET assets" && id && !action) return asset(res, id);
		if (first === "wda" && id && action) {
			return wda(req, res, id, action, `/${rest.join("/")}${url.search}`);
		}
		// Frees a screen whose page stays open, for another link (ADR 0029).
		if (
			route === "POST runs" &&
			id &&
			action === "screens" &&
			rest.length === 2 &&
			rest[1] === "release"
		) {
			const screenId = rest[0];
			authorize(req, "release", id, screenId);
			const subject = farm.releaseScreen(screenId);
			if (subject !== undefined) viewers.release(screenId, subject);
			return send(res, 200, runtime.view(id));
		}
		if (
			route === "GET runs" &&
			id &&
			action === "screens" &&
			rest.length === 2 &&
			(rest[1] === "recording" || rest[1] === "screenshot")
		) {
			const screenId = rest[0];
			authorize(req, "recording", id, screenId);
			return rest[1] === "recording"
				? sendRecording(res, screenId)
				: sendScreenshot(res, screenId, url.searchParams.get("at"));
		}
		if (
			route === "PUT runs" &&
			id &&
			action === "screens" &&
			rest.length === 2 &&
			rest[1] === "app"
		) {
			return installApp(req, res, id, rest[0]);
		}
		if (first !== "runs" || !id || rest.length > 0) throw notFound();

		const key = `${req.method} ${action ?? ""}`;
		const act = RUN_ACTIONS.get(key);
		if (act) {
			const [need, call] = act;
			authorize(req, need, id);
			runtime.apply(farm[call](id));
			return send(res, 200, runtime.view(id));
		}
		switch (key) {
			case "GET ":
				authorize(req, "run:read", id);
				return send(res, 200, runtime.view(id));
			case "GET wait":
				authorize(req, "run:read", id);
				return wait(res, id, url.searchParams);
			case "GET log":
				authorize(req, "log", id);
				return send(res, 200, { entries: runtime.log.entries(id) });
			case "POST links": {
				const { exp } = authorize(req, "link", id);
				const base = baseOf(req);
				return send(res, 201, createLink(id, await readJson(req), exp, base));
			}
			case "POST needs-human": {
				authorize(req, "needs_human", id);
				const body = (await readJson(req)) as { reason?: unknown } | null;
				const reason = body?.reason;
				if (typeof reason !== "string") {
					throw badRequest("reason must be a string");
				}
				runtime.apply(farm.requestHuman(id, reason));
				return send(res, 200, runtime.view(id));
			}
		}
		throw notFound();
	};

	const unavailable = () =>
		new HttpError(
			"recording_unavailable",
			"This server records nothing: it has no ffmpeg.",
		);
	const nothingYet = () =>
		new HttpError("not_recorded", "The screen has nothing recorded for that.");

	/** GET /runs/:id/screens/:screenId/recording (ADR 0040). */
	const sendRecording = (res: ServerResponse, screenId: string) => {
		if (!recorder.available) throw unavailable();
		const mp4 = recorder.recording(screenId);
		if (!mp4) throw nothingYet();
		sendBytes(res, "video/mp4", mp4);
	};

	/** GET /runs/:id/screens/:screenId/screenshot?at= (ADR 0040). */
	const sendScreenshot = async (
		res: ServerResponse,
		screenId: string,
		at: string | null,
	) => {
		if (at !== null && !/^\d+$/.test(at)) {
			throw badRequest("at must be a non-negative integer of ms");
		}
		if (at !== null && !recorder.available) throw unavailable();
		const jpeg = await recorder.screenshot(
			screenId,
			at === null ? undefined : Number(at),
		);
		if (!jpeg) throw nothingYet();
		sendBytes(res, "image/jpeg", [jpeg]);
	};

	/**
	 * The run whose agent `token` lets onto live screen `screenId` by `route`:
	 * a `run:admin` token and a run that hasn't ended (§8).
	 */
	const agentRun = (token: string, screenId: string, route: string) => {
		const { run } = farm.authorize(token, { action: "cdp", screenId });
		const screen = farm.getScreen(screenId);
		if (screen?.state !== "live") throw new FarmError("invalid_state");
		if (route !== agentRouteOf(screen.driver)) throw notFound();
		return run;
	};

	/**
	 * /wda/:screenId/:token/*: the screen's WebDriverAgent, passed through
	 * unfiltered over a channel to the device host (ADR 0033).
	 */
	const wda = async (
		req: IncomingMessage,
		res: ServerResponse,
		screenId: string,
		token: string,
		path: string,
	) => {
		agentRun(token, screenId, "wda");
		const unreachable = new HttpError(
			"bad_gateway",
			"The screen's WebDriverAgent can't be reached.",
		);
		if (!opts.tunnel) throw unreachable;
		const channel = await opts.tunnel(screenId, "wda").catch(() => {
			throw unreachable;
		});
		let run: string;
		try {
			// The run may have ended while the channel opened.
			run = agentRun(token, screenId, "wda");
		} catch (err) {
			channel.destroy();
			throw err;
		}
		farm.touch(run);
		let closed = false;
		const close = () => {
			if (closed) return;
			closed = true;
			forget();
			channel.destroy();
			res.destroy();
		};
		const forget = runtime.trackPipe(run, close);
		res.once("close", close);
		const headers = { ...endToEnd(req.headers), host: "127.0.0.1" };
		// A body without a length goes in chunks, whatever the method.
		if (req.headers["transfer-encoding"]) {
			headers["transfer-encoding"] = "chunked";
		}
		const upstream = request({
			// With no agent, the request goes over the channel.
			createConnection: () => channel,
			method: req.method,
			path,
			headers,
		});
		upstream.on("response", (answer) => {
			const status = answer.statusCode ?? 0;
			if (status < 200 || status > 599) {
				answer.destroy();
				return sendError(
					res,
					new HttpError(
						"bad_gateway",
						"The screen's WebDriverAgent sent an answer that isn't HTTP.",
					),
				);
			}
			res.writeHead(status, {
				...endToEnd(answer.headers),
				"x-content-type-options": "nosniff",
				"content-security-policy": "sandbox; default-src 'none'",
			});
			answer.pipe(res);
			// An answer cut off midway ends the agent's response too.
			answer.once("close", () => {
				if (!answer.complete) close();
			});
		});
		upstream.on("error", () => {
			if (res.headersSent) return close();
			sendError(
				res,
				new HttpError(
					"bad_gateway",
					"The screen's WebDriverAgent closed the connection.",
				),
			);
		});
		req.pipe(upstream);
	};

	const appLimits = { ...APP_LIMITS, ...opts.appLimits };
	const requestMs = opts.requestMs ?? 300_000;
	/** Each request's time limit, which an app upload replaces with its own. */
	const requestTimers = new WeakMap<IncomingMessage, NodeJS.Timeout>();
	/** Screens with an app upload in progress. */
	const installing = new Set<string>();

	/** PUT /runs/:id/screens/:screenId/app (ADR 0037). */
	const installApp = async (
		req: IncomingMessage,
		res: ServerResponse,
		runId: string,
		screenId: string,
	) => {
		// An answer before the end leaves the rest of the upload unread.
		res.setHeader("connection", "close");
		authorize(req, "app", runId, screenId);
		const screen = farm.getScreen(screenId);
		const type =
			screen &&
			(APP_TYPES as Record<string, string | undefined>)[screen.driver];
		if (!screen || !type) {
			throw new HttpError(
				"not_found",
				"Only iOS and Android screens take an app.",
			);
		}
		const run = farm.getRun(runId);
		if (!run || isTerminal(run) || screen.state !== "live") {
			throw new FarmError("invalid_state");
		}
		if (req.headers["content-type"] !== type) {
			throw badRequest(`This screen takes its app as ${type}.`);
		}
		const header = req.headers["content-length"];
		const length = Number(header);
		if (header === undefined || !Number.isSafeInteger(length) || length < 0) {
			throw badRequest("The upload needs a Content-Length.");
		}
		if (length > appLimits.maxBytes) {
			throw new HttpError("payload_too_large", "The app is larger than 1 GiB.");
		}
		if (installing.has(screenId)) {
			throw new HttpError(
				"invalid_state",
				"The screen is installing another app.",
			);
		}
		if (!opts.install) {
			throw new HttpError("bad_gateway", "The device host can't be reached.");
		}
		installing.add(screenId);
		clearTimeout(requestTimers.get(req));
		const abort = new AbortController();
		let why: HttpError | undefined;
		const stop = (err: HttpError) => {
			why ??= err;
			abort.abort();
		};
		const timer = setTimeout(
			() =>
				stop(
					new HttpError(
						"install_timeout",
						"The upload and install took more than 10 minutes.",
					),
				),
			appLimits.totalMs,
		);
		// The upload is activity, and the run ending stops it.
		const forget = runtime.trackPipe(runId, () =>
			stop(new HttpError("invalid_state", "The run ended.")),
		);
		res.once("close", () => {
			if (!res.writableFinished) abort.abort();
		});
		try {
			const answer = await opts
				.install(screenId, req, { type, length }, abort.signal)
				.catch(() => {
					throw (
						why ??
						new HttpError("bad_gateway", "The device host can't be reached.")
					);
				});
			if (answer.status === 204) return void res.writeHead(204).end();
			const code = HOST_ANSWERS[answer.status] ?? "bad_gateway";
			throw new HttpError(
				code,
				code === "bad_gateway" || !answer.message
					? "The device host couldn't install the app."
					: answer.message,
			);
		} finally {
			clearTimeout(timer);
			forget();
			installing.delete(screenId);
		}
	};

	/** The answer when a screen's browser can't be reached. */
	const badGateway = () =>
		new HttpError(
			"bad_gateway",
			"The screen's browser refused the connection.",
		);

	/**
	 * WS /cdp and /pw: connects to the screen's internal socket (a web screen's
	 * DevTools pipe, ADR 0025, or a WebKit screen's `bind()` socket, ADR 0022),
	 * then accepts the upgrade and bridges messages.
	 */
	const upgradeBridge = (
		req: IncomingMessage,
		socket: Duplex,
		head: Buffer,
		run: string,
		socketPath: string,
	) => {
		const upstream = connect(socketPath);
		let connected = false;
		let closed = false;
		// After the upgrade the WebSocket owns `socket`, so destroying it closes both.
		const close = () => {
			if (closed) return;
			closed = true;
			forget();
			upstream.destroy();
			socket.destroy();
		};
		const forget = runtime.trackPipe(run, close);
		socket.once("close", close);
		upstream.once("close", close);
		upstream.on("error", () => {
			if (connected || closed) return close();
			closed = true;
			forget();
			refuse(socket, badGateway());
		});
		upstream.once("connect", () => {
			connected = true;
			if (closed) return;
			agentWss.handleUpgrade(req, socket, head, (ws) => {
				// A malformed frame is an 'error', then a 'close' that runs close().
				ws.on("error", () => ws.terminate());
				bridge(ws, upstream);
			});
		});
	};

	/**
	 * WS /adb/:screenId?token=: the screen's adb, piped unfiltered over a
	 * channel to the device host (ADR 0034).
	 */
	const adb = async (
		req: IncomingMessage,
		socket: Duplex,
		head: Buffer,
		screenId: string,
		token: string,
	) => {
		const unreachable = new HttpError(
			"bad_gateway",
			"The screen's adb can't be reached.",
		);
		if (!opts.tunnel) throw unreachable;
		const channel = await opts.tunnel(screenId, "adb").catch(() => {
			throw unreachable;
		});
		let run: string;
		try {
			// The run may have ended while the channel opened.
			run = agentRun(token, screenId, "adb");
		} catch (err) {
			channel.destroy();
			throw err;
		}
		// The agent may have left, or half-closed, while the channel opened.
		if (socket.destroyed || !socket.readable) {
			channel.destroy();
			return void socket.destroy();
		}
		// The channel has no half-closed state, so the agent leaving closes it,
		// as does a handshake that fails.
		socket.once("close", () => channel.destroy());
		farm.touch(run);
		adbWss.handleUpgrade(req, socket, head, (ws) => {
			const forget = runtime.trackPipe(run, () => ws.terminate());
			// A malformed frame is an 'error', then a 'close' that ends the pipe.
			ws.on("error", () => ws.terminate());
			const agent = createWebSocketStream(ws);
			pipeline(agent, channel, agent, () => {
				forget();
				ws.terminate();
			});
		});
	};

	/**
	 * WS /cdp/:screenId?token=, /pw/:screenId?token= and /adb/:screenId?token=:
	 * authorizes the agent, then bridges it to the screen.
	 */
	const upgrade = async (
		req: IncomingMessage,
		socket: Duplex,
		head: Buffer,
	) => {
		socket.on("error", () => socket.destroy());
		const url = URL.parse(req.url ?? "/", "http://localhost");
		// The viewer socket takes its token in the first message, never the query.
		if (url?.pathname === "/ws") {
			return wss.handleUpgrade(req, socket, head, (ws) => viewers.connect(ws));
		}
		const match = url && /^\/(cdp|pw|adb)\/([^/]+)$/.exec(url.pathname);
		if (!url || !match) throw notFound();
		const [, route, screenId] = match;
		const token = url.searchParams.get("token") ?? "";
		// Each route speaks its screen's protocol: CDP, Playwright's or adb.
		const run = agentRun(token, screenId, route);
		if (route === "adb") return adb(req, socket, head, screenId, token);
		const driver = runtime.driverOf(screenId);
		if (!driver) throw new FarmError("invalid_state");
		upgradeBridge(req, socket, head, run, driver.connectUrl(screenId));
	};

	const server = createServer((req, res) => {
		// Until the whole body has come, even after the answer, unless the app upload takes it over (ADR 0049).
		const timer = setTimeout(() => {
			if (!req.complete) req.socket.destroy();
		}, requestMs);
		requestTimers.set(req, timer);
		const clear = () => clearTimeout(timer);
		req.once("end", clear);
		req.once("close", clear);
		handle(req, res).catch((err) => sendError(res, err));
	});
	server.on("upgrade", (req, socket, head) => {
		upgrade(req, socket, head).catch((err) => refuse(socket, err));
	});
	// Node's own limit covers every request of the server alike, so the one above replaces it.
	server.requestTimeout = 0;
	server.listen(config.port, opts.host);
	await once(server, "listening");
	runtime.start();
	viewers.start();

	const { port } = server.address() as AddressInfo;
	const host = opts.host ?? "localhost";
	let closing: Promise<void> | undefined;
	return {
		url: `http://${host}:${port}`,
		wsUrl: `ws://${host}:${port}`,
		runtime,
		viewers,
		shutdown: () => {
			closing ??= (async () => {
				const closed = once(server, "close");
				server.close();
				server.closeAllConnections();
				viewers.close();
				await runtime.shutdown();
				await closed;
			})();
			return closing;
		},
	};
}

/** A link's display name: optional text of at most 64 characters (ADR 0029). */
function parseName(name: unknown): string | undefined {
	if (name === undefined) return undefined;
	if (typeof name !== "string" || name.length > MAX_NAME) {
		throw badRequest(
			`a name must be a string of at most ${MAX_NAME} characters`,
		);
	}
	return name;
}

function parseRun(body: unknown): {
	targets: ScreenRequest[];
	label?: string;
} {
	const { targets, agent, pause_policy, label } = (body ?? {}) as Record<
		string,
		unknown
	>;
	if (
		agent !== undefined &&
		(agent as { type?: unknown } | null)?.type !== "external"
	) {
		throw badRequest('agent.type must be "external"');
	}
	if (pause_policy !== undefined && pause_policy !== "run") {
		throw badRequest('pause_policy must be "run"');
	}
	if (
		!Array.isArray(targets) ||
		targets.length === 0 ||
		targets.length > MAX_TARGETS
	) {
		throw badRequest(`targets must be an array of 1 to ${MAX_TARGETS} items`);
	}
	const parsed = targets.map((t: Record<string, unknown> | null) => {
		const { driver, pool, start_url, device: name } = t ?? {};
		if (typeof driver !== "string") {
			throw badRequest("each target needs a driver");
		}
		if (pool !== undefined && typeof pool !== "string") {
			throw badRequest("pool must be a string");
		}
		// An absolute URL always starts with its scheme, so it can't pose as a
		// Chromium flag.
		const startUrl =
			start_url === undefined
				? undefined
				: typeof start_url === "string"
					? URL.parse(start_url)?.href
					: undefined;
		if (start_url !== undefined && startUrl === undefined) {
			throw badRequest("start_url must be an absolute URL");
		}
		if (driver === "android" && start_url !== undefined) {
			throw badRequest("an android target takes no start_url");
		}
		if (driver === "android" && name !== undefined) {
			throw badRequest("an android target takes no device");
		}
		const device = typeof name === "string" ? findDevice(name) : undefined;
		if (name !== undefined && device === undefined) {
			throw badRequest(
				'device must be a name from Playwright\'s device list, such as "iPhone 15"',
			);
		}
		// WebKit, iOS and Android screens take a slot of their own pool, not of the web pool.
		const demand =
			driver === WEBKIT || Object.hasOwn(LABEL, driver)
				? { [`${driver}_slot`]: 1 }
				: undefined;
		return { driver, pool, startUrl, demand, device };
	});
	return { targets: parsed, label: parseName(label) };
}

const notFound = () => new HttpError("not_found", "No such route.");

/** The device host's answers to an app upload, as the server's codes. */
const HOST_ANSWERS: Record<number, ErrorCode | undefined> = {
	400: "bad_request",
	408: "install_timeout",
	409: "invalid_state",
	413: "payload_too_large",
	422: "install_failed",
};

/** Sends a viewer asset. Only flat names with a listed extension, so no traversal. */
async function asset(res: ServerResponse, name: string): Promise<void> {
	const ext = /^[a-z0-9-]+(\.[a-z]+)$/.exec(name)?.[1];
	const entry = ext === undefined ? undefined : ASSETS[ext];
	if (!entry) throw notFound();
	const [dir, type] = entry;
	const body = await readFile(new URL(`${dir}/${name}`, viewerRoot)).catch(
		() => {
			throw notFound();
		},
	);
	res.writeHead(200, {
		"content-type": type,
		"cache-control": "no-cache",
		"x-content-type-options": "nosniff",
	});
	res.end(body);
}

function bearer(req: IncomingMessage): string {
	const match = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
	return match?.[1] ?? "";
}

/** Reads a body of at most 64 KB as JSON. An empty body is `{}`. */
async function readJson(req: IncomingMessage): Promise<unknown> {
	const tooLarge = () =>
		new HttpError("payload_too_large", "Request bodies are limited to 64 KB.");
	const text = await new Promise<string>((resolve, reject) => {
		if (Number(req.headers["content-length"]) > MAX_BODY) {
			return reject(tooLarge());
		}
		const chunks: Buffer[] = [];
		let size = 0;
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size <= MAX_BODY) return chunks.push(chunk);
			req.pause();
			reject(tooLarge());
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString()));
		req.on("error", reject);
	});
	if (text === "") return {};
	try {
		return JSON.parse(text);
	} catch {
		throw badRequest("The body is not valid JSON.");
	}
}

function errorReply(err: unknown): { status: number; body: unknown } {
	let code: ErrorCode = "internal";
	let message = "Internal error.";
	if (err instanceof HttpError) {
		({ code, message } = err);
	} else if (err instanceof FarmError) {
		code = err.code;
		message = FARM_MESSAGES[err.code];
	} else {
		// Only the message: the error may carry raw request input.
		console.error(
			`internal error: ${err instanceof Error ? err.message : "unknown"}`,
		);
	}
	const status = ERROR_STATUS[code];
	return { status, body: { error: { code, message } } };
}

function send(res: ServerResponse, status: number, body: unknown): void {
	// An answer before the whole body came closes the connection, rather than reading the rest.
	const { headers, complete } = res.req;
	const hasBody =
		headers["transfer-encoding"] !== undefined ||
		Number(headers["content-length"] ?? 0) > 0;
	if (hasBody && !complete) res.setHeader("connection", "close");
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
}

/** Sends `parts` as one body, without copying them into one buffer. */
function sendBytes(res: ServerResponse, type: string, parts: Buffer[]): void {
	res.writeHead(200, {
		"content-type": type,
		"content-length": parts.reduce((n, part) => n + part.length, 0),
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
	});
	for (const part of parts) res.write(part);
	res.end();
}

function sendError(res: ServerResponse, err: unknown): void {
	if (res.headersSent) return void res.destroy();
	const { status, body } = errorReply(err);
	send(res, status, body);
}

/** Headers that belong to one connection, not to the request or answer (RFC 9110 §7.6.1). */
const HOP_BY_HOP = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"host",
]);

/** `headers` without the hop-by-hop ones, and without those that `connection` names. */
function endToEnd(headers: IncomingHttpHeaders): IncomingHttpHeaders {
	const named = String(headers.connection ?? "")
		.split(",")
		.map((h) => h.trim().toLowerCase());
	return Object.fromEntries(
		Object.entries(headers).filter(
			([name]) => !HOP_BY_HOP.has(name) && !named.includes(name),
		),
	);
}

/** Answers a refused upgrade with a plain HTTP error and closes the socket. */
function refuse(socket: Duplex, err: unknown): void {
	const { status, body } = errorReply(err);
	const json = JSON.stringify(body);
	socket.end(
		`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\n` +
			"Content-Type: application/json\r\n" +
			`Content-Length: ${Buffer.byteLength(json)}\r\n` +
			"Connection: close\r\n\r\n" +
			json,
		// No HTTP timeout covers an upgrade's socket, and a client may never close its side.
		() => socket.destroy(),
	);
}
