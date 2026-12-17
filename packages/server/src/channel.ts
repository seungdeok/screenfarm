import { Duplex } from "node:stream";
import {
	CHANNEL_MAX_HELD,
	CHANNEL_PAUSE_AT,
	type ChannelMessage,
	channelFrame,
	MAX_CHANNEL_BYTES,
} from "@screenfarm/core";

/** How a channel reaches the device host. */
export interface ChannelLink {
	/** Sends a binary frame and calls `done` once it is written. */
	send(frame: Uint8Array, done: (err?: Error) => void): void;
	tell(message: ChannelMessage): void;
	/** The channel is gone: forget its number. */
	closed(): void;
}

/** A channel to a device screen's port, as a stream (packages/device-host/README.md#channels). */
export class Channel extends Duplex {
	/** The host asked to pause: the write that waits for its resume. */
	private held: (() => void) | undefined;
	private paused = false;
	/** The host was asked to pause. */
	private asked = false;
	private hostClosed = false;

	constructor(
		readonly number: number,
		private readonly link: ChannelLink,
	) {
		// The channel has no half-closed state.
		super({ allowHalfOpen: false, readableHighWaterMark: CHANNEL_PAUSE_AT });
	}

	/** Bytes from the host. */
	received(bytes: Uint8Array): void {
		if (this.push(bytes)) return;
		if (this.readableLength > CHANNEL_MAX_HELD) {
			this.destroy();
		} else if (!this.asked) {
			this.asked = true;
			this.link.tell({ type: "pause", channel: this.number });
		}
	}

	/** A `close`, `pause` or `resume` from the host. */
	message(m: ChannelMessage): void {
		if (m.type === "close") {
			this.hostClosed = true;
			// Bytes already here still reach the reader; then both ways end.
			this.push(null);
		}
		this.paused = m.type === "pause";
		if (!this.paused) this.release();
	}

	/** Lets the write the host paused finish. */
	private release(): void {
		const held = this.held;
		this.held = undefined;
		held?.();
	}

	override _read(): void {
		if (!this.asked) return;
		this.asked = false;
		this.link.tell({ type: "resume", channel: this.number });
	}

	override _write(
		chunk: Buffer,
		_encoding: BufferEncoding,
		done: (err?: Error | null) => void,
	): void {
		// One frame at a time, so a large write never queues more than one.
		const send = (at: number) => {
			if (at >= chunk.length) return done();
			const bytes = chunk.subarray(at, at + MAX_CHANNEL_BYTES);
			this.link.send(channelFrame(this.number, bytes), (err) => {
				if (err) return done(err);
				const next = () => send(at + MAX_CHANNEL_BYTES);
				if (this.paused) this.held = next;
				else next();
			});
		};
		send(0);
	}

	override _destroy(
		err: Error | null,
		done: (err?: Error | null) => void,
	): void {
		this.release();
		if (!this.hostClosed) {
			this.link.tell({ type: "close", channel: this.number });
		}
		this.link.closed();
		done(err);
	}
}
