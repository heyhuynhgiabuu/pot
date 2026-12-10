// Pure ISO/IEC 18004 QR Model 2 encoder (Byte mode, error-correction level M, versions 1-14).

/** Maximum UTF-8 byte length supported by QR version 14 at error-correction level M. */
export const MAX_QR_BYTES = 362;

/** Unpadded QR module grid (`modules[row][col] === true` means a dark module). */
export type QrMatrix = {
	size: number;
	modules: boolean[][];
};

/** Combined SVG path data and square viewBox size including quiet zone. */
export type QrSvgPath = {
	viewBoxSize: number;
	d: string;
};

/** Thrown when the UTF-8 input exceeds the version-14 level-M capacity of 362 bytes. */
export class QrCapacityError extends Error {
	readonly byteLength: number;
	readonly maxByteLength = MAX_QR_BYTES;

	constructor(byteLength: number) {
		super(`QR input exceeds version 14 level M capacity (${byteLength} > ${MAX_QR_BYTES} bytes)`);
		this.name = "QrCapacityError";
		this.byteLength = byteLength;
	}
}

type VersionSpec = {
	version: number;
	byteCapacity: number;
	ecPerBlock: number;
	g1Blocks: number;
	g1Data: number;
	g2Blocks: number;
	g2Data: number;
	alignmentCenters: readonly number[];
};

// ISO/IEC 18004 Table 9 (Level M error-correction characteristics) and Annex E (alignment coordinates).
const VERSION_SPECS: readonly VersionSpec[] = [
	{
		version: 1,
		byteCapacity: 14,
		ecPerBlock: 10,
		g1Blocks: 1,
		g1Data: 16,
		g2Blocks: 0,
		g2Data: 0,
		alignmentCenters: [],
	},
	{
		version: 2,
		byteCapacity: 26,
		ecPerBlock: 16,
		g1Blocks: 1,
		g1Data: 28,
		g2Blocks: 0,
		g2Data: 0,
		alignmentCenters: [6, 18],
	},
	{
		version: 3,
		byteCapacity: 42,
		ecPerBlock: 26,
		g1Blocks: 1,
		g1Data: 44,
		g2Blocks: 0,
		g2Data: 0,
		alignmentCenters: [6, 22],
	},
	{
		version: 4,
		byteCapacity: 62,
		ecPerBlock: 18,
		g1Blocks: 2,
		g1Data: 32,
		g2Blocks: 0,
		g2Data: 0,
		alignmentCenters: [6, 26],
	},
	{
		version: 5,
		byteCapacity: 84,
		ecPerBlock: 24,
		g1Blocks: 2,
		g1Data: 43,
		g2Blocks: 0,
		g2Data: 0,
		alignmentCenters: [6, 30],
	},
	{
		version: 6,
		byteCapacity: 106,
		ecPerBlock: 16,
		g1Blocks: 4,
		g1Data: 27,
		g2Blocks: 0,
		g2Data: 0,
		alignmentCenters: [6, 34],
	},
	{
		version: 7,
		byteCapacity: 122,
		ecPerBlock: 18,
		g1Blocks: 4,
		g1Data: 31,
		g2Blocks: 0,
		g2Data: 0,
		alignmentCenters: [6, 22, 38],
	},
	{
		version: 8,
		byteCapacity: 152,
		ecPerBlock: 22,
		g1Blocks: 2,
		g1Data: 38,
		g2Blocks: 2,
		g2Data: 39,
		alignmentCenters: [6, 24, 42],
	},
	{
		version: 9,
		byteCapacity: 180,
		ecPerBlock: 22,
		g1Blocks: 3,
		g1Data: 36,
		g2Blocks: 2,
		g2Data: 37,
		alignmentCenters: [6, 26, 46],
	},
	{
		version: 10,
		byteCapacity: 213,
		ecPerBlock: 26,
		g1Blocks: 4,
		g1Data: 43,
		g2Blocks: 1,
		g2Data: 44,
		alignmentCenters: [6, 28, 50],
	},
	{
		version: 11,
		byteCapacity: 251,
		ecPerBlock: 30,
		g1Blocks: 1,
		g1Data: 50,
		g2Blocks: 4,
		g2Data: 51,
		alignmentCenters: [6, 30, 54],
	},
	{
		version: 12,
		byteCapacity: 287,
		ecPerBlock: 22,
		g1Blocks: 6,
		g1Data: 36,
		g2Blocks: 2,
		g2Data: 37,
		alignmentCenters: [6, 32, 58],
	},
	{
		version: 13,
		byteCapacity: 331,
		ecPerBlock: 22,
		g1Blocks: 8,
		g1Data: 37,
		g2Blocks: 1,
		g2Data: 38,
		alignmentCenters: [6, 34, 62],
	},
	{
		version: 14,
		byteCapacity: 362,
		ecPerBlock: 24,
		g1Blocks: 4,
		g1Data: 40,
		g2Blocks: 5,
		g2Data: 41,
		alignmentCenters: [6, 26, 46, 66],
	},
];

