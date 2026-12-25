// Container-aware magic-byte sniffing tests (Slice 1b): verifies video/audio formats, polyglot rejections,
// MP3 sync false-positive resistance, and split multibyte UTF-8 sequences when sniffing a file prefix.
import assert from "node:assert/strict";
import test from "node:test";
import { sniffFile } from "../src/core/file-sniff.ts";

function ftyp(majorBrand: string, compatibleBrands: readonly string[] = []): Buffer {
	const size = 16 + compatibleBrands.length * 4;
	const buf = Buffer.alloc(size);
	buf.writeUInt32BE(size, 0);
	buf.write("ftyp", 4, "latin1");
	buf.write(majorBrand, 8, "latin1");
	buf.writeUInt32BE(0, 12);
	compatibleBrands.forEach((brand, index) => {
		buf.write(brand, 16 + index * 4, "latin1");
	});
	return buf;
}

function ebml(docType: string): Buffer {
	const dt = Buffer.from(docType, "latin1");
	return Buffer.concat([
		Buffer.from([
			0x1a,
			0x45,
			0xdf,
			0xa3,
			0x9f,
			0x42,
			0x86,
			0x81,
			0x01,
			0x42,
			0x82,
			0x80 | dt.length,
		]),
		dt,
	]);
}

function ogg(headerPayload: Buffer): Buffer {
	const buf = Buffer.alloc(28 + headerPayload.length);
	buf.write("OggS", 0, "latin1");
	buf[26] = 1;
	buf[27] = headerPayload.length;
	headerPayload.copy(buf, 28);
	return buf;
}

test("sniffFile: ISO BMFF disambiguates MP4, QuickTime MOV, M4A, and rejects HEIC/AVIF as binary", () => {
	assert.deepEqual(sniffFile(ftyp("isom", ["iso2", "avc1", "mp41"])), {
		kind: "video",
		type: "video/mp4",
	});
	assert.deepEqual(sniffFile(ftyp("mp42", ["isom", "mp42"])), {
		kind: "video",
		type: "video/mp4",
	});
	assert.deepEqual(sniffFile(ftyp("qt  ", ["qt  "])), {
		kind: "video",
		type: "video/quicktime",
	});
	assert.deepEqual(sniffFile(ftyp("M4A ", ["isom", "mp42"])), {
		kind: "audio",
		type: "audio/mp4",
	});
	assert.deepEqual(sniffFile(ftyp("M4B ", ["M4A ", "mp42"])), {
		kind: "audio",
		type: "audio/mp4",
	});
	for (const brand of ["avif", "avis"]) {
		assert.deepEqual(sniffFile(ftyp(brand, ["mif1", "miaf"])), {
			kind: "image",
			type: "image/avif",
		});
	}
	assert.deepEqual(sniffFile(ftyp("mif1", ["miaf", "avif"])), {
		kind: "image",
		type: "image/avif",
	});
	// HEIC and HEIC+AVIF hybrid containers stay binary (never misclassified as AVIF or MP4).
	assert.deepEqual(sniffFile(ftyp("mif1", ["heic", "avif"])), {
		kind: "binary",
		type: "application/octet-stream",
	});
	for (const brand of ["heic", "heix", "hevc", "mif1", "msf1"]) {
		assert.deepEqual(sniffFile(ftyp(brand, ["isom", "mp41"])), {
			kind: "binary",
			type: "application/octet-stream",
		});
	}
	assert.deepEqual(sniffFile(Buffer.from("\x00\x00\x00\x08ftypisom\x00\x00\x00\x00")), {
		kind: "binary",
		type: "application/octet-stream",
	});
});

