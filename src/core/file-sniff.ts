// What a bot-written file is, read from its first bytes only (info pane slice 6a, docs/info-pane-plan.md). The name is
// never consulted: a file's type is whatever its bytes say. Pure: no decoding beyond a UTF-8 validity check, no I/O.
// Only formats the browser shows without running anything count as `image`/`pdf`/`video`/`audio`; SVG and HTML are never
// sniffed as such (they would be script), they fall into `text` or `binary`.
import { isUtf8 } from "node:buffer";

export type SniffedFile =
	| { kind: "image"; type: "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/avif" }
	| { kind: "pdf"; type: "application/pdf" }
	| { kind: "video"; type: "video/mp4" | "video/quicktime" | "video/webm" | "video/ogg" }
	| { kind: "audio"; type: "audio/mpeg" | "audio/mp4" | "audio/wav" | "audio/ogg" | "audio/flac" }
	| { kind: "text"; type: "text/plain; charset=utf-8" }
	| { kind: "binary"; type: "application/octet-stream" };

/** Options controlling `sniffFile` when inspecting only a leading prefix of a larger file. */
export type SniffOptions = {
	/** When true, an incomplete valid UTF-8 sequence split at the end of `bytes` does not disqualify `text`. */
	prefix?: boolean;
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EBML_SIGNATURE = Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3);
const HEIC_FTYP_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs"]);
const AVIF_FTYP_BRANDS = new Set(["avif", "avis"]);
const GENERIC_IMAGE_FTYP_BRANDS = new Set(["mif1", "msf1"]);
const MP4_VIDEO_BRANDS = new Set([
	"isom",
	"iso2",
	"iso3",
	"iso4",
	"iso5",
	"iso6",
	"mp41",
	"mp42",
	"M4V ",
	"avc1",
	"mp71",
	"dash",
	"3gp4",
	"3gp5",
	"3gp6",
	"3g2a",
	"f4v ",
]);

