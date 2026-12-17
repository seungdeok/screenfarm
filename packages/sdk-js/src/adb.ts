/**
 * adb over an Android screen's `connect_url` (docs/spec/SPEC.md#8-httpws-api).
 * Node only, so it is its own entry point: `@screenfarm/sdk/adb`.
 */

import { once } from "node:events";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { pipeline } from "node:stream";
import { createWebSocketStream, WebSocket } from "ws";

export interface AdbTunnel {
	/** `127.0.0.1:<port>`, for `adb connect`. */
	address: string;
	/** Stops listening and drops every open adb connection. */
	close(): Promise<void>;
}

/**
 * Listens on a loopback port and passes each connection to `connectUrl`, an
 * Android screen's `connect_url`, over its own WebSocket. `adb` can't open a
 * WebSocket itself; with the tunnel, `adb connect <address>` makes the screen
 * an ordinary adb device for Appium, Maestro or plain adb. The URL carries the
 * run's admin token: use `wss:` unless the server is on localhost.
 *
 * adb shows a refused or dropped connection only as an `offline` device.
 * `onError` gets the reason, such as `Unexpected server response: 401` for a
 * wrong token or a run that has ended.
 */
export async function adbTunnel(
	connectUrl: string,
	opts: { onError?: (err: Error) => void } = {},
): Promise<AdbTunnel> {
	const url = new URL(connectUrl);
	if (url.protocol !== "ws:" && url.protocol !== "wss:") {
		throw new TypeError(`connect_url must be ws: or wss:, not ${url.protocol}`);
	}
	const open = new Set<Socket>();
	const server = createServer({ noDelay: true }, (socket) => {
		open.add(socket);
		socket.once("close", () => open.delete(socket));
		const ws = new WebSocket(url);
		// Registered before the stream's own listener, so the socket is still
		// open here unless adb left or `close()` dropped it.
		ws.once("error", (err) => {
			if (!socket.destroyed) opts.onError?.(err);
		});
		pipeline(socket, createWebSocketStream(ws), socket, () => {
			socket.destroy();
			ws.terminate();
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	server.on("error", (err) => opts.onError?.(err));
	const { port } = server.address() as AddressInfo;
	return {
		address: `127.0.0.1:${port}`,
		close: () =>
			new Promise((resolve) => {
				server.close(() => resolve());
				for (const socket of open) socket.destroy();
			}),
	};
}
