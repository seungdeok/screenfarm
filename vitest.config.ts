import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: [
			"test/**/*.test.ts",
			"packages/**/src/**/*.test.ts",
			"packages/*/test/**/*.test.ts",
			"packages/drivers/*/test/**/*.test.ts",
			"examples/**/src/**/*.test.ts",
		],
		exclude: ["**/*.e2e.test.ts", "**/node_modules/**"],
	},
});
