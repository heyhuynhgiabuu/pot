// What a bot-written file is, read from its first bytes only (info pane slice 6a, docs/info-pane-plan.md). The name is
// never consulted: a file's type is whatever its bytes say. Pure: no decoding beyond a UTF-8 validity check, no I/O.
// Only formats the browser shows without running anything count as `image`/`pdf`; SVG and HTML are never sniffed as
// such (they would be script), they fall into `text` or `binary`.
import { isUtf8 } from "node:buffer";

export type SniffedFile =
	| { kind: "image"; type: "image/png" | "image/jpeg" | "image/gif" | "image/webp" }
	| { kind: "pdf"; type: "application/pdf" }
	| { kind: "text"; type: "text/plain; charset=utf-8" }
	| { kind: "binary"; type: "application/octet-stream" };

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Does `data` start with `prefix` (a length guard first: a short file never reads past its end)? */
function startsWith(data: Uint8Array, prefix: Uint8Array): boolean {
	if (data.length < prefix.length) return false;
	for (let i = 0; i < prefix.length; i++) if (data[i] !== prefix[i]) return false;
	return true;
}

const ascii = (text: string): Uint8Array => Buffer.from(text, "latin1");

/** PNG (signature), JPEG (`FF D8 FF`), GIF (`GIF87a`/`GIF89a`), WebP (`RIFF`…`WEBP`, any chunk), PDF (`%PDF-`), UTF-8 text without NUL, else binary. */
export function sniffFile(bytes: Uint8Array): SniffedFile {
	if (startsWith(bytes, PNG_SIGNATURE)) return { kind: "image", type: "image/png" };
	if (startsWith(bytes, Uint8Array.of(0xff, 0xd8, 0xff)))
		return { kind: "image", type: "image/jpeg" };
	if (startsWith(bytes, ascii("GIF87a")) || startsWith(bytes, ascii("GIF89a")))
		return { kind: "image", type: "image/gif" };
	if (
		bytes.length >= 12 &&
		startsWith(bytes, ascii("RIFF")) &&
		startsWith(bytes.subarray(8), ascii("WEBP"))
	)
		return { kind: "image", type: "image/webp" };
	if (startsWith(bytes, ascii("%PDF-"))) return { kind: "pdf", type: "application/pdf" };
	const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
	if (data.indexOf(0) === -1 && isUtf8(data))
		return { kind: "text", type: "text/plain; charset=utf-8" };
	return { kind: "binary", type: "application/octet-stream" };
}
