import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";

// AGENTS.md: no comment that defends a shortcut or warns the next person.
it("no source file has a ponytail comment", () => {
	const grep = spawnSync(
		"git",
		[
			"grep",
			"-n",
			"--untracked",
			"-e",
			"ponytai[l]:",
			"--",
			"packages",
			"examples",
			"scripts",
			"test",
		],
		{ cwd: join(import.meta.dirname, ".."), encoding: "utf8" },
	);
	expect(grep.stderr).toBe("");
	expect(grep.stdout).toBe("");
});
