// Avatar image sniffing (info pane slice 5a, docs/info-pane-plan.md): what a bot's uploaded avatar bytes are, read
// from the file header only. Pure: no decoding, no I/O. PNG (signature + IHDR) and still WebP (RIFF…WEBP + a VP8,
// VP8L or VP8X chunk) are accepted; everything else (SVG, GIF, JPEG, animated WebP…) is refused, because the bytes
// are served back to the browser and an image format that can carry script or motion is not worth the risk.

/** Largest avatar file stored and the largest request body the upload route reads (512 KiB). */
export const AVATAR_MAX_BYTES = 512 * 1024;
/** Largest width and height (pixels) the header may declare. */
export const AVATAR_MAX_PIXELS = 512;

export type AvatarImageType = "image/png" | "image/webp";

/** `unsupported` = not a PNG or still WebP (HTTP 415), `invalid` = a PNG/WebP header that is broken or out of range (400), `too-large` = over the byte cap (413). */
export type AvatarImageProblem = "unsupported" | "invalid" | "too-large";

/** An avatar upload the server refuses; `problem` tells the API layer which status to answer. */
export class AvatarImageError extends Error {
	readonly problem: AvatarImageProblem;
	constructor(problem: AvatarImageProblem, message: string) {
		super(message);
		this.name = "AvatarImageError";
		this.problem = problem;
	}
}

export type AvatarImageInfo = { type: AvatarImageType; width: number; height: number };

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The VP8X flags bit that marks an animation. */
const WEBP_ANIMATION = 0x02;

/**
 * What `bytes` are, from the header: the type and the pixel size. Throws `AvatarImageError`: `too-large` over
 * `AVATAR_MAX_BYTES`; `unsupported` when the bytes are not a PNG (signature + IHDR chunk) or a still WebP (RIFF…WEBP +
 * VP8/VP8L/VP8X chunk, no animation flag); `invalid` when that header is cut short or damaged, or a side is outside
 * 1…`AVATAR_MAX_PIXELS`.
 */
export function sniffAvatarImage(bytes: Uint8Array): AvatarImageInfo {
	if (bytes.length > AVATAR_MAX_BYTES)
		throw new AvatarImageError("too-large", "That image is too big: use one under 512 KB.");
	const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
	const info = isPng(data) ? readPng(data) : isWebp(data) ? readWebp(data) : undefined;
	if (!info) throw new AvatarImageError("unsupported", "Use a PNG or WebP picture.");
	for (const side of [info.width, info.height]) {
		if (side < 1 || side > AVATAR_MAX_PIXELS)
			throw new AvatarImageError(
				"invalid",
				`The picture must be between 1 and ${AVATAR_MAX_PIXELS} pixels on each side.`,
			);
	}
	return info;
}

function corrupt(): AvatarImageError {
	return new AvatarImageError("invalid", "That picture's header is damaged.");
}

function isPng(data: Buffer): boolean {
	return (
		data.length >= 16 &&
		data.subarray(0, 8).equals(PNG_SIGNATURE) &&
		data.toString("latin1", 12, 16) === "IHDR"
	);
}

/** The IHDR chunk: length 13, then width and height as big-endian u32. */
function readPng(data: Buffer): AvatarImageInfo {
	if (data.length < 33 || data.readUInt32BE(8) !== 13) throw corrupt();
	return { type: "image/png", width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

function isWebp(data: Buffer): boolean {
	if (data.length < 16) return false;
	if (data.toString("latin1", 0, 4) !== "RIFF" || data.toString("latin1", 8, 12) !== "WEBP")
		return false;
	const chunk = data.toString("latin1", 12, 16);
	return chunk === "VP8 " || chunk === "VP8L" || chunk === "VP8X";
}

/** The first chunk decides: VP8 (lossy), VP8L (lossless) or VP8X (extended; its animation flag is refused). */
function readWebp(data: Buffer): AvatarImageInfo {
	const chunk = data.toString("latin1", 12, 16);
	if (data.length < 20) throw corrupt();
	const size = data.readUInt32LE(16); // the first chunk's payload length
	if (chunk === "VP8 ") {
		// 3 bytes frame tag, start code 9d 01 2a, then 14-bit width and height (the top 2 bits are scaling).
		if (data.length < 30 || size < 10) throw corrupt();
		if (data[23] !== 0x9d || data[24] !== 0x01 || data[25] !== 0x2a) throw corrupt();
		return {
			type: "image/webp",
			width: data.readUInt16LE(26) & 0x3fff,
			height: data.readUInt16LE(28) & 0x3fff,
		};
	}
	if (chunk === "VP8L") {
		// Signature byte 0x2f, then 14 bits of width - 1 and 14 bits of height - 1.
		if (data.length < 25 || size < 5 || data[20] !== 0x2f) throw corrupt();
		const bits = data.readUInt32LE(21);
		return { type: "image/webp", width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
	}
	// VP8X: flags byte, 3 reserved bytes, then 24-bit canvas width - 1 and height - 1.
	if (data.length < 30 || size < 10) throw corrupt();
	if ((data[20] as number) & WEBP_ANIMATION)
		throw new AvatarImageError(
			"unsupported",
			"Animated pictures are not supported: use a still one.",
		);
	return {
		type: "image/webp",
		width: data.readUIntLE(24, 3) + 1,
		height: data.readUIntLE(27, 3) + 1,
	};
}
