import { parentPort } from "node:worker_threads";
import jpeg from "jpeg-js";

/** Encodes RGB888 frames as base64 JPEG, one at a time, off the device host's event loop. */
parentPort?.on(
	"message",
	({
		width,
		height,
		image,
	}: {
		width: number;
		height: number;
		image: Uint8Array;
	}) => {
		const rgba = Buffer.alloc(width * height * 4, 255);
		for (let i = 0, j = 0; j < rgba.length; i += 3, j += 4) {
			rgba[j] = image[i] as number;
			rgba[j + 1] = image[i + 1] as number;
			rgba[j + 2] = image[i + 2] as number;
		}
		const data = jpeg
			.encode({ data: rgba, width, height }, 60)
			.data.toString("base64");
		parentPort?.postMessage({ width, height, data });
	},
);
