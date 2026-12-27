import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { FFMPEG, jpeg } from "./ffmpeg.js";
import { setup } from "./harness.js";

const HOUR = 60 * 60_000;

/** A real JPEG, so ffmpeg can encode it. */
const JPEG = jpeg("red");

async function setupRun(options: Parameters<typeof setup>[2] = {}) {
	const t = await setup(4, undefined, options);
	const run = await t.running();
	const screenId: string = run.screens[0].id;
	const get = async (path: string, token: string = run.token) => {
		const res = await fetch(`${t.app.url}/runs/${run.id}/screens/${path}`, {
			headers: { authorization: `Bearer ${token}` },
		});
		const body = Buffer.from(await res.arrayBuffer());
		const type = res.headers.get("content-type") ?? "";
		return {
			status: res.status,
			type,
			body,
			code: type.startsWith("application/json")
				? JSON.parse(body.toString()).error?.code
				: undefined,
		};
	};
	return { ...t, run, screenId, get };
}

describe("recordings and screenshots (ADR 0040)", () => {
	it("GET .../screenshot gives the screen's newest frame, or 404 before its first", async () => {
		const { driver, screenId, get } = await setupRun();
		expect(await get(`${screenId}/screenshot`)).toMatchObject({
			status: 404,
			code: "not_recorded",
		});
		driver.emit(screenId, { data: Buffer.from("first").toString("base64") });
		driver.emit(screenId, { data: Buffer.from("newest").toString("base64") });
		const res = await get(`${screenId}/screenshot`);
		expect(res).toMatchObject({ status: 200, type: "image/jpeg" });
		expect(res.body.toString()).toBe("newest");
	});

	it("needs the run's admin token and one of its screens", async () => {
		const { api, submit, run, screenId, get } = await setupRun();
		const link = await api("POST", `/runs/${run.id}/links`, {
			token: run.token,
			body: { screen_id: screenId },
		});
		const control = link.body.url.split("#token=")[1];
		expect((await get(`${screenId}/screenshot`, control)).status).toBe(403);
		expect((await get(`${screenId}/recording`, control)).status).toBe(403);
		expect((await get(`${screenId}/screenshot`, "nope")).status).toBe(401);
		const other = (await submit()).body;
		expect((await get(`${other.screens[0].id}/screenshot`)).status).toBe(403);
		expect((await get(`${screenId}/thumbnail`)).status).toBe(404);
	});

	it("refuses an `at` that isn't a non-negative integer", async () => {
		const { screenId, get } = await setupRun();
		for (const at of ["-1", "1.5", "x", ""]) {
			expect(await get(`${screenId}/screenshot?at=${at}`)).toMatchObject({
				status: 400,
				code: "bad_request",
			});
		}
	});

	it("without ffmpeg, a recording or a screenshot at a time gets 503 recording_unavailable", async () => {
		const { driver, screenId, get } = await setupRun();
		driver.emit(screenId);
		for (const path of ["recording", "screenshot?at=0"]) {
			expect(await get(`${screenId}/${path}`)).toMatchObject({
				status: 503,
				code: "recording_unavailable",
			});
		}
	});

	it("keeps an ended run's frames until the run is removed", async () => {
		const { api, app, advance, driver, run, screenId, get } = await setupRun();
		driver.emit(screenId);
		await api("POST", `/runs/${run.id}/complete`, { token: run.token });
		expect((await get(`${screenId}/screenshot`)).status).toBe(200);
		advance(HOUR);
		app.runtime.tick();
		expect(await get(`${screenId}/screenshot`)).toMatchObject({
			status: 404,
			code: "run_not_found",
		});
	});

	it("stops recording a screen when it stops or fails, and forgets it with its run", async () => {
		const { api, app, advance, driver, run, screenId, running } =
			await setupRun();
		// The recorder streams every live screen, watched or not.
		expect(driver.streams.get(screenId)?.size).toBe(1);
		driver.emit(screenId);
		await api("POST", `/runs/${run.id}/complete`, { token: run.token });
		await vi.waitFor(() => expect(driver.streams.has(screenId)).toBe(false));
		expect(await app.runtime.recorder.screenshot(screenId)).toBeDefined();
		advance(HOUR);
		app.runtime.tick();
		expect(await app.runtime.recorder.screenshot(screenId)).toBeUndefined();

		const other = await running();
		const otherScreen = other.screens[0].id;
		expect(driver.streams.has(otherScreen)).toBe(true);
		driver.exits.get(otherScreen)?.(1);
		await vi.waitFor(() => expect(driver.streams.has(otherScreen)).toBe(false));
	});

	it("stops every recording on shutdown", async () => {
		const { app, driver, screenId } = await setupRun();
		driver.emit(screenId);
		await app.shutdown();
		expect(driver.streams.has(screenId)).toBe(false);
		expect(await app.runtime.recorder.screenshot(screenId)).toBeUndefined();
	});

	it("with ffmpeg, records the screen as MP4 and cuts a screenshot from it", async () => {
		const { api, app, advance, driver, run, screenId, get } = await setupRun({
			ffmpeg: FFMPEG,
		});
		expect(await get(`${screenId}/recording`)).toMatchObject({
			status: 404,
			code: "not_recorded",
		});
		for (let i = 0; i < 10; i++) {
			driver.emit(screenId, { data: JPEG });
			await sleep(33);
		}
		// Ending the run stops the screen, and the encoder writes out the rest.
		await api("POST", `/runs/${run.id}/complete`, { token: run.token });
		const res = await vi.waitFor(
			async () => {
				const res = await get(`${screenId}/recording`);
				expect(res.status).toBe(200);
				return res;
			},
			{ timeout: 5000 },
		);
		expect(res.type).toBe("video/mp4");
		expect(res.body.toString("latin1", 4, 8)).toBe("ftyp");
		const kept = async () =>
			(await api("GET", "/healthz")).body.recording_bytes;
		expect(await kept()).toBeGreaterThanOrEqual(res.body.length);
		const shot = await get(`${screenId}/screenshot?at=0`);
		expect(shot).toMatchObject({ status: 200, type: "image/jpeg" });
		expect(shot.body.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
		advance(HOUR);
		app.runtime.tick();
		expect(await kept()).toBe(0);
	}, 15_000);

	it("with MAX_RECORDING_MIB=0, records nothing even with ffmpeg", async () => {
		const { driver, screenId, get } = await setupRun({
			ffmpeg: FFMPEG,
			maxRecordingBytes: 0,
		});
		driver.emit(screenId, { data: JPEG });
		expect(await get(`${screenId}/recording`)).toMatchObject({
			status: 503,
			code: "recording_unavailable",
		});
		expect((await get(`${screenId}/screenshot`)).status).toBe(200);
	});
});