// GF(256) tables with primitive polynomial 0x11D (x^8 + x^4 + x^3 + x^2 + 1).
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
	let x = 1;
	for (let i = 0; i < 255; i++) {
		GF_EXP[i] = x;
		GF_EXP[i + 255] = x;
		GF_LOG[x] = i;
		x <<= 1;
		if (x & 0x100) x ^= 0x11d;
	}
}

const UTF8_ENCODER = new TextEncoder();

// ISO/IEC 18004 format (EC level M = 00) and version BCH generator polynomials.
const FORMAT_BCH_POLY = 0x537;
const FORMAT_MASK = 0x5412;
const VERSION_BCH_POLY = 0x1f25;

/** Encode UTF-8 text into a QR Model 2 symbol (Byte mode, error-correction level M, versions 1-14). */
export function encodeQr(text: string): QrMatrix {
	const bytes = UTF8_ENCODER.encode(text);
	const spec = VERSION_SPECS.find((entry) => bytes.length <= entry.byteCapacity);
	if (!spec) throw new QrCapacityError(bytes.length);

	const dataCodewords = encodeByteMode(bytes, spec);
	const allCodewords = interleaveBlocks(dataCodewords, spec);
	const size = 17 + 4 * spec.version;

	const base = createMatrix(size, false);
	const isFunction = createMatrix(size, false);
	placeFunctionPatterns(base, isFunction, spec);
	placeDataBits(base, isFunction, allCodewords);

	let bestModules = applyMask(base, isFunction, 0);
	placeFormatInfo(bestModules, formatInfoWord(0));
	let bestScore = penaltyScore(bestModules);

	for (let mask = 1; mask < 8; mask++) {
		const candidate = applyMask(base, isFunction, mask);
		placeFormatInfo(candidate, formatInfoWord(mask));
		const score = penaltyScore(candidate);
		if (score < bestScore) {
			bestScore = score;
			bestModules = candidate;
		}
	}

	return { size, modules: bestModules };
}

/** Render a QR module matrix as a single SVG path merging horizontal runs of dark modules. */
export function qrSvgPath(matrix: QrMatrix, quietZone = 4): QrSvgPath {
	const { size, modules } = matrix;
	const parts: string[] = [];
	for (let y = 0; y < size; y++) {
		const row = at(modules, y, "matrix row");
		let x = 0;
		while (x < size) {
			if (!at(row, x, "matrix cell")) {
				x++;
				continue;
			}
			let w = 1;
			while (x + w < size && at(row, x + w, "matrix cell")) {
				w++;
			}
			parts.push(`M ${x + quietZone} ${y + quietZone} h ${w} v 1 h -${w} z`);
			x += w;
		}
	}
	return {
		viewBoxSize: size + quietZone * 2,
		d: parts.join(" "),
	};
}

/** Render a QR matrix into compact Unicode half-block lines suitable for terminal display. */
export function qrTerminal(matrix: QrMatrix, quietZone = 2): string {
	const { size, modules } = matrix;
	const total = size + quietZone * 2;
	const darkAt = (r: number, c: number): boolean => {
		const mr = r - quietZone;
		const mc = c - quietZone;
		if (mr < 0 || mc < 0 || mr >= size || mc >= size) return false;
		return at(at(modules, mr, "matrix row"), mc, "matrix cell");
	};
	const lines: string[] = [];
	for (let r = 0; r < total; r += 2) {
		let line = "";
		for (let c = 0; c < total; c++) {
			const top = darkAt(r, c);
			const bottom = r + 1 < total ? darkAt(r + 1, c) : false;
			line += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
		}
		lines.push(line);
	}
	return lines.join("\n");
}

function at<T>(arr: ArrayLike<T>, index: number, label = "array"): T {
	const value = arr[index];
	if (value === undefined) {
		throw new RangeError(`QR ${label} index out of range: ${index} (length ${arr.length})`);
	}
	return value;
}

