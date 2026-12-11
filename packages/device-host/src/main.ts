import { checkKinds, serve, thisMachine } from "./index.js";

const MIN_KEY = 32;
const { DEVICE_HOST_KEY: key = "", DEVICE_HOST_PORT: port = "8090" } =
	process.env;

if (key.length < MIN_KEY) {
	console.error(
		`Set DEVICE_HOST_KEY to a random string of at least ${MIN_KEY} characters (for example, the output of \`openssl rand -base64 32\`), and give the ScreenFarm server the same value.`,
	);
	process.exit(1);
}
if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
	console.error("DEVICE_HOST_PORT must be a port number.");
	process.exit(1);
}

const kinds = await checkKinds(thisMachine);
// Docker Desktop reaches the Mac's loopback at host.docker.internal.
await serve({
	key,
	port: Number(port),
	host: "127.0.0.1",
	hello: { type: "hello", ...kinds },
});
const line = (name: string, a: (typeof kinds)["ios"]) =>
	`${name}: ${a.available ? "ready" : `not available. ${a.reason}`}`;
console.log(`Device host listening on 127.0.0.1:${port}.`);
console.log(line("iOS screens", kinds.ios));
console.log(line("Android screens", kinds.android));
