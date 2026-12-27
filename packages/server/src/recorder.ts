import { type ChildProcess, spawn } from "node:child_process";
import type { Frame, ScreenDriver } from "@screenfarm/core";

/**
 * A screen with no new frame this long gets its last one again. ffmpeg takes
 * a frame in, and times it, only when the next one comes, so a still screen
 * would otherwise hold its last frame back and record it late.
 */
const REPEAT_MS = 250;
/** How long cutting one screenshot from a recording may take. */
const SCREENSHOT_TIMEOUT_MS = 10_000;
/** How long a stopped screen's encoder gets to write out the rest. */
const STOP_TIMEOUT_MS = 10_000;
/**
 * ffmpeg reads piped images in blocks this big and waits for each to fill, so
 * every frame is padded to a whole number of them. JPEG decoders ignore bytes
 * after the image.
 */
const READ_BLOCK = 4096;

/**
 * H.264 at the frames' own timing, a keyframe every 2 seconds, as fragmented
 * MP4 on stdout. A frame of another size is scaled to the first one's.
 */
const ENCODE = [
	...["-hide_banner", "-loglevel", "error"],
	...["-f", "image2pipe", "-c:v", "mjpeg", "-use_wallclock_as_timestamps", "1"],
	...["-probesize", "32", "-analyzeduration", "0", "-fflags", "nobuffer"],
	...["-i", "pipe:0", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2"],
	...["-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency"],
	...["-pix_fmt", "yuv420p", "-fps_mode", "vfr"],
	...["-force_key_frames", "expr:gte(t,n_forced*2)", "-flush_packets", "1"],
	...["-f", "mp4", "-movflags", "frag_keyframe+empty_moov+default_base_moof"],
	"pipe:1",
];

interface Fragment {
	/** Where it starts in the video, in ms. */
	start: number;
	data: Buffer;
}

interface Recording {
	screenId: string;
	liveAt: number;
	stoppedAt?: number;
	/** The newest frame, as the driver sent it. */
	frame?: Frame;
	/** Its JPEG. */
	last?: Buffer;
	/** When it came. */
	frameAt?: number;
	/** When the first frame came, which is 0 in the video. */
	firstAt?: number;
	unsubscribe?: () => void;
	encoder?: ChildProcess;
	/** Resolves when the encoder has written everything and exited. */
	encoded?: Promise<void>;
	lastWriteAt: number;
	/** Encoder output not yet split into boxes. */
	pending: Buffer;
	/** `ftyp` and `moov`. */
	init: Buffer[];
	timescale?: number;
	moof?: Buffer;
	fragments: Fragment[];
	bytes: number;
}

/**
 * Keeps each screen's recording and newest frame in memory, from when it goes
 * live until its runs are removed (ADR 0040).
 */
export class Recorder {
	private readonly recordings = new Map<string, Recording>();
	private readonly ffmpeg?: string;
	private readonly now: () => number;
	private readonly maxBytes: number;
	private timer?: NodeJS.Timeout;
	/** Screenshots are cut one at a time: each is an ffmpeg. */
	private cutting: Promise<unknown> = Promise.resolve();
	private cutter?: ChildProcess;

	constructor(opts: {
		/** The ffmpeg to run. Without it, only the newest frame is kept. */
		ffmpeg?: string;
		now: () => number;
		/** The most a screen's recording keeps. At 0, only the newest frame is kept. */
		maxBytes: number;
	}) {
		this.ffmpeg = opts.maxBytes > 0 ? opts.ffmpeg : undefined;
		this.now = opts.now;
		this.maxBytes = opts.maxBytes;
	}

	/** Whether screens are recorded, not just their newest frame kept. */
	get available(): boolean {
		return this.ffmpeg !== undefined;
	}

	/** The bytes every recording kept takes. */
	get bytes(): number {
		let sum = 0;
		for (const rec of this.recordings.values()) {
			sum += rec.bytes;
			for (const box of rec.init) sum += box.length;
		}
		return sum;
	}

	start(): void {
		this.timer ??= setInterval(() => this.repeat(), REPEAT_MS);
	}

	/** Starts recording a screen that just went live. */
	live(screenId: string, driver: ScreenDriver): void {
		if (this.recordings.has(screenId)) return;
		const rec: Recording = {
			screenId,
			liveAt: this.now(),
			lastWriteAt: performance.now(),
			pending: Buffer.alloc(0),
			init: [],
			fragments: [],
			bytes: 0,
		};
		this.recordings.set(screenId, rec);
		if (this.ffmpeg) this.encode(screenId, rec, this.ffmpeg);
		rec.unsubscribe = driver.stream(screenId, (frame) => {
			const jpeg = Buffer.from(frame.data, "base64");
			rec.frame = frame;
			rec.last = jpeg;
			rec.frameAt = this.now();
			rec.firstAt ??= rec.frameAt;
			this.write(rec, jpeg);
		});
	}

	/** Stops recording the screen. What it recorded stays until `prune`. */
	async stop(screenId: string): Promise<void> {
		const rec = this.recordings.get(screenId);
		if (!rec || rec.stoppedAt !== undefined) return rec?.encoded;
		rec.stoppedAt = this.now();
		rec.unsubscribe?.();
		const { encoder } = rec;
		if (!encoder) return;
		// With no frame there is nothing to finish, and ffmpeg would call that an error.
		if (rec.firstAt === undefined) {
			encoder.kill("SIGKILL");
			return rec.encoded;
		}
		encoder.stdin?.end();
		const timer = setTimeout(() => {
			console.error(
				`screen ${screenId}'s recording didn't finish within ${STOP_TIMEOUT_MS / 1000} s, so it was stopped`,
			);
			encoder.kill("SIGKILL");
		}, STOP_TIMEOUT_MS);
		await rec.encoded;
		clearTimeout(timer);
	}

	/** Forgets every screen `keep` says no. */
	prune(keep: (screenId: string) => boolean): void {
		for (const [screenId, rec] of this.recordings) {
			if (keep(screenId)) continue;
			rec.unsubscribe?.();
			rec.encoder?.kill("SIGKILL");
			this.recordings.delete(screenId);
		}
	}

	/** The newest frame of a screen being recorded. */
	newest(screenId: string): Frame | undefined {
		const rec = this.recordings.get(screenId);
		return rec?.stoppedAt === undefined ? rec?.frame : undefined;
	}

	/** The screen's recording as the parts of one MP4, if it has any. */
	recording(screenId: string): Buffer[] | undefined {
		const rec = this.recordings.get(screenId);
		if (!rec || rec.fragments.length === 0) return undefined;
		return [...rec.init, ...rec.fragments.map((f) => f.data)];
	}

	/**
	 * The newest frame, or with `at` the frame `at` ms after the screen went
	 * live, cut from the recording.
	 */
	async screenshot(screenId: string, at?: number): Promise<Buffer | undefined> {
		const rec = this.recordings.get(screenId);
		if (!rec || at === undefined) return rec?.last;
		const end = (rec.stoppedAt ?? this.now()) - rec.liveAt;
		const { ffmpeg } = this;
		if (!ffmpeg || rec.firstAt === undefined || at > end) return undefined;
		// No frame came after `at`, so the newest one was on the screen then.
		if (rec.frameAt !== undefined && at >= rec.frameAt - rec.liveAt) {
			return rec.last;
		}
		const t = at - (rec.firstAt - rec.liveAt);
		const i = rec.fragments.findLastIndex((f) => f.start <= t);
		if (i === -1) return undefined;
		const mp4 = [...rec.init, rec.fragments[i].data];
		const ms = t - rec.fragments[i].start;
		const image = this.cutting.then(() =>
			cut(ffmpeg, mp4, ms, (proc) => {
				this.cutter = proc;
			}),
		);
		this.cutting = image;
		return image;
	}

	/** Stops every encoder and forgets everything. */
	close(): void {
		clearInterval(this.timer);
		this.cutter?.kill("SIGKILL");
		this.prune(() => false);
	}

	private encode(screenId: string, rec: Recording, ffmpeg: string): void {
		const encoder = spawn(ffmpeg, ENCODE, { stdio: "pipe" });
		rec.encoder = encoder;
		let errors = "";
		encoder.stderr.on("data", (chunk: Buffer) => {
			errors = (errors + chunk).slice(-1000);
		});
		encoder.stdout.on("data", (chunk: Buffer) => this.output(rec, chunk));
		// A write after the encoder died is not news: its exit says why.
		encoder.stdin.on("error", () => {});
		rec.encoded = new Promise((resolve) => {
			encoder.once("error", (err) => {
				console.error(`screen ${screenId} is not recorded: ${err.message}`);
				resolve();
			});
			encoder.once("close", (code, signal) => {
				if (code !== 0 && signal !== "SIGKILL") {
					console.error(
						`screen ${screenId} stopped recording (${code ?? signal}): ${errors.trim()}`,
					);
				}
				resolve();
			});
		});
	}

	/** Hands a frame to the encoder, unless it is behind: then the frame is skipped. */
	private write(rec: Recording, jpeg: Buffer): void {
		const stdin = rec.encoder?.stdin;
		if (!stdin?.writable || stdin.writableNeedDrain) return;
		stdin.write(jpeg);
		const pad = (READ_BLOCK - (jpeg.length % READ_BLOCK)) % READ_BLOCK;
		if (pad > 0) stdin.write(Buffer.alloc(pad));
		rec.lastWriteAt = performance.now();
	}

	private repeat(): void {
		const due = performance.now() - REPEAT_MS;
		for (const rec of this.recordings.values()) {
			if (rec.last && rec.stoppedAt === undefined && rec.lastWriteAt <= due) {
				this.write(rec, rec.last);
			}
		}
	}

	/** Splits the encoder's output into MP4 boxes and keeps them. */
	private output(rec: Recording, chunk: Buffer): void {
		rec.pending = Buffer.concat([rec.pending, chunk]);
		for (;;) {
			const size = boxSize(rec.pending);
			if (size === -1) {
				console.error(
					`screen ${rec.screenId} stopped recording: ffmpeg wrote something that isn't MP4`,
				);
				rec.encoder?.kill("SIGKILL");
				rec.pending = Buffer.alloc(0);
				return;
			}
			if (size === undefined || rec.pending.length < size) return;
			const box = Buffer.from(rec.pending.subarray(0, size));
			rec.pending = rec.pending.subarray(size);
			this.box(rec, box);
		}
	}

	private box(rec: Recording, box: Buffer): void {
		switch (box.toString("latin1", 4, 8)) {
			case "ftyp":
				rec.init.push(box);
				break;
			case "moov": {
				rec.init.push(box);
				const mdhd = path(box, "trak", "mdia", "mdhd");
				if (mdhd) rec.timescale = mdhd.readUInt32BE(mdhd[8] === 1 ? 28 : 20);
				break;
			}
			case "moof":
				rec.moof = box;
				break;
			case "mdat": {
				const tfdt = rec.moof && path(rec.moof, "traf", "tfdt");
				if (!rec.moof || !tfdt || !rec.timescale) return;
				const time =
					tfdt[8] === 1
						? Number(tfdt.readBigUInt64BE(12))
						: tfdt.readUInt32BE(12);
				const data = Buffer.concat([rec.moof, box]);
				rec.moof = undefined;
				rec.fragments.push({ start: (time / rec.timescale) * 1000, data });
				rec.bytes += data.length;
				while (rec.bytes > this.maxBytes && rec.fragments.length > 1) {
					rec.bytes -= rec.fragments.shift()?.data.length ?? 0;
				}
				break;
			}
		}
	}
}

/**
 * The size of the box at the start of `buf`, if its header is all there, or
 * -1 for a size no box this encoder writes can have.
 */
function boxSize(buf: Buffer): number | undefined {
	if (buf.length < 8) return undefined;
	const size = buf.readUInt32BE(0);
	if (size !== 1) return size >= 8 ? size : -1;
	if (buf.length < 16) return undefined;
	const large = Number(buf.readBigUInt64BE(8));
	return large >= 16 ? large : -1;
}

/** The box at `types` inside `box`, one level each. */
function path(box: Buffer, ...types: string[]): Buffer | undefined {
	let found: Buffer | undefined = box;
	for (const type of types) {
		const parent: Buffer = found;
		found = undefined;
		for (let at = 8; at + 8 <= parent.length; ) {
			const size = parent.readUInt32BE(at);
			if (size < 8) break;
			if (parent.toString("latin1", at + 4, at + 8) === type) {
				found = parent.subarray(at, at + size);
				break;
			}
			at += size;
		}
		if (!found) return undefined;
	}
	return found;
}

/** The frame `ms` into an MP4, as JPEG, or undefined if it is shorter. */
function cut(
	ffmpeg: string,
	mp4: Buffer[],
	ms: number,
	started: (proc: ChildProcess) => void,
): Promise<Buffer | undefined> {
	return new Promise((resolve) => {
		const proc = spawn(
			ffmpeg,
			[
				...["-hide_banner", "-loglevel", "error", "-i", "pipe:0"],
				...["-ss", (ms / 1000).toFixed(3), "-frames:v", "1"],
				...["-f", "image2", "-c:v", "mjpeg", "-q:v", "3", "pipe:1"],
			],
			{ stdio: "pipe", timeout: SCREENSHOT_TIMEOUT_MS },
		);
		started(proc);
		const out: Buffer[] = [];
		proc.stdout.on("data", (chunk: Buffer) => out.push(chunk));
		proc.stdin.on("error", () => {});
		proc.once("error", () => resolve(undefined));
		proc.once("close", (code) => {
			const image = Buffer.concat(out);
			resolve(code === 0 && image.length > 0 ? image : undefined);
		});
		for (const part of mp4) proc.stdin.write(part);
		proc.stdin.end();
	});
}
