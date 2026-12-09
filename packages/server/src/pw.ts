import type { Socket } from "node:net";
import type { WebSocket } from "ws";

/** Above this many bytes queued for the agent, stop reading from the browser. */
export const HIGH_WATER = 4 * 1024 * 1024;
/** Playwright's own limit for one protocol message: a cap on what the browser sends. */
const MAX_PW_MESSAGE = 256 * 1024 * 1024;
/**
 * A cap on one agent message, which ws buffers whole. Commands are small; the
 * biggest is a file upload, which Playwright limits to 50 MB before base64.
 */
export const MAX_AGENT_MESSAGE = 72 * 1024 * 1024;
const NUL = Buffer.from([0]);

/**
 * Bridges an agent's WebSocket to a WebKit screen's `browser.bind()` socket
 * (ADR 0022): each WebSocket message goes to the socket ending in a NUL byte,
 * and each NUL-ended message from the socket goes back as one text message.
 * Both sides wait for the other to drain. Closing is up to the caller, except
 * that a bad message from either side starts it.
 */
export function bridge(
	ws: WebSocket,
	upstream: Socket,
	maxMessage = MAX_PW_MESSAGE,
): void {
	const resume = () => {
		if (upstream.isPaused() && ws.bufferedAmount <= HIGH_WATER) {
			upstream.resume();
		}
	};
	let partial: Buffer[] = [];
	let partialBytes = 0;
	upstream.on("data", (chunk: Buffer) => {
		let start = 0;
		for (
			let end = chunk.indexOf(0);
			end !== -1;
			end = chunk.indexOf(0, start)
		) {
			const tail = chunk.subarray(start, end);
			const message = partial.length ? Buffer.concat([...partial, tail]) : tail;
			start = end + 1;
			partial = [];
			partialBytes = 0;
			// Playwright sends UTF-8 JSON, so the bytes go out as a text frame as they are.
			ws.send(message, { binary: false }, resume);
		}
		if (start < chunk.length) {
			partialBytes += chunk.length - start;
			if (partialBytes > maxMessage) return upstream.destroy();
			partial.push(chunk.subarray(start));
		}
		if (ws.bufferedAmount > HIGH_WATER) upstream.pause();
	});
	let rejected = false;
	ws.on("message", (data: Buffer) => {
		if (rejected) return;
		// A NUL would end the message early and start another the agent didn't send.
		if (data.includes(0)) {
			rejected = true;
			return ws.close(1007, "NUL in message");
		}
		upstream.cork();
		upstream.write(data);
		const ok = upstream.write(NUL);
		upstream.uncork();
		// ws still emits messages it had already read after pause(), so wait once.
		if (!ok && !ws.isPaused) {
			ws.pause();
			upstream.once("drain", () => ws.resume());
		}
	});
}
