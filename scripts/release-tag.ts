// Checks a release tag against the root package.json version.
// Usage: node scripts/release-tag.ts [tag]   (default: $GITHUB_REF_NAME)
// Writes dry_run=true|false to $GITHUB_OUTPUT when set, else to stdout.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** `v<version>` is a release, `v<version>-dry-run.<N>` a dry run. Throws otherwise. */
export function checkReleaseTag(
	tag: string,
	version: string,
): { dryRun: boolean } {
	if (tag === `v${version}`) return { dryRun: false };
	const rest = tag.startsWith(`v${version}-dry-run.`)
		? tag.slice(`v${version}-dry-run.`.length)
		: "";
	if (/^\d+$/.test(rest)) return { dryRun: true };
	throw new Error(
		`tag ${JSON.stringify(tag)} must be v${version} or v${version}-dry-run.<N> (package.json version ${version})`,
	);
}

if (import.meta.main) {
	const tag = process.argv[2] ?? process.env.GITHUB_REF_NAME ?? "";
	const pkg = join(import.meta.dirname, "..", "package.json");
	const { version } = JSON.parse(readFileSync(pkg, "utf8"));
	try {
		const line = `dry_run=${checkReleaseTag(tag, version).dryRun}\n`;
		if (process.env.GITHUB_OUTPUT)
			appendFileSync(process.env.GITHUB_OUTPUT, line);
		else process.stdout.write(line);
	} catch (err) {
		console.error((err as Error).message);
		process.exit(1);
	}
}
