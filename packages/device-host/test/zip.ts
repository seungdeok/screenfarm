import { crc32, deflateRawSync } from "node:zlib";

/** An entry of a test zip. `mode` is the Unix mode, file type included. */
export interface ZipEntry {
	name: string;
	data?: string | Buffer;
	mode?: number;
	deflate?: boolean;
	/** A CRC that doesn't match the data. */
	badCrc?: boolean;
	/** Sets the encrypted flag. */
	encrypted?: boolean;
}

/** A zip archive of `entries`, built by hand so a test can make a hostile one. */
export function zip(
	entries: ZipEntry[],
	opts: { zip64?: boolean } = {},
): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const e of entries) {
		const raw = Buffer.from(e.data ?? "");
		const body = e.deflate ? deflateRawSync(raw) : raw;
		const name = Buffer.from(e.name);
		const crc = e.badCrc ? crc32(raw) ^ 1 : crc32(raw);
		const method = e.deflate ? 8 : 0;
		const flags = e.encrypted ? 1 : 0;
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(flags, 6);
		local.writeUInt16LE(method, 8);
		local.writeUInt32LE(crc >>> 0, 14);
		local.writeUInt32LE(body.length, 18);
		local.writeUInt32LE(raw.length, 22);
		local.writeUInt16LE(name.length, 26);
		locals.push(local, name, body);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE((3 << 8) | 20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(flags, 8);
		central.writeUInt16LE(method, 10);
		central.writeUInt32LE(crc >>> 0, 16);
		central.writeUInt32LE(body.length, 20);
		central.writeUInt32LE(raw.length, 24);
		central.writeUInt16LE(name.length, 28);
		const mode = e.mode ?? (e.name.endsWith("/") ? 0o40755 : 0o100644);
		central.writeUInt32LE((mode << 16) >>> 0, 38);
		central.writeUInt32LE(offset, 42);
		centrals.push(central, name);
		offset += 30 + name.length + body.length;
	}
	const cd = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(cd.length, 12);
	end.writeUInt32LE(offset, 16);
	const parts = [...locals, cd];
	if (opts.zip64) {
		const locator = Buffer.alloc(20);
		locator.writeUInt32LE(0x07064b50, 0);
		parts.push(locator);
	}
	return Buffer.concat([...parts, end]);
}
