import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["**/*.e2e.test.ts"],
		exclude: [
			"**/node_modules/**",
			"**/dist/**",
			// The examples' tests need a running server. smoke.sh sets SCREENFARM_URL.
			...(process.env.SCREENFARM_URL ? [] : ["examples/**"]),
		],
	},
});
