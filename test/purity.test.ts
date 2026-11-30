import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const bin = (name: string) => join(root, "node_modules", ".bin", name);

/**
 * Runs a tool from node_modules/.bin. A tool that couldn't start (status null,
 * e.g. ENOENT while `npm ci` reinstalls node_modules) throws instead of passing
 * `status !== 0` and failing later on empty output.
 */
const run = (name: string, args: string[], cwd = root) => {
	const r = spawnSync(bin(name), args, { cwd, encoding: "utf8" });
	if (r.error || r.status === null) {
		throw new Error(
			`${name} did not run (${r.error?.message ?? `signal ${r.signal}`}). Is node_modules being reinstalled?`,
		);
	}
	return { status: r.status, out: r.stdout + r.stderr };
};

describe("core purity guards", () => {
	it("reports a tool that can't start instead of treating it as a rejection", () => {
		expect(() => run("no-such-tool", [])).toThrow(/no-such-tool did not run/);
	});

	// Biome 2.6 doesn't report lint diagnostics for --stdin-file-path input,
	// so we lint real probe files next to a copy of the repo's biome.json.
	it("biome rejects Node imports and ambient globals in packages/core/src", () => {
		const dir = mkdtempSync(join(tmpdir(), "screenfarm-purity-"));
		try {
			copyFileSync(join(root, "biome.json"), join(dir, "biome.json"));
			const probe =
				'import { readFileSync } from "node:fs";\n\nexport const probe = [readFileSync, Date.now()];\n';
			for (const pkg of ["core", "server"]) {
				mkdirSync(join(dir, "packages", pkg, "src"), { recursive: true });
				writeFileSync(join(dir, "packages", pkg, "src", "__probe.ts"), probe);
			}
			const lint = (file: string) =>
				run("biome", ["lint", "--vcs-enabled=false", file], dir);

			const core = lint("packages/core/src/__probe.ts");
			expect(core.status).not.toBe(0);
			expect(core.out).toContain("noRestrictedImports");
			expect(core.out).toContain("noRestrictedGlobals");

			// The same code is fine outside core, so the failure above comes from the override.
			expect(lint("packages/server/src/__probe.ts").status).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("tsc rejects Node globals with core's compiler options", () => {
		// Inside packages/core so @types lookup walks up to the repo's node_modules,
		// exactly like core's own build does.
		const dir = mkdtempSync(join(root, "packages", "core", ".purity-"));
		try {
			writeFileSync(
				join(dir, "tsconfig.json"),
				JSON.stringify({
					extends: "../tsconfig.json",
					compilerOptions: { noEmit: true, composite: false, rootDir: "." },
					include: ["probe.ts"],
				}),
			);
			writeFileSync(
				join(dir, "probe.ts"),
				"export const env = process.env;\nsetTimeout(() => {}, 0);\n",
			);
			const tsc = run("tsc", ["-p", dir]);
			const out = tsc.out;

			expect(tsc.status).not.toBe(0);
			expect(out).toMatch(/error TS\d+: Cannot find name 'process'/);
			expect(out).toMatch(/error TS\d+: Cannot find name 'setTimeout'/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
