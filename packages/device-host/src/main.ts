import type { Availability, DeviceKind, Hello } from "@screenfarm/core";
import { macAndroid, startAndroid, sweepAvds } from "./android.js";
import {
	checkKinds,
	hostHello,
	recheckKinds,
	sdkDir,
	serve,
	testScreen,
	thisMachine,
} from "./index.js";
import { iosScreens } from "./ios.js";
import type { StartScreen } from "./screen.js";

const MIN_KEY = 32;
const {
	DEVICE_HOST_KEY: key = "",
	DEVICE_HOST_PORT: port = "8090",
	DEVICE_HOST_TEST_SCREENS: test = "",
	IOS_DEVICE: iosDevice = "",
	IOS_WDA_XCTESTRUN: xctestrun = "",
} = process.env;
// Simulators, emulators, idb_companion and WebDriverAgent run as children; none needs the key.
delete process.env.DEVICE_HOST_KEY;

if (key.length < MIN_KEY) {
	console.error(
		`Set DEVICE_HOST_KEY to a random string of at least ${MIN_KEY} characters (for example, the output of \`openssl rand -base64 32\`), and give the ScreenFarm server the same value.`,
	);
	process.exit(1);
}
if (test !== "" && test !== "1") {
	console.error("DEVICE_HOST_TEST_SCREENS must be 1 or unset.");
	process.exit(1);
}
if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
	console.error("DEVICE_HOST_PORT must be a port number.");
	process.exit(1);
}

const line = (name: string, a: Availability) =>
	`${name}: ${a.available ? "ready" : `not available. ${a.reason}`}`;
const testScreens = test === "1";
const kinds: Partial<Record<DeviceKind, StartScreen>> = testScreens
	? { ios: testScreen, android: testScreen }
	: {};
/** Checks the Mac, and sets up each kind of screen that has become available. */
const check = async (): Promise<Hello> => {
	const mac = await checkKinds(thisMachine);
	const hello = hostHello(mac);
	if (kinds.ios) hello.ios = { available: true };
	else if (hello.ios.available) {
		try {
			kinds.ios = await iosScreens({
				device: iosDevice || undefined,
				xctestrun,
				log: console.log,
			});
		} catch (err) {
			hello.ios = { available: false, reason: (err as Error).message };
		}
	}
	if (kinds.android) hello.android = { available: true };
	else if (mac.image && hello.android.available) {
		const android = macAndroid(sdkDir(process.env), mac.image);
		sweepAvds(android);
		kinds.android = (_id, _url, onFrame, onExit, signal) =>
			startAndroid(android, onFrame, onExit, signal);
		console.log(
			`Android screens start from the ${mac.image.target} ${mac.image.tag} system image.`,
		);
	}
	return hello;
};
const hello = testScreens ? hostHello() : await check();
// Docker Desktop reaches the Mac's loopback at host.docker.internal.
const server = await serve({
	key,
	port: Number(port),
	host: "127.0.0.1",
	hello,
	kinds,
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, async () => {
		console.log("Stopping every screen.");
		await server.stopScreens();
		process.exit(0);
	});
}
console.log(`Device host listening on 127.0.0.1:${port}.`);
if (testScreens) {
	console.log(
		"Running test screens: each iOS and Android screen shows a test pattern, and no Simulator or emulator starts.",
	);
} else {
	const say = (next: Hello) => {
		console.log(line("iOS screens on this Mac", next.ios));
		console.log(line("Android screens on this Mac", next.android));
	};
	say(hello);
	recheckKinds(hello, check, (next) => {
		say(next);
		server.update(next, kinds);
	});
}
