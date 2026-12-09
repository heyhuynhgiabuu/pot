// Tiny hand-built avatar image headers for tests: just enough bytes for the header sniffing (nothing is decoded).

function u32be(value: number): Buffer {
	const buffer = Buffer.alloc(4);
	buffer.writeUInt32BE(value);
	return buffer;
}

function u32le(value: number): Buffer {
	const buffer = Buffer.alloc(4);
	buffer.writeUInt32LE(value);
	return buffer;
}

/** A PNG: signature, an IHDR chunk of the given size (CRC left zero), an empty IEND chunk. */
export function png(width: number, height: number, extra = 0): Buffer {
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		u32be(13),
		Buffer.from("IHDR"),
		u32be(width),
		u32be(height),
		Buffer.from([8, 6, 0, 0, 0]),
		u32be(0),
		u32be(0),
		Buffer.from("IEND"),
		u32be(0),
		Buffer.alloc(extra, 1),
	]);
}

/** A RIFF container around one chunk. */
function riff(chunk: string, payload: Buffer, extra: number): Buffer {
	const body = Buffer.concat([Buffer.from(chunk), u32le(payload.length), payload]);
	return Buffer.concat([
		Buffer.from("RIFF"),
		u32le(4 + body.length + extra),
		Buffer.from("WEBP"),
		body,
		Buffer.alloc(extra, 2),
	]);
}

/** A lossy WebP (`VP8 `): frame tag, start code, 14-bit sizes. */
export function webpLossy(width: number, height: number, extra = 0): Buffer {
	const sizes = Buffer.alloc(4);
	sizes.writeUInt16LE(width, 0);
	sizes.writeUInt16LE(height, 2);
	return riff(
		"VP8 ",
		Buffer.concat([Buffer.from([0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a]), sizes]),
		extra,
	);
}

/** A lossless WebP (`VP8L`): 0x2f, then 14 bits of width - 1 and 14 bits of height - 1. */
export function webpLossless(width: number, height: number, extra = 0): Buffer {
	const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
	return riff("VP8L", Buffer.concat([Buffer.from([0x2f]), u32le(bits)]), extra);
}

/** An extended WebP (`VP8X`): flags (0x02 = animation), 24-bit canvas width - 1 and height - 1. */
export function webpExtended(width: number, height: number, flags = 0, extra = 0): Buffer {
	const payload = Buffer.alloc(10);
	payload[0] = flags;
	payload.writeUIntLE(width - 1, 4, 3);
	payload.writeUIntLE(height - 1, 7, 3);
	return riff("VP8X", payload, extra);
}

export const GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1");
export const JPEG = Buffer.from([
	0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
]);
export const SVG = Buffer.from(
	'<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>',
);
