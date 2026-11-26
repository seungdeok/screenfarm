import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const bin = (name: string) => join(root, "node_modules", ".bin", name);

describe("core purity guards", () => {
	// Biome 2.6 doesn't report lint diagnostics for --stdin-file-path input,
	// so we lint a real probe file in a scratch copy of the repo's biome.json.
	it("biome rejects Node imports and ambient globals in packages/core/src", () => {
		const dir = mkdtempSync(join(tmpdir(), "screenfarm-purity-"));
		try {
			const config = JSON.parse(readFileSync(join(root, "biome.json"), "utf8"));
			delete config.vcs; // the scratch dir isn't a git repo
			writeFileSync(join(dir, "biome.json"), JSON.stringify(config));
			const probe =
				'import { readFileSync } from "node:fs";\n\nexport const probe = [readFileSync, Date.now()];\n';
			for (const pkg of ["core", "server"]) {
				mkdirSync(join(dir, "packages", pkg, "src"), { recursive: true });
				writeFileSync(join(dir, "packages", pkg, "src", "__probe.ts"), probe);
			}
			const lint = (file: string) =>
				spawnSync(bin("biome"), ["lint", file], { cwd: dir, encoding: "utf8" });

			const core = lint("packages/core/src/__probe.ts");
			expect(core.status).not.toBe(0);
			expect(core.stdout + core.stderr).toContain("noRestrictedImports");
			expect(core.stdout + core.stderr).toContain("noRestrictedGlobals");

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
			const tsc = spawnSync(bin("tsc"), ["-p", dir], { encoding: "utf8" });
			const out = tsc.stdout + tsc.stderr;

			expect(tsc.status).not.toBe(0);
			expect(out).toMatch(/error TS\d+: Cannot find name 'process'/);
			expect(out).toMatch(/error TS\d+: Cannot find name 'setTimeout'/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
