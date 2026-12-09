// The real browser pieces for `prepareAvatarImage` (avatar-image.ts): `createImageBitmap` and a canvas element. Kept apart so
// avatar-image.ts has no DOM types and a node test can import it.
import { type AvatarImageDeps, AvatarImageProblem } from "./avatar-image.ts";

/** The real browser pieces (`createImageBitmap`, a canvas element). Call it when needed, not at import. */
export function browserDeps(): AvatarImageDeps {
	return {
		// "from-image" is the default; a browser that rejects the option still decodes (and turns the photo) without it.
		decode: (file, options) =>
			createImageBitmap(file, options).catch(() => createImageBitmap(file)),
		canvas: (side) => {
			const element = document.createElement("canvas");
			element.width = side;
			element.height = side;
			const context = element.getContext("2d");
			if (!context) throw new AvatarImageProblem("Couldn't read that image.");
			context.imageSmoothingQuality = "high";
			return {
				draw: (image, sx, sy, source) =>
					context.drawImage(image as ImageBitmap, sx, sy, source, source, 0, 0, side, side),
				toBlob: (type, quality) => new Promise((resolve) => element.toBlob(resolve, type, quality)),
			};
		},
	};
}
