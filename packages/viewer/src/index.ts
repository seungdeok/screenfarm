/**
 * The viewer package directory: `public/` holds index.html and the stylesheet,
 * `dist/` the compiled scripts. The server serves both.
 */
export const root = new URL("../", import.meta.url);
