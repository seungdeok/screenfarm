import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");

// English docs that must have a .ko.md twin. Add new ones here.
const translated = [
	"CONTRIBUTING.md",
	"docs/spec/SPEC.md",
	"examples/playwright-byo/README.md",
];

describe("docs", () => {
	it.each(translated)("%s has a .ko.md twin", (doc) => {
		expect(existsSync(join(root, doc)), doc).toBe(true);
		const twin = doc.replace(/\.md$/, ".ko.md");
		expect(existsSync(join(root, twin)), twin).toBe(true);
	});

	it("SPEC.md has its header lines", () => {
		const spec = readFileSync(join(root, "docs/spec/SPEC.md"), "utf8");
		expect(spec).toMatch(/^- Status: \S/m);
		expect(spec).toMatch(/^- Version: \d+\.\d+/m);
		expect(spec).toMatch(/^- Last updated: \d{4}-\d{2}-\d{2}$/m);
	});
});
