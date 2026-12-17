import { execFileSync, spawnSync } from "node:child_process";

/** The ffmpeg the tests record with: the one on PATH, as in AGENTS.md. */
export const FFMPEG = "ffmpeg";

/** A 320×200 JPEG of one colour, as base64. */
export function jpeg(color: string): string {
	return execFileSync(FFMPEG, [
		...["-loglevel", "error", "-f", "lavfi"],
		...["-i", `color=c=${color}:size=320x200`, "-frames:v", "1"],
		...["-f", "image2", "-c:v", "mjpeg", "pipe:1"],
	]).toString("base64");
}

/** The colour of a JPEG, scaled to one pixel, as [r, g, b]. */
export function colorOf(image: Buffer): number[] {
	const rgb = execFileSync(
		FFMPEG,
		[
			...["-loglevel", "error", "-i", "pipe:0", "-vf", "scale=1:1"],
			...["-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
		],
		{ input: image },
	);
	return [...rgb];
}

/** An MP4's video codec and how many seconds it plays, by decoding all of it. */
export function probe(mp4: Buffer): { codec?: string; duration: number } {
	const { stderr } = spawnSync(
		FFMPEG,
		["-hide_banner", "-i", "pipe:0", "-f", "null", "-"],
		{ input: mp4 },
	);
	const log = stderr.toString();
	const time = [...log.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].at(-1);
	return {
		codec: /Video: (\w+)/.exec(log)?.[1],
		duration: time
			? Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3])
			: Number.NaN,
	};
}
