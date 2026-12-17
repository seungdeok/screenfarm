import { randomBytes } from "node:crypto";
import {
	linkSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export interface Config {
	port: number;
	/**
	 * Base of every returned link, without a trailing slash. Unset, links use
	 * the address each request came in on (ADR 0026).
	 */
	publicUrl?: string;
	apiKey: string;
	tokenSecret: string;
	/** Capacity of the default `web` pool. */
	maxWebScreens: number;
	/** Capacity of the `webkit` pool. 0 leaves the pool out. */
	maxWebkitScreens: number;
	chromiumPath: string;
	/** Parent of the per-start directory that holds the screens' browser profiles. */
	dataDir: string;
	/** The device host (ADR 0033), there only when DEVICE_HOST_URL is set. */
	deviceHost?: { url: string; key: string };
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
	const tmp = `${path}.${process.pid}.tmp`;
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		// Write a temporary file and link it into place: the key file appears
		// whole or not at all, and a key already there is never replaced.
		// A crash can leave the temporary file, and the pid repeats in a container.
		rmSync(tmp, { force: true });
		writeFileSync(tmp, secret(), { mode: 0o600, flag: "wx" });
		linkSync(tmp, path);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
			throw new Error(
				`SCREENFARM_API_KEY is not set, and a generated key can't be kept in ${path}: ${(err as Error).message}. Set SCREENFARM_API_KEY or SCREENFARM_API_KEY_FILE.`,
			);
		}
	} finally {
		rmSync(tmp, { force: true });
	}
	if (statSync(path).mode & 0o077) {
		throw new Error(
			`${path} can be read by other users. Run chmod 600 ${path}, or delete it to generate a new key.`,
		);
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
	const publicUrl = env.PUBLIC_URL?.replace(/\/+$/, "") || undefined;
	if (
		env.PUBLIC_URL &&
		!/^https?:$/.test(URL.parse(publicUrl ?? "")?.protocol ?? "")
	) {
		throw new Error("PUBLIC_URL must be an http:// or https:// URL");
	}
	const apiKey = loadApiKey(env, log);
	const tokenSecret = env.TOKEN_SECRET || secret();
	if (Buffer.byteLength(tokenSecret) < MIN_SECRET) {
		throw new Error(`TOKEN_SECRET must be at least ${MIN_SECRET} bytes`);
	}
	let deviceHost: Config["deviceHost"];
	if (env.DEVICE_HOST_URL) {
		const url = URL.parse(env.DEVICE_HOST_URL);
		if (!/^wss?:$/.test(url?.protocol ?? "") || url?.hash) {
			throw new Error(
				"DEVICE_HOST_URL must be a ws:// or wss:// URL without a #fragment",
			);
		}
		if (!env.DEVICE_HOST_KEY) {
			throw new Error(
				"DEVICE_HOST_URL is set, so DEVICE_HOST_KEY must be too: the key the device host was started with",
			);
		}
		deviceHost = {
			url: env.DEVICE_HOST_URL,
			key: checkKey(env.DEVICE_HOST_KEY, "DEVICE_HOST_KEY"),
		};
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
		deviceHost,
	};
}
