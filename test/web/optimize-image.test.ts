// Shrinking a picked picture before upload (web/src/optimize-image.ts, docs/attach-files-plan.md "Optimize images on
// pick"), with fake browser pieces: nothing is decoded under 2 MiB or for an animated GIF, a bigger picture is decoded with
// its EXIF turn, scaled to a 1568-pixel long edge and encoded WebP q0.85, kept only when it is a real win (≤ 80%), and a
// picture over 20 MiB MUST shrink or be refused. An undecodable picture keeps its own bytes.
import assert from "node:assert/strict";
import test from "node:test";
import {
	fitEdge,
	MAX_EDGE,
	MAX_UPLOAD_BYTES,
	type Optimized,
	type OptimizeImageDeps,
	optimizeForUpload,
	QUALITY,
	worthOptimizing,
} from "../../web/src/optimize-image.ts";

const MiB = 1024 * 1024;

/** A file as the picker describes it, with bytes to decode. */
function picked(name: string, type: string, size: number) {
	const bytes = new Blob([new Uint8Array(Math.min(size, 16))], { type });
	return { file: { name, type, size }, bytes };
}

/** Fake browser pieces that record what was asked of them. `encode` answers each toBlob(type, quality) call. */
function fakes(
	opts: {
		width?: number;
		height?: number;
		decodeFails?: boolean;
		encode?: (type: string, quality: number) => Blob | null;
	} = {},
) {
	const state = {
		decodes: [] as { blob: Blob; options: unknown }[],
		canvases: [] as { width: number; height: number }[],
		draws: [] as { width: number; height: number }[],
		encodes: [] as { type: string; quality: number }[],
		closed: 0,
	};
	const deps: OptimizeImageDeps = {
		decode: async (blob, options) => {
			state.decodes.push({ blob, options });
			if (opts.decodeFails) throw new Error("EncodingError");
			return {
				width: opts.width ?? 4000,
				height: opts.height ?? 3000,
				close: () => {
					state.closed++;
				},
			};
		},
		canvas: (width, height) => {
			state.canvases.push({ width, height });
			return {
				draw: (_image, w, h) => state.draws.push({ width: w, height: h }),
				toBlob: async (type, quality) => {
					state.encodes.push({ type, quality });
					return opts.encode
						? opts.encode(type, quality)
						: new Blob([new Uint8Array(64)], { type });
				},
			};
		},
	};
	return { deps, state };
}

/** The answer with the cap's refusal asserted away: the tests that read bytes expect usable ones. */
function usable(result: Optimized): Exclude<Optimized, { tooBig: true }> {
	assert.notEqual(result.tooBig, true, "not refused by the cap");
	return result as Exclude<Optimized, { tooBig: true }>;
}

/** An encoder that answers a blob of `size` bytes of `type` per call. */
const sizes =
	(sizes: number[], type = "image/webp") =>
	(): Blob =>
		new Blob([new Uint8Array(sizes.shift() ?? 0)], { type });

test("fitEdge: the long edge comes down to 1568, whole pixels, and a smaller picture is never enlarged", () => {
	assert.deepEqual(fitEdge(4000, 3000), { width: 1568, height: 1176 }, "landscape: the width caps");
	assert.deepEqual(fitEdge(3000, 4000), { width: 1176, height: 1568 }, "portrait: the height caps");
	assert.deepEqual(
		fitEdge(1568, 1000),
		{ width: 1568, height: 1000 },
		"at the cap exactly: untouched",
	);
	assert.deepEqual(fitEdge(800, 600), { width: 800, height: 600 }, "small: no enlargement");
	assert.deepEqual(
		fitEdge(4000, 40),
		{ width: 1568, height: 16 },
		"a thin picture keeps a whole-pixel side",
	);
	assert.equal(MAX_EDGE, 1568);
	assert.equal(QUALITY, 0.85);
});