test("sniffFile: EBML, RIFF, FLAC, Ogg, and MP3 containers", () => {
	assert.deepEqual(sniffFile(ebml("webm")), { kind: "video", type: "video/webm" });
	assert.deepEqual(sniffFile(ebml("matroska")), {
		kind: "binary",
		type: "application/octet-stream",
	});
	assert.deepEqual(sniffFile(Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ")), {
		kind: "audio",
		type: "audio/wav",
	});
	assert.deepEqual(sniffFile(Buffer.from("RIFF\x24\x00\x00\x00AVI LIST")), {
		kind: "binary",
		type: "application/octet-stream",
	});
	assert.deepEqual(sniffFile(Buffer.from("fLaC\x00\x00\x00\x22")), {
		kind: "audio",
		type: "audio/flac",
	});
	assert.deepEqual(sniffFile(ogg(Buffer.from([0x80, ...Buffer.from("theora", "latin1")]))), {
		kind: "video",
		type: "video/ogg",
	});
	assert.deepEqual(sniffFile(ogg(Buffer.from([0x01, ...Buffer.from("vorbis", "latin1")]))), {
		kind: "audio",
		type: "audio/ogg",
	});
	assert.deepEqual(sniffFile(ogg(Buffer.from("OpusHead"))), {
		kind: "audio",
		type: "audio/ogg",
	});
	// ID3v2.3 header with synchsafe size
	assert.deepEqual(
		sniffFile(Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10])),
		{
			kind: "audio",
			type: "audio/mpeg",
		},
	);
	// Invalid ID3 synchsafe size byte (high bit set) falls back
	assert.deepEqual(
		sniffFile(Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x80, 0x00, 0x00, 0x10])),
		{
			kind: "binary",
			type: "application/octet-stream",
		},
	);
	// Plain ASCII text starting with "ID3" must still sniff as text, not audio/mpeg.
	assert.deepEqual(sniffFile(Buffer.from("ID3v2.3 notes about MP3 tags\n", "utf8")), {
		kind: "text",
		type: "text/plain; charset=utf-8",
	});
	assert.deepEqual(sniffFile(Buffer.from("ID3_TAG=foo\n", "utf8")), {
		kind: "text",
		type: "text/plain; charset=utf-8",
	});
	// Two consecutive MPEG-1 Layer III 128kbps 44.1kHz frames (417 bytes each)
	const mp3TwoFrames = Buffer.alloc(417 + 4);
	mp3TwoFrames.set([0xff, 0xfb, 0x90, 0x00], 0);
	mp3TwoFrames.set([0xff, 0xfb, 0x90, 0x00], 417);
	assert.deepEqual(sniffFile(mp3TwoFrames), { kind: "audio", type: "audio/mpeg" });
	// Single lone sync header without a second valid frame does not false-positive
	const falseSync = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x01, 0x02, 0x03, 0x04]);
	assert.deepEqual(sniffFile(falseSync), { kind: "binary", type: "application/octet-stream" });
});

test("sniffFile: split multibyte UTF-8 at prefix boundary still sniffs as text", () => {
	// "Tiếng Việ" ends with 3-byte char "ệ" (e1 bb 87); slice off the last byte for prefix mode.
	const full = Buffer.from("Tiếng Việ", "utf8");
	const splitPrefix = full.subarray(0, full.length - 1);
	assert.deepEqual(sniffFile(splitPrefix, { prefix: true }), {
		kind: "text",
		type: "text/plain; charset=utf-8",
	});
	// Subsequent prefix sniff must not inherit incomplete trailing bytes from the previous call.
	assert.deepEqual(sniffFile(Buffer.from("hello world", "utf8"), { prefix: true }), {
		kind: "text",
		type: "text/plain; charset=utf-8",
	});
	assert.deepEqual(sniffFile(splitPrefix), {
		kind: "binary",
		type: "application/octet-stream",
	});
	// Truly invalid UTF-8 byte sequence in the middle still fails closed even in prefix mode.
	const invalid = Buffer.from([0x61, 0xff, 0xfe, 0x62]);
	assert.deepEqual(sniffFile(invalid, { prefix: true }), {
		kind: "binary",
		type: "application/octet-stream",
	});
});
