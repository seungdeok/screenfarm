/**
 * Installs an app on a device screen from a path (ADR 0037). Node only, so it
 * is its own entry point: `@screenfarm/sdk/app`.
 */

import { execFile } from "node:child_process";
import { openAsBlob } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { RunRef, ScreenFarm } from "./index.js";

const APK = "application/vnd.android.package-archive";

/**
 * Installs the app at `path` on screen `screenId`, and resolves once it is
 * installed. A Simulator `.app` folder is zipped with `ditto` first, which
 * only macOS has; a `.zip` of one `.app`, or an `.apk`, is sent as it is.
 */
export async function installApp(
	sf: ScreenFarm,
	run: RunRef,
	screenId: string,
	path: string,
): Promise<void> {
	if (path.endsWith(".apk")) {
		return sf.installApp(run, screenId, await openAsBlob(path, { type: APK }));
	}
	if (path.endsWith(".zip")) {
		return sf.installApp(
			run,
			screenId,
			await openAsBlob(path, { type: "application/zip" }),
		);
	}
	if (!/\.app\/?$/.test(path) || !(await stat(path)).isDirectory()) {
		throw new TypeError(
			`${path} isn't an .app folder, a .zip of one, or an .apk.`,
		);
	}
	const dir = await mkdtemp(join(tmpdir(), "screenfarm-app-"));
	try {
		const zip = join(dir, `${basename(path)}.zip`);
		await promisify(execFile)("ditto", ["-c", "-k", "--keepParent", path, zip]);
		await sf.installApp(
			run,
			screenId,
			await openAsBlob(zip, { type: "application/zip" }),
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
