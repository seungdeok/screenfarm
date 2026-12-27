import { createReadStream, createWriteStream } from "node:fs";
import { type FileHandle, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, createInflateRaw } from "node:zlib";

/** The archive checks of ADR 0037. */
export const MAX_ENTRIES = 20_000;
export const MAX_WRITTEN = 2 * 1024 ** 3;
/** A 20,000-entry `.app`'s central directory takes a few MB. */
export const MAX_DIRECTORY = 64 * 1024 ** 2;

/** Why an archive was refused, in words a person reads. */
export class BadArchive extends Error {}

interface Entry {
	name: string;
	method: number;
	crc: number;
	compressed: number;
	/** Where the entry's local header starts. */
	offset: number;
	mode: number;
	directory: boolean;
}

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

/**
 * Extracts the zip at `file` into `dir`, one entry at a time, refusing the
 * whole archive on any entry that fails the checks (ADR 0037). Returns the
 * name of its one top-level `.app` directory.
 */
export async function extractApp(
	file: string,
	dir: string,
	signal?: AbortSignal,
	maxWritten = MAX_WRITTEN,
): Promise<string> {
	const handle = await open(file, "r");
	let entries: Entry[];
	try {
		entries = await readDirectory(handle);
		for (const e of entries) e.offset = await dataOffset(handle, e.offset);
	} finally {
		await handle.close();
	}
	const kept = entries.filter((e) => !isMacMetadata(e.name));
	const app = topLevelApp(kept);
	try {
		await writeEntries(file, dir, kept, signal, maxWritten);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "EEXIST" || code === "ENOTDIR") {
			throw new BadArchive(
				"The archive has a file twice, or a file where a folder goes.",
			);
		}
		throw err;
	}
	return app;
}

async function writeEntries(
	file: string,
	dir: string,
	kept: Entry[],
	signal: AbortSignal | undefined,
	maxWritten: number,
): Promise<void> {
	let written = 0;
	for (const e of kept) {
		signal?.throwIfAborted();
		const path = join(dir, ...e.name.split("/").filter(Boolean));
		if (e.directory) {
			await mkdir(path, { recursive: true, mode: 0o755 });
			continue;
		}
		await mkdir(join(path, ".."), { recursive: true, mode: 0o755 });
		let crc = 0;
		const count = new Transform({
			transform(chunk: Buffer, _encoding, done) {
				written += chunk.length;
				if (written > maxWritten) {
					return done(new BadArchive("The app unpacks to more than 2 GiB."));
				}
				crc = crc32(chunk, crc);
				done(null, chunk);
			},
		});
		const read =
			e.compressed === 0
				? Readable.from([])
				: createReadStream(file, {
						start: e.offset,
						end: e.offset + e.compressed - 1,
					});
		// "wx": an entry never writes through a file that is already there.
		const write = createWriteStream(path, { flags: "wx", mode: e.mode });
		if (e.method === 8) {
			await pipeline(read, createInflateRaw(), count, write, { signal });
		} else {
			await pipeline(read, count, write, { signal });
		}
		if (crc >>> 0 !== e.crc) {
			throw new BadArchive(`The archive's file ${e.name} is damaged.`);
		}
	}
}

