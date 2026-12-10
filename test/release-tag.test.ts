import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkReleaseTag } from "../scripts/release-tag.ts";

const root = join(import.meta.dirname, "..");
const script = join(root, "scripts", "release-tag.ts");

describe("checkReleaseTag", () => {
	it("accepts v<version> as a real release", () => {
		expect(checkReleaseTag("v0.1.0", "0.1.0")).toEqual({ dryRun: false });
	});

	it("accepts v<version>-dry-run.<N> as a dry run", () => {
		expect(checkReleaseTag("v0.1.0-dry-run.1", "0.1.0")).toEqual({
			dryRun: true,
		});
		expect(checkReleaseTag("v0.1.0-dry-run.12", "0.1.0")).toEqual({
			dryRun: true,
		});
	});

	it.each([
		"",
		"0.1.0",
		"v0.1.1",
		"v0.1",
		"v0.1.0-rc.1",
		"v0.1.0-dry-run",
		"v0.1.0-dry-run.",
		"v0.1.0-dry-run.x",
		"v0.1.0-dry-run.1-extra",
		"v0.1.0.1",
		"vv0.1.0",
		"v0x1x0",
	])("refuses %j for version 0.1.0", (tag) => {
		expect(() => checkReleaseTag(tag, "0.1.0")).toThrow(/v0\.1\.0/);
	});
});

// Each test starts Node; on a busy machine that alone can pass the 5 s default.
describe("scripts/release-tag.ts", { timeout: 30_000 }, () => {
	const run = (env: Record<string, string>, ...args: string[]) =>
		spawnSync(process.execPath, [script, ...args], {
			cwd: root,
			env: { PATH: process.env.PATH ?? "", ...env },
			encoding: "utf8",
		});
	const version = JSON.parse(
		readFileSync(join(root, "package.json"), "utf8"),
	).version;

	it("writes dry_run to GITHUB_OUTPUT for a dry-run tag from GITHUB_REF_NAME", () => {
		const out = join(mkdtempSync(join(tmpdir(), "release-tag-")), "out");
		const r = run({
			GITHUB_REF_NAME: `v${version}-dry-run.1`,
			GITHUB_OUTPUT: out,
		});
		expect(r.status, r.stderr).toBe(0);
		expect(readFileSync(out, "utf8")).toBe("dry_run=true\n");
	});

	it("takes the tag from argv and exits non-zero with a message on a mismatch", () => {
		const ok = run({}, `v${version}`);
		expect(ok.status, ok.stderr).toBe(0);
		expect(ok.stdout).toContain("dry_run=false");

		const bad = run({}, "v999.0.0");
		expect(bad.status).not.toBe(0);
		expect(bad.stderr).toContain(`v${version}`);
	});

	it("fails without a tag", () => {
		expect(run({}).status).not.toBe(0);
	});
});
