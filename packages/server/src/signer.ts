import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FarmDeps } from "@screenfarm/core";

const sha256 = (s: string) => createHash("sha256").update(s).digest();

/** Constant-time string comparison for any lengths: compares SHA-256 digests. */
export const safeEqual = (a: string, b: string) =>
	timingSafeEqual(sha256(a), sha256(b));

/** `FarmDeps.sign`/`verify` as base64url(HMAC-SHA256(secret, data)). */
export function signer(secret: string): Pick<FarmDeps, "sign" | "verify"> {
	const sign = (data: string) =>
		createHmac("sha256", secret).update(data).digest("base64url");
	// Compares the canonical encoding, so a re-encoded signature can't pass.
	return { sign, verify: (data, sig) => safeEqual(sign(data), sig) };
}
