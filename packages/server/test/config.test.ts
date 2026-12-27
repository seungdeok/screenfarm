import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";

// The generated key goes to ~/.screenfarm/api-key. Point HOME at a fresh
// directory so no test touches the real one or sees another test's key.
let home: string;
const keyFile = () => join(home, ".screenfarm", "api-key");
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "sf-config-"));
	vi.stubEnv("HOME", home);
});
afterEach(() => {
	vi.unstubAllEnvs();
});

describe("loadConfig", () => {
	it("uses the defaults and generates the API key and token secret", () => {
		const log = vi.fn();
		const config = loadConfig({}, log);
		expect(config).toMatchObject({
			port: 8080,
			publicUrl: undefined,
			maxWebScreens: 4,
			maxWebkitScreens: 0,
			maxIosScreens: 0,
			maxAndroidScreens: 0,
			maxRecordingBytes: 256 * 1024 * 1024,
			runRetentionMs: 60 * 60_000,
			chromiumPath: "chromium",
			dataDir: tmpdir(),
		});
		// Generated values pass the same length checks as configured ones.
		expect(() =>
			loadConfig(
				{ SCREENFARM_API_KEY: config.apiKey, TOKEN_SECRET: config.tokenSecret },
				() => {},
			),
		).not.toThrow();
		const again = loadConfig({}, () => {});
		expect(again.tokenSecret).not.toBe(config.tokenSecret);
	});

	it("generates the API key once, keeps it in a 0600 file, and reuses it", () => {
		const log = vi.fn();
		const first = loadConfig({}, log);
		expect(readFileSync(keyFile(), "utf8")).toBe(first.apiKey);
		expect(statSync(keyFile()).mode & 0o777).toBe(0o600);
		expect(statSync(join(home, ".screenfarm")).mode & 0o777).toBe(0o700);
		// Written through a temporary file, which is gone afterwards.
		expect(readdirSync(join(home, ".screenfarm"))).toEqual(["api-key"]);

		const second = loadConfig({}, log);
		expect(second.apiKey).toBe(first.apiKey);
		// Both starts say where the key is, never what it is.
		expect(log).toHaveBeenCalledTimes(2);
		for (const [msg] of log.mock.calls) {
			expect(msg).toContain(keyFile());
			expect(msg).not.toContain(first.apiKey);
		}
	});

	it("reads the key from SCREENFARM_API_KEY_FILE, without logging it", () => {
		const file = join(home, "secret");
		writeFileSync(file, `${"f".repeat(40)}\n`);
		const log = vi.fn();
		expect(loadConfig({ SCREENFARM_API_KEY_FILE: file }, log).apiKey).toBe(
			"f".repeat(40),
		);
		expect(log).not.toHaveBeenCalled();
	});

	it("refuses a short or missing key file, without putting the key in the error", () => {
		const file = join(home, "secret");
		writeFileSync(file, "short-key");
		const load = () => loadConfig({ SCREENFARM_API_KEY_FILE: file }, () => {});
		expect(load).toThrow(/at least 32/);
		expect(load).not.toThrow(/short-key/);
		// The key itself put in the _FILE variable by mistake stays out of the error.
		const key = "k".repeat(40);
		expect(() =>
			loadConfig({ SCREENFARM_API_KEY_FILE: key }, () => {}),
		).toThrow(/can't be read \(ENOENT\)/);
		expect(() =>
			loadConfig({ SCREENFARM_API_KEY_FILE: key }, () => {}),
		).not.toThrow(key);
	});

	it("refuses a short generated key file instead of replacing it", () => {
		mkdirSync(join(home, ".screenfarm"), { mode: 0o700 });
		writeFileSync(keyFile(), "short-key", { mode: 0o600 });
		expect(() => loadConfig({}, () => {})).toThrow(keyFile());
		expect(readFileSync(keyFile(), "utf8")).toBe("short-key");
	});

	it("generates the key past a temporary file a crash left behind", () => {
		mkdirSync(join(home, ".screenfarm"), { mode: 0o700 });
		writeFileSync(`${keyFile()}.${process.pid}.tmp`, "");
		expect(loadConfig({}, () => {}).apiKey).toHaveLength(43);
		expect(readdirSync(join(home, ".screenfarm"))).toEqual(["api-key"]);
	});

	it("refuses a generated key file that others can read", () => {
		mkdirSync(join(home, ".screenfarm"), { mode: 0o700 });
		writeFileSync(keyFile(), "k".repeat(43));
		chmodSync(keyFile(), 0o644);
		expect(() => loadConfig({}, () => {})).toThrow(`chmod 600 ${keyFile()}`);
	});

	it("doesn't check the mode of SCREENFARM_API_KEY_FILE, as Docker secrets are often 0444", () => {
		const file = join(home, "secret");
		writeFileSync(file, "f".repeat(40));
		chmodSync(file, 0o444);
		expect(loadConfig({ SCREENFARM_API_KEY_FILE: file }, () => {}).apiKey).toBe(
			"f".repeat(40),
		);
	});

	it("refuses to start when it can't keep a generated key", () => {
		chmodSync(home, 0o500);
		try {
			expect(() => loadConfig({}, () => {})).toThrow(/SCREENFARM_API_KEY/);
		} finally {
			chmodSync(home, 0o700);
		}
	});

	it("refuses SCREENFARM_API_KEY and SCREENFARM_API_KEY_FILE together", () => {
		const file = join(home, "secret");
		writeFileSync(file, "f".repeat(40));
		expect(() =>
			loadConfig(
				{ SCREENFARM_API_KEY: "k".repeat(40), SCREENFARM_API_KEY_FILE: file },
				() => {},
			),
		).toThrow(/both/);
	});

	it("reads the environment, and doesn't log a key that was set", () => {
		const log = vi.fn();
		const config = loadConfig(
			{
				PORT: "9000",
				SCREENFARM_API_KEY: "k".repeat(40),
				TOKEN_SECRET: "s".repeat(40),
				MAX_WEB_SCREENS: "2",
				MAX_WEBKIT_SCREENS: "3",
				MAX_RECORDING_MIB: "64",
				RUN_RETENTION_MINUTES: "15",
				CHROMIUM_PATH: "/usr/bin/chromium",
				DATA_DIR: "/tmp/screenfarm",
			},
			log,
		);
		expect(config).toEqual({
			port: 9000,
			publicUrl: undefined,
			apiKey: "k".repeat(40),
			tokenSecret: "s".repeat(40),
			maxWebScreens: 2,
			maxWebkitScreens: 3,
			maxIosScreens: 0,
			maxAndroidScreens: 0,
			maxRecordingBytes: 64 * 1024 * 1024,
			runRetentionMs: 15 * 60_000,
			chromiumPath: "/usr/bin/chromium",
			dataDir: "/tmp/screenfarm",
		});
		expect(log).not.toHaveBeenCalled();
	});

	it("takes MAX_RECORDING_MIB=0, which records nothing", () => {
		expect(
			loadConfig({ MAX_RECORDING_MIB: "0" }, () => {}).maxRecordingBytes,
		).toBe(0);
	});

	it("accepts a 32-byte TOKEN_SECRET and a 32-char API key", () => {
		const env = {
			SCREENFARM_API_KEY: "k".repeat(32),
			TOKEN_SECRET: "é".repeat(16),
		};
		expect(() => loadConfig(env, () => {})).not.toThrow();
	});

	it("takes PUBLIC_URL as the base of every link, without a trailing slash", () => {
		const env = { PUBLIC_URL: "https://farm.example.com/sf/" };
		expect(loadConfig(env, () => {}).publicUrl).toBe(
			"https://farm.example.com/sf",
		);
	});

	it("treats an empty value as unset, so a blank line in .env is harmless", () => {
		const env = {
			PORT: "",
			PUBLIC_URL: "",
			MAX_WEB_SCREENS: "",
			MAX_WEBKIT_SCREENS: "",
			MAX_RECORDING_MIB: "",
			RUN_RETENTION_MINUTES: "",
			CHROMIUM_PATH: "",
			DATA_DIR: "",
			SCREENFARM_API_KEY: "",
			SCREENFARM_API_KEY_FILE: "",
		};
		expect(loadConfig(env, () => {})).toMatchObject({
			port: 8080,
			publicUrl: undefined,
			maxWebScreens: 4,
			maxWebkitScreens: 0,
			maxRecordingBytes: 256 * 1024 * 1024,
			runRetentionMs: 60 * 60_000,
			chromiumPath: "chromium",
			dataDir: tmpdir(),
		});
	});

	it("leaves the device host out without DEVICE_HOST_URL, even with a key", () => {
		const env = { DEVICE_HOST_URL: "", DEVICE_HOST_KEY: "d".repeat(40) };
		expect(loadConfig(env, () => {}).deviceHost).toBeUndefined();
	});

	it("reads DEVICE_HOST_URL and DEVICE_HOST_KEY together", () => {
		const env = {
			DEVICE_HOST_URL: "ws://host.docker.internal:8090",
			DEVICE_HOST_KEY: "d".repeat(32),
		};
		expect(loadConfig(env, () => {}).deviceHost).toEqual({
			url: "ws://host.docker.internal:8090",
			key: "d".repeat(32),
		});
	});

	it("needs DEVICE_HOST_KEY when DEVICE_HOST_URL is set, and never puts it in the error", () => {
		const url = "ws://host.docker.internal:8090";
		expect(() => loadConfig({ DEVICE_HOST_URL: url }, () => {})).toThrow(
			/DEVICE_HOST_KEY/,
		);
		const short = "short-device-key";
		const load = () =>
			loadConfig({ DEVICE_HOST_URL: url, DEVICE_HOST_KEY: short }, () => {});
		expect(load).toThrow(/at least 32/);
		expect(load).not.toThrow(short);
	});

	it("reads MAX_IOS_SCREENS and MAX_ANDROID_SCREENS with a device host", () => {
		const env = {
			DEVICE_HOST_URL: "ws://host.docker.internal:8090",
			DEVICE_HOST_KEY: "d".repeat(32),
			MAX_IOS_SCREENS: "2",
			MAX_ANDROID_SCREENS: "3",
			ANDROID_HOST: "device-host",
		};
		expect(loadConfig(env, () => {})).toMatchObject({
			maxIosScreens: 2,
			maxAndroidScreens: 3,
		});
	});

	it.each([
		["MAX_IOS_SCREENS", {}],
		["MAX_ANDROID_SCREENS", { ANDROID_HOST: "device-host" }],
	])("needs DEVICE_HOST_URL for %s above 0", (name, more) => {
		expect(() => loadConfig({ [name]: "1", ...more }, () => {})).toThrow(
			`${name} is set, so DEVICE_HOST_URL must be too`,
		);
		expect(loadConfig({ [name]: "0" }, () => {})).toMatchObject({
			maxIosScreens: 0,
			maxAndroidScreens: 0,
		});
	});

	describe("ANDROID_HOST", () => {
		const host = {
			DEVICE_HOST_URL: "ws://host.docker.internal:8090",
			DEVICE_HOST_KEY: "d".repeat(32),
			MAX_ANDROID_SCREENS: "1",
		};

		it("must be set to turn Android screens on, so nobody's screens move later without a word", () => {
			expect(() => loadConfig(host, () => {})).toThrow(
				"MAX_ANDROID_SCREENS is set, so ANDROID_HOST must be too: device-host, to run Android screens on the device host",
			);
		});

		it("refuses container, which isn't built yet", () => {
			expect(() =>
				loadConfig({ ...host, ANDROID_HOST: "container" }, () => {}),
			).toThrow(
				"ANDROID_HOST=container isn't built yet: Android screens can only run on the device host. Set ANDROID_HOST=device-host.",
			);
		});

		it("refuses any other value", () => {
			expect(() =>
				loadConfig({ ...host, ANDROID_HOST: "mac" }, () => {}),
			).toThrow("ANDROID_HOST must be device-host or container");
		});

		it("isn't needed while Android screens are off", () => {
			expect(() => loadConfig({}, () => {})).not.toThrow();
		});
	});

	it.each([
		{ MAX_WEB_SCREENS: "0" },
		{ MAX_WEB_SCREENS: "-1" },
		{ MAX_WEB_SCREENS: "1.5" },
		{ MAX_WEB_SCREENS: "four" },
		{ MAX_WEB_SCREENS: " " },
		{ MAX_WEBKIT_SCREENS: "-1" },
		{ MAX_WEBKIT_SCREENS: "1001" },
		{ MAX_IOS_SCREENS: "-1" },
		{ MAX_ANDROID_SCREENS: "1001" },
		{ MAX_RECORDING_MIB: "-1" },
		{ MAX_RECORDING_MIB: "4097" },
		{ MAX_RECORDING_MIB: "0.5" },
		{ RUN_RETENTION_MINUTES: "0" },
		{ RUN_RETENTION_MINUTES: "1441" },
		{ PORT: "http" },
		{ PORT: "70000" },
		{ PUBLIC_URL: "farm.example.com" },
		{ PUBLIC_URL: "ftp://farm.example.com" },
		{ SCREENFARM_API_KEY: "k".repeat(31) },
		{ TOKEN_SECRET: "s".repeat(31) },
		{ DEVICE_HOST_URL: "http://mac:8090", DEVICE_HOST_KEY: "d".repeat(32) },
		{ DEVICE_HOST_URL: "mac:8090", DEVICE_HOST_KEY: "d".repeat(32) },
		{ DEVICE_HOST_URL: "ws://mac:8090/#x", DEVICE_HOST_KEY: "d".repeat(32) },
	])("refuses %o, so the server exits", (env) => {
		expect(() => loadConfig(env, () => {})).toThrow();
	});
});
