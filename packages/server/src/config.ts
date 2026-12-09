import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";

export interface Config {
	port: number;
	/** Base of every returned link, without a trailing slash. */
	publicUrl: string;
	apiKey: string;
	tokenSecret: string;
	/** Capacity of the default `web` pool. */
	maxWebScreens: number;
	/** Capacity of the `webkit` pool. 0 leaves the pool out. */
	maxWebkitScreens: number;
	chromiumPath: string;
	/** Parent of the per-start directory that holds the screens' browser profiles. */
	dataDir: string;
}

const MIN_SECRET = 32;
// 32 random bytes are 43 base64url characters.
const secret = () => randomBytes(MIN_SECRET).toString("base64url");

function int(name: string, value: string, min: number, max: number): number {
	const n = Number(value);
	if (!/^\d+$/.test(value) || n < min || n > max) {
		throw new Error(`${name} must be an integer from ${min} to ${max}`);
	}
	return n;
}

/** Reads the environment (docs/spec/SPEC.md#9-configuration). Throws on a bad value. */
export function loadConfig(
	env: Record<string, string | undefined>,
	log: (msg: string) => void = console.log,
): Config {
	const port = int("PORT", env.PORT || "8080", 0, 65535);
	const maxWebScreens = int(
		"MAX_WEB_SCREENS",
		env.MAX_WEB_SCREENS || "4",
		1,
		1000,
	);
	const maxWebkitScreens = int(
		"MAX_WEBKIT_SCREENS",
		env.MAX_WEBKIT_SCREENS || "0",
		0,
		1000,
	);
	const publicUrl = (env.PUBLIC_URL || `http://localhost:${port}`).replace(
		/\/+$/,
		"",
	);
	if (!/^https?:$/.test(URL.parse(publicUrl)?.protocol ?? "")) {
		throw new Error("PUBLIC_URL must be an http:// or https:// URL");
	}
	let apiKey = env.SCREENFARM_API_KEY;
	if (!apiKey) {
		apiKey = secret();
		log(`SCREENFARM_API_KEY is not set. Generated for this start: ${apiKey}`);
	} else if (apiKey.length < MIN_SECRET) {
		throw new Error(
			`SCREENFARM_API_KEY must be at least ${MIN_SECRET} characters`,
		);
	}
	const tokenSecret = env.TOKEN_SECRET || secret();
	if (Buffer.byteLength(tokenSecret) < MIN_SECRET) {
		throw new Error(`TOKEN_SECRET must be at least ${MIN_SECRET} bytes`);
	}
	return {
		port,
		publicUrl,
		apiKey,
		tokenSecret,
		maxWebScreens,
		maxWebkitScreens,
		chromiumPath: env.CHROMIUM_PATH || "chromium",
		dataDir: env.DATA_DIR || tmpdir(),
	};
}