// MPEG audio bitrate tables (kbps) indexed by [versionGroup][layerIndex][bitrateIndex].
// versionGroup: 0 = MPEG-1, 1 = MPEG-2 / MPEG-2.5; layerIndex: 0 = Layer III, 1 = Layer II, 2 = Layer I.
const MPEG_BITRATES: readonly (readonly (readonly number[])[])[] = [
	[
		[0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0],
		[0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0],
		[0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0],
	],
	[
		[0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
		[0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
		[0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0],
	],
];

const MPEG_SAMPLE_RATES: readonly (readonly number[])[] = [
	[11025, 12000, 8000, 0], // MPEG-2.5 (versionBits = 0)
	[0, 0, 0, 0], // reserved
	[22050, 24000, 16000, 0], // MPEG-2 (versionBits = 2)
	[44100, 48000, 32000, 0], // MPEG-1 (versionBits = 3)
];

/** Does `data` start with `prefix` (a length guard first: a short file never reads past its end)? */
function startsWith(data: Uint8Array, prefix: Uint8Array): boolean {
	if (data.length < prefix.length) return false;
	for (let i = 0; i < prefix.length; i++) if (data[i] !== prefix[i]) return false;
	return true;
}

const ascii = (text: string): Uint8Array => Buffer.from(text, "latin1");

function asciiSlice(data: Uint8Array, start: number, end: number): string {
	return Buffer.from(data.buffer, data.byteOffset + start, end - start).toString("latin1");
}

function readUInt32BE(data: Uint8Array, offset: number): number {
	return (
		((data[offset] ?? 0) * 0x1000000 +
			(((data[offset + 1] ?? 0) << 16) |
				((data[offset + 2] ?? 0) << 8) |
				(data[offset + 3] ?? 0))) >>>
		0
	);
}

/** Disambiguate ISO BMFF containers (`ftyp`): HEIC stays binary; AVIF maps to `image/avif`; QuickTime, M4A/M4B, and MP4 video map to their real MIME. */
function sniffFtyp(bytes: Uint8Array): SniffedFile | undefined {
	if (bytes.length < 16 || !startsWith(bytes.subarray(4), ascii("ftyp"))) return undefined;
	const boxSize = readUInt32BE(bytes, 0);
	if (boxSize === 1 || (boxSize !== 0 && boxSize < 16)) {
		return { kind: "binary", type: "application/octet-stream" };
	}
	const boxEnd = boxSize === 0 ? bytes.length : Math.min(boxSize, bytes.length);
	const majorBrand = asciiSlice(bytes, 8, 12);
	if (HEIC_FTYP_BRANDS.has(majorBrand)) {
		return { kind: "binary", type: "application/octet-stream" };
	}
	if (AVIF_FTYP_BRANDS.has(majorBrand)) {
		return { kind: "image", type: "image/avif" };
	}
	if (GENERIC_IMAGE_FTYP_BRANDS.has(majorBrand)) {
		let hasAvif = false;
		for (let offset = 16; offset + 4 <= boxEnd; offset += 4) {
			const compat = asciiSlice(bytes, offset, offset + 4);
			if (HEIC_FTYP_BRANDS.has(compat)) {
				return { kind: "binary", type: "application/octet-stream" };
			}
			if (AVIF_FTYP_BRANDS.has(compat)) hasAvif = true;
		}
		return hasAvif
			? { kind: "image", type: "image/avif" }
			: { kind: "binary", type: "application/octet-stream" };
	}
	if (majorBrand === "qt  ") {
		return { kind: "video", type: "video/quicktime" };
	}
	if (majorBrand === "M4A " || majorBrand === "M4B ") {
		return { kind: "audio", type: "audio/mp4" };
	}
	if (MP4_VIDEO_BRANDS.has(majorBrand)) {
		return { kind: "video", type: "video/mp4" };
	}
	for (let offset = 16; offset + 4 <= boxEnd; offset += 4) {
		const compat = asciiSlice(bytes, offset, offset + 4);
		if (MP4_VIDEO_BRANDS.has(compat)) {
			return { kind: "video", type: "video/mp4" };
		}
	}
	return { kind: "binary", type: "application/octet-stream" };
}

/** Distinguish WebM from Matroska (`.mkv`/`.mka`) via EBML DocType element `0x42 0x82`. */
function sniffEbml(bytes: Uint8Array): SniffedFile | undefined {
	if (!startsWith(bytes, EBML_SIGNATURE)) return undefined;
	const scanEnd = Math.min(bytes.length, 64);
	for (let i = 4; i + 3 <= scanEnd; i++) {
		if (bytes[i] !== 0x42 || bytes[i + 1] !== 0x82) continue;
		const vint = bytes[i + 2] ?? 0;
		if ((vint & 0x80) === 0) break;
		const len = vint & 0x7f;
		if (len < 4 || i + 3 + len > bytes.length) break;
		let docType = asciiSlice(bytes, i + 3, i + 3 + len);
		while (docType.endsWith("\0")) docType = docType.slice(0, -1);
		if (docType === "webm") return { kind: "video", type: "video/webm" };
		break;
	}
	return { kind: "binary", type: "application/octet-stream" };
}

/** Inspect the first Ogg page payload header to distinguish Theora video from Vorbis/Opus/FLAC audio. */
function sniffOgg(bytes: Uint8Array): SniffedFile | undefined {
	if (!startsWith(bytes, ascii("OggS"))) return undefined;
	if (bytes.length < 28) return { kind: "binary", type: "application/octet-stream" };
	const segCount = bytes[26] ?? 0;
	const payloadAt = 27 + segCount;
	if (payloadAt < bytes.length) {
		const payload = bytes.subarray(payloadAt);
		if (startsWith(payload, Buffer.from([0x80, 0x74, 0x68, 0x65, 0x6f, 0x72, 0x61]))) {
			return { kind: "video", type: "video/ogg" };
		}
		if (
			startsWith(payload, Buffer.from([0x01, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73])) ||
			startsWith(payload, ascii("OpusHead")) ||
			startsWith(payload, Buffer.from([0x7f, 0x46, 0x4c, 0x41, 0x43]))
		) {
			return { kind: "audio", type: "audio/ogg" };
		}
	}
	return { kind: "binary", type: "application/octet-stream" };
}

function parseMpegFrameHeader(
	bytes: Uint8Array,
	offset: number,
): { versionBits: number; layerBits: number; frameLength: number } | undefined {
	if (offset + 4 > bytes.length) return undefined;
	const b0 = bytes[offset] ?? 0;
	const b1 = bytes[offset + 1] ?? 0;
	const b2 = bytes[offset + 2] ?? 0;
	if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return undefined;
	const versionBits = (b1 >> 3) & 0x03;
	const layerBits = (b1 >> 1) & 0x03;
	if (versionBits === 1 || layerBits === 0) return undefined;
	const bitrateIdx = (b2 >> 4) & 0x0f;
	const sampleRateIdx = (b2 >> 2) & 0x03;
	if (bitrateIdx === 0 || bitrateIdx === 0x0f || sampleRateIdx === 3) return undefined;
	const versionGroup = versionBits === 3 ? 0 : 1;
	const layerIdx = layerBits - 1;
	const bitrateKbps = MPEG_BITRATES[versionGroup]?.[layerIdx]?.[bitrateIdx] ?? 0;
	const sampleRate = MPEG_SAMPLE_RATES[versionBits]?.[sampleRateIdx] ?? 0;
	if (bitrateKbps === 0 || sampleRate === 0) return undefined;
	const padding = (b2 >> 1) & 0x01;
	const frameLength =
		layerBits === 3
			? (Math.floor((12 * bitrateKbps * 1000) / sampleRate) + padding) * 4
			: Math.floor(
					((versionBits === 3 || layerBits === 2 ? 144 : 72) * bitrateKbps * 1000) / sampleRate,
				) + padding;
	if (frameLength < 4) return undefined;
	return { versionBits, layerBits, frameLength };
}

function isMp3(bytes: Uint8Array): boolean {
	const id3Major = bytes[3] ?? 0xff;
	const id3ReservedMask = id3Major === 2 ? 0x3f : id3Major === 3 ? 0x1f : 0x0f;
	if (
		bytes.length >= 10 &&
		bytes[0] === 0x49 &&
		bytes[1] === 0x44 &&
		bytes[2] === 0x33 &&
		id3Major >= 2 &&
		id3Major <= 4 &&
		(bytes[4] ?? 0xff) < 0xff &&
		((bytes[5] ?? 0xff) & id3ReservedMask) === 0 &&
		((bytes[6] ?? 0x80) & 0x80) === 0 &&
		((bytes[7] ?? 0x80) & 0x80) === 0 &&
		((bytes[8] ?? 0x80) & 0x80) === 0 &&
		((bytes[9] ?? 0x80) & 0x80) === 0
	) {
		return true;
	}
	const first = parseMpegFrameHeader(bytes, 0);
	if (!first) return false;
	if (first.frameLength + 4 <= bytes.length) {
		const second = parseMpegFrameHeader(bytes, first.frameLength);
		return (
			second !== undefined &&
			second.versionBits === first.versionBits &&
			second.layerBits === first.layerBits
		);
	}
	// Smaller than one full frame: fail closed against arbitrary text (0xFF sync bytes are never valid UTF-8 anyway).
	return false;
}

function isValidUtf8Text(data: Buffer, prefix: boolean): boolean {
	if (data.indexOf(0) !== -1) return false;
	if (!prefix) return isUtf8(data);
	try {
		new TextDecoder("utf-8", { fatal: true }).decode(data, { stream: true });
		return true;
	} catch {
		return false;
	}
}

/**
 * Sniff file bytes into image, PDF, safe browser-playable video/audio, UTF-8 text, or binary.
 * Never consults filenames; ambiguous containers (HEIC/MKV/AVI) fall back to binary.
 */
export function sniffFile(bytes: Uint8Array, options?: SniffOptions): SniffedFile {
	if (startsWith(bytes, PNG_SIGNATURE)) return { kind: "image", type: "image/png" };
	if (startsWith(bytes, Uint8Array.of(0xff, 0xd8, 0xff)))
		return { kind: "image", type: "image/jpeg" };
	if (startsWith(bytes, ascii("GIF87a")) || startsWith(bytes, ascii("GIF89a")))
		return { kind: "image", type: "image/gif" };
	if (bytes.length >= 12 && startsWith(bytes, ascii("RIFF"))) {
		if (startsWith(bytes.subarray(8), ascii("WEBP"))) {
			return { kind: "image", type: "image/webp" };
		}
		if (startsWith(bytes.subarray(8), ascii("WAVE"))) {
			return { kind: "audio", type: "audio/wav" };
		}
		return { kind: "binary", type: "application/octet-stream" };
	}
	if (startsWith(bytes, ascii("%PDF-"))) return { kind: "pdf", type: "application/pdf" };
	const ftyp = sniffFtyp(bytes);
	if (ftyp) return ftyp;
	const ebml = sniffEbml(bytes);
	if (ebml) return ebml;
	if (startsWith(bytes, ascii("fLaC"))) return { kind: "audio", type: "audio/flac" };
	const ogg = sniffOgg(bytes);
	if (ogg) return ogg;
	if (isMp3(bytes)) return { kind: "audio", type: "audio/mpeg" };
	const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
	if (isValidUtf8Text(data, options?.prefix === true)) {
		return { kind: "text", type: "text/plain; charset=utf-8" };
	}
	return { kind: "binary", type: "application/octet-stream" };
}