test("worthOptimizing: images over 2 MiB only — GIFs (animation) and other files are left alone", () => {
	assert.equal(worthOptimizing({ name: "a.jpg", type: "image/jpeg", size: 2 * MiB + 1 }), true);
	assert.equal(worthOptimizing({ name: "a.jpg", type: "image/jpeg", size: 2 * MiB }), false);
	assert.equal(worthOptimizing({ name: "a.png", type: "image/png", size: 5 * MiB }), true);
	assert.equal(worthOptimizing({ name: "a.gif", type: "image/gif", size: 50 * MiB }), false);
	assert.equal(worthOptimizing({ name: "a.pdf", type: "application/pdf", size: 5 * MiB }), false);
	assert.equal(worthOptimizing({ name: "a", type: undefined, size: 5 * MiB }), false);
});

test("at or under 2 MiB the file is untouched and nothing is decoded", async () => {
	const f = fakes();
	const { file, bytes } = picked("small.jpg", "image/jpeg", 2 * MiB);
	const result = usable(await optimizeForUpload(file, bytes, f.deps));
	assert.deepEqual(f.state.decodes, [], "no decode under 2 MiB");
	assert.equal(result.changed, false);
	assert.equal(result.originalSize, 2 * MiB);
	assert.equal(result.bytes, bytes, "the very same bytes");
	assert.equal("note" in result, false, "nothing to say");
});

test("an animated GIF is untouched whatever its size", async () => {
	const f = fakes();
	const { file, bytes } = picked("loop.gif", "image/gif", 25 * MiB);
	const result = usable(await optimizeForUpload(file, bytes, f.deps));
	assert.deepEqual(f.state.decodes, [], "a canvas would drop the animation: never decoded");
	assert.equal(
		result.changed,
		false,
		"over the cap but never decoded: the chip's own refusal is the caller's, not the optimiser's answer",
	);
	assert.equal(result.bytes, bytes);
});

test("a 3 MiB 4000×3000 JPEG: decoded with the EXIF turn, scaled to 1568 and encoded WebP q0.85, and kept when it wins", async () => {
	const f = fakes({ width: 4000, height: 3000, encode: sizes([1 * MiB]) });
	const { file, bytes } = picked("photo.jpg", "image/jpeg", 3 * MiB);
	const result = usable(await optimizeForUpload(file, bytes, f.deps));
	assert.equal(f.state.decodes.length, 1);
	assert.equal(f.state.decodes[0]?.blob, bytes, "the picked file's bytes are decoded");
	assert.deepEqual(
		f.state.decodes[0]?.options,
		{ imageOrientation: "from-image" },
		"the photo's EXIF turn is applied",
	);
	assert.deepEqual(
		f.state.canvases,
		[{ width: 1568, height: 1176 }],
		"the long edge capped, dpr-free",
	);
	assert.deepEqual(f.state.draws, [{ width: 1568, height: 1176 }], "drawn over the whole canvas");
	assert.deepEqual(f.state.encodes, [{ type: "image/webp", quality: 0.85 }], "WebP q0.85 first");
	assert.equal(f.state.closed, 1, "the decoded picture is freed");
	assert.equal(result.changed, true);
	assert.equal(result.originalSize, 3 * MiB);
	assert.equal(result.bytes.size, 1 * MiB, "the smaller bytes are what goes up");
	assert.equal(result.bytes.type, "image/webp");
	assert.equal("note" in result ? result.note : "", "Optimized from 3 MB");
});

test("a picture already under the edge is not scaled up, and exact 80% is still a win", async () => {
	const f = fakes({ width: 1200, height: 900, encode: sizes([Math.floor(3 * MiB * 0.8)]) });
	const { file, bytes } = picked("photo.jpg", "image/jpeg", 3 * MiB);
	const result = usable(await optimizeForUpload(file, bytes, f.deps));
	assert.deepEqual(f.state.canvases, [{ width: 1200, height: 900 }], "no enlargement");
	assert.equal(result.changed, true);
});

