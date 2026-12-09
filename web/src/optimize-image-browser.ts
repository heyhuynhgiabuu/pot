// The real browser pieces for `optimizeForUpload` (optimize-image.ts): `createImageBitmap` and an offscreen canvas element.
// Kept apart so optimize-image.ts carries no DOM types and a node test can import it (the avatar-image split). This is not
// display code: no dpr, the canvas is exactly the pixels that go up.
import type { OptimizeImageDeps } from "./optimize-image.ts";

/** The real browser pieces (`createImageBitmap`, a canvas element). Call it when needed, not at import. */
export function optimizeBrowserDeps(): OptimizeImageDeps {
	return {
		// "from-image" is the default; a browser that rejects the option still decodes (and turns the photo) without it.
		decode: async (blob, options) =>
			createImageBitmap(blob, options).catch(() => createImageBitmap(blob)),
		canvas: (width, height) => {
			const element = document.createElement("canvas");
			element.width = width;
			element.height = height;
			const context = element.getContext("2d");
			if (!context) throw new Error("Couldn't read that image.");
			context.imageSmoothingQuality = "high";
			return {
				draw: (image, w, h) => context.drawImage(image as ImageBitmap, 0, 0, w, h),
				toBlob: (type, quality) => new Promise((resolve) => element.toBlob(resolve, type, quality)),
			};
		},
	};
}
