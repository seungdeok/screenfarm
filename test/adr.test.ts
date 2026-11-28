import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const adrDir = join(root, "docs", "adr");
const files = readdirSync(adrDir).filter((f) => /^\d{4}-.+\.md$/.test(f));

describe("ADRs", () => {
	it("are numbered 0001..N with no duplicates or gaps", () => {
		const numbers = files
			.map((f) => Number(f.slice(0, 4)))
			.sort((a, b) => a - b);
		expect(numbers.length).toBeGreaterThan(0);
		expect(numbers).toEqual(numbers.map((_, i) => i + 1));
	});

	it("start with '# ADR NNNN: ' matching the file name", () => {
		for (const f of files) {
			const firstLine = readFileSync(join(adrDir, f), "utf8").split("\n")[0];
			expect(firstLine, f).toMatch(new RegExp(`^# ADR ${f.slice(0, 4)}: \\S`));
		}
	});

	it("have no Korean translations", () => {
		expect(readdirSync(adrDir).filter((f) => f.endsWith(".ko.md"))).toEqual([]);
	});

	it("linked from the spec all exist", () => {
		const spec = readFileSync(join(root, "docs", "spec", "SPEC.md"), "utf8");
		const links = [...spec.matchAll(/\]\(\.\.\/adr\/([^)#]+)/g)].map(
			(m) => m[1],
		);
		expect(links.length).toBeGreaterThan(0);
		for (const link of links)
			expect(existsSync(join(adrDir, link)), link).toBe(true);
	});
});
