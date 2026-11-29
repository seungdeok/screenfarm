import { describe, expect, it } from "vitest";
import { safeEqual, signer } from "../src/signer.js";

describe("signer", () => {
	const { sign, verify } = signer("secret");

	it("verifies what it signed", () => {
		const sig = sign("sf1.payload");
		expect(sig).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(verify("sf1.payload", sig)).toBe(true);
	});

	it("rejects a single flipped byte in the data or the signature", () => {
		const sig = sign("sf1.payload");
		expect(verify("sf1.paylobd", sig)).toBe(false);
		for (let i = 0; i < sig.length; i++) {
			const flipped = `${sig.slice(0, i)}${sig[i] === "A" ? "B" : "A"}${sig.slice(i + 1)}`;
			expect(verify("sf1.payload", flipped)).toBe(false);
		}
	});

	it("rejects another secret, and signatures of any length without throwing", () => {
		expect(verify("sf1.payload", signer("other").sign("sf1.payload"))).toBe(
			false,
		);
		const sig = sign("sf1.payload");
		for (const bad of [
			"",
			"x",
			sig.slice(1),
			`${sig}A`,
			`${sig}=`,
			"é".repeat(43),
		]) {
			expect(verify("sf1.payload", bad)).toBe(false);
		}
	});
});

describe("safeEqual", () => {
	it("compares strings of any length", () => {
		expect(safeEqual("key", "key")).toBe(true);
		expect(safeEqual("key", "kez")).toBe(false);
		expect(safeEqual("key", "key-longer")).toBe(false);
		expect(safeEqual("", "key")).toBe(false);
	});
});
