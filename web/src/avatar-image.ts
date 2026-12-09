// Getting a picture ready to be a bot's avatar (docs/info-pane-plan.md, slice 5b): refuse what the server would, decode in the
// browser (EXIF turns applied), centre-crop to a square, draw it at 256×256 and encode it as WebP (PNG where the browser cannot
// write WebP) — so the upload is small and never an SVG or an animation. Pure apart from the injected browser pieces
// (`AvatarImageDeps`), so a test drives it with fakes; avatar-image-browser.ts builds the real ones.

/** The side of the avatar picture sent to the server, in pixels. */
export const AVATAR_SIDE = 256;
/** The largest file read at all: a bigger one is refused before it is decoded. */
export const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
/** The server's cap on the stored picture (`AVATAR_MAX_BYTES`, src/core/avatar-image.ts). */
export const MAX_AVATAR_BYTES = 512 * 1024;
/** The file types that are read: PNG, JPEG, WebP and GIF (first frame). SVG is not among them (it can carry script). */
export const SOURCE_TYPES: readonly string[] = [
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
];

/** A picture that cannot be used; the message is a plain sentence for the person. */
export class AvatarImageProblem extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AvatarImageProblem";
	}
}

/** A decoded picture: its size, and `close` to free it. */
export type DecodedImage = { width: number; height: number; close?: () => void };

/** A square canvas: draw a region of the decoded image over all of it, then encode. */
export type SquareCanvas = {
	draw: (image: DecodedImage, sx: number, sy: number, side: number) => void;
	/** Encode as `type`; the browser may answer another type (no WebP encoder) or null (it could not). */
	toBlob: (type: string, quality?: number) => Promise<Blob | null>;
};

/** The browser pieces: `createImageBitmap` and a canvas of `side`×`side` pixels. */
export type AvatarImageDeps = {
	decode: (file: Blob, options: { imageOrientation: "from-image" }) => Promise<DecodedImage>;
	canvas: (side: number) => SquareCanvas;
};

/** The biggest centred square of a `width`×`height` picture: its left and top edge and its side. */
export function centreSquare(
	width: number,
	height: number,
): { sx: number; sy: number; side: number } {
	const side = Math.min(width, height);
	return { sx: Math.floor((width - side) / 2), sy: Math.floor((height - side) / 2), side };
}

/**
 * `file` as a 256×256 WebP (or PNG) blob of at most 512 KiB. Throws `AvatarImageProblem` with a plain sentence: a type that is
 * not PNG/JPEG/WebP/GIF, a file over 20 MB (both before anything is decoded), a picture the browser cannot read, or one that is
 * still too big once shrunk.
 */
export async function prepareAvatarImage(file: Blob, deps: AvatarImageDeps): Promise<Blob> {
	if (!SOURCE_TYPES.includes(file.type))
		throw new AvatarImageProblem("Use a PNG, JPEG, WebP or GIF image.");
	if (file.size > MAX_SOURCE_BYTES) throw new AvatarImageProblem("That file is too big.");
	let image: DecodedImage;
	try {
		image = await deps.decode(file, { imageOrientation: "from-image" });
	} catch {
		throw new AvatarImageProblem("Couldn't read that image.");
	}
	try {
		if (!(image.width > 0 && image.height > 0))
			throw new AvatarImageProblem("Couldn't read that image.");
		const { sx, sy, side } = centreSquare(image.width, image.height);
		const canvas = deps.canvas(AVATAR_SIDE);
		canvas.draw(image, sx, sy, side);
		let blob = await canvas.toBlob("image/webp", 0.9);
		// A browser without a WebP encoder answers PNG (Safari before 17) or nothing.
		if (blob?.type !== "image/webp") blob = await canvas.toBlob("image/png");
		if (!blob || (blob.type !== "image/webp" && blob.type !== "image/png"))
			throw new AvatarImageProblem("Couldn't read that image.");
		if (blob.size > MAX_AVATAR_BYTES)
			throw new AvatarImageProblem("That image is too big. Try a simpler picture.");
		return blob;
	} finally {
		image.close?.();
	}
}
