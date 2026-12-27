import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";
import { WebDriver } from "@screenfarm/driver-web";
import { WebKitDriver } from "@screenfarm/driver-webkit";
import { capacityWarning } from "./capacity.js";
import { type Config, loadConfig } from "./config.js";
import { connectDeviceHost } from "./device-host.js";
import { startServer } from "./http.js";

let config: Config;
try {
	config = loadConfig(process.env);
} catch (err) {
	console.error((err as Error).message);
	process.exit(1);
}
// A container memory limit (cgroup) is smaller than the VM's memory; 0 is no limit.
const memoryLimit = process.constrainedMemory();
const warning = capacityWarning(config, {
	cpus: availableParallelism(),
	memoryBytes: memoryLimit > 0 ? Math.min(memoryLimit, totalmem()) : totalmem(),
});
if (warning) console.warn(warning);

// Screens are recorded with the ffmpeg on PATH (ADR 0040), unless MAX_RECORDING_MIB is 0 (ADR 0045).
const ffmpeg =
	config.maxRecordingBytes > 0 && spawnSync("ffmpeg", ["-version"]).status === 0
		? "ffmpeg"
		: undefined;
if (config.maxRecordingBytes === 0) {
	console.log(
		"MAX_RECORDING_MIB is 0, so screens are not recorded: only their newest frames are kept.",
	);
} else if (!ffmpeg) {
	console.warn(
		"ffmpeg is not on PATH, so screens are not recorded: only their newest frames are kept.",
	);
}

// Each start gets its own directory under DATA_DIR, removed on shutdown.
await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
const dataDir = await mkdtemp(join(config.dataDir, "screenfarm-"));
const deviceHost =
	config.deviceHost &&
	connectDeviceHost({ ...config.deviceHost, log: console });
await deviceHost?.firstHello;
const server = await startServer({
	config,
	drivers: {
		web: new WebDriver({
			chromiumPath: config.chromiumPath,
			dataDir,
		}),
		webkit: new WebKitDriver(),
		...(deviceHost && {
			ios: deviceHost.driver("ios"),
			android: deviceHost.driver("android"),
		}),
	},
	deviceKinds: deviceHost?.hello,
	tunnel: deviceHost?.tunnel,
	install: deviceHost?.install,
	ffmpeg,
});
console.log(
	`screenfarm listening on ${server.url}, links use ${config.publicUrl ?? "the address each request came in on"}`,
);

const stop = async () => {
	try {
		// Stops the screens first, while the device host can still hear it.
		await server.shutdown();
	} finally {
		deviceHost?.close();
		await rm(dataDir, { recursive: true, force: true });
	}
	process.exit(0);
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
