import type { Availability, Hello } from "@screenfarm/core";
import WebSocket from "ws";

const PING_MS = 30_000;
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
		v?.type === "hello" && isAvailability(v.ios) && isAvailability(v.android)
	);
};

const line = (name: string, a: Availability) =>
	`${name}: ${a.available ? "ready." : `not available. ${a.reason}`}`;

/**
 * Keeps one WebSocket open to the device host (ADR 0033), reconnecting with
 * backoff when it fails or closes. Logs each change in plain words, never the key.
 */
export function connectDeviceHost(opts: {
	url: string;
	key: string;
	log: Pick<Console, "log" | "error">;
	retryMs?: { first: number; max: number };
}): { close(): void } {
	const { first, max } = opts.retryMs ?? { first: 1000, max: 30_000 };
	const parsed = URL.parse(opts.url);
	const where = parsed ? `${parsed.protocol}//${parsed.host}` : opts.url;
	let ws: WebSocket | undefined;
	let delay = first;
	let retry: NodeJS.Timeout | undefined;
	let closed = false;
	let lastLine = "";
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
			return;
		}
		ws = socket;
		let connected = false;
		let failure = "";
		let ping: NodeJS.Timeout | undefined;
		let stable: NodeJS.Timeout | undefined;
		socket.on("open", () => {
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
		socket.on("message", (data) => {
			if (connected) return;
			let msg: unknown;
			try {
				msg = JSON.parse(String(data));
			} catch {}
			if (!isHello(msg)) {
				failure = `The device host at ${where} didn't say hello. Is DEVICE_HOST_URL the device host, and is it the same version as the server?`;
				return socket.terminate();
			}
			connected = true;
			stable = setTimeout(() => {
				delay = first;
			}, STABLE_MS);
			say(
				"log",
				`Connected to the device host at ${where}. ${line("iOS screens", msg.ios)} ${line("Android screens", msg.android)}`,
			);
		});
		socket.on("close", () => {
			clearInterval(ping);
			clearTimeout(stable);
			if (closed) return;
			say(
				"error",
				connected
					? `Lost the device host at ${where}. Reconnecting.`
					: failure ||
							`The device host at ${where} closed the connection. Trying again.`,
			);
			retry = setTimeout(connect, delay);
			delay = Math.min(delay * 2, max);
		});
	};
	connect();

	return {
		close() {
			closed = true;
			clearTimeout(retry);
			ws?.terminate();
		},
	};
}
