import { describe, expect, it } from "vitest";
import { Farm, type Pool, type TokenNeed } from "../src/index.js";

const HOUR = 60 * 60_000;
const web: Pool = { id: "web", capacity: { web_slot: 2 }, drivers: ["web"] };

/** A toy signature: any change to the data changes it. */
const sign = (d: string) => {
	let h = 5381;
	for (let i = 0; i < d.length; i++) h = (h * 33 + d.charCodeAt(i)) >>> 0;
	return h.toString(36);
};

function setup() {
	let t = 0;
	let n = 0;
	const farm = new Farm([web], {
		now: () => t,
		newId: () => `id${++n}`,
		sign,
		verify: (d, s) => sign(d) === s,
	});
	const run = () => {
		const { runId } = farm.submitRun({
			targets: [{ driver: "web" }, { driver: "web" }],
		});
		const [s1, s2] = farm.getRun(runId)?.screenIds ?? [];
		farm.screenLive(s1);
		farm.screenLive(s2);
		return { runId, s1, s2 };
	};
	return {
		farm,
		run,
		advance: (ms: number) => {
			t += ms;
		},
	};
}

const refused = (code: string) => expect.objectContaining({ code });
const payload = (token: string) => token.split(".")[1];
const claimsOf = (token: string) =>
	JSON.parse(
		atob(payload(token).replaceAll("-", "+").replaceAll("_", "/")),
	) as Record<string, unknown>;
const encode = (claims: unknown) =>
	btoa(JSON.stringify(claims))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replaceAll("=", "");

