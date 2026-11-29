import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebDriver } from "@screenfarm/driver-web";
import { type Config, loadConfig } from "./config.js";
import { startServer } from "./http.js";

let config: Config;
try {
	config = loadConfig(process.env);
} catch (err) {
	console.error((err as Error).message);
	process.exit(1);
}

const dataDir = await mkdtemp(join(tmpdir(), "screenfarm-"));
const server = await startServer({
	config,
	drivers: {
		web: new WebDriver({
			chromiumPath: process.env.CHROMIUM_PATH ?? "chromium",
			dataDir,
		}),
	},
});
console.log(
	`screenfarm listening on ${server.url}, links use ${config.publicUrl}`,
);

const stop = async () => {
	await server.shutdown();
	await rm(dataDir, { recursive: true, force: true });
	process.exit(0);
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
