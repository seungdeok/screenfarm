import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { InputEvent } from "@screenfarm/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { installer } from "../src/install.js";
import { iosScreens } from "../src/ios.js";
import type { DeviceScreen } from "../src/screen.js";

const BUNDLE = "dev.screenfarm.e2e";

/** Builds a Simulator app that shows one label, with `padding` random bytes in it, and zips it as an agent would. */
function buildApp(dir: string, padding: number): Buffer {
	const app = join(dir, "E2E.app");
	mkdirSync(app);
	writeFileSync(
		join(dir, "main.m"),
		`#import <UIKit/UIKit.h>
@interface D : UIResponder <UIApplicationDelegate>
@property(nonatomic, strong) UIWindow *window;
@end
@implementation D
- (BOOL)application:(UIApplication *)a didFinishLaunchingWithOptions:(NSDictionary *)o {
  self.window = [[UIWindow alloc] initWithFrame:UIScreen.mainScreen.bounds];
  UIViewController *vc = [UIViewController new];
  UILabel *l = [[UILabel alloc] initWithFrame:CGRectMake(20, 100, 300, 50)];
  l.text = @"screenfarm e2e";
  [vc.view addSubview:l];
  vc.view.backgroundColor = UIColor.whiteColor;
  self.window.rootViewController = vc;
  [self.window makeKeyAndVisible];
  return YES;
}
@end
int main(int c, char **v) { @autoreleasepool { return UIApplicationMain(c, v, nil, @"D"); } }
`,
	);
	writeFileSync(
		join(app, "Info.plist"),
		`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${BUNDLE}</string>
<key>CFBundleExecutable</key><string>E2E</string>
<key>CFBundleName</key><string>E2E</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>MinimumOSVersion</key><string>15.0</string>
<key>LSRequiresIPhoneOS</key><true/>
<key>UIDeviceFamily</key><array><integer>1</integer></array>
<key>CFBundleSupportedPlatforms</key><array><string>iPhoneSimulator</string></array>
</dict></plist>
`,
	);
	if (padding) writeFileSync(join(app, "padding.bin"), randomBytes(padding));
	execFileSync("xcrun", [
		...["-sdk", "iphonesimulator", "clang", "-arch", "arm64"],
		...["-mios-simulator-version-min=15.0", "-fobjc-arc"],
		...["-framework", "UIKit", join(dir, "main.m"), "-o", join(app, "E2E")],
	]);
	execFileSync("codesign", ["-s", "-", "-f", app]);
	const zip = join(dir, `E2E-${padding}.zip`);
	execFileSync("ditto", ["-c", "-k", "--keepParent", app, zip]);
	rmSync(app, { recursive: true });
	return readFileSync(zip);
}

