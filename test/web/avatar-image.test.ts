// Preparing an uploaded picture (web/src/avatar-image.ts), with fake browser pieces: refused by type and size before any decode,
// decoded with the EXIF turn applied, centre-cropped to a square, drawn at 256×256, WebP first and PNG when the browser cannot
// write WebP, and refused when still too big.
import assert from "node:assert/strict";
import test from "node:test";
import {
	AVATAR_SIDE,
	type AvatarImageDeps,
	AvatarImageProblem,
	centreSquare,
	MAX_AVATAR_BYTES,
	MAX_SOURCE_BYTES,
	prepareAvatarImage,
} from "../../web/src/avatar-image.ts";

const file = (type: string, size = 10): Blob => new Blob([new Uint8Array(size)], { type });

/** Fake browser pieces that record what was asked of them. `encode` answers each toBlob(type) call. */
function fakes(
	opts: {
		width?: number;
		height?: number;
		decodeFails?: boolean;
		encode?: (type: string) => Blob | null;
	} = {},
) {
	const state = {
		decodes: [] as { file: Blob; options: unknown }[],
		draws: [] as { sx: number; sy: number; side: number }[],
		sides: [] as number[],
		encodes: [] as { type: string; quality: number | undefined }[],
		closed: 0,
	};
	const deps: AvatarImageDeps = {
		decode: async (blob, options) => {
			state.decodes.push({ file: blob, options });
			if (opts.decodeFails) throw new Error("EncodingError");
			return {
				width: opts.width ?? 400,
				height: opts.height ?? 300,
				close: () => {
					state.closed++;
				},
			};
		},
		canvas: (side) => {
			state.sides.push(side);
			return {
				draw: (_image, sx, sy, source) => state.draws.push({ sx, sy, side: source }),
				toBlob: async (type, quality) => {
					state.encodes.push({ type, quality });
					return opts.encode ? opts.encode(type) : file(type, 1000);
				},
			};
		},
	};
	return { deps, state };
}

const refusal = async (promise: Promise<unknown>): Promise<string> => {
	try {
		await promise;
	} catch (cause) {
		assert.ok(cause instanceof AvatarImageProblem, "a plain, expected refusal");
		return cause.message;
	}
	return "not refused";
};

test("centreSquare: the biggest centred square — landscape, portrait, square, odd leftovers", () => {
	assert.deepEqual(centreSquare(400, 300), { sx: 50, sy: 0, side: 300 });
	assert.deepEqual(centreSquare(300, 400), { sx: 0, sy: 50, side: 300 });
	assert.deepEqual(centreSquare(256, 256), { sx: 0, sy: 0, side: 256 });
	assert.deepEqual(
		centreSquare(11, 4),
		{ sx: 3, sy: 0, side: 4 },
		"7 spare pixels: 3 on the left, whole pixels only",
	);
});

test("only PNG, JPEG, WebP and GIF are read: SVG, text, a missing type are refused before anything is decoded", async () => {
	for (const type of ["image/png", "image/jpeg", "image/webp", "image/gif"]) {
		const f = fakes();
		await prepareAvatarImage(file(type), f.deps);
		assert.equal(f.state.decodes.length, 1, `${type} is decoded`);
	}
	for (const type of ["image/svg+xml", "text/html", "image/avif", "application/pdf", ""]) {
		const f = fakes();
		assert.equal(
			await refusal(prepareAvatarImage(file(type), f.deps)),
			"Use a PNG, JPEG, WebP or GIF image.",
			type,
		);
		assert.equal(f.state.decodes.length, 0, "not decoded");
	}
});

test("a file over 20 MB is refused before decoding; exactly 20 MB is read", async () => {
	const f = fakes();
	assert.equal(
		await refusal(prepareAvatarImage(file("image/png", MAX_SOURCE_BYTES + 1), f.deps)),
		"That file is too big.",
	);
	assert.equal(f.state.decodes.length, 0);
	await prepareAvatarImage(file("image/png", MAX_SOURCE_BYTES), f.deps);
	assert.equal(f.state.decodes.length, 1);
});

test("decoding asks the browser to apply the photo's turn; the square is the centre crop, drawn on one 256×256 canvas; WebP at 0.9 is the result", async () => {
	const f = fakes({ width: 400, height: 300 });
	const source = file("image/jpeg");
	const out = await prepareAvatarImage(source, f.deps);
	assert.equal(f.state.decodes[0]?.file, source);
	assert.deepEqual(f.state.decodes[0]?.options, { imageOrientation: "from-image" });
	assert.deepEqual(f.state.sides, [AVATAR_SIDE]);
	assert.equal(AVATAR_SIDE, 256);
	assert.deepEqual(f.state.draws, [{ sx: 50, sy: 0, side: 300 }]);
	assert.deepEqual(
		f.state.encodes,
		[{ type: "image/webp", quality: 0.9 }],
		"no PNG when WebP worked",
	);
	assert.equal(out.type, "image/webp");
	assert.equal(f.state.closed, 1, "the decoded picture is freed");
});

test("a browser that answers PNG (or nothing) to a WebP request gets a PNG request; the PNG is returned", async () => {
	for (const first of [file("image/png", 500), null]) {
		const f = fakes({ encode: (type) => (type === "image/webp" ? first : file("image/png", 700)) });
		const out = await prepareAvatarImage(file("image/gif"), f.deps);
		assert.deepEqual(
			f.state.encodes.map((call) => call.type),
			["image/webp", "image/png"],
		);
		assert.equal(out.type, "image/png");
		assert.equal(out.size, 700);
	}
});

test("a result over 512 KiB is refused with a friendly sentence (exactly 512 KiB is fine); nothing encodable is refused too", async () => {
	const big = fakes({ encode: (type) => file(type, MAX_AVATAR_BYTES + 1) });
	assert.match(await refusal(prepareAvatarImage(file("image/png"), big.deps)), /too big/i);
	assert.equal(big.state.closed, 1);
	const edge = fakes({ encode: (type) => file(type, MAX_AVATAR_BYTES) });
	assert.equal((await prepareAvatarImage(file("image/png"), edge.deps)).size, MAX_AVATAR_BYTES);
	const none = fakes({ encode: () => null });
	assert.equal(
		await refusal(prepareAvatarImage(file("image/png"), none.deps)),
		"Couldn't read that image.",
	);
});

test("a picture the browser cannot decode (or one with no size) says it could not be read", async () => {
	const broken = fakes({ decodeFails: true });
	assert.equal(
		await refusal(prepareAvatarImage(file("image/png"), broken.deps)),
		"Couldn't read that image.",
	);
	assert.equal(broken.state.sides.length, 0, "no canvas was made");
	const empty = fakes({ width: 0, height: 10 });
	assert.equal(
		await refusal(prepareAvatarImage(file("image/png"), empty.deps)),
		"Couldn't read that image.",
	);
	assert.equal(empty.state.closed, 1);
});
