import type { FarmDeps } from "./types.js";

export const SCOPES = ["run:admin", "screen:control"] as const;
export type Scope = (typeof SCOPES)[number];

/** Screen scopes carry `scr`, run scopes don't. */
export const isScreenScope = (scp: Scope) => scp.startsWith("screen:");

export interface TokenClaims {
	v: 1;
	scp: Scope;
	run: string;
	scr?: string;
	exp: number;
	jti: string;
	/** The link's display name, chosen by whoever issued it (ADR 0029). */
	name?: string;
}

const PREFIX = "sf1";
const MAX_LENGTH = 4096;
const ALPHABET =
	"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export function encodeToken(deps: FarmDeps, claims: TokenClaims): string {
	// Escaping non-ASCII keeps the JSON one byte per char, so no UTF-8 step.
	const json = JSON.stringify(claims).replace(
		/[\u0080-￿]/g,
		(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
	const data = `${PREFIX}.${toBase64url(json)}`;
	return `${data}.${deps.sign(data)}`;
}

/** Returns the claims of a well-formed, correctly signed token, or undefined. */
export function decodeToken(
	deps: FarmDeps,
	token: unknown,
): TokenClaims | undefined {
	if (typeof token !== "string" || token.length > MAX_LENGTH) return;
	const parts = token.split(".");
	if (parts.length !== 3 || parts[0] !== PREFIX) return;
	const [, body, sig] = parts;
	if (!sig || !deps.verify(`${PREFIX}.${body}`, sig)) return;
	const json = fromBase64url(body);
	if (json === undefined) return;
	let c: Partial<Record<keyof TokenClaims, unknown>>;
	try {
		c = JSON.parse(json);
	} catch {
		return;
	}
	if (
		typeof c !== "object" ||
		c === null ||
		c.v !== 1 ||
		!SCOPES.includes(c.scp as Scope) ||
		typeof c.run !== "string" ||
		typeof c.exp !== "number" ||
		typeof c.jti !== "string" ||
		(c.name !== undefined && typeof c.name !== "string") ||
		(isScreenScope(c.scp as Scope)
			? typeof c.scr !== "string"
			: c.scr !== undefined)
	) {
		return;
	}
	return c as TokenClaims;
}

function toBase64url(s: string): string {
	let out = "";
	for (let i = 0; i < s.length; i += 3) {
		const n =
			(s.charCodeAt(i) << 16) |
			((s.charCodeAt(i + 1) || 0) << 8) |
			(s.charCodeAt(i + 2) || 0);
		const chars = Math.min(3, s.length - i) + 1;
		for (let j = 0; j < chars; j++) out += ALPHABET[(n >> (18 - 6 * j)) & 63];
	}
	return out;
}

function fromBase64url(s: string): string | undefined {
	if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) return;
	let out = "";
	for (let i = 0; i < s.length; i += 4) {
		const quad = s.slice(i, i + 4);
		let n = 0;
		for (let j = 0; j < 4; j++) {
			n = (n << 6) | (j < quad.length ? ALPHABET.indexOf(quad[j]) : 0);
		}
		for (let j = 0; j < quad.length - 1; j++) {
			out += String.fromCharCode((n >> (16 - 8 * j)) & 255);
		}
	}
	return out;
}