function encodeByteMode(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
	const totalDataBytes = spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data;
	const capacityBits = totalDataBytes * 8;
	const countBits = spec.version <= 9 ? 8 : 16;

	const bits: number[] = [];
	pushBits(bits, 0b0100, 4);
	pushBits(bits, bytes.length, countBits);
	for (const byte of bytes) {
		pushBits(bits, byte, 8);
	}

	// ISO/IEC 18004 §7.4.9: up to 4 zero terminator bits, then zero-pad to byte boundary.
	const terminatorLen = Math.min(4, capacityBits - bits.length);
	pushBits(bits, 0, terminatorLen);
	while (bits.length % 8 !== 0) {
		bits.push(0);
	}

	const codewords = new Uint8Array(totalDataBytes);
	const dataByteCount = bits.length / 8;
	for (let i = 0; i < dataByteCount; i++) {
		let value = 0;
		for (let bit = 0; bit < 8; bit++) {
			value = (value << 1) | at(bits, i * 8 + bit, "bit");
		}
		codewords[i] = value;
	}

	// ISO/IEC 18004 §7.4.10: alternating 0xEC / 0x11 pad codewords.
	for (let i = dataByteCount; i < totalDataBytes; i++) {
		codewords[i] = (i - dataByteCount) % 2 === 0 ? 0xec : 0x11;
	}
	return codewords;
}

function pushBits(out: number[], value: number, bitCount: number): void {
	for (let i = bitCount - 1; i >= 0; i--) {
		out.push((value >> i) & 1);
	}
}

function interleaveBlocks(dataCodewords: Uint8Array, spec: VersionSpec): Uint8Array {
	const gen = rsGenerator(spec.ecPerBlock);
	const dataBlocks: Uint8Array[] = [];
	const ecBlocks: Uint8Array[] = [];

	let offset = 0;
	for (let i = 0; i < spec.g1Blocks; i++) {
		const block = dataCodewords.subarray(offset, offset + spec.g1Data);
		dataBlocks.push(block);
		ecBlocks.push(rsRemainder(block, gen));
		offset += spec.g1Data;
	}
	for (let i = 0; i < spec.g2Blocks; i++) {
		const block = dataCodewords.subarray(offset, offset + spec.g2Data);
		dataBlocks.push(block);
		ecBlocks.push(rsRemainder(block, gen));
		offset += spec.g2Data;
	}

	const maxDataLen = spec.g2Blocks > 0 ? spec.g2Data : spec.g1Data;
	const totalBytes = dataCodewords.length + dataBlocks.length * spec.ecPerBlock;
	const result = new Uint8Array(totalBytes);
	let pos = 0;

	for (let i = 0; i < maxDataLen; i++) {
		for (const block of dataBlocks) {
			if (i < block.length) {
				result[pos++] = at(block, i, "data block");
			}
		}
	}
	for (let i = 0; i < spec.ecPerBlock; i++) {
		for (const ec of ecBlocks) {
			result[pos++] = at(ec, i, "ec block");
		}
	}
	return result;
}

function gfMul(a: number, b: number): number {
	if (a === 0 || b === 0) return 0;
	return at(GF_EXP, at(GF_LOG, a, "gf log") + at(GF_LOG, b, "gf log"), "gf exp");
}

function rsGenerator(degree: number): Uint8Array {
	let gen = new Uint8Array([1]);
	for (let i = 0; i < degree; i++) {
		const root = at(GF_EXP, i, "gf exp");
		const next = new Uint8Array(gen.length + 1);
		for (let j = 0; j < gen.length; j++) {
			const coeff = at(gen, j, "rs generator");
			next[j] = at(next, j, "rs next") ^ coeff;
			next[j + 1] = at(next, j + 1, "rs next") ^ gfMul(coeff, root);
		}
		gen = next;
	}
	return gen;
}

function rsRemainder(data: Uint8Array, gen: Uint8Array): Uint8Array {
	const ecLen = gen.length - 1;
	const work = new Uint8Array(data.length + ecLen);
	work.set(data);
	for (let i = 0; i < data.length; i++) {
		const factor = at(work, i, "rs work");
		if (factor === 0) continue;
		for (let j = 0; j < gen.length; j++) {
			work[i + j] = at(work, i + j, "rs work") ^ gfMul(at(gen, j, "rs generator"), factor);
		}
	}
	return work.subarray(data.length);
}

function createMatrix(size: number, initial: boolean): boolean[][] {
	return Array.from({ length: size }, () => Array<boolean>(size).fill(initial));
}

function setFunction(
	modules: boolean[][],
	isFunction: boolean[][],
	row: number,
	col: number,
	dark: boolean,
): void {
	at(modules, row, "matrix row")[col] = dark;
	at(isFunction, row, "function row")[col] = true;
}

