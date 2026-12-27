import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import {
	type ClientRequest,
	createServer,
	type IncomingMessage,
	request,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type InstallLimits, installer } from "../src/install.js";
import type { DeviceScreen, ScreenApp } from "../src/screen.js";
import { MAX_WRITTEN } from "../src/unzip.js";
import { zip } from "./zip.js";

const KEY = "k".repeat(32);
const GiB = 1024 ** 3;
const APP = zip([
	{ name: "My.app/" },
	{ name: "My.app/Info.plist", data: "<plist/>" },
]);

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0)) await close();
});

/** A host's app endpoint with two screens, s1 and s2, whose install is `install`. */
async function host(
	opts: {
		install?: ScreenApp["install"];
		limits?: Partial<InstallLimits>;
		free?: number;
		noApp?: boolean;
		type?: ScreenApp["type"];
	} = {},
) {
	const tmp = await mkdtemp(join(tmpdir(), "sf-install-"));
	closers.push(() => rm(tmp, { recursive: true, force: true }));
	const installed: string[] = [];
	const gone = new AbortController();
	const screen: DeviceScreen = {
		stream() {},
		async input() {},
		async stop() {},
		...(!opts.noApp && {
			app: {
				type: opts.type ?? "application/zip",
				install:
					opts.install ??
					(async (path) => {
						installed.push(path);
						expect(existsSync(join(path, "Info.plist"))).toBe(true);
					}),
			},
		}),
	};
	const find = vi.fn((id: string) =>
		id === "s1" || id === "s2" ? { screen, gone: gone.signal } : undefined,
	);
	const log = vi.fn();
	const handle = installer({
		key: KEY,
		find,
		tmp,
		free: async () => opts.free ?? 100 * 1024 ** 3,
		limits: opts.limits,
		log,
	});
	const server = createServer((req, res) => void handle(req, res));
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	closers.push(() => {
		server.closeAllConnections();
		server.close();
	});
	const { port } = server.address() as AddressInfo;
	/** Starts an upload; `body` undefined leaves it open. */
	const put = (
		body: Buffer | undefined,
		headers: Record<string, string | number> = {},
		path = "/screens/s1/app",
	) => {
		const req = request({
			host: "127.0.0.1",
			port,
			method: "PUT",
			path,
			headers: {
				authorization: `Bearer ${KEY}`,
				"content-type": "application/zip",
				...(body && { "content-length": body.length }),
				...headers,
			},
		});
		req.on("error", () => {});
		const answered = new Promise<{ status: number; body: string }>(
			(resolve) => {
				req.on("response", (res: IncomingMessage) => {
					let text = "";
					res.on("data", (d) => {
						text += d;
					});
					res.on("end", () =>
						resolve({ status: res.statusCode ?? 0, body: text }),
					);
				});
			},
		);
		if (body) req.end(body);
		return { req: req as ClientRequest, answered };
	};
	const leftovers = () => readdir(tmp);
	return { put, installed, gone, find, log, leftovers };
}

const message = (body: string) => JSON.parse(body).message;

