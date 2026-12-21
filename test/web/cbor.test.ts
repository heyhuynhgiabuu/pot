// Unit tests for the strict bounded RFC 8949 CBOR prefix decoder (src/web/cbor.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { CborError, decodeCbor, decodeCborPrefix } from "../../src/web/cbor.ts";

test("decodeCborPrefix parses integers, negints, bytes, text, booleans, null, arrays, and Maps", () => {
	const buf = new Uint8Array([
		// Map with 7 entries:
		0xa7,
		0x00,
		0x18,
		0x2a, // 0n -> 42n
		0x20,
		0x38,
		0x63, // -1n -> -100n
		0x61,
		0x62,
		0x42,
		0xde,
		0xad, // "b" -> bytes [0xde, 0xad]
		0x61,
		0x61,
		0xf4, // "a" -> false
		0x61,
		0x63,
		0xf5, // "c" -> true
		0x61,
		0x64,
		0xf6, // "d" -> null
		0x61,
		0x65,
		0x82,
		0x01,
		0x62,
		0x68,
		0x69, // "e" -> [1n, "hi"]
		// Trailing bytes belonging to next field (e.g. WebAuthn ED=1 extensions):
		0xa1,
		0x61,
		0x78,
		0xf5,
	]);
	const first = decodeCborPrefix(buf, 0);
	assert.ok(first.value instanceof Map);
	assert.equal(first.value.get(0n), 42n);
	assert.equal(first.value.get(-1n), -100n);
	assert.deepEqual(first.value.get("b"), new Uint8Array([0xde, 0xad]));
	assert.equal(first.value.get("a"), false);
	assert.equal(first.value.get("c"), true);
	assert.equal(first.value.get("d"), null);
	assert.deepEqual(first.value.get("e"), [1n, "hi"]);

	// decodeCbor rejects the trailing map.
	assert.throws(() => decodeCbor(buf), CborError);

	// Parsing the trailing map from nextOffset consumes the full buffer.
	const ext = decodeCborPrefix(buf, first.nextOffset);
	assert.ok(ext.value instanceof Map);
	assert.equal(ext.value.get("x"), true);
	assert.equal(ext.nextOffset, buf.length);
});

test("decodeCbor handles 64-bit unsigned and negative integers via bigint", () => {
	const u64 = new Uint8Array([0x1b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
	assert.equal(decodeCbor(u64), 0xffff_ffff_ffff_ffffn);
	const neg64 = new Uint8Array([0x3b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
	assert.equal(decodeCbor(neg64), -0x1_0000_0000_0000_0000n);
});

test("decodeCbor distinguishes integer 1n from text '1' keys and rejects duplicate keys", () => {
	const distinct = new Uint8Array([0xa2, 0x01, 0x61, 0x61, 0x61, 0x31, 0x61, 0x62]);
	const map = decodeCbor(distinct);
	assert.ok(map instanceof Map);
	assert.equal(map.get(1n), "a");
	assert.equal(map.get("1"), "b");

	const dupInt = new Uint8Array([0xa2, 0x01, 0xf5, 0x01, 0xf4]);
	assert.throws(() => decodeCbor(dupInt), /duplicate/);
	const dupText = new Uint8Array([0xa2, 0x61, 0x61, 0xf5, 0x61, 0x61, 0xf4]);
	assert.throws(() => decodeCbor(dupText), /duplicate/);
});

test("decodeCbor rejects invalid UTF-8, floats, tags, indefinite lengths, truncation, and bounds", () => {
	assert.throws(() => decodeCbor(new Uint8Array([0x62, 0xc3, 0x28])), /UTF-8/);
	assert.throws(() => decodeCbor(new Uint8Array([0xf9, 0x3c, 0x00])), /simple value or float/);
	assert.throws(() => decodeCbor(new Uint8Array([0xfb, 0, 0, 0, 0, 0, 0, 0, 0])), /simple value/);
	assert.throws(() => decodeCbor(new Uint8Array([0xc0, 0x60])), /tags/);
	assert.throws(() => decodeCbor(new Uint8Array([0xbf, 0xff])), /indefinite/);
	assert.throws(() => decodeCbor(new Uint8Array([0x9f, 0xff])), /indefinite/);
	assert.throws(() => decodeCbor(new Uint8Array([0x43, 0x01, 0x02])), /unexpected end/);
	assert.throws(() => decodeCborPrefix(new Uint8Array([0x01]), 1), /out of range/);
	assert.throws(() => decodeCbor(new Uint8Array([0x01]), { maxBytes: 0 }), /exceeds 0 bytes/);
	assert.throws(
		() => decodeCbor(new Uint8Array([0x81, 0x81, 0x81, 0x01]), { maxDepth: 2 }),
		/depth/,
	);
	assert.throws(
		() => decodeCbor(new Uint8Array([0x83, 0x01, 0x02, 0x03]), { maxItems: 3 }),
		/item/,
	);
	assert.throws(() => decodeCbor(new Uint8Array([0xa1, 0xf5, 0x01])), /map key/);
	assert.throws(() => decodeCbor(new Uint8Array([0xf7])), /simple value/);
});