function placeFunctionPatterns(
	modules: boolean[][],
	isFunction: boolean[][],
	spec: VersionSpec,
): void {
	const size = modules.length;

	// Finders + 1-module light separators.
	placeFinderWithSeparator(modules, isFunction, 0, 0);
	placeFinderWithSeparator(modules, isFunction, 0, size - 7);
	placeFinderWithSeparator(modules, isFunction, size - 7, 0);

	// Timing patterns on row 6 and column 6 between separators.
	for (let i = 8; i < size - 8; i++) {
		const dark = i % 2 === 0;
		setFunction(modules, isFunction, 6, i, dark);
		setFunction(modules, isFunction, i, 6, dark);
	}

	// Alignment patterns (versions 2+).
	for (const r of spec.alignmentCenters) {
		for (const c of spec.alignmentCenters) {
			if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 8) || (r >= size - 8 && c <= 8)) {
				continue;
			}
			for (let dr = -2; dr <= 2; dr++) {
				for (let dc = -2; dc <= 2; dc++) {
					const dist = Math.max(Math.abs(dr), Math.abs(dc));
					setFunction(modules, isFunction, r + dr, c + dc, dist !== 1);
				}
			}
		}
	}

	// Fixed dark module at (4*V + 9, 8).
	setFunction(modules, isFunction, 4 * spec.version + 9, 8, true);

	// Reserve format info locations before data placement so the zig-zag skips them.
	const funcRow8 = at(isFunction, 8, "function row");
	for (let i = 0; i <= 8; i++) {
		if (i !== 6) {
			funcRow8[i] = true;
			at(isFunction, i, "function row")[8] = true;
		}
	}
	for (let i = size - 8; i < size; i++) {
		funcRow8[i] = true;
	}
	for (let i = size - 7; i < size; i++) {
		at(isFunction, i, "function row")[8] = true;
	}

	// Version information blocks for versions 7+.
	if (spec.version >= 7) {
		const versionWord = versionInfoWord(spec.version);
		for (let i = 0; i < 18; i++) {
			const dark = ((versionWord >> i) & 1) === 1;
			const a = Math.floor(i / 3);
			const b = i % 3;
			setFunction(modules, isFunction, a, size - 11 + b, dark);
			setFunction(modules, isFunction, size - 11 + b, a, dark);
		}
	}
}

function placeFinderWithSeparator(
	modules: boolean[][],
	isFunction: boolean[][],
	top: number,
	left: number,
): void {
	const size = modules.length;
	for (let dr = -1; dr <= 7; dr++) {
		const r = top + dr;
		if (r < 0 || r >= size) continue;
		for (let dc = -1; dc <= 7; dc++) {
			const c = left + dc;
			if (c < 0 || c >= size) continue;
			const inFinder = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
			if (!inFinder) {
				setFunction(modules, isFunction, r, c, false);
				continue;
			}
			const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
			setFunction(modules, isFunction, r, c, dist !== 2);
		}
	}
}

function placeDataBits(modules: boolean[][], isFunction: boolean[][], codewords: Uint8Array): void {
	const size = modules.length;
	const totalBits = codewords.length * 8;
	let bitIndex = 0;
	let upward = true;

	for (let right = size - 1; right >= 1; right -= 2) {
		// Vertical timing pattern column 6 is never part of a two-column strip.
		if (right === 6) right = 5;
		for (let step = 0; step < size; step++) {
			const row = upward ? size - 1 - step : step;
			for (let dx = 0; dx < 2; dx++) {
				const col = right - dx;
				if (at(at(isFunction, row, "function row"), col, "function cell")) continue;
				if (bitIndex < totalBits) {
					const byte = at(codewords, bitIndex >> 3, "codeword");
					const bit = (byte >> (7 - (bitIndex & 7))) & 1;
					at(modules, row, "matrix row")[col] = bit === 1;
					bitIndex++;
				}
			}
		}
		upward = !upward;
	}
}

function applyMask(base: boolean[][], isFunction: boolean[][], mask: number): boolean[][] {
	const size = base.length;
	const out = createMatrix(size, false);
	for (let r = 0; r < size; r++) {
		const baseRow = at(base, r, "matrix row");
		const funcRow = at(isFunction, r, "function row");
		const outRow = at(out, r, "matrix row");
		for (let c = 0; c < size; c++) {
			const invert = !at(funcRow, c, "function cell") && maskCondition(mask, r, c);
			const dark = at(baseRow, c, "matrix cell");
			outRow[c] = invert ? !dark : dark;
		}
	}
	return out;
}

