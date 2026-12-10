import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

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

function checkKey(key: string, source: string): string {
	if (key.length < MIN_SECRET) {
		throw new Error(`${source} must be at least ${MIN_SECRET} characters`);
	}
	return key;
}

/**
 * SCREENFARM_API_KEY, else the file SCREENFARM_API_KEY_FILE names, else a key
 * generated once into ~/.screenfarm/api-key (ADR 0024). Never logs the key.
 */
function loadApiKey(
	env: Record<string, string | undefined>,
	log: (msg: string) => void,
): string {
	const { SCREENFARM_API_KEY: key, SCREENFARM_API_KEY_FILE: file } = env;
	if (key && file) {
		throw new Error(
			"Set SCREENFARM_API_KEY or SCREENFARM_API_KEY_FILE, not both",
		);
	}
	if (key) return checkKey(key, "SCREENFARM_API_KEY");
	if (file) {
		let content: string;
		try {
			content = readFileSync(file, "utf8");
		} catch (err) {
			// Only the code: the path may be a key set in the wrong variable.
			throw new Error(
				`The file in SCREENFARM_API_KEY_FILE can't be read (${(err as NodeJS.ErrnoException).code})`,
			);
		}
		return checkKey(content.trim(), "The key in SCREENFARM_API_KEY_FILE");
	}
	const dir = join(homedir(), ".screenfarm");
	const path = join(dir, "api-key");
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		// wx: create only, never overwrite a key that is already there.
		writeFileSync(path, secret(), { mode: 0o600, flag: "wx" });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
			throw new Error(
				`SCREENFARM_API_KEY is not set, and a generated key can't be kept in ${path}: ${(err as Error).message}. Set SCREENFARM_API_KEY or SCREENFARM_API_KEY_FILE.`,
			);
		}
	}
	log(
		`SCREENFARM_API_KEY is not set. Using the key in ${path}. Read it with: cat ${path} (with Docker Compose: docker compose exec screenfarm cat ${path})`,
	);
	return checkKey(
		readFileSync(path, "utf8").trim(),
		`The key in ${path} (delete the file to generate a new one)`,
	);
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
	const apiKey = loadApiKey(env, log);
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
