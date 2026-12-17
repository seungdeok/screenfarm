/**
 * The bytes of a channel between the server and the device host
 * (packages/device-host/README.md#channels).
 */

/** The longest WebSocket message either side takes. */
export const MAX_HOST_MESSAGE = 1 << 20;
/** The most bytes of a channel one binary frame carries. */
export const MAX_CHANNEL_BYTES = MAX_HOST_MESSAGE - 4;
/** Channels open to one screen at a time. */
export const MAX_SCREEN_CHANNELS = 16;
/** A side that holds more of a channel's bytes than this asks the other to pause. */
export const CHANNEL_PAUSE_AT = 1 << 20;
/** A side that holds more of a channel's bytes than this closes the channel. */
export const CHANNEL_MAX_HELD = 8 << 20;

/** A binary frame: the channel number, 4 bytes big-endian, then `bytes`. */
export function channelFrame(channel: number, bytes: Uint8Array): Uint8Array {
	const frame = new Uint8Array(4 + bytes.length);
	new DataView(frame.buffer).setUint32(0, channel);
	frame.set(bytes, 4);
	return frame;
}

/** The channel number and bytes of a binary frame, or undefined if it is too short. */
export function readChannelFrame(
	frame: Uint8Array,
): { channel: number; bytes: Uint8Array } | undefined {
	if (frame.length < 4) return undefined;
	const view = new DataView(frame.buffer, frame.byteOffset, 4);
	return { channel: view.getUint32(0), bytes: frame.subarray(4) };
}
