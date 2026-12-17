import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ERROR_STATUS } from "../packages/server/src/http.js";
import { CLOSE_CODES, WS_ERROR_CODES } from "../packages/server/src/viewer.js";
import { FakeDriver, KEY, setup } from "../packages/server/test/harness.js";

// Pins facts in docs/spec/SPEC.md §8 to the server, so drift fails CI.
const spec = readFileSync(
	join(import.meta.dirname, "..", "docs", "spec", "SPEC.md"),
	"utf8",
);

/** The rows of the table whose header row starts with `header`, as cells. */
function table(header: string): string[][] {
	const lines = spec.split("\n");
	const start = lines.findIndex((l) => l.startsWith(header));
	expect(start, `SPEC.md has a table starting ${header}`).toBeGreaterThan(-1);
	const rows: string[][] = [];
	for (const line of lines.slice(start + 2)) {
		if (!line.startsWith("|")) break;
		rows.push(
			line
				.split("|")
				.slice(1, -1)
				.map((c) => c.trim()),
		);
	}
	return rows;
}
const ticked = (cell: string) =>
	[...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

describe("SPEC.md §8 matches the server", () => {
	const errors = () =>
		table("| Code | HTTP | `/ws` |").map(([code, http, ws]) => ({
			code: ticked(code)[0],
			http: http === "" ? undefined : Number(http),
			ws: ws === "yes",
		}));

	it("lists every HTTP error code with the status the server sends", () => {
		const listed = Object.fromEntries(
			errors()
				.filter((e) => e.http !== undefined)
				.map((e) => [e.code, e.http]),
		);
		expect(listed).toEqual(ERROR_STATUS);
	});

	it("lists every /ws error code the server sends", () => {
		const listed = errors()
			.filter((e) => e.ws)
			.map((e) => e.code);
		expect(listed.sort()).toEqual([...WS_ERROR_CODES].sort());
	});

	it("has the SDK's Target.driver take the drivers POST /runs takes", () => {
		const sdk = readFileSync(
			join(import.meta.dirname, "..", "packages", "sdk-js", "src", "index.ts"),
			"utf8",
		);
		const drivers = (text: string) =>
			[...text.matchAll(/"(\w+)"/g)].map((m) => m[1]).sort();
		const inSdk = /^\tdriver: ([^;]+);/m.exec(sdk)?.[1] ?? "";
		const inSpec = spec.split("\n").find((l) => l.startsWith("| `POST /runs`"));
		const specDrivers = /driver: ([^,]+), device\?/.exec(
			inSpec?.replaceAll("\\|", "|") ?? "",
		)?.[1];
		expect(drivers(inSdk)).toEqual(drivers(specDrivers ?? ""));
		expect(drivers(inSdk)).toEqual(["android", "ios", "web", "webkit"]);
	});

	it("lists the /ws close codes", () => {
		const listed = table("| Close code |").map(([code]) =>
			Number(ticked(code)[0]),
		);
		expect(listed.sort()).toEqual(Object.values(CLOSE_CODES).sort());
	});

	it("has no REST route the server doesn't handle", async () => {
		// An iOS screen, so its /wda route is there too.
		const { submit, app } = await setup(4, undefined, {
			maxIosScreens: 1,
			drivers: { ios: new FakeDriver() },
		});
		const { body: run } = await submit({ targets: [{ driver: "ios" }] });
		const ids: Record<string, string> = {
			":id": run.id,
			":runId": run.id,
			":screenId": run.screens[0].id,
			":token": run.token,
			"*": "viewer.css",
		};
		const routes = table("| Method and path |").flatMap(([cell]) => {
			if (cell.startsWith("WS")) return [];
			const [first, ...more] = ticked(cell);
			const [method, path] = first.split(" ");
			return [path, ...more].map((p) => ({
				method,
				path: p
					.replace(/\?.*$/, "")
					.replace(/:id|:runId|:screenId|:token|\*/g, (k) => ids[k]),
			}));
		});
		expect(routes.length).toBeGreaterThan(8);
		for (const { method, path } of routes) {
			const res = await fetch(app.url + path, {
				method,
				headers: {
					authorization: `Bearer ${path === "/runs" ? KEY : run.token}`,
				},
			});
			const body: { error?: { code: string } } = res.headers
				.get("content-type")
				?.includes("json")
				? ((await res.json()) as { error?: { code: string } })
				: {};
			expect(body.error?.code, `${method} ${path}`).not.toBe("not_found");
		}
	});

	it("has no WS route with a token query the server doesn't handle", async () => {
		const { submit, app, upgradeStatus } = await setup();
		const { body: run } = await submit();
		const paths = table("| Method and path |").flatMap(([cell]) =>
			ticked(cell)
				.filter((c) => c.startsWith("WS ") && c.includes("?token="))
				.map((c) =>
					c
						.slice(3)
						.replace(/\?.*$/, "")
						.replace(":screenId", run.screens[0].id),
				),
		);
		expect(paths.map((p) => p.split("/")[1]).sort()).toEqual([
			"adb",
			"cdp",
			"pw",
		]);
		for (const path of paths) {
			// Without a token, a handled route is refused at auth, not as unknown.
			expect(await upgradeStatus(app.wsUrl + path), path).toBe(401);
		}
	});
});
