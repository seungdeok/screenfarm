import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { InputEvent } from "@screenfarm/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { iosScreens } from "../src/ios.js";
import type { DeviceScreen } from "../src/screen.js";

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