function maskCondition(mask: number, r: number, c: number): boolean {
	switch (mask) {
		case 0:
			return (r + c) % 2 === 0;
		case 1:
			return r % 2 === 0;
		case 2:
			return c % 3 === 0;
		case 3:
			return (r + c) % 3 === 0;
		case 4:
			return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
		case 5:
			return ((r * c) % 2) + ((r * c) % 3) === 0;
		case 6:
			return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
		case 7:
			return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
		default:
			return false;
	}
}

function formatInfoWord(mask: number): number {
	// Error-correction level M indicator is 00, so the 5 data bits equal `mask`.
	const rem = bchRemainder(mask << 10, FORMAT_BCH_POLY, 10);
	return ((mask << 10) | rem) ^ FORMAT_MASK;
}

function versionInfoWord(version: number): number {
	const rem = bchRemainder(version << 12, VERSION_BCH_POLY, 12);
	return (version << 12) | rem;
}

function bchRemainder(shifted: number, poly: number, degree: number): number {
	let val = shifted;
	for (let bit = 17; bit >= degree; bit--) {
		if ((val >> bit) & 1) {
			val ^= poly << (bit - degree);
		}
	}
	return val;
}

function placeFormatInfo(modules: boolean[][], word: number): void {
	const size = modules.length;
	const bit = (i: number): boolean => ((word >> i) & 1) === 1;
	const row8 = at(modules, 8, "matrix row");

	// Copy 1: around the top-left finder (bits 14..0).
	for (let i = 0; i <= 5; i++) row8[i] = bit(14 - i);
	row8[7] = bit(8);
	row8[8] = bit(7);
	at(modules, 7, "matrix row")[8] = bit(6);
	for (let i = 0; i <= 5; i++) at(modules, 5 - i, "matrix row")[8] = bit(5 - i);

	// Copy 2: bottom-left (bits 14..8) and top-right (bits 7..0).
	for (let i = 0; i <= 6; i++) at(modules, size - 1 - i, "matrix row")[8] = bit(14 - i);
	for (let i = 0; i <= 7; i++) row8[size - 8 + i] = bit(7 - i);
}

function penaltyScore(modules: boolean[][]): number {
	const size = modules.length;
	let score = 0;

	// N1 (5+ consecutive modules of same color) and N3 (1:1:3:1:1 with 4 light modules) on rows and columns.
	for (let i = 0; i < size; i++) {
		score += linePenalty(modules, size, i, true);
		score += linePenalty(modules, size, i, false);
	}

	// N2: 2x2 blocks of the same color (+3 each).
	for (let r = 0; r < size - 1; r++) {
		const row0 = at(modules, r, "matrix row");
		const row1 = at(modules, r + 1, "matrix row");
		for (let c = 0; c < size - 1; c++) {
			const color = at(row0, c, "matrix cell");
			if (
				at(row0, c + 1, "matrix cell") === color &&
				at(row1, c, "matrix cell") === color &&
				at(row1, c + 1, "matrix cell") === color
			) {
				score += 3;
			}
		}
	}

	// N4: deviation of dark-module proportion from 50% in 5% steps (+10 per step).
	let dark = 0;
	for (let r = 0; r < size; r++) {
		const row = at(modules, r, "matrix row");
		for (let c = 0; c < size; c++) {
			if (at(row, c, "matrix cell")) dark++;
		}
	}
	const total = size * size;
	const stepsFromHalf = Math.floor(Math.abs(dark * 20 - total * 10) / total);
	score += stepsFromHalf * 10;

	return score;
}

function linePenalty(modules: boolean[][], size: number, fixed: number, isRow: boolean): number {
	let score = 0;
	let runColor = false;
	let runLength = 0;

	// 11-bit sliding window for N3: 00001011101 (0x05D) or 10111010000 (0x5D0).
	let windowBits = 0;

	for (let i = 0; i < size; i++) {
		const dark = isRow
			? at(at(modules, fixed, "matrix row"), i, "matrix cell")
			: at(at(modules, i, "matrix row"), fixed, "matrix cell");

		if (i === 0 || dark !== runColor) {
			if (runLength >= 5) score += 3 + (runLength - 5);
			runColor = dark;
			runLength = 1;
		} else {
			runLength++;
		}

		windowBits = ((windowBits << 1) | (dark ? 1 : 0)) & 0x7ff;
		if (i >= 10 && (windowBits === 0x05d || windowBits === 0x5d0)) {
			score += 40;
		}
	}
	if (runLength >= 5) score += 3 + (runLength - 5);
	return score;
}
