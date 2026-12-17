import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Readable } from "node:stream";
import {
	type Availability,
	type DeviceKind,
	type Frame,
	type Hello,
	type HostMessage,
	type HostRequest,
	readChannelFrame,
	type ScreenDriver,
	type ScreenPort,
} from "@screenfarm/core";
import WebSocket from "ws";
import { Channel } from "./channel.js";

const PING_MS = 30_000;
/** How long the host has to say hello once the WebSocket is open. */
const HELLO_MS = 10_000;
/** How long the host has to answer each request (packages/device-host/README.md#messages). */
const ANSWER_MS: Record<"start" | "stop" | "input" | "open", number> = {
	start: 120_000,
	stop: 10_000,
	input: 10_000,
	open: 10_000,
};

/** How long a connection must stay up before the backoff starts over. */
const STABLE_MS = 30_000;

const isAvailability = (a: unknown): a is Availability => {
	const v = a as Partial<{ available: unknown; reason: unknown }> | null;
	return (
		v?.available === true ||
		(v?.available === false && typeof v.reason === "string")
	);
};

const isHello = (m: unknown): m is Hello => {
	const v = m as Partial<Record<keyof Hello, unknown>> | null;
	return (
		v?.type === "hello" &&
		isAvailability(v.ios) &&
		isAvailability(v.android) &&
		(v.test === undefined || v.test === true)
	);
};

const finite = (n: unknown): n is number => Number.isFinite(n);

/**
 * A message the host sends after hello, rebuilt from its known fields only,
 * so nothing else it sends reaches a viewer. Undefined if it is malformed.
 */
function parseMessage(m: unknown): Exclude<HostMessage, Hello> | undefined {
	// biome-ignore lint/suspicious/noExplicitAny: checked field by field below.
	const v = m as any;
	switch (v?.type) {
		case "ok":
			return finite(v.id) ? { type: "ok", id: v.id } : undefined;
		case "error":
			return finite(v.id) && typeof v.message === "string"
				? { type: "error", id: v.id, message: v.message }
				: undefined;
		case "exit":
			return typeof v.screen === "string" && typeof v.reason === "string"
				? { type: "exit", screen: v.screen, reason: v.reason }
				: undefined;
		case "close":
		case "pause":
		case "resume":
			return finite(v.channel)
				? { type: v.type, channel: v.channel }
				: undefined;
		case "frame": {
			const { data, metadata: d } = v.frame ?? {};
			if (
				typeof v.screen !== "string" ||
				typeof data !== "string" ||
				![
					d?.deviceWidth,
					d?.deviceHeight,
					d?.offsetTop,
					d?.pageScaleFactor,
				].every(finite)
			) {
				return undefined;
			}
			const { deviceWidth, deviceHeight, offsetTop, pageScaleFactor } = d;
			return {
				type: "frame",
				screen: v.screen,
				frame: {
					data,
					metadata: { deviceWidth, deviceHeight, offsetTop, pageScaleFactor },
				},
			};
		}
	}
}

/** Each kind of device screen, as a person reads it. */
export const LABEL: Record<DeviceKind, string> = {
	ios: "iOS",
	android: "Android",
};

const line = (name: string, a: Availability) =>
	`${name}: ${a.available ? "ready." : `not available. ${a.reason}`}`;

export interface DeviceHost {
	/** The hello of the first connection, or undefined if the first try failed. */
	firstHello: Promise<Hello | undefined>;
	/** The newest hello the host sent, kept while it is away, or undefined before the first. */
	hello(): Hello | undefined;
	/** The driver of one kind of screen, sending packages/device-host/README.md#messages. */
	driver(kind: DeviceKind): ScreenDriver;
	/** A stream of bytes to a live screen's port, through a channel (packages/device-host/README.md#channels). */
	tunnel(screenId: string, port: ScreenPort): Promise<Channel>;
	/** Sends an app to the host to install on a screen (ADR 0037). */
	install: InstallApp;
	close(): void;
}

/** The device host's answer to an app upload: its status and message. */
export interface InstallAnswer {
	status: number;
	message?: string;
}

