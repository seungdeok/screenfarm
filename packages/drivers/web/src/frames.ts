import type { Readable } from "node:stream";

/** Chromium's own cap on a DevTools message is far below this. */
const MAX_MESSAGE = 256 * 1024 * 1024;

/**
 * Calls `onFrame` with each NUL-ended message read from `stream`, the framing
 * of `--remote-debugging-pipe`. A message over the cap destroys the stream.
 */
export function readFrames(
	stream: Readable,
	onFrame: (text: string) => void,
	max = MAX_MESSAGE,
): void {
	let parts: Buffer[] = [];
	let size = 0;
	stream.on("data", (chunk: Buffer) => {
		let start = 0;
		for (
			let end = chunk.indexOf(0);
			end !== -1;
			end = chunk.indexOf(0, start)
		) {
			parts.push(chunk.subarray(start, end));
			const text = Buffer.concat(parts).toString();
			parts = [];
			size = 0;
			start = end + 1;
			onFrame(text);
		}
		if (start < chunk.length) {
			size += chunk.length - start;
			if (size > max) return stream.destroy();
			parts.push(chunk.subarray(start));
		}
	});
}