/** The central directory's entries, checked. */
async function readDirectory(handle: FileHandle): Promise<Entry[]> {
	const { size } = await handle.stat();
	// The end record is at most 22 bytes plus a 64 KiB comment from the end.
	const tailSize = Math.min(size, 22 + 0xffff);
	const tail = await read(handle, size - tailSize, tailSize);
	let at = -1;
	for (let i = tail.length - 22; i >= 0; i--) {
		if (tail.readUInt32LE(i) === EOCD) {
			at = i;
			break;
		}
	}
	if (at < 0) throw new BadArchive("The upload isn't a zip archive.");
	if (at >= 20 && tail.readUInt32LE(at - 20) === ZIP64_LOCATOR) {
		throw new BadArchive("Zip64 archives aren't taken.");
	}
	const count = tail.readUInt16LE(at + 10);
	const cdSize = tail.readUInt32LE(at + 12);
	const cdOffset = tail.readUInt32LE(at + 16);
	if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
		throw new BadArchive("Zip64 archives aren't taken.");
	}
	if (count > MAX_ENTRIES) {
		throw new BadArchive(`The archive has more than ${MAX_ENTRIES} entries.`);
	}
	if (cdSize > MAX_DIRECTORY) {
		throw new BadArchive("The archive's directory is too large.");
	}
	if (cdOffset + cdSize > size) {
		throw new BadArchive("The upload isn't a zip archive.");
	}
	const cd = await read(handle, cdOffset, cdSize);
	const entries: Entry[] = [];
	let p = 0;
	for (let i = 0; i < count; i++) {
		if (p + 46 > cd.length || cd.readUInt32LE(p) !== CENTRAL) {
			throw new BadArchive("The archive's directory is damaged.");
		}
		const flags = cd.readUInt16LE(p + 8);
		const method = cd.readUInt16LE(p + 10);
		const compressed = cd.readUInt32LE(p + 20);
		const nameLength = cd.readUInt16LE(p + 28);
		const extraLength = cd.readUInt16LE(p + 30);
		const commentLength = cd.readUInt16LE(p + 32);
		const attributes = cd.readUInt32LE(p + 38);
		const name = cd.toString("utf8", p + 46, p + 46 + nameLength);
		checkName(name);
		if (flags & 1)
			throw new BadArchive(`The archive's file ${name} is encrypted.`);
		if (method !== 0 && method !== 8) {
			throw new BadArchive(
				`The archive's file ${name} uses a compression it can't read.`,
			);
		}
		if (compressed === 0xffffffff || cd.readUInt32LE(p + 24) === 0xffffffff) {
			throw new BadArchive("Zip64 archives aren't taken.");
		}
		const unixMode = attributes >>> 16;
		if ((unixMode & S_IFMT) === S_IFLNK) {
			throw new BadArchive(`The archive has a symbolic link, ${name}.`);
		}
		// Permission bits only, none writable by group or others: setuid, setgid and sticky bits are dropped.
		const bits = unixMode & 0o755;
		entries.push({
			name,
			method,
			crc: cd.readUInt32LE(p + 16),
			compressed,
			offset: cd.readUInt32LE(p + 42),
			mode: bits === 0 ? 0o644 : bits | 0o600,
			directory: name.endsWith("/"),
		});
		p += 46 + nameLength + extraLength + commentLength;
	}
	return entries;
}

/** Where an entry's data starts, from its local header. */
async function dataOffset(handle: FileHandle, offset: number): Promise<number> {
	const header = await read(handle, offset, 30);
	if (header.length < 30 || header.readUInt32LE(0) !== LOCAL) {
		throw new BadArchive("The archive's directory is damaged.");
	}
	return offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
}

/** Refuses an absolute path, a `..` segment, or a backslash. */
function checkName(name: string): void {
	const segments = name.split("/");
	if (
		name === "" ||
		name.startsWith("/") ||
		name.includes("\\") ||
		/^[A-Za-z]:/.test(name) ||
		segments.some((s) => s === ".." || s === ".") ||
		segments.slice(0, -1).some((s) => s === "")
	) {
		throw new BadArchive(`The archive has a path outside its folder, ${name}.`);
	}
}

const isMacMetadata = (name: string) => name.split("/")[0] === "__MACOSX";

/** The one `*.app` directory every entry is under. */
function topLevelApp(entries: Entry[]): string {
	const tops = new Set(entries.map((e) => e.name.split("/")[0]));
	const [top] = tops;
	const nested = entries.every((e) => e.name.includes("/"));
	if (tops.size !== 1 || !top.endsWith(".app") || !nested) {
		throw new BadArchive("The archive must hold exactly one .app folder.");
	}
	return top;
}

async function read(
	handle: FileHandle,
	position: number,
	length: number,
): Promise<Buffer> {
	const buffer = Buffer.alloc(length);
	const { bytesRead } = await handle.read(buffer, 0, length, position);
	return buffer.subarray(0, bytesRead);
}
