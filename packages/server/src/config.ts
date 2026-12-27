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
	/** Capacity of the `ios` pool on the device host. 0 leaves the pool out. */
	maxIosScreens: number;
	/** Capacity of the `android` pool on the device host. 0 leaves the pool out. */
	maxAndroidScreens: number;
	/** The most a screen's recording keeps. 0 records nothing (ADR 0045). */
	maxRecordingBytes: number;
	/** How long an ended run is kept before it is removed (ADR 0045). */
	runRetentionMs: number;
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
	const maxIosScreens = int(
		"MAX_IOS_SCREENS",
		env.MAX_IOS_SCREENS || "0",
		0,
		1000,
	);
	const maxAndroidScreens = int(
		"MAX_ANDROID_SCREENS",
		env.MAX_ANDROID_SCREENS || "0",
		0,
		1000,
	);
	const maxRecordingMib = int(
		"MAX_RECORDING_MIB",
		env.MAX_RECORDING_MIB || "256",
		0,
		4096,
	);
	const runRetentionMinutes = int(
		"RUN_RETENTION_MINUTES",
		env.RUN_RETENTION_MINUTES || "60",
		1,
		1440,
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
	if (
		env.ANDROID_HOST &&
		!["device-host", "container"].includes(env.ANDROID_HOST)
	) {
		throw new Error("ANDROID_HOST must be device-host or container");
	}
	if (env.ANDROID_HOST === "container") {
		throw new Error(
			"ANDROID_HOST=container isn't built yet: Android screens can only run on the device host. Set ANDROID_HOST=device-host.",
		);
	}
	if (maxAndroidScreens > 0 && !env.ANDROID_HOST) {
		throw new Error(
			"MAX_ANDROID_SCREENS is set, so ANDROID_HOST must be too: device-host, to run Android screens on the device host",
		);
	}
	for (const [name, max] of [
		["MAX_IOS_SCREENS", maxIosScreens],
		["MAX_ANDROID_SCREENS", maxAndroidScreens],
	] as const) {
		if (max > 0 && !deviceHost) {
			throw new Error(
				`${name} is set, so DEVICE_HOST_URL must be too: these screens run on the device host`,
			);
		}
	}
	return {
		port,
		publicUrl,
		apiKey,
		tokenSecret,
		maxWebScreens,
		maxWebkitScreens,
		maxIosScreens,
		maxAndroidScreens,
		maxRecordingBytes: maxRecordingMib * 1024 * 1024,
		runRetentionMs: runRetentionMinutes * 60_000,
		chromiumPath: env.CHROMIUM_PATH || "chromium",
		dataDir: env.DATA_DIR || tmpdir(),
		deviceHost,
	};
}
