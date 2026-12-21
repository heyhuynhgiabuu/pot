// Shrinking a picked picture before it is uploaded (docs/attach-files-plan.md, "Optimize images on pick" — clop parity):
// the composer does not refuse a big photo outright, it re-encodes it in the browser first. A picture over 20 MiB MUST
// shrink (a result still over the cap is refused as before); one over 2 MiB shrinks only when that is a real win (≤ 80% of
// the original); anything smaller, an animated GIF (a canvas would drop the animation) or a file the browser cannot decode
// keeps its own bytes. The picture is decoded with the photo's EXIF turn, its long edge scaled to `MAX_EDGE` (clop's cap,
// and what the model sees) only when it is larger, and encoded WebP q0.85 (JPEG q0.85 where the browser cannot write WebP).
// Pure apart from the injected browser pieces (`OptimizeImageDeps`), so a node test drives it with fakes;
// optimize-image-browser.ts builds the real ones (the avatar-image split).
import { UPLOAD_MAX_BYTES } from "../../src/shared/media-limits.ts";
import { formatSize } from "./library.ts";

/** Above this size a picture is optimised when the result is a real win (≤ `WIN_SHARE` of the original). */
export const OPTIMIZE_ABOVE = 2 * 1024 * 1024;
/** The server's (and the Library's) cap on one non-media upload: a picture above it must shrink or be refused. */
export const MAX_UPLOAD_BYTES = UPLOAD_MAX_BYTES;
/** The long edge a picture is scaled down to, in pixels (clop's cap). */
export const MAX_EDGE = 1568;
/** The quality asked of the encoder (WebP first, JPEG where WebP is unavailable). */
export const QUALITY = 0.85;
/** A result is kept only at or under this share of the original: a re-encode must be worth its loss. */
export const WIN_SHARE = 0.8;
/** Animated images are left alone: a re-encode through a canvas would drop the animation (they keep their bytes). */
export const ANIMATION_TYPE = "image/gif";

const WEBP = "image/webp";
const JPEG = "image/jpeg";

/** A picked file from the outside: a name, a declared type and a size. */
export type PickableFile = { name: string; type?: string; size: number };

/** A decoded picture: its size, and `close` to free it (`createImageBitmap` in a browser). */
export type DecodedImage = { width: number; height: number; close: () => void };

/** A canvas at the picture's upload size: the decoded picture drawn over all of it, then encoded. */
export type OptimizeCanvas = {
	/** Draw the decoded picture over the whole canvas, scaled to `width`×`height`. */
	draw: (image: DecodedImage, width: number, height: number) => void;
	/** Encode as `type` at `quality`; the browser may answer another type (no such encoder) or null (it could not). */
	toBlob: (type: string, quality: number) => Promise<Blob | null>;
};

/** The browser pieces: `createImageBitmap` (EXIF turns applied by `options`) and a canvas of `width`×`height`. */
export type OptimizeImageDeps = {
	decode: (blob: Blob, options: { imageOrientation: "from-image" }) => Promise<DecodedImage>;
	canvas: (width: number, height: number) => OptimizeCanvas;
};

/** The answer: the bytes that go up (or the same file untouched), or the cap's refusal when the shrink was not enough. */
export type Optimized =
	| { tooBig: true }
	| { tooBig?: false; bytes: Blob; changed: false; originalSize: number }
	| { tooBig?: false; bytes: Blob; changed: true; originalSize: number; note: string };

/** The size a decoded picture is uploaded at: the long edge capped at `MAX_EDGE`, whole pixels, never enlarged. */
export function fitEdge(width: number, height: number): { width: number; height: number } {
	const long = Math.max(width, height);
	if (long <= MAX_EDGE) return { width, height };
	const scale = MAX_EDGE / long;
	return {
		width: Math.max(1, Math.round(width * scale)),
		height: Math.max(1, Math.round(height * scale)),
	};
}

/** Is this pick one the optimiser looks at at all: an image that is no animation, and over `OPTIMIZE_ABOVE`? */
export function worthOptimizing(file: PickableFile): boolean {
	const type = file.type ?? "";
	return type.startsWith("image/") && type !== ANIMATION_TYPE && file.size > OPTIMIZE_ABOVE;
}

