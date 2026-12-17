import type { Frame, InputEvent, ScreenPort } from "@screenfarm/core";

/** A running device screen, which `serve` drives (README.md#messages). */
export interface DeviceScreen {
	/** Starts or stops sending its frames. */
	stream(on: boolean): void;
	input(event: InputEvent): Promise<void>;
	stop(): Promise<void>;
	/** The loopback port number of a port the agent reaches through a channel, if it has it. */
	port?(name: ScreenPort): number | undefined;
	/** How it takes the agent's app, if it does (ADR 0037). */
	app?: ScreenApp;
}

/** How a screen takes the agent's app (ADR 0037). */
export interface ScreenApp {
	/** The upload's Content-Type: a zip of one `.app`, or an `.apk`. */
	type: "application/zip" | "application/vnd.android.package-archive";
	/** Installs the `.app` folder, or the `.apk` file, at `path`. */
	install(path: string, signal: AbortSignal): Promise<void>;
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
