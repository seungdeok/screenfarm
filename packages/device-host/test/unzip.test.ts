import {
	mkdtemp,
	open,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	BadArchive,
	extractApp,
	MAX_DIRECTORY,
	MAX_ENTRIES,
} from "../src/unzip.js";
import { type ZipEntry, zip } from "./zip.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

/** Extracts `archive` into a fresh folder, and returns the folder and the result. */
async function extract(archive: Buffer, maxWritten?: number) {
	const dir = await mkdtemp(join(tmpdir(), "sf-unzip-"));
	dirs.push(dir);
	const file = join(dir, "upload.zip");
	await writeFile(file, archive);
	const out = join(dir, "out");
	return { out, app: extractApp(file, out, undefined, maxWritten) };
}

const app = (...more: ZipEntry[]): ZipEntry[] => [
	{ name: "My.app/" },
	{ name: "My.app/Info.plist", data: "<plist/>", deflate: true },
	{ name: "My.app/My", data: "binary", mode: 0o104755 },
	{ name: "My.app/empty" },
	...more,
];

describe("extractApp", () => {
	it("extracts one .app, skipping __MACOSX, and drops setuid bits", async () => {
		const { out, app: name } = await extract(
			zip([...app(), { name: "__MACOSX/._My.app", data: "x" }]),
		);
		expect(await name).toBe("My.app");
		expect(await readdir(out)).toEqual(["My.app"]);
		expect(await readFile(join(out, "My.app/Info.plist"), "utf8")).toBe(
			"<plist/>",
		);
		expect((await stat(join(out, "My.app/My"))).mode & 0o7777).toBe(0o755);
	});

	it("drops the write bits for group and others", async () => {
		const { out, app: name } = await extract(
			zip(app({ name: "My.app/open", data: "x", mode: 0o100777 })),
		);
		await name;
		expect((await stat(join(out, "My.app/open"))).mode & 0o7777).toBe(0o755);
	});

	it("refuses a directory larger than 64 MiB before reading it", async () => {
		const dir = await mkdtemp(join(tmpdir(), "sf-unzip-"));
		dirs.push(dir);
		const file = join(dir, "upload.zip");
		const cdSize = MAX_DIRECTORY + 1;
		// A sparse file just big enough for the directory, then the end record that points at it.
		const end = Buffer.alloc(22);
		end.writeUInt32LE(0x06054b50, 0);
		end.writeUInt16LE(1, 8);
		end.writeUInt16LE(1, 10);
		end.writeUInt32LE(cdSize, 12);
		end.writeUInt32LE(0, 16);
		const handle = await open(file, "w");
		await handle.truncate(cdSize);
		await handle.write(end, 0, end.length, cdSize);
		await handle.close();
		await expect(extractApp(file, join(dir, "out"))).rejects.toThrow(
			"The archive's directory is too large.",
		);
	});

	it.each<[string, ZipEntry[], { zip64?: boolean }?]>([
		["an absolute path", app({ name: "/etc/x", data: "x" })],
		["a .. segment", app({ name: "My.app/../../x", data: "x" })],
		["a backslash", app({ name: "My.app\\..\\x", data: "x" })],
		["a symlink", app({ name: "My.app/link", data: "/etc", mode: 0o120777 })],
		["a Zip64 archive", app(), { zip64: true }],
		["two top-level folders", app({ name: "Other.app/x", data: "x" })],
		["a top level that isn't .app", [{ name: "My/x", data: "x" }]],
		["a file at the top level", app({ name: "README", data: "x" })],
		[
			"an encrypted file",
			app({ name: "My.app/s", data: "x", encrypted: true }),
		],
		["a damaged file", app({ name: "My.app/d", data: "x", badCrc: true })],
		["a file twice", app({ name: "My.app/My", data: "again" })],
	])("refuses %s", async (_, entries, opts) => {
		const { app: name } = await extract(zip(entries, opts));
		await expect(name).rejects.toBeInstanceOf(BadArchive);
	});

	it("refuses more than 20,000 entries", async () => {
		const many = Array.from({ length: MAX_ENTRIES }, (_, i) => ({
			name: `My.app/${i}`,
		}));
		const { app: name } = await extract(zip(app(...many)));
		await expect(name).rejects.toThrow(/more than 20000 entries/);
	});

	it("refuses an app that unpacks to more than the limit, however small its archive", async () => {
		const { app: name } = await extract(
			zip(app({ name: "My.app/big", data: "x".repeat(100), deflate: true })),
			64,
		);
		await expect(name).rejects.toThrow("The app unpacks to more than 2 GiB.");
	});

	it("refuses an upload that isn't a zip", async () => {
		const { app: name } = await extract(Buffer.from("not a zip at all"));
		await expect(name).rejects.toThrow("The upload isn't a zip archive.");
	});
});
