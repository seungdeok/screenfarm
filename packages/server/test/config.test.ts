import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";

describe("loadConfig", () => {
	it("uses the defaults and generates the API key and token secret", () => {
		const log = vi.fn();
		const config = loadConfig({}, log);
		expect(config).toMatchObject({
			port: 8080,
			publicUrl: "http://localhost:8080",
			maxWebScreens: 4,
		});
		// Generated values pass the same length checks as configured ones.
		expect(() =>
			loadConfig(
				{ SCREENFARM_API_KEY: config.apiKey, TOKEN_SECRET: config.tokenSecret },
				() => {},
			),
		).not.toThrow();
		expect(log).toHaveBeenCalledOnce();
		expect(log.mock.calls[0][0]).toContain(config.apiKey);
		expect(log.mock.calls[0][0]).not.toContain(config.tokenSecret);

		const again = loadConfig({}, () => {});
		expect(again.apiKey).not.toBe(config.apiKey);
		expect(again.tokenSecret).not.toBe(config.tokenSecret);
	});

	it("reads the environment, and doesn't log a key that was set", () => {
		const log = vi.fn();
		const config = loadConfig(
			{
				PORT: "9000",
				SCREENFARM_API_KEY: "k".repeat(40),
				TOKEN_SECRET: "s".repeat(40),
				MAX_WEB_SCREENS: "2",
			},
			log,
		);
		expect(config).toEqual({
			port: 9000,
			publicUrl: "http://localhost:9000",
			apiKey: "k".repeat(40),
			tokenSecret: "s".repeat(40),
			maxWebScreens: 2,
		});
		expect(log).not.toHaveBeenCalled();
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

	it.each([
		{ MAX_WEB_SCREENS: "0" },
		{ MAX_WEB_SCREENS: "-1" },
		{ MAX_WEB_SCREENS: "1.5" },
		{ MAX_WEB_SCREENS: "four" },
		{ MAX_WEB_SCREENS: "" },
		{ PORT: "http" },
		{ PORT: "70000" },
		{ PUBLIC_URL: "farm.example.com" },
		{ PUBLIC_URL: "ftp://farm.example.com" },
		{ SCREENFARM_API_KEY: "k".repeat(31) },
		{ TOKEN_SECRET: "s".repeat(31) },
	])("refuses %o, so the server exits", (env) => {
		expect(() => loadConfig(env, () => {})).toThrow();
	});
});
