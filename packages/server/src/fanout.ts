import type { WebSocket } from "ws";

const MAX_BUFFERED = 1024 * 1024;

export type FrameSocket = Pick<WebSocket, "bufferedAmount" | "send">;

/**
 * Sends frames to viewers without letting a slow one queue them up: while a
 * socket has more than 1 MiB buffered, only the newest frame of each screen is
 * kept for it.
 */
export class Fanout {
	/** Per socket, the newest unsent frame of each screen. */
	private readonly pending = new Map<FrameSocket, Map<string, string>>();

	push(ws: FrameSocket, screenId: string, frame: string): void {
		const slots = this.pending.get(ws);
		if (ws.bufferedAmount > MAX_BUFFERED) {
			const kept = slots ?? new Map<string, string>();
			this.pending.set(ws, kept.set(screenId, frame));
			return;
		}
		// Clearing the slot means an older frame can never follow this one.
		slots?.delete(screenId);
		if (slots?.size === 0) this.pending.delete(ws);
		ws.send(frame);
	}

	/** Sends the kept frames of every socket that has drained. Called every 100ms. */
	flush(): void {
		for (const [ws, slots] of this.pending) {
			for (const [screenId, frame] of slots) {
				if (ws.bufferedAmount > MAX_BUFFERED) break;
				this.push(ws, screenId, frame);
			}
		}
	}

	forget(ws: FrameSocket): void {
		this.pending.delete(ws);
	}
}
