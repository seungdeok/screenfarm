import type { Frame, InputEvent } from "@screenfarm/core";

/** A running device screen, which `serve` drives (README.md#messages). */
export interface DeviceScreen {
	/** Starts or stops sending its frames. */
	stream(on: boolean): void;
	input(event: InputEvent): Promise<void>;
	stop(): Promise<void>;
}

/**
 * Starts a screen of one kind and resolves once it is ready. `onExit` says
 * why it stopped without a `stop`. When `signal` aborts, the start gives up
 * at once, leaves nothing running, and rejects.
 */
export type StartScreen = (
	id: string,
	startUrl: string | undefined,
	onFrame: (frame: Frame) => void,
	onExit: (reason: string) => void,
	signal: AbortSignal,
) => Promise<DeviceScreen>;