describe("the app endpoint", () => {
	it("installs a zipped .app from a folder only its user can open, answers 204, and leaves nothing behind", async () => {
		let mode = 0;
		const h = await host({
			install: async (path) => {
				mode = (await stat(join(path, "../.."))).mode & 0o777;
				expect(path).toMatch(/My\.app$/);
			},
		});
		const { status } = await h.put(APP).answered;
		expect(status).toBe(204);
		expect(mode).toBe(0o700);
		expect(await h.leftovers()).toEqual([]);
	});

	it("checks the key before anything else", async () => {
		const h = await host();
		const { status } = await h.put(APP, { authorization: "Bearer nope" })
			.answered;
		expect(status).toBe(401);
		expect(h.find).not.toHaveBeenCalled();
	});

	it("refuses a screen it doesn't have, or one that takes no app", async () => {
		const h = await host();
		expect((await h.put(APP, {}, "/screens/nope/app").answered).status).toBe(
			404,
		);
		const n = await host({ noApp: true });
		expect((await n.put(APP).answered).status).toBe(404);
	});

	it("refuses another content type, a missing length, and more than the limit", async () => {
		const h = await host({ limits: { maxBytes: 10 } });
		const wrongType = await h.put(APP, {
			"content-type": "application/octet-stream",
		}).answered;
		expect(wrongType.status).toBe(400);
		const chunked = h.put(undefined, { "transfer-encoding": "chunked" });
		chunked.req.end(APP);
		expect((await chunked.answered).status).toBe(400);
		const big = await h.put(APP).answered;
		expect(big.status).toBe(413);
		expect(h.installed).toEqual([]);
	});

	it("answers 422 for a bad archive, and for an app the device refuses, keeping its output in the log", async () => {
		const bad = await host();
		const notZip = await bad.put(Buffer.from("not a zip")).answered;
		expect(notZip.status).toBe(422);
		expect(message(notZip.body)).toBe("The upload isn't a zip archive.");
		const refused = await host({
			install: async () => {
				throw new Error("simctl said /Users/someone/secret");
			},
		});
		const answer = await refused.put(APP).answered;
		expect(answer.status).toBe(422);
		expect(message(answer.body)).toBe("The device refused the app.");
		expect(refused.log).toHaveBeenCalledWith(
			expect.stringContaining("/Users/someone/secret"),
		);
		expect(await refused.leftovers()).toEqual([]);
	});

	it("takes one upload per screen at a time", async () => {
		let finish: (() => void) | undefined;
		const h = await host({
			install: () =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		});
		const first = h.put(APP);
		await vi.waitFor(() => expect(finish).toBeDefined());
		expect((await h.put(APP).answered).status).toBe(409);
		finish?.();
		expect((await first.answered).status).toBe(204);
	});

	it("refuses an upload when the disk would have less than the spare left", async () => {
		const h = await host({ free: 5 * 1024 ** 3 });
		const { status, body } = await h.put(APP).answered;
		expect(status).toBe(409);
		expect(message(body)).toMatch(/disk is too full/);
		expect(await h.leftovers()).toEqual([]);
	});

	it("reserves an upload, two unpacked apps at their cap, and the spare for a zip, on every screen", async () => {
		const finish: (() => void)[] = [];
		const room = 5 * GiB + APP.length + 2 * MAX_WRITTEN;
		const h = await host({
			free: room,
			install: () => new Promise<void>((resolve) => finish.push(resolve)),
		});
		const first = h.put(APP);
		await vi.waitFor(() => expect(finish).toHaveLength(1));
		const second = await h.put(APP, {}, "/screens/s2/app").answered;
		expect(second.status).toBe(409);
		expect(message(second.body)).toMatch(/disk is too full/);
		finish[0]();
		expect((await first.answered).status).toBe(204);
		const third = h.put(APP, {}, "/screens/s2/app");
		await vi.waitFor(() => expect(finish).toHaveLength(2));
		finish[1]();
		expect((await third.answered).status).toBe(204);
		const short = await host({ free: room - 1 });
		expect((await short.put(APP).answered).status).toBe(409);
	});

	it("reserves four times an APK's length plus 1 GiB, and the spare", async () => {
		const apk = Buffer.from("an apk");
		const type = "application/vnd.android.package-archive";
		const room = 5 * GiB + 4 * apk.length + GiB;
		const fits = await host({ type, free: room, install: async () => {} });
		expect(
			(await fits.put(apk, { "content-type": type }).answered).status,
		).toBe(204);
		const short = await host({ type, free: room - 1 });
		expect(
			(await short.put(apk, { "content-type": type }).answered).status,
		).toBe(409);
	});

	it("answers 404 for a screen id that isn't valid percent-encoding", async () => {
		const h = await host();
		const { status } = await h.put(APP, {}, "/screens/%E0/app").answered;
		expect(status).toBe(404);
		expect(h.find).not.toHaveBeenCalled();
	});

	it("stops an upload that is still going after the request's time limit", async () => {
		const h = await host({ limits: { totalMs: 100 } });
		const { req, answered } = h.put(undefined, {
			"content-length": APP.length,
		});
		req.write(APP.subarray(0, 10));
		const { status, body } = await answered;
		expect(status).toBe(408);
		expect(message(body)).toBe(
			"The upload and install took more than 10 minutes.",
		);
		await vi.waitFor(async () => expect(await h.leftovers()).toEqual([]));
	});

	it("stops an upload that slows to a crawl", async () => {
		const h = await host({ limits: { slowMs: 100, slowBytes: 1024 } });
		const { req, answered } = h.put(undefined, {
			"content-length": APP.length,
		});
		req.write(APP.subarray(0, 10));
		const { status, body } = await answered;
		expect(status).toBe(408);
		expect(message(body)).toMatch(/less than 1 MiB in 30 seconds/);
		await vi.waitFor(async () => expect(await h.leftovers()).toEqual([]));
	});

	it("stops an install that takes too long, and one whose screen stops", async () => {
		const aborted: unknown[] = [];
		const hang: ScreenApp["install"] = (_path, signal) =>
			new Promise((_, reject) =>
				signal.addEventListener("abort", () => {
					aborted.push(signal.reason);
					reject(signal.reason);
				}),
			);
		const slow = await host({ install: hang, limits: { installMs: 50 } });
		expect((await slow.put(APP).answered).status).toBe(408);
		const stopped = await host({ install: hang });
		const upload = stopped.put(APP);
		await vi.waitFor(() => expect(stopped.find).toHaveBeenCalled());
		await new Promise((r) => setTimeout(r, 50));
		stopped.gone.abort();
		const { status, body } = await upload.answered;
		expect(status).toBe(409);
		expect(message(body)).toBe("The screen stopped.");
		expect(aborted).toHaveLength(2);
		await vi.waitFor(async () => expect(await stopped.leftovers()).toEqual([]));
	});

	it("stops the install when the client leaves", async () => {
		let signal: AbortSignal | undefined;
		const h = await host({
			install: (_path, s) => {
				signal = s;
				return new Promise((_, reject) =>
					s.addEventListener("abort", () => reject(s.reason)),
				);
			},
		});
		const upload = h.put(APP);
		await vi.waitFor(() => expect(signal).toBeDefined());
		upload.req.destroy();
		await vi.waitFor(() => expect(signal?.aborted).toBe(true));
		await vi.waitFor(async () => expect(await h.leftovers()).toEqual([]));
	});
});