test("a result above 80% of the original is no win: the original bytes stay, unchanged", async () => {
	const f = fakes({ encode: sizes([Math.floor(3 * MiB * 0.8) + 1]) });
	const { file, bytes } = picked("photo.jpg", "image/jpeg", 3 * MiB);
	const result = usable(await optimizeForUpload(file, bytes, f.deps));
	assert.equal(result.changed, false);
	assert.equal(result.bytes, bytes);
	assert.equal("note" in result, false);
	assert.equal(f.state.closed, 1, "the decoded picture is freed either way");
});

test("WebP refused by the browser: JPEG q0.85 is asked for next", async () => {
	const { file, bytes } = picked("photo.jpg", "image/jpeg", 3 * MiB);
	// A browser without WebP answers PNG (or the type it can write) for the WebP ask.
	const png = fakes({
		encode: (type) =>
			new Blob([new Uint8Array(512)], { type: type === "image/webp" ? "image/png" : type }),
	});
	const result = usable(await optimizeForUpload(file, bytes, png.deps));
	assert.deepEqual(
		png.state.encodes.map((one) => [one.type, one.quality]),
		[
			["image/webp", 0.85],
			["image/jpeg", 0.85],
		],
		"WebP first, then JPEG, both q0.85",
	);
	assert.equal(result.changed, true);
	assert.equal(result.bytes.type, "image/jpeg", "the JPEG is what goes up");
	// An encoder that answers nothing at all: the original stays.
	const none = fakes({ encode: () => null });
	const kept = usable(await optimizeForUpload(file, bytes, none.deps));
	assert.equal(kept.changed, false);
	assert.equal(kept.bytes, bytes);
});

test("a 25 MiB picture optimised to 3 MiB: the answer is the small one even though the win is modest by share", async () => {
	const f = fakes({ encode: sizes([3 * MiB]) });
	const { file, bytes } = picked("huge.jpg", "image/jpeg", 25 * MiB);
	const result = usable(await optimizeForUpload(file, bytes, f.deps));
	assert.equal(result.changed, true);
	assert.equal(result.bytes.size, 3 * MiB);
	assert.equal(result.originalSize, 25 * MiB);
});

test("a 25 MiB picture still over the cap after encoding: tooBig, exactly as the old refusal", async () => {
	const f = fakes({ encode: sizes([MAX_UPLOAD_BYTES + 1, MAX_UPLOAD_BYTES + 1]) });
	const { file, bytes } = picked("huge.jpg", "image/jpeg", 25 * MiB);
	const result = await optimizeForUpload(file, bytes, f.deps);
	assert.deepEqual(result, { tooBig: true });
	assert.equal(f.state.closed, 1);
});

test("a decode that throws keeps the original bytes — an optimisation never loses the pick", async () => {
	const f = fakes({ decodeFails: true });
	const { file, bytes } = picked("photo.jpg", "image/jpeg", 3 * MiB);
	const result = usable(await optimizeForUpload(file, bytes, f.deps));
	assert.equal(result.changed, false);
	assert.equal(result.bytes, bytes);
	assert.deepEqual(f.state.encodes, [], "nothing was encoded");
});

test("a 25 MiB picture the browser cannot decode, or cannot encode, is over the cap: tooBig", async () => {
	const { file, bytes } = picked("huge.jpg", "image/jpeg", 25 * MiB);
	const broken = await optimizeForUpload(file, bytes, fakes({ decodeFails: true }).deps);
	assert.deepEqual(broken, { tooBig: true }, "undecodable and over the cap: the chip refuses it");
	const empty = await optimizeForUpload(file, bytes, fakes({ encode: () => null }).deps);
	assert.deepEqual(
		empty,
		{ tooBig: true },
		"nothing encoded and over the cap: the chip refuses it",
	);
});
