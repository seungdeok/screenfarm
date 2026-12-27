import { createHash, timingSafeEqual } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm, statfs } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { DeviceScreen } from "./screen.js";
import { BadArchive, extractApp, MAX_WRITTEN } from "./unzip.js";

const GiB = 1024 ** 3;

/** The limits of ADR 0037. Tests make them smaller. */
export interface InstallLimits {
	maxBytes: number;
	/** From the request's start to its answer. */
	totalMs: number;
	/** For the install step itself. */
	installMs: number;
	/** An upload that gets less than `slowBytes` in any `slowMs` is stopped. */
	slowMs: number;
	slowBytes: number;
	/** Free disk that must be left beyond what installs in progress may use. */
	spareBytes: number;
}

export const LIMITS: InstallLimits = {
	maxBytes: GiB,
	totalMs: 10 * 60_000,
	installMs: 2 * 60_000,
	slowMs: 30_000,
	slowBytes: 1 << 20,
	spareBytes: 5 * GiB,
};

export interface InstallOptions {
	key: string;
	/** A screen that has started, and a signal that aborts once it stops. */
	find(
		screenId: string,
	): { screen: DeviceScreen; gone: AbortSignal } | undefined;
	/** Where uploads are kept while they install. Defaults to the system's temp folder. */
	tmp?: string;
	/** Free bytes on the disk of `tmp`. */
	free?(): Promise<number>;
	limits?: Partial<InstallLimits>;
	log?: (line: string) => void;
}

/** An answer to the upload other than 204. */
class Refusal extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

const sha256 = (s: string) => createHash("sha256").update(s).digest();

/**
 * `PUT /screens/:screenId/app`: takes the app's upload and installs it on the
 * screen (ADR 0037). Answers 204 once it is installed.
 */
export function installer(opts: InstallOptions) {
	const limits = { ...LIMITS, ...opts.limits };
	const tmp = opts.tmp ?? tmpdir();
	const free =
		opts.free ??
		(async () => {
			const s = await statfs(tmp);
			return s.bavail * s.bsize;
		});
	const log = opts.log ?? console.error;
	const installing = new Set<string>();
	/** Disk counted for the installs in progress. */
	let reserved = 0;

	const answer = (
		res: ServerResponse,
		status: number,
		message?: string,
	): void => {
		if (res.headersSent) return;
		// An early answer leaves the rest of the body unread.
		res.setHeader("connection", "close");
		if (message === undefined) {
			res.writeHead(status).end();
			return;
		}
		res
			.writeHead(status, { "content-type": "application/json" })
			.end(JSON.stringify({ message }));
	};

	return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const given = req.headers.authorization ?? "";
		if (!timingSafeEqual(sha256(given), sha256(`Bearer ${opts.key}`))) {
			return answer(res, 401, "Wrong DEVICE_HOST_KEY.");
		}
		const match = /^\/screens\/([^/]+)\/app$/.exec(req.url ?? "");
		if (!match || req.method !== "PUT")
			return answer(res, 404, "No such route.");
		let screenId: string;
		try {
			screenId = decodeURIComponent(match[1]);
		} catch {
			return answer(res, 404, "No such screen.");
		}
		const found = opts.find(screenId);
		if (!found) return answer(res, 404, "No such screen.");
		const { app } = found.screen;
		if (!app) return answer(res, 404, "That screen doesn't take apps.");
		if (req.headers["content-type"] !== app.type) {
			return answer(res, 400, `The app must be sent as ${app.type}.`);
		}
		const header = req.headers["content-length"];
		const length = Number(header);
		if (header === undefined || !Number.isSafeInteger(length) || length < 0) {
			return answer(res, 400, "The upload needs a Content-Length.");
		}
		if (length > limits.maxBytes) {
			return answer(res, 413, "The app is larger than 1 GiB.");
		}
		if (installing.has(screenId)) {
			return answer(res, 409, "That screen is installing an app already.");
		}
		// A zip may unpack to MAX_WRITTEN, and simctl copies that again (ADR 0049).
		const need =
			app.type === "application/zip"
				? length + 2 * MAX_WRITTEN
				: 4 * length + GiB;
		installing.add(screenId);
		reserved += need;
		const abort = new AbortController();
		const total = setTimeout(
			() =>
				abort.abort(
					new Refusal(408, "The upload and install took more than 10 minutes."),
				),
			limits.totalMs,
		);
		const gone = () => abort.abort(new Refusal(409, "The screen stopped."));
		found.gone.addEventListener("abort", gone);
		res.once("close", () => {
			if (!res.writableFinished)
				abort.abort(new Refusal(499, "The client left."));
		});
		let dir: string | undefined;
		/** The answer, sent once everything is cleaned up. */
		let reply: [number, string?] = [204];
		try {
			if ((await free()) - reserved < limits.spareBytes) {
				throw new Refusal(
					409,
					"The device host's disk is too full for another install.",
				);
			}
			dir = await mkdtemp(join(tmp, "screenfarm-app-"));
			// adb installs only a file whose name ends in .apk.
			const upload = join(
				dir,
				app.type === "application/zip" ? "upload.zip" : "upload.apk",
			);
			await receive(req, upload, limits, abort);
			let path = upload;
			if (app.type === "application/zip") {
				const out = join(dir, "app");
				path = join(out, await extractApp(upload, out, abort.signal));
			}
			const step = AbortSignal.any([
				abort.signal,
				AbortSignal.timeout(limits.installMs),
			]);
			await app.install(path, step).catch((err: Error) => {
				if (abort.signal.aborted) throw abort.signal.reason;
				if (step.aborted) {
					throw new Refusal(
						408,
						"Installing the app took more than 2 minutes.",
					);
				}
				log(`screen ${screenId}: installing its app failed: ${err.message}`);
				throw new Refusal(422, "The device refused the app.");
			});
		} catch (err) {
			const reason = abort.signal.aborted ? abort.signal.reason : err;
			if (reason instanceof BadArchive) {
				reply = [422, reason.message];
			} else if (reason instanceof Refusal) {
				reply = [reason.status, reason.message];
			} else {
				log(
					`screen ${screenId}: an upload failed: ${(reason as Error).message}`,
				);
				reply = [500, "The device host couldn't take the app."];
			}
		} finally {
			clearTimeout(total);
			found.gone.removeEventListener("abort", gone);
			if (dir) await rm(dir, { recursive: true, force: true });
			installing.delete(screenId);
			reserved -= need;
		}
		if (reply[0] === 499) res.destroy();
		else answer(res, ...reply);
	};
}

/** Writes the request's body to `file`, stopping an upload that slows to a crawl. */
async function receive(
	req: IncomingMessage,
	file: string,
	limits: InstallLimits,
	abort: AbortController,
): Promise<void> {
	let recent = 0;
	const slow = setInterval(() => {
		if (recent < limits.slowBytes) {
			abort.abort(
				new Refusal(408, "The upload got less than 1 MiB in 30 seconds."),
			);
		}
		recent = 0;
	}, limits.slowMs);
	const count = new Transform({
		transform(chunk: Buffer, _encoding, done) {
			recent += chunk.length;
			done(null, chunk);
		},
	});
	try {
		await pipeline(req, count, createWriteStream(file, { flags: "wx" }), {
			signal: abort.signal,
		});
	} finally {
		clearInterval(slow);
	}
}
