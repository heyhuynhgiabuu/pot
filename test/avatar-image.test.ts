// Avatar image sniffing (src/core/avatar-image.ts): type and size from the header only; everything else is refused.
import assert from "node:assert/strict";
import test from "node:test";
import {
	AVATAR_MAX_BYTES,
	AvatarImageError,
	type AvatarImageProblem,
	sniffAvatarImage,
} from "../src/core/avatar-image.ts";
import {
	GIF,
	JPEG,
	png,
	SVG,
	webpExtended,
	webpLossless,
	webpLossy,
} from "./helpers/avatar-images.ts";

function problemOf(bytes: Uint8Array): AvatarImageProblem | undefined {
	try {
		sniffAvatarImage(bytes);
	} catch (error) {
		if (error instanceof AvatarImageError) return error.problem;
		throw error;
	}
	return undefined;
}

test("a PNG and the three WebP chunk kinds are read: type and pixel size", () => {
	assert.deepEqual(sniffAvatarImage(png(32, 48)), { type: "image/png", width: 32, height: 48 });
	assert.deepEqual(sniffAvatarImage(webpLossy(64, 16)), {
		type: "image/webp",
		width: 64,
		height: 16,
	});
	assert.deepEqual(sniffAvatarImage(webpLossless(512, 1)), {
		type: "image/webp",
		width: 512,
		height: 1,
	});
	assert.deepEqual(sniffAvatarImage(webpExtended(300, 200, 0x10)), {
		type: "image/webp",
		width: 300,
		height: 200,
	});
	// The top two bits of a lossy size are a scaling hint, not pixels.
	const scaled = webpLossy(100, 100);
	scaled.writeUInt16LE(100 | 0xc000, 26);
	assert.equal(sniffAvatarImage(scaled).width, 100);
});

test("sizes 1 and 512 are fine; 0 and 513 are refused as invalid", () => {
	assert.equal(problemOf(png(1, 1)), undefined);
	assert.equal(problemOf(png(512, 512)), undefined);
	assert.equal(problemOf(png(513, 10)), "invalid");
	assert.equal(problemOf(png(10, 513)), "invalid");
	assert.equal(problemOf(png(0, 10)), "invalid");
	assert.equal(problemOf(webpLossy(0, 10)), "invalid");
	assert.equal(problemOf(webpLossless(513, 10)), "invalid");
	assert.equal(problemOf(webpExtended(10, 600)), "invalid");
	assert.equal(problemOf(png(0xffffffff, 0xffffffff)), "invalid");
});

test("other formats are unsupported: SVG, GIF, JPEG, empty, text, a PNG signature without IHDR, a RIFF that is not WebP", () => {
	for (const bytes of [GIF, JPEG, SVG, Buffer.alloc(0), Buffer.from("hello world, not an image")])
		assert.equal(problemOf(bytes), "unsupported");
	assert.equal(problemOf(png(10, 10).subarray(0, 8)), "unsupported");
	const noIhdr = png(10, 10);
	noIhdr.write("IDAT", 12, "latin1");
	assert.equal(problemOf(noIhdr), "unsupported");
	const wave = webpLossy(10, 10);
	wave.write("WAVE", 8, "latin1");
	assert.equal(problemOf(wave), "unsupported");
	const otherChunk = webpLossy(10, 10);
	otherChunk.write("ALPH", 12, "latin1");
	assert.equal(problemOf(otherChunk), "unsupported");
});

test("an animated WebP (VP8X animation flag) is unsupported", () => {
	assert.equal(problemOf(webpExtended(10, 10, 0x02)), "unsupported");
	assert.equal(problemOf(webpExtended(10, 10, 0x12)), "unsupported");
	assert.equal(problemOf(webpExtended(10, 10, 0x10)), undefined, "alpha alone is fine");
});

test("a header that is cut short or damaged is invalid", () => {
	assert.equal(problemOf(png(10, 10).subarray(0, 20)), "invalid");
	const badLength = png(10, 10);
	badLength.writeUInt32BE(12, 8);
	assert.equal(problemOf(badLength), "invalid");
	assert.equal(problemOf(webpLossy(10, 10).subarray(0, 24)), "invalid");
	const badStart = webpLossy(10, 10);
	badStart[24] = 0;
	assert.equal(problemOf(badStart), "invalid");
	const badSignature = webpLossless(10, 10);
	badSignature[20] = 0;
	assert.equal(problemOf(badSignature), "invalid");
	assert.equal(problemOf(webpExtended(10, 10).subarray(0, 26)), "invalid");
});

test("the byte cap is 512 KiB: that much passes, one byte more is too-large (before any type check)", () => {
	const header = png(8, 8).length;
	assert.equal(problemOf(png(8, 8, AVATAR_MAX_BYTES - header)), undefined);
	assert.equal(problemOf(png(8, 8, AVATAR_MAX_BYTES - header + 1)), "too-large");
	assert.equal(problemOf(Buffer.alloc(AVATAR_MAX_BYTES + 1)), "too-large");
});
