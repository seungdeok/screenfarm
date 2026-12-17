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

// Each start gets its own directory under DATA_DIR, removed on shutdown.
await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
const dataDir = await mkdtemp(join(config.dataDir, "screenfarm-"));
const server = await startServer({
	config,
	drivers: {
		web: new WebDriver({
			chromiumPath: config.chromiumPath,
			dataDir,
		}),
		webkit: new WebKitDriver(),
	},
});
console.log(
	`screenfarm listening on ${server.url}, links use ${config.publicUrl ?? "the address each request came in on"}`,
);

const deviceHost =
	config.deviceHost &&
	connectDeviceHost({ ...config.deviceHost, log: console });

const stop = async () => {
	deviceHost?.close();
	try {
		await server.shutdown();
	} finally {
		await rm(dataDir, { recursive: true, force: true });
	}
	process.exit(0);
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
