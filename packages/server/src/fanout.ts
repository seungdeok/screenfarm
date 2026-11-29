import type { WebSocket } from "ws";

const MAX_BUFFERED = 1024 * 1024;

export type FrameSocket = Pick<WebSocket, "bufferedAmount" | "send">;

/**
 * Sends frames to viewers without letting a slow one queue them up: while a
 * socket has more than 1 MiB buffered, only its newest frame is kept.
 */
export class Fanout {
	private readonly pending = new Map<FrameSocket, string>();

	push(ws: FrameSocket, frame: string): void {
		if (ws.bufferedAmount > MAX_BUFFERED) {
			this.pending.set(ws, frame);
			return;
		}
		// Clearing the slot means an older frame can never follow this one.
		this.pending.delete(ws);
		ws.send(frame);
	}

	/** Sends each kept frame whose socket has drained. Called every 100ms. */
	flush(): void {
		for (const [ws, frame] of this.pending) {
			if (ws.bufferedAmount <= MAX_BUFFERED) this.push(ws, frame);
		}
	}

	forget(ws: FrameSocket): void {
		this.pending.delete(ws);
	}
}
