import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installApp } from "../src/app.js";
import { ScreenFarm, ScreenFarmError } from "../src/index.js";

const RUN = { id: "r1", token: "sf1.admin" };

interface Seen {
	method?: string;
	url?: string;
	headers: IncomingHttpHeaders;
	body: Buffer;
}

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0)) await close();
});

/** A server that answers every upload with `status` and `body`, and the folder of the files sent. */
async function scene(status = 204, body = "") {
	const seen: Seen[] = [];
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			seen.push({
				method: req.method,
				url: req.url,
				headers: req.headers,
				body: Buffer.concat(chunks),
			});
			res.writeHead(status, { "content-type": "application/json" }).end(body);
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	closers.push(() => new Promise((r) => server.close(r)));
	const dir = await mkdtemp(join(tmpdir(), "sf-sdk-app-"));
	closers.push(() => rm(dir, { recursive: true, force: true }));
	const sf = new ScreenFarm({
		baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		apiKey: "key",
	});
	return { sf, seen, dir };
}

describe("installApp", () => {
	it("sends an .apk or a .zip as it is, with its type and length", async () => {
		const { sf, seen, dir } = await scene();
		await writeFile(join(dir, "my.apk"), "an apk");
		await writeFile(join(dir, "My.zip"), "a zip");
		await installApp(sf, RUN, "s 1", join(dir, "my.apk"));
		await installApp(sf, RUN, "s1", join(dir, "My.zip"));
		expect(
			seen.map((s) => [
				s.method,
				s.url,
				s.headers.authorization,
				s.headers["content-type"],
				s.headers["content-length"],
				s.body.toString(),
			]),
		).toEqual([
			[
				"PUT",
				"/runs/r1/screens/s%201/app",
				"Bearer sf1.admin",
				"application/vnd.android.package-archive",
				"6",
				"an apk",
			],
			[
				"PUT",
				"/runs/r1/screens/s1/app",
				"Bearer sf1.admin",
				"application/zip",
				"5",
				"a zip",
			],
		]);
	});

	it.runIf(process.platform === "darwin")(
		"zips an .app folder with ditto, keeping the folder, and removes the zip",
		async () => {
			const { sf, seen, dir } = await scene();
			await mkdir(join(dir, "My.app"));
			await writeFile(join(dir, "My.app", "Info.plist"), "<plist/>");
			await installApp(sf, RUN, "s1", join(dir, "My.app"));
			const [{ headers, body }] = seen;
			expect(headers["content-type"]).toBe("application/zip");
			expect(body.subarray(0, 2).toString()).toBe("PK");
			expect(body.includes("My.app/Info.plist")).toBe(true);
		},
	);

	it("refuses a path that is none of those", async () => {
		const { sf, seen, dir } = await scene();
		await writeFile(join(dir, "my.ipa"), "x");
		await expect(
			installApp(sf, RUN, "s1", join(dir, "my.ipa")),
		).rejects.toThrow(TypeError);
		expect(seen).toEqual([]);
	});

	it("throws the server's error", async () => {
		const { sf, dir } = await scene(
			422,
			JSON.stringify({
				error: {
					code: "install_failed",
					message: "The device refused the app.",
				},
			}),
		);
		await writeFile(join(dir, "my.apk"), "an apk");
		const err = await installApp(sf, RUN, "s1", join(dir, "my.apk")).catch(
			(e) => e,
		);
		expect(err).toBeInstanceOf(ScreenFarmError);
		expect(err.code).toBe("install_failed");
		expect(err.status).toBe(422);
	});
});