describe("tokens", () => {
	it("issues sf1.<claims>.<sig> with v, scope, run, screen, 24h expiry and a jti", () => {
		const { farm, run } = setup();
		const { runId, s1 } = run();
		const token = farm.issueToken("screen:control", runId, s1);
		expect(token).toMatch(/^sf1\.[A-Za-z0-9_-]+\.[^.]+$/);
		const claims = claimsOf(token);
		expect(claims).toEqual({
			v: 1,
			scp: "screen:control",
			run: runId,
			scr: s1,
			exp: 24 * HOUR,
			jti: expect.any(String),
		});
		expect(farm.authorize(token, { action: "run:read", runId })).toEqual(
			claims,
		);
	});

	it("never lets a token outlive notAfter", () => {
		const { farm, run } = setup();
		const { runId } = run();
		const exp = (notAfter?: number) =>
			claimsOf(farm.issueToken("run:admin", runId, undefined, { notAfter }))
				.exp;
		expect(exp(5 * HOUR)).toBe(5 * HOUR);
		expect(exp(48 * HOUR)).toBe(24 * HOUR);
		expect(exp()).toBe(24 * HOUR);
	});

	it("gives every token its own jti", () => {
		const { farm, run } = setup();
		const { runId } = run();
		const a = claimsOf(farm.issueToken("run:admin", runId));
		const b = claimsOf(farm.issueToken("run:admin", runId));
		expect(a.jti).not.toBe(b.jti);
	});

	const ALL: TokenNeed["action"][] = [
		"run:read",
		"needs_human",
		"resume",
		"complete",
		"cancel",
		"end",
		"link",
		"release",
		"input",
		"cdp",
		"recording",
		"log",
		"app",
	];
	/** Actions a token may take on a run that has ended. */
	const READS: TokenNeed["action"][] = ["run:read", "recording", "log"];
	const grants = {
		"run:admin": ALL,
		"screen:control": ["run:read", "input", "end"],
	} as const;

	for (const [scope, granted] of Object.entries(grants)) {
		it(`${scope} grants exactly ${granted.join(", ")}`, () => {
			const { farm, run } = setup();
			const { runId, s1 } = run();
			const token = farm.issueToken(
				scope as keyof typeof grants,
				runId,
				scope.startsWith("screen:") ? s1 : undefined,
			);
			farm.openScreen(s1, { jti: String(claimsOf(token).jti) });
			for (const action of ALL) {
				const need = { action, runId, screenId: s1 };
				if ((granted as readonly string[]).includes(action)) {
					expect(farm.authorize(token, need).scp).toBe(scope);
				} else {
					expect(() => farm.authorize(token, need)).toThrow(
						refused("forbidden"),
					);
				}
			}
		});
	}

	it("the admin scope covers every screen of the run, a control link only its own", () => {
		const { farm, run } = setup();
		const { runId, s1, s2 } = run();
		const admin = farm.issueToken("run:admin", runId);
		expect(() =>
			farm.authorize(admin, { action: "cdp", screenId: s2 }),
		).not.toThrow();
		const control = farm.issueToken("screen:control", runId, s1);
		const { jti } = claimsOf(control);
		farm.openScreen(s1, { jti: String(jti) });
		farm.openScreen(s2, { jti: String(jti) });
		expect(() =>
			farm.authorize(control, { action: "input", screenId: s2 }),
		).toThrow(refused("forbidden"));
		expect(() =>
			farm.authorize(control, { action: "input", screenId: s1 }),
		).not.toThrow();
	});

	it("a control link ends the run only while it has its screen open (ADR 0029)", () => {
		const { farm, run } = setup();
		const { runId, s1, s2 } = run();
		const mine = farm.issueToken("screen:control", runId, s1);
		const refusedLink = farm.issueToken("screen:control", runId, s1);
		const otherScreen = farm.issueToken("screen:control", runId, s2);
		farm.openScreen(s1, { jti: String(claimsOf(mine).jti) });
		for (const token of [refusedLink, otherScreen]) {
			expect(() => farm.authorize(token, { action: "end", runId })).toThrow(
				refused("forbidden"),
			);
		}
		expect(() => farm.authorize(mine, { action: "end", runId })).not.toThrow();
		// The admin token needs no screen.
		const admin = farm.issueToken("run:admin", runId);
		expect(() => farm.authorize(admin, { action: "end", runId })).not.toThrow();
	});

	it("screen actions need a screen of the token's run", () => {
		const { farm, run } = setup();
		const a = run();
		const b = run();
		const admin = farm.issueToken("run:admin", a.runId);
		expect(() => farm.authorize(admin, { action: "input" })).toThrow(
			refused("forbidden"),
		);
		expect(() =>
			farm.authorize(admin, { action: "cdp", screenId: b.s1 }),
		).toThrow(refused("forbidden"));
		expect(() =>
			farm.authorize(admin, {
				action: "recording",
				runId: a.runId,
				screenId: b.s1,
			}),
		).toThrow(refused("forbidden"));
		expect(() =>
			farm.authorize(admin, { action: "cdp", screenId: "nope" }),
		).toThrow(refused("forbidden"));
	});

	it("run actions need the runId they act on", () => {
		const { farm, run } = setup();
		const { runId } = run();
		const admin = farm.issueToken("run:admin", runId);
		for (const action of ["run:read", "cancel", "complete"] as const) {
			expect(() => farm.authorize(admin, { action })).toThrow(
				refused("forbidden"),
			);
		}
	});

	it("input needs the token's link to have the screen open", () => {
		const { farm, run } = setup();
		const { runId, s1 } = run();
		const mine = farm.issueToken("screen:control", runId, s1);
		const other = farm.issueToken("screen:control", runId, s1);
		const input = (token: string) =>
			farm.authorize(token, { action: "input", screenId: s1 });
		expect(() => input(mine)).toThrow(refused("forbidden"));
		farm.openScreen(s1, { jti: String(claimsOf(mine).jti) });
		expect(input(mine).jti).toBe(claimsOf(mine).jti);
		expect(() => input(other)).toThrow(refused("forbidden"));
	});

	it("carries a link's display name", () => {
		const { farm, run } = setup();
		const { runId, s1 } = run();
		const token = farm.issueToken("screen:control", runId, s1, {
			name: "앨리스 <b>",
		});
		expect(farm.claims(token)?.name).toBe("앨리스 <b>");
		expect(farm.claims(farm.issueToken("run:admin", runId))).not.toHaveProperty(
			"name",
		);
	});

	it("a token for one run is refused on another run", () => {
		const { farm, run } = setup();
		const a = run();
		const b = run();
		const admin = farm.issueToken("run:admin", a.runId);
		expect(() =>
			farm.authorize(admin, { action: "cancel", runId: b.runId }),
		).toThrow(refused("forbidden"));
		expect(() =>
			farm.authorize(admin, { action: "run:read", runId: b.runId }),
		).toThrow(refused("forbidden"));
	});

	it("expires after 24 hours, including exactly at exp", () => {
		const { farm, run, advance } = setup();
		const { runId } = run();
		const token = farm.issueToken("run:admin", runId);
		advance(24 * HOUR - 1);
		expect(() =>
			farm.authorize(token, { action: "run:read", runId }),
		).not.toThrow();
		advance(1);
		expect(() => farm.authorize(token, { action: "run:read", runId })).toThrow(
			refused("unauthorized"),
		);
	});

	it("rejects tampered claims and forged signatures", () => {
		const { farm, run } = setup();
		const { runId, s1 } = run();
		const token = farm.issueToken("screen:control", runId, s1);
		const [, , sig] = token.split(".");

		const escalated = encode({ ...claimsOf(token), scp: "run:admin" });
		const later = encode({ ...claimsOf(token), exp: 99 * HOUR });
		for (const forged of [
			`sf1.${escalated}.${sig}`,
			`sf1.${later}.${sig}`,
			`sf1.${escalated}.${sign(`sf1.${escalated}`)}x`,
			`sf1.${payload(token)}.${sig}x`,
			`sf1.${payload(token)}.`,
		]) {
			expect(() =>
				farm.authorize(forged, { action: "run:read", runId }),
			).toThrow(refused("unauthorized"));
		}
	});

	it("fails closed with unauthorized on malformed input", () => {
		const { farm, run } = setup();
		const { runId } = run();
		const token = farm.issueToken("run:admin", runId);
		const [, body, sig] = token.split(".");
		const signed = (p: string) => `sf1.${p}.${sign(`sf1.${p}`)}`;
		for (const bad of [
			"",
			"sf1",
			"sf1..",
			`sf2.${body}.${sig}`,
			`SF1.${body}.${sig}`,
			`sf1.${body}.${sig}.extra`,
			`sf1.${body}`,
			`.sf1.${body}.${sig}`,
			// signed but not valid base64url, JSON or claims
			signed("a"),
			signed("ab+/"),
			signed("ab=="),
			signed(encode("not json").slice(1)),
			signed(encode([])),
			signed(encode(null)),
			signed(encode({ ...claimsOf(token), v: 2 })),
			signed(encode({ ...claimsOf(token), scp: "root" })),
			signed(encode({ ...claimsOf(token), exp: "never" })),
			signed(encode({ ...claimsOf(token), run: 1 })),
			signed(encode({ ...claimsOf(token), jti: undefined })),
			signed(encode({ ...claimsOf(token), scp: "screen:control" })),
			// Scopes removed by ADR 0029.
			signed(encode({ ...claimsOf(token), scp: "run:view" })),
			signed(encode({ ...claimsOf(token), name: 5 })),
			`sf1.${"A".repeat(100_000)}.${sig}`,
			42 as unknown as string,
			undefined as unknown as string,
		]) {
			expect(() => farm.authorize(bad, { action: "run:read", runId })).toThrow(
				refused("unauthorized"),
			);
		}
	});

	it("terminal runs allow reads and refuse changes", () => {
		const { farm, run } = setup();
		const { runId, s1 } = run();
		const admin = farm.issueToken("run:admin", runId);
		farm.complete(runId);
		for (const action of READS) {
			expect(() =>
				farm.authorize(admin, { action, runId, screenId: s1 }),
			).not.toThrow();
		}
		// The app route checks the run's state itself, after the driver.
		for (const action of ALL.filter((a) => !READS.includes(a))) {
			const check = () =>
				farm.authorize(admin, { action, runId, screenId: s1 });
			if (action === "app") expect(check).not.toThrow();
			else expect(check).toThrow(refused("invalid_state"));
		}
	});

	it("a token for a dropped run gets run_not_found", () => {
		const { farm, run, advance } = setup();
		const { runId } = run();
		const view = farm.issueToken("run:admin", runId);
		farm.cancel(runId);
		advance(HOUR);
		farm.tick();
		expect(farm.getRun(runId)).toBeUndefined();
		expect(() => farm.authorize(view, { action: "run:read", runId })).toThrow(
			refused("run_not_found"),
		);
	});

	it("issuing refuses unknown runs and screens outside the run", () => {
		const { farm, run } = setup();
		const a = run();
		const b = run();
		expect(() => farm.issueToken("run:admin", "nope")).toThrow(
			refused("run_not_found"),
		);
		expect(() => farm.issueToken("screen:control", a.runId, b.s1)).toThrow(
			refused("forbidden"),
		);
		expect(() => farm.issueToken("screen:control", a.runId)).toThrow(
			refused("forbidden"),
		);
	});

	it("keeps non-ASCII ids intact", () => {
		let n = 0;
		const farm = new Farm([web], {
			now: () => 0,
			newId: () => `ü✓${++n}`,
			sign,
			verify: (d, s) => sign(d) === s,
		});
		const { runId } = farm.submitRun({ targets: [{ driver: "web" }] });
		const token = farm.issueToken("run:admin", runId);
		expect(token).toMatch(/^sf1\.[A-Za-z0-9_-]+\./);
		expect(farm.authorize(token, { action: "run:read", runId }).run).toBe(
			runId,
		);
	});
});

describe("Farm.claims", () => {
	it("returns the claims of a valid token without needing its run", () => {
		const { farm, run } = setup();
		const { runId, s1 } = run();
		const token = farm.issueToken("screen:control", runId, s1);
		expect(farm.claims(token)).toMatchObject({
			v: 1,
			scp: "screen:control",
			run: runId,
			scr: s1,
		});
	});

	it("returns undefined for a forged, malformed or expired token", () => {
		const { farm, run, advance } = setup();
		const { runId } = run();
		const token = farm.issueToken("run:admin", runId);
		expect(farm.claims(`${token}x`)).toBeUndefined();
		expect(farm.claims("sf1.e30.x")).toBeUndefined();
		expect(farm.claims("")).toBeUndefined();
		advance(24 * HOUR);
		expect(farm.claims(token)).toBeUndefined();
	});
});
