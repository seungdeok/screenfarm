import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");

// English docs that must have a .ko.md twin. Add new ones here.
const translated = [
	"README.md",
	"CONTRIBUTING.md",
	"docs/spec/SPEC.md",
	"docs/self-hosting.md",
	"docs/concepts.md",
	"docs/api.md",
	"examples/playwright-byo/README.md",
	"examples/slack-bot/README.md",
];

/** The backticked names in the first column of the table headed `| Variable |` (or `| 변수 |`). */
function configTable(file: string): string[] {
	const lines = read(file).split("\n");
	const start = lines.findIndex((l) => /^\|\s*(Variable|변수)\s*\|/.test(l));
	expect(start, `${file} has no configuration table`).toBeGreaterThan(-1);
	const names: string[] = [];
	for (const line of lines.slice(start + 2)) {
		if (!line.startsWith("|")) break;
		const name = /^\|\s*`([A-Z][A-Z0-9_]*)`\s*\|/.exec(line)?.[1];
		expect(name, `${file}: ${line}`).toBeDefined();
		names.push(name as string);
	}
	return names.sort();
}

describe("docs", () => {
	it.each(translated)("%s has a .ko.md twin", (doc) => {
		expect(existsSync(join(root, doc)), doc).toBe(true);
		const twin = doc.replace(/\.md$/, ".ko.md");
		expect(existsSync(join(root, twin)), twin).toBe(true);
	});

	it("SPEC.md has its header lines", () => {
		const spec = read("docs/spec/SPEC.md");
		expect(spec).toMatch(/^- Status: \S/m);
		expect(spec).toMatch(/^- Version: \d+\.\d+/m);
		expect(spec).toMatch(/^- Last updated: \d{4}-\d{2}-\d{2}$/m);
	});

	it("the README, self-hosting, SPEC and .env.example list the same variables", () => {
		// Read by docker-compose.yml, not by the server, so not in the config tables.
		const composeOnly = ["SCREENFARM_BIND"];
		for (const name of composeOnly) {
			expect(read("docker-compose.yml")).toContain(`\${${name}`);
		}
		const env = [
			...read(".env.example").matchAll(/^(?:# )?([A-Z][A-Z0-9_]*)=/gm),
		]
			.map((m) => m[1])
			.filter((name) => !composeOnly.includes(name))
			.sort();
		expect(env.length).toBeGreaterThan(0);
		for (const doc of [
			"README.md",
			"README.ko.md",
			"docs/self-hosting.md",
			"docs/self-hosting.ko.md",
			"docs/spec/SPEC.md",
			"docs/spec/SPEC.ko.md",
		]) {
			expect(configTable(doc), doc).toEqual(env);
		}
	});
});
