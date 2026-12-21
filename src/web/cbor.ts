// Strict bounded RFC 8949 CBOR prefix decoder for WebAuthn attestation objects, COSE keys, and authData extensions.

/** Decoded CBOR value; maps use `Map` (never plain objects) and integers use `bigint`. */
export type CborValue =
	bigint | Uint8Array | string | boolean | null | CborValue[] | Map<bigint | string, CborValue>;

/** Thrown when CBOR bytes are malformed, unsupported, or exceed configured bounds. */
export class CborError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CborError";
	}
}

/** Safety bounds enforced while decoding untrusted CBOR payloads. */
export type CborDecodeOptions = {
	maxDepth?: number;
	maxItems?: number;
	maxBytes?: number;
};

const DEFAULT_MAX_DEPTH = 6;
const DEFAULT_MAX_ITEMS = 256;
const DEFAULT_MAX_BYTES = 16 * 1024;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

type DecodeState = {
	bytes: Uint8Array;
	view: DataView;
	offset: number;
	items: number;
	maxDepth: number;
	maxItems: number;
	maxBytes: number;
};

/** Decode a single CBOR item starting at `offset` and return the parsed value with `nextOffset`. */
export function decodeCborPrefix(
	bytes: Uint8Array,
	offset = 0,
	options: CborDecodeOptions = {},
): { value: CborValue; nextOffset: number } {
	const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
	const maxItems = options.maxItems ?? DEFAULT_MAX_ITEMS;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	if (bytes.length > maxBytes) {
		throw new CborError(`CBOR payload exceeds ${maxBytes} bytes`);
	}
	if (!Number.isInteger(offset) || offset < 0 || offset >= bytes.length) {
		throw new CborError("CBOR offset out of range");
	}
	const state: DecodeState = {
		bytes,
		view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
		offset,
		items: 0,
		maxDepth,
		maxItems,
		maxBytes,
	};
	const value = decodeItem(state, 0);
	return { value, nextOffset: state.offset };
}

/** Decode a complete CBOR payload, rejecting any trailing bytes after the root item. */
export function decodeCbor(bytes: Uint8Array, options: CborDecodeOptions = {}): CborValue {
	const result = decodeCborPrefix(bytes, 0, options);
	if (result.nextOffset !== bytes.length) {
		throw new CborError("CBOR payload has trailing bytes");
	}
	return result.value;
}

function readBytes(state: DecodeState, length: number): Uint8Array {
	const end = state.offset + length;
	if (length < 0 || end > state.bytes.length) {
		throw new CborError("unexpected end of CBOR payload");
	}
	const slice = state.bytes.subarray(state.offset, end);
	state.offset = end;
	return slice;
}

function readArgument(state: DecodeState, additional: number): bigint {
	if (additional < 24) return BigInt(additional);
	if (additional === 24) {
		const slice = readBytes(state, 1);
		return BigInt(slice[0] as number);
	}
	if (additional === 25) {
		const pos = state.offset;
		readBytes(state, 2);
		return BigInt(state.view.getUint16(pos, false));
	}
	if (additional === 26) {
		const pos = state.offset;
		readBytes(state, 4);
		return BigInt(state.view.getUint32(pos, false));
	}
	if (additional === 27) {
		const pos = state.offset;
		readBytes(state, 8);
		return state.view.getBigUint64(pos, false);
	}
	throw new CborError("indefinite or reserved CBOR length is not supported");
}

function decodeItem(state: DecodeState, depth: number): CborValue {
	state.items += 1;
	if (state.items > state.maxItems) {
		throw new CborError(`CBOR item count exceeds ${state.maxItems}`);
	}
	if (depth > state.maxDepth) {
		throw new CborError(`CBOR nesting depth exceeds ${state.maxDepth}`);
	}
	const initial = readBytes(state, 1)[0] as number;
	const major = initial >> 5;
	const additional = initial & 0x1f;

	if (major === 7) {
		if (additional === 20) return false;
		if (additional === 21) return true;
		if (additional === 22) return null;
		throw new CborError("unsupported CBOR simple value or float");
	}
	if (major === 6) {
		throw new CborError("CBOR tags are not supported");
	}

	const arg = readArgument(state, additional);
	if (major === 0) return arg;
	if (major === 1) return -1n - arg;
	if (major === 2) {
		if (arg > BigInt(state.maxBytes)) {
			throw new CborError(`CBOR byte string exceeds ${state.maxBytes} bytes`);
		}
		return state.bytes.slice(state.offset, checkEnd(state, Number(arg)));
	}
	if (major === 3) {
		if (arg > BigInt(state.maxBytes)) {
			throw new CborError(`CBOR text string exceeds ${state.maxBytes} bytes`);
		}
		const raw = readBytes(state, Number(arg));
		try {
			return UTF8_DECODER.decode(raw);
		} catch {
			throw new CborError("invalid UTF-8 in CBOR text string");
		}
	}
	if (major === 4) {
		if (arg > BigInt(state.maxItems)) {
			throw new CborError(`CBOR array exceeds ${state.maxItems} items`);
		}
		const count = Number(arg);
		const out: CborValue[] = [];
		for (let i = 0; i < count; i++) {
			out.push(decodeItem(state, depth + 1));
		}
		return out;
	}
	if (major === 5) {
		if (arg > BigInt(state.maxItems)) {
			throw new CborError(`CBOR map exceeds ${state.maxItems} entries`);
		}
		const count = Number(arg);
		const map = new Map<bigint | string, CborValue>();
		const seen = new Set<string>();
		for (let i = 0; i < count; i++) {
			const key = decodeItem(state, depth + 1);
			if (typeof key !== "bigint" && typeof key !== "string") {
				throw new CborError("CBOR map key must be an integer or text string");
			}
			// Tag by major type so integer 1n and text "1" never collide in duplicate detection.
			const tag = typeof key === "bigint" ? `i:${key}` : `t:${key}`;
			if (seen.has(tag)) {
				throw new CborError("duplicate key in CBOR map");
			}
			seen.add(tag);
			map.set(key, decodeItem(state, depth + 1));
		}
		return map;
	}
	throw new CborError("unsupported CBOR major type");
}

function checkEnd(state: DecodeState, length: number): number {
	const end = state.offset + length;
	if (length < 0 || end > state.bytes.length) {
		throw new CborError("unexpected end of CBOR payload");
	}
	state.offset = end;
	return end;
}