/** Fallback image optimizer deps used when no file needs shrinking or the optimizer chunk fails to load. */
export const FALLBACK_IMAGE_DEPS: OptimizeImageDeps = {
	decode: () => Promise.reject(new Error("image optimizer unavailable")),
	canvas: () => {
		throw new Error("image optimizer unavailable");
	},
};

/** Load browser image optimizer deps only when a picked file needs optimization; fall back safely on load failure. */
export async function resolveImageDeps(
	files: readonly PickableFile[],
	load: () => Promise<OptimizeImageDeps>,
): Promise<OptimizeImageDeps> {
	if (!files.some(worthOptimizing)) return FALLBACK_IMAGE_DEPS;
	try {
		return await load();
	} catch {
		return FALLBACK_IMAGE_DEPS;
	}
}

/**
 * `file` ready to upload. Not an image (or an animated GIF), or at or under 2 MiB: the file itself, nothing decoded.
 * Otherwise the picture is decoded (EXIF-aware), scaled so its long edge is at most `MAX_EDGE`, and encoded WebP q0.85 —
 * kept when the result is ≤ 80% of the original, the original's bytes kept otherwise (`changed: false`). A picture over
 * 20 MiB MUST shrink: a result still over the cap answers `{ tooBig: true }` (the chip's existing refusal). A decode that
 * throws, or an encoder that writes nothing usable, keeps the original's bytes — an optimisation never loses a pick.
 * `bytes` is what is decoded: a picked `File` itself (a `Blob`, which a test is free to stand in for).
 */
export async function optimizeForUpload(
	file: PickableFile,
	bytes: Blob,
	deps: OptimizeImageDeps,
): Promise<Optimized> {
	const keep: Optimized = { tooBig: false, bytes, changed: false, originalSize: file.size };
	if (!worthOptimizing(file)) return keep;
	const shrunk = await shrink(file, bytes, deps);
	if (shrunk) return shrunk;
	// Nothing usable came back: the original bytes stay, and the cap's refusal applies if they are over it.
	return file.size > MAX_UPLOAD_BYTES ? { tooBig: true } : keep;
}

/**
 * Decode, scale, encode. The optimiser's answer when it is usable — always for a picture over the cap (it must shrink, so
 * any result that fits is kept), only when it is a real win otherwise — and null when there is nothing to keep.
 */
async function shrink(
	file: PickableFile,
	bytes: Blob,
	deps: OptimizeImageDeps,
): Promise<Optimized | null> {
	let image: DecodedImage;
	try {
		image = await deps.decode(bytes, { imageOrientation: "from-image" });
	} catch {
		return null; // undecodable: the pick keeps its own bytes
	}
	try {
		if (!(image.width > 0 && image.height > 0)) return null;
		const size = fitEdge(image.width, image.height);
		const canvas = deps.canvas(size.width, size.height);
		canvas.draw(image, size.width, size.height);
		const blob = await encode(canvas);
		if (!blob || !(blob.size > 0)) return null;
		const result: Optimized = {
			tooBig: false,
			bytes: blob,
			changed: true,
			originalSize: file.size,
			note: `Optimized from ${formatSize(file.size)}`,
		};
		// Over the cap the shrink is mandatory: a result that fits is the upload, however small the win.
		if (file.size > MAX_UPLOAD_BYTES)
			return blob.size <= MAX_UPLOAD_BYTES ? result : { tooBig: true };
		return blob.size <= Math.floor(file.size * WIN_SHARE) ? result : null;
	} finally {
		image.close();
	}
}

/** WebP q0.85 — else JPEG q0.85 (a browser without a WebP encoder) — else null (nothing usable was produced). */
async function encode(canvas: OptimizeCanvas): Promise<Blob | null> {
	const webp = await canvas.toBlob(WEBP, QUALITY);
	if (webp?.type === WEBP) return webp;
	const jpeg = await canvas.toBlob(JPEG, QUALITY);
	return jpeg?.type === JPEG ? jpeg : null;
}
