export type ResourceVector = Partial<Record<string, number>>;

export interface Pool {
	id: string;
	capacity: ResourceVector;
	drivers: string[];
}

export interface FarmDeps {
	now(): number;
	newId(): string;
	sign(data: string): string;
	verify(data: string, sig: string): boolean;
}

export type RunState =
	| "queued"
	| "reserving"
	| "booting"
	| "running"
	| "needs_human"
	| "completed"
	| "failed"
	| "cancelled"
	/** A person with a control link ended it (ADR 0027). */
	| "ended_by_human";

export type ScreenState =
	| "pending"
	| "booting"
	| "live"
	| "released"
	| "failed";

/** What a screen started as a device emulates (ADR 0023). */
export interface Device {
	/** The page size in CSS pixels. */
	viewport: { width: number; height: number };
	screen?: { width: number; height: number };
	deviceScaleFactor: number;
	userAgent: string;
	isMobile: boolean;
	hasTouch: boolean;
}

export interface ScreenRequest {
	driver: string;
	pool?: string;
	/** Defaults to `{ web_slot: 1 }`. */
	demand?: ResourceVector;
	startUrl?: string;
	/** Without one, the screen is a 1280×800 desktop. */
	device?: Device;
}

export interface Run {
	id: string;
	state: RunState;
	screenIds: string[];
	queuedAt: number;
	/** When the run started holding part of what it needs. */
	reservingSince?: number;
	lastActivityAt: number;
	endedAt?: number;
	/** Why it ended, for its log (ADR 0040). */
	endedBecause?: string;
	reason?: string;
	version: number;
}

/** What the API shows of a run (docs/spec/SPEC.md#8-httpws-api). */
export interface RunView {
	id: string;
	state: RunState;
	queue_position: number | null;
	reason: string | null;
	version: number;
	screens: { id: string; state: ScreenState; lease: Lease }[];
}

/** Who works on the screen: the agent, or a person since their first input (ADR 0029). */
export interface Lease {
	holder: "agent" | "human";
}

/** The control link that has the screen open: one person per screen (ADR 0029). */
export interface Occupant {
	/** The `jti` of its token. */
	subject: string;
	/** The link's display name. */
	name?: string;
	/** Set once its page closed: until then, only the same link can come back. */
	graceUntil?: number;
	/** When it opened the screen or last sent input: its page counts as the run's activity for 30 minutes after (ADR 0030). */
	activeAt: number;
}

export interface Screen {
	id: string;
	runIds: string[];
	driver: string;
	state: ScreenState;
	demand: ResourceVector;
	/** The pool the screen asked for. */
	pool?: string;
	/** The pool holding its resources, set when they are granted. */
	poolId?: string;
	startUrl?: string;
	device?: Device;
	lease: Lease;
	occupant?: Occupant;
}

export type Effect =
	| { type: "start_screen"; screenId: string }
	| { type: "stop_screen"; screenId: string }
	| { type: "run_changed"; runId: string }
	| { type: "run_dropped"; runId: string };

export interface Frame {
	/** Base64 JPEG. */
	data: string;
	metadata: {
		deviceWidth: number;
		deviceHeight: number;
		offsetTop: number;
		pageScaleFactor: number;
	};
}

export type InputEvent =
	| {
			kind: "mouse";
			type: "mousePressed" | "mouseReleased" | "mouseMoved";
			x: number;
			y: number;
			button: string;
			clickCount: number;
			modifiers: number;
	  }
	| { kind: "wheel"; x: number; y: number; deltaX: number; deltaY: number }
	| {
			kind: "key";
			type: "keyDown" | "keyUp";
			key: string;
			code: string;
			text?: string;
			modifiers: number;
	  }
	| { kind: "text"; text: string }
	/** The text an IME is composing; `text` commits it, `""` cancels it. */
	| { kind: "composition"; text: string };

/** Something a page of a screen did wrong, for its runs' logs (ADR 0041). */
export interface PageEvent {
	kind: "console" | "exception" | "crash" | "network" | "browser";
	message: string;
}

export interface ScreenDriver {
	/** `onPageEvent` gets what the screen's pages do wrong, from the start until it stops (ADR 0041). */
	start(
		screen: Screen,
		onExit: (code: number | null) => void,
		onPageEvent?: (event: PageEvent) => void,
	): Promise<void>;
	stop(screenId: string): Promise<void>;
	connectUrl(screenId: string): string;
	/** Returns a function that stops the stream. */
	stream(screenId: string, onFrame: (frame: Frame) => void): () => void;
	input(screenId: string, event: InputEvent): Promise<void>;
}

/** Whether the device host can run one kind of device screen, and why not. */
export type Availability =
	| { available: true }
	| { available: false; reason: string };

/** The first message the device host sends on a connection (ADR 0033). */
export interface Hello {
	type: "hello";
	ios: Availability;
	android: Availability;
	/** The host runs test screens, which show a test pattern instead of a device. */
	test?: true;
}

/** The device screens the device host runs, each its own driver and pool. */
export type DeviceKind = "ios" | "android";

/** A port of a device screen that the agent reaches through a channel. */
export type ScreenPort = "wda" | "adb";

/**
 * What either side sends about an open channel: it closed, or the sender
 * holds too many of its bytes (`pause`) and can take more again (`resume`).
 */
export type ChannelMessage = {
	type: "close" | "pause" | "resume";
	channel: number;
};

/**
 * What the server sends the device host after its hello
 * (packages/device-host/README.md#messages). `start`, `stop`, `input` and
 * `open` get an `ok` or an `error` with the same `id`.
 */
export type HostRequest =
	| {
			type: "start";
			id: number;
			screen: string;
			kind: DeviceKind;
			startUrl?: string;
	  }
	| { type: "stop"; id: number; screen: string }
	| { type: "input"; id: number; screen: string; event: InputEvent }
	/** Frames of the screen start (`on: true`) or stop. */
	| { type: "stream"; screen: string; on: boolean }
	/** Opens channel `channel` to the screen's `port`. Its bytes go in binary frames. */
	| {
			type: "open";
			id: number;
			screen: string;
			channel: number;
			port: ScreenPort;
	  }
	| ChannelMessage;

/** What the device host sends the server: its hello, then these. */
export type HostMessage =
	| Hello
	| { type: "ok"; id: number }
	| { type: "error"; id: number; message: string }
	| { type: "frame"; screen: string; frame: Frame }
	/** The screen stopped without a `stop`. */
	| { type: "exit"; screen: string; reason: string }
	| ChannelMessage;
