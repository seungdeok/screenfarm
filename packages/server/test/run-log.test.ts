import { describe, expect, it, vi } from "vitest";
import { MAX_LOG_ENTRIES } from "../src/run-log.js";
import { setup } from "./harness.js";

const HOUR = 60 * 60_000;

async function setupRun() {
	const t = await setup();
	const run = await t.running();
	const screenId: string = run.screens[0].id;
	const log = async (token: string = run.token, id: string = run.id) => {
		const res = await t.api("GET", `/runs/${id}/log`, { token });
		return { status: res.status, body: res.body };
	};
	/** The messages of the run's log, in order. */
	const messages = async () =>
		((await log()).body.entries as { kind: string; message: string }[]).map(
			(e) => `${e.kind}: ${e.message}`,
		);
	return { ...t, run, screenId, log, messages };
}

describe("GET /runs/:id/log (ADR 0040, ADR 0041)", () => {
	it("records the run's state changes, with the time of each", async () => {
		const { api, run, screenId, log, messages } = await setupRun();
		await api("POST", `/runs/${run.id}/needs-human`, {
			token: run.token,
			body: { reason: "enter the code" },
		});
		await api("POST", `/runs/${run.id}/complete`, { token: run.token });
		expect(await messages()).toEqual([
			"state: booting",
			"state: booting → running",
			`screen: screen ${screenId} is live`,
			"state: running → needs_human: enter the code",
			"state: needs_human → completed: the agent's program completed it",
			`screen: screen ${screenId} stopped`,
		]);
		const { entries } = (await log()).body;
		expect(entries[0].at).toBe(new Date(1_000_000).toISOString());
	});

	it("records who took a screen and when it went back to the agent", async () => {
		const { api, app, run, screenId, messages } = await setupRun();
		const { farm } = app.runtime;
		farm.openScreen(screenId, { jti: "j1", name: "Mina" });
		app.runtime.apply(farm.takeOver(screenId));
		await api("POST", `/runs/${run.id}/resume`, { token: run.token });
		expect(await messages()).toEqual(
			expect.arrayContaining([
				`person: Mina took screen ${screenId}`,
				`person: screen ${screenId} went back to the agent`,
			]),
		);
	});

	it("records the page's errors and a screen that exits", async () => {
		const { driver, screenId, run, becomes, messages } = await setupRun();
		driver.emitPage(screenId, {
			kind: "exception",
			message: "TypeError: x is undefined",
		});
		driver.emitPage(screenId, { kind: "network", message: "404 /logo.png" });
		driver.exits.get(screenId)?.(9);
		await becomes(run.id, run.token, "failed");
		expect(await messages()).toEqual(
			expect.arrayContaining([
				`exception: screen ${screenId}: TypeError: x is undefined`,
				`network: screen ${screenId}: 404 /logo.png`,
				`screen: screen ${screenId} exited with code 9`,
				`state: running → failed: screen ${screenId} failed`,
			]),
		);
		// A stopped screen reports nothing more.
		driver.emitPage(screenId, { kind: "console", message: "late" });
		expect((await messages()).join()).not.toContain("late");
	});

	it("records why a run ended", async () => {
		const { api, app, advance, submit, messages } = await setupRun();
		advance(10 * 60_000);
		app.runtime.tick();
		await vi.waitFor(async () =>
			expect(await messages()).toContain(
				"state: running → cancelled: nothing happened for 10 minutes",
			),
		);
		const other = (await submit()).body;
		await api("DELETE", `/runs/${other.id}`, { token: other.token });
		expect(
			app.runtime.log.entries(other.id).map((e) => e.message),
		).toContainEqual(
			expect.stringMatching(/ → cancelled: the agent's program cancelled it$/),
		);
	});

	it("records a screen that fails to start", async () => {
		const t = await setup();
		t.driver.failStart = true;
		const { body } = await t.submit();
		await t.becomes(body.id, body.token, "failed");
		const res = await t.api("GET", `/runs/${body.id}/log`, {
			token: body.token,
		});
		expect(res.body.entries.map((e: { message: string }) => e.message)).toEqual(
			expect.arrayContaining([
				`screen ${body.screens[0].id} failed to start: no chromium`,
			]),
		);
	});

	it("keeps the newest entries", async () => {
		const { driver, screenId, log } = await setupRun();
		for (let i = 0; i < MAX_LOG_ENTRIES + 5; i++) {
			driver.emitPage(screenId, { kind: "console", message: `n${i}` });
		}
		const { entries } = (await log()).body;
		expect(entries).toHaveLength(MAX_LOG_ENTRIES);
		expect(entries.at(-1).message).toBe(
			`screen ${screenId}: n${MAX_LOG_ENTRIES + 4}`,
		);
	});

	it("needs the run's admin token, also after the run ends, until it is removed", async () => {
		const { api, app, advance, submit, run, screenId, log } = await setupRun();
		const link = await api("POST", `/runs/${run.id}/links`, {
			token: run.token,
			body: { screen_id: screenId },
		});
		const control = link.body.url.split("#token=")[1];
		expect((await log(control)).status).toBe(403);
		expect((await log("nope")).status).toBe(401);
		const other = (await submit()).body;
		expect((await log(run.token, other.id)).status).toBe(403);
		await api("POST", `/runs/${run.id}/complete`, { token: run.token });
		expect((await log()).status).toBe(200);
		advance(HOUR);
		app.runtime.tick();
		await vi.waitFor(async () =>
			expect((await log()).body.error?.code).toBe("run_not_found"),
		);
		expect(app.runtime.log.entries(run.id)).toEqual([]);
	});
});
