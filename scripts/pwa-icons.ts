// PWA icons (M7a): deterministic PNGs from Node built-ins only (zlib), written by `npm run build:ui`. The mark is the
// app's blob avatar shape in its own palette: a light disc on the dark `--ink` square. The maskable icon fills the whole
// square (the OS crops it) and keeps the disc inside the 80% safe zone.
import { deflateSync } from "node:zlib";

const BG = [0x1c, 0x1a, 0x17] as const; // --ink
const FG = [0xf5, 0xf4, 0xf2] as const; // --canvas

/** Icon size, the disc radius as a fraction of the size, and whether the corners are rounded (non-maskable only). */
export type IconSpec = { size: number; disc: number; rounded: boolean };

/** The files written to the UI directory, by name. */
export const ICON_SPECS: Readonly<Record<string, IconSpec>> = {
	"icon-192.png": { size: 192, disc: 0.3, rounded: true },
	"icon-512.png": { size: 512, disc: 0.3, rounded: true },
	"icon-maskable-512.png": { size: 512, disc: 0.26, rounded: false },
	// iOS rounds the corners itself and does not like transparency.
	"apple-touch-icon.png": { size: 180, disc: 0.3, rounded: false },
};

/** Renders one icon as a PNG (RGBA, 3x3 supersampled edges); the same input always gives the same bytes. */
export function renderIcon(spec: IconSpec): Buffer {
	const { size } = spec;
	const raw = Buffer.alloc(size * (size * 4 + 1));
	const corner = size * 0.22;
	const radius = size * spec.disc;
	const mid = size / 2;
	const sub = 3;
	for (let y = 0; y < size; y++) {
		const row = y * (size * 4 + 1);
		raw[row] = 0;
		for (let x = 0; x < size; x++) {
			let inside = 0;
			let disc = 0;
			for (let sy = 0; sy < sub; sy++) {
				for (let sx = 0; sx < sub; sx++) {
					const px = x + (sx + 0.5) / sub;
					const py = y + (sy + 0.5) / sub;
					if (!spec.rounded || inRoundedSquare(px, py, size, corner)) inside++;
					if ((px - mid) ** 2 + (py - mid) ** 2 <= radius ** 2) disc++;
				}
			}
			const total = sub * sub;
			const mix = disc / total;
			const at = row + 1 + x * 4;
			const [bgR, bgG, bgB] = BG;
			const [fgR, fgG, fgB] = FG;
			raw[at] = Math.round(bgR + (fgR - bgR) * mix);
			raw[at + 1] = Math.round(bgG + (fgG - bgG) * mix);
			raw[at + 2] = Math.round(bgB + (fgB - bgB) * mix);
			raw[at + 3] = Math.round((inside / total) * 255);
		}
	}
	return png(size, raw);
}

function inRoundedSquare(x: number, y: number, size: number, r: number): boolean {
	const dx = Math.max(r - x, x - (size - r), 0);
	const dy = Math.max(r - y, y - (size - r), 0);
	return dx * dx + dy * dy <= r * r;
}

function png(size: number, raw: Buffer): Buffer {
	const head = Buffer.alloc(13);
	head.writeUInt32BE(size, 0);
	head.writeUInt32BE(size, 4);
	head.set([8, 6, 0, 0, 0], 8); // 8-bit RGBA
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", head),
		chunk("IDAT", deflateSync(raw, { level: 9 })),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

function chunk(type: string, data: Buffer): Buffer {
	const out = Buffer.alloc(12 + data.length);
	out.writeUInt32BE(data.length, 0);
	out.write(type, 4, "ascii");
	data.copy(out, 8);
	out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
	return out;
}

function crc32(bytes: Buffer): number {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
	}
	return (crc ^ 0xffffffff) >>> 0;
}
