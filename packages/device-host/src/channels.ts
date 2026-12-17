import { connect, type Socket } from "node:net";
import {
	CHANNEL_MAX_HELD,
	CHANNEL_PAUSE_AT,
	type ChannelMessage,
	channelFrame,
	MAX_SCREEN_CHANNELS,
	readChannelFrame,
	type ScreenPort,
} from "@screenfarm/core";
import type { WebSocket } from "ws";

interface Channel {
	screen: string;
	socket: Socket;
	/** Not read while the WebSocket holds too much to send. */
	busy: boolean;
	/** Not read because the server asked. */
	paused: boolean;
	/** The server was asked to pause. */
	asked: boolean;
}

/** How often a busy WebSocket is checked for room. */
const BUSY_CHECK_MS = 20;

/** The channels of one connection to the server (README.md#channels). */
export class Channels {
	private readonly open = new Map<number, Channel>();
	private busyCheck: NodeJS.Timeout | undefined;

	constructor(
		private readonly ws: WebSocket,
		private readonly tell: (message: ChannelMessage) => void,
	) {}

	/**
	 * Opens `channel` to `screen`'s port `name`, at `port` on loopback.
	 * Returns why it can't, or undefined once it is open.
	 */
	async connect(
		screen: string,
		channel: number,
		name: ScreenPort,
		port: number,
	): Promise<string | undefined> {
		if (!Number.isInteger(channel) || channel < 1 || channel > 0xffffffff) {
			return "A channel is a whole number from 1 to 4294967295.";
		}
		if (this.open.has(channel)) return "That channel is already open.";
		const used = [...this.open.values()].filter((c) => c.screen === screen);
		if (used.length >= MAX_SCREEN_CHANNELS) {
			return `That screen has ${MAX_SCREEN_CHANNELS} open channels already.`;
		}
		const socket = connect(port, "127.0.0.1");
		const c: Channel = {
			screen,
			socket,
			busy: false,
			paused: false,
			asked: false,
		};
		this.open.set(channel, c);
		const failure = await new Promise<string | undefined>((resolve) => {
			let error: Error | undefined;
			socket.on("error", (err) => {
				error = err;
			});
			socket.once("connect", () => resolve(undefined));
			socket.once("close", () =>
				resolve(
					error
						? `Can't reach the screen's ${name} port: ${error.message}`
						: "The channel was closed while it opened.",
				),
			);
		});
		if (failure) {
			if (this.open.get(channel) === c) this.open.delete(channel);
			return failure;
		}
		socket.on("data", (data: Buffer) => this.send(channel, c, data));
		socket.on("drain", () => {
			if (!c.asked) return;
			c.asked = false;
			this.tell({ type: "resume", channel });
		});
		socket.on("close", () => {
			if (this.open.get(channel) === c) this.close(channel, true);
		});
		return undefined;
	}

	/** A binary frame from the server: bytes for a channel's port. */
	received(frame: Uint8Array): void {
		const read = readChannelFrame(frame);
		const c = read && this.open.get(read.channel);
		if (!read || !c) return;
		c.socket.write(read.bytes);
		const held = c.socket.writableLength;
		if (held > CHANNEL_MAX_HELD) {
			this.close(read.channel, true);
		} else if (held > CHANNEL_PAUSE_AT && !c.asked) {
			c.asked = true;
			this.tell({ type: "pause", channel: read.channel });
		}
	}

	/** A `close`, `pause` or `resume` from the server. */
	message(m: ChannelMessage): void {
		const c = this.open.get(m.channel);
		if (!c) return;
		if (m.type === "close") {
			this.close(m.channel, false);
		} else {
			c.paused = m.type === "pause";
			this.flow(c);
		}
	}

	/** Closes the screen's channels and tells the server. */
	closeScreen(screen: string): void {
		for (const [channel, c] of [...this.open]) {
			if (c.screen === screen) this.close(channel, true);
		}
	}

	/** Closes every channel, as the connection closes. */
	closeAll(): void {
		for (const channel of [...this.open.keys()]) this.close(channel, false);
		clearInterval(this.busyCheck);
		this.busyCheck = undefined;
	}

	private close(channel: number, tell: boolean): void {
		const c = this.open.get(channel);
		if (!c) return;
		this.open.delete(channel);
		c.socket.destroy();
		if (tell) this.tell({ type: "close", channel });
	}

	private send(channel: number, c: Channel, data: Buffer): void {
		if (this.ws.readyState !== this.ws.OPEN) return;
		this.ws.send(channelFrame(channel, data));
		if (this.ws.bufferedAmount <= CHANNEL_PAUSE_AT) return;
		c.busy = true;
		this.flow(c);
		// Frames of the screens share the WebSocket, so its room is checked
		// for every busy channel rather than on one channel's sends.
		this.busyCheck ??= setInterval(() => {
			if (this.ws.bufferedAmount > CHANNEL_PAUSE_AT) return;
			clearInterval(this.busyCheck);
			this.busyCheck = undefined;
			for (const busy of this.open.values()) {
				busy.busy = false;
				this.flow(busy);
			}
		}, BUSY_CHECK_MS);
	}

	/** Reads the channel's port unless it is busy or paused. */
	private flow(c: Channel): void {
		if (c.busy || c.paused) c.socket.pause();
		else c.socket.resume();
	}
}