export type InstallApp = (
	screenId: string,
	body: Readable,
	upload: { type: string; length: number },
	signal: AbortSignal,
) => Promise<InstallAnswer>;

/**
 * Keeps one WebSocket open to the device host (ADR 0033), reconnecting with
 * backoff when it fails or closes. Logs each change in plain words, never the key.
 */
export function connectDeviceHost(opts: {
	url: string;
	key: string;
	log: Pick<Console, "log" | "error">;
	retryMs?: { first: number; max: number };
}): DeviceHost {
	const { first, max } = opts.retryMs ?? { first: 1000, max: 30_000 };
	const parsed = URL.parse(opts.url);
	const where = parsed ? `${parsed.protocol}//${parsed.host}` : opts.url;
	let ws: WebSocket | undefined;
	let delay = first;
	let retry: NodeJS.Timeout | undefined;
	let closed = false;
	let lastLine = "";
	/** The socket once it said hello, until it closes. */
	let live: WebSocket | undefined;
	let nextId = 0;
	const waiting = new Map<number, (err?: Error) => void>();
	/** Screens asked to start and not stopped. `live` once the host said ok. */
	const screens = new Map<
		string,
		{ kind: DeviceKind; live: boolean; onExit(code: null): void }
	>();
	const streams = new Map<string, Set<(frame: Frame) => void>>();
	/** Open channels, by number. The server picks the numbers. */
	const channels = new Map<number, Channel>();
	let lastChannel = 0;
	let newest: Hello | undefined;
	let settleFirst: (hello: Hello | undefined) => void = () => {};
	const firstHello = new Promise<Hello | undefined>((resolve) => {
		settleFirst = resolve;
	});
	// The same failure every few seconds is one line, not hundreds.
	const say = (to: "log" | "error", text: string) => {
		if (text !== lastLine) opts.log[to](text);
		lastLine = text;
	};

	const connect = () => {
		let socket: WebSocket;
		try {
			socket = new WebSocket(opts.url, {
				headers: { authorization: `Bearer ${opts.key}` },
				handshakeTimeout: 10_000,
			});
		} catch (err) {
			say(
				"error",
				`Can't connect to the device host: ${(err as Error).message}. Check DEVICE_HOST_URL.`,
			);
			settleFirst(undefined);
			return;
		}
		ws = socket;
		let connected = false;
		let failure = "";
		let ping: NodeJS.Timeout | undefined;
		let stable: NodeJS.Timeout | undefined;
		let helloTimer: NodeJS.Timeout | undefined;
		socket.on("open", () => {
			// The socket answers pings by itself, so a host that never says hello would hold the start up forever.
			helloTimer = setTimeout(() => {
				failure = `The device host at ${where} connected but didn't say hello within ${HELLO_MS / 1000} seconds. Is DEVICE_HOST_URL the device host, and is it the same version as the server?`;
				socket.terminate();
			}, HELLO_MS);
			let alive = true;
			socket.on("pong", () => {
				alive = true;
			});
			ping = setInterval(() => {
				// A host that went away without closing (a sleeping Mac) stops answering.
				if (!alive) return socket.terminate();
				alive = false;
				socket.ping();
			}, PING_MS);
		});
		socket.on("unexpected-response", (_req, res) => {
			failure =
				res.statusCode === 401
					? `The device host at ${where} refused DEVICE_HOST_KEY. Give the server the same DEVICE_HOST_KEY the device host was started with.`
					: `The device host at ${where} answered with HTTP ${res.statusCode} instead of connecting. Check DEVICE_HOST_URL.`;
			socket.terminate();
		});
		socket.on("error", (err: NodeJS.ErrnoException) => {
			failure ||= `Can't reach the device host at ${where} (${err.code ?? err.message}). Is it running? Trying again.`;
		});
		socket.on("message", (data, binary) => {
			if (binary) {
				if (connected) bytes(data as Buffer);
				return;
			}
			let msg: unknown;
			try {
				msg = JSON.parse(String(data));
			} catch {}
			if (connected && isHello(msg)) {
				newest = msg;
				say(
					"log",
					`The device host at ${where} says: ${line("iOS screens", msg.ios)} ${line("Android screens", msg.android)}`,
				);
				return;
			}
			if (connected) return received(msg);
			if (!isHello(msg)) {
				failure = `The device host at ${where} didn't say hello. Is DEVICE_HOST_URL the device host, and is it the same version as the server?`;
				return socket.terminate();
			}
			clearTimeout(helloTimer);
			connected = true;
			live = socket;
			newest = msg;
			settleFirst(msg);
			stable = setTimeout(() => {
				delay = first;
			}, STABLE_MS);
			say(
				"log",
				`Connected to the device host at ${where}. ${line("iOS screens", msg.ios)} ${line("Android screens", msg.android)}${msg.test ? " Its screens are test screens: they show a test pattern, not a device." : ""}`,
			);
		});
		socket.on("close", () => {
			clearInterval(ping);
			clearTimeout(stable);
			clearTimeout(helloTimer);
			settleFirst(undefined);
			if (closed) {
				if (connected) lost();
				return;
			}
			say(
				"error",
				connected
					? `Lost the device host at ${where}. Reconnecting.`
					: failure ||
							`The device host at ${where} closed the connection. Trying again.`,
			);
			if (connected) lost();
			retry = setTimeout(connect, delay);
			delay = Math.min(delay * 2, max);
		});
	};
	/** Fails what waits for an answer and ends every screen: the host stops them when the socket closes. */
	const lost = () => {
		live = undefined;
		const gone = new Error(`Lost the device host at ${where}.`);
		// Without an error: a channel still opening has no reader to take one,
		// and its open fails with `gone` below.
		for (const channel of [...channels.values()]) channel.destroy();
		for (const settle of [...waiting.values()]) settle(gone);
		waiting.clear();
		const ended = [...screens].filter(([, s]) => s.live);
		screens.clear();
		for (const [id, s] of ended) {
			if (closed) continue;
			opts.log.error(
				`${LABEL[s.kind]} screen ${id} ended: the connection to the device host at ${where} dropped.`,
			);
			s.onExit(null);
		}
	};

	const received = (raw: unknown) => {
		const msg = parseMessage(raw);
		if (!msg) {
			say(
				"error",
				`The device host at ${where} sent a message the server can't read. Is it the same version as the server?`,
			);
			return;
		}
		switch (msg.type) {
			case "ok":
			case "error": {
				waiting.get(msg.id)?.(
					msg.type === "ok" ? undefined : new Error(msg.message),
				);
				return;
			}
			case "frame":
				for (const onFrame of streams.get(msg.screen) ?? []) onFrame(msg.frame);
				return;
			case "close":
			case "pause":
			case "resume":
				channels.get(msg.channel)?.message(msg);
				return;
			case "exit": {
				const screen = screens.get(msg.screen);
				if (!screen) return;
				screens.delete(msg.screen);
				opts.log.error(
					`${LABEL[screen.kind]} screen ${msg.screen} ended: ${msg.reason}`,
				);
				screen.onExit(null);
				return;
			}
		}
	};

	const send = (msg: HostRequest) => live?.send(JSON.stringify(msg));

	/** A binary frame from the host: bytes from a channel's port. */
	const bytes = (frame: Uint8Array) => {
		const read = readChannelFrame(frame);
		if (read) channels.get(read.channel)?.received(read.bytes);
	};

	const tunnel = async (screenId: string, port: ScreenPort) => {
		const socket = live;
		if (!socket || !screens.get(screenId)?.live) {
			throw new Error("The screen isn't live on the device host.");
		}
		lastChannel = (lastChannel % 0xffffffff) + 1;
		const number = lastChannel;
		const channel: Channel = new Channel(number, {
			send(frame, done) {
				if (socket.readyState !== WebSocket.OPEN) {
					return done(new Error(`Lost the device host at ${where}.`));
				}
				socket.send(frame, (err) => done(err ?? undefined));
			},
			tell(message) {
				if (live === socket) send(message);
			},
			closed() {
				if (channels.get(number) === channel) channels.delete(number);
			},
		});
		channels.set(number, channel);
		try {
			await request("open", (id) => ({
				type: "open",
				id,
				screen: screenId,
				channel: number,
				port,
			}));
		} catch (err) {
			// Tells the host too, in case its answer comes after all.
			channel.destroy();
			throw err;
		}
		return channel;
	};

	/** Sends the request `make` builds, and settles with the host's answer, or fails when it doesn't come in time. */
	const request = (
		type: keyof typeof ANSWER_MS,
		make: (id: number) => HostRequest,
	) =>
		new Promise<void>((done, fail) => {
			if (!live) {
				return fail(new Error(`The device host at ${where} isn't connected.`));
			}
			const id = ++nextId;
			const settle = (err?: Error) => {
				clearTimeout(timer);
				waiting.delete(id);
				if (err) fail(err);
				else done();
			};
			const timer = setTimeout(
				() =>
					settle(
						new Error(
							`The device host didn't answer within ${ANSWER_MS[type] / 1000} seconds.`,
						),
					),
				ANSWER_MS[type],
			);
			waiting.set(id, settle);
			send(make(id));
		});

	const driver = (kind: DeviceKind): ScreenDriver => ({
		async start(screen, onExit) {
			const entry = { kind, live: false, onExit };
			screens.set(screen.id, entry);
			try {
				await request("start", (id) => ({
					type: "start",
					id,
					screen: screen.id,
					kind,
					startUrl: screen.startUrl,
				}));
			} catch (err) {
				if (screens.get(screen.id) === entry) {
					screens.delete(screen.id);
					// The host may still start it after a late answer.
					send({ type: "stop", id: ++nextId, screen: screen.id });
				}
				throw err;
			}
			if (screens.get(screen.id) !== entry) {
				throw new Error("The screen was stopped while it started.");
			}
			entry.live = true;
		},
		async stop(screenId) {
			screens.delete(screenId);
			if (live && !closed) {
				await request("stop", (id) => ({ type: "stop", id, screen: screenId }));
			}
		},
		connectUrl() {
			throw new Error(`${LABEL[kind]} screens have no /cdp or /pw connection.`);
		},
		stream(screenId, onFrame) {
			const subs = streams.get(screenId) ?? new Set();
			streams.set(screenId, subs.add(onFrame));
			if (subs.size === 1) send({ type: "stream", screen: screenId, on: true });
			return () => {
				if (!subs.delete(onFrame) || subs.size > 0) return;
				streams.delete(screenId);
				send({ type: "stream", screen: screenId, on: false });
			};
		},
		input: (screenId, event) =>
			request("input", (id) => ({
				type: "input",
				id,
				screen: screenId,
				event,
			})),
	});

	/** PUT /screens/:screenId/app on the host's own port. */
	const install: InstallApp = (screenId, body, upload, signal) =>
		new Promise((resolve, reject) => {
			const url = new URL(
				`/screens/${encodeURIComponent(screenId)}/app`,
				opts.url.replace(/^ws/, "http"),
			);
			const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(
				url,
				{
					method: "PUT",
					signal,
					headers: {
						authorization: `Bearer ${opts.key}`,
						"content-type": upload.type,
						"content-length": upload.length,
					},
				},
			);
			req.on("error", reject);
			req.on("response", (res) => {
				let text = "";
				res.setEncoding("utf8");
				res.on("data", (d: string) => {
					// Its answers are short messages.
					if (text.length < 4096) text += d;
				});
				res.on("error", reject);
				res.on("end", () => {
					// The host may answer before it reads the whole upload.
					body.unpipe(req);
					const message = (() => {
						try {
							const m = (JSON.parse(text) as { message?: unknown }).message;
							return typeof m === "string" ? m : undefined;
						} catch {
							return undefined;
						}
					})();
					resolve({ status: res.statusCode ?? 0, message });
				});
			});
			body.pipe(req);
		});

	connect();

	return {
		firstHello,
		hello: () => newest,
		driver,
		tunnel,
		install,
		close() {
			closed = true;
			clearTimeout(retry);
			ws?.terminate();
		},
	};
}