// Needs Xcode, idb_companion on the PATH and IOS_WDA_XCTESTRUN (README.md#ios).
describe.skipIf(process.env.IOS_E2E !== "1")(
	"an iOS screen on this Mac",
	() => {
		let page: Server | undefined;
		let screen: DeviceScreen | undefined;
		// As under launchd, which gives the host no locale.
		const locale = ["LANG", "LC_ALL", "LC_CTYPE"].map(
			(name) => [name, process.env[name]] as const,
		);
		for (const [name] of locale) delete process.env[name];
		afterAll(async () => {
			for (const [name, value] of locale) {
				if (value !== undefined) process.env[name] = value;
			}
			await screen?.stop();
			page?.close();
		});

		it("types pasted Hangul and the key after it in order, without a locale", async () => {
			// The page reports the field's value, numbered: requests can arrive out of order.
			let focused = false;
			let seen = 0;
			let value = "";
			page = createServer((req, res) => {
				const u = new URL(req.url ?? "/", "http://page");
				if (u.pathname === "/focus") focused = true;
				const n = Number(u.searchParams.get("n"));
				if (u.pathname === "/value" && n > seen) {
					seen = n;
					value = u.searchParams.get("v") ?? "";
				}
				res.end(
					u.pathname === "/"
						? `<meta name=viewport content="width=device-width"><input
						style="position:fixed;top:0;left:0;width:100%;height:200px"
						onfocus="fetch('/focus')"
						oninput="fetch('/value?n='+(window.n=(window.n||0)+1)+'&v='+encodeURIComponent(this.value))">`
						: "",
				);
			});
			await new Promise<void>((r) => page?.listen(0, "127.0.0.1", r));
			const url = `http://127.0.0.1:${(page.address() as AddressInfo).port}/`;
			const xctestrun = process.env.IOS_WDA_XCTESTRUN ?? "";
			const start = await iosScreens({ xctestrun, log: () => {} });
			screen = await start(
				"e2e",
				url,
				() => {},
				() => {},
				new AbortController().signal,
			);
			const s = screen;
			const tap = (type: "mousePressed" | "mouseReleased"): InputEvent => ({
				kind: "mouse",
				type,
				x: 150,
				y: 100,
				button: "left",
				clickCount: 1,
				modifiers: 0,
			});
			await vi.waitFor(
				async () => {
					await s.input(tap("mousePressed"));
					await s.input(tap("mouseReleased"));
					expect(focused).toBe(true);
				},
				{ timeout: 30_000, interval: 2000 },
			);
			await sleep(1000);
			// As the host's queue sends them: each after the one before is done.
			for (const text of ["한글", " ", "테스트"]) {
				await s.input({ kind: "text", text });
			}
			await vi.waitFor(() => expect(value).toBe("한글 테스트"), {
				timeout: 5000,
			});
		}, 300_000);

		it("installs an uploaded app, small or large, which WebDriverAgent then launches", async () => {
			const s = screen;
			if (!s) throw new Error("no screen");
			const KEY = "k".repeat(32);
			const handle = installer({
				key: KEY,
				find: (id) =>
					id === "e2e"
						? { screen: s, gone: new AbortController().signal }
						: undefined,
			});
			const host = createServer((req, res) => void handle(req, res));
			await new Promise<void>((r) => host.listen(0, "127.0.0.1", r));
			const dir = mkdtempSync(join(tmpdir(), "sf-ios-app-"));
			try {
				const put = (body: Buffer) =>
					fetch(
						`http://127.0.0.1:${(host.address() as AddressInfo).port}/screens/e2e/app`,
						{
							method: "PUT",
							headers: {
								authorization: `Bearer ${KEY}`,
								"content-type": "application/zip",
							},
							body,
						},
					);
				const times: string[] = [];
				for (const padding of [0, 100 * 1024 ** 2]) {
					const zip = buildApp(dir, padding);
					const t0 = Date.now();
					const res = await put(zip);
					expect(res.status).toBe(204);
					times.push(`${zip.length} B in ${Date.now() - t0} ms`);
				}
				const bad = await put(Buffer.from("not a zip"));
				expect(bad.status).toBe(422);
				const wda = `http://127.0.0.1:${s.port?.("wda")}`;
				const session = await fetch(`${wda}/session`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						capabilities: { alwaysMatch: { bundleId: BUNDLE } },
					}),
				});
				expect(session.status).toBe(200);
				const info = (await (
					await fetch(`${wda}/wda/activeAppInfo`)
				).json()) as { value: { bundleId: string } };
				expect(info.value.bundleId).toBe(BUNDLE);
				console.log(
					`iOS e2e: apps uploaded and installed: ${times.join(", ")}.`,
				);
			} finally {
				host.close();
				rmSync(dir, { recursive: true, force: true });
			}
		}, 300_000);

		it("leaves no idb_companion once stopped", async () => {
			const companions = () =>
				spawnSync("pgrep", ["-x", "idb_companion"]).stdout.toString();
			expect(companions()).not.toBe("");
			await screen?.stop();
			screen = undefined;
			await vi.waitFor(() => expect(companions()).toBe(""), { timeout: 5000 });
		});
	},
);
