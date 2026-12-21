// Files the owner attaches to a message (attach-files slice 7a, docs/attach-files-plan.md): written INTO the bot's
// workspace `<dataDir>/workspace/<slug>/uploads/`, which the VM mounts live, so the bot reads them with its own tools and
// the Library lists them. The workspace is written by the bot: UNTRUSTED, so `uploads/` may turn into a symlink at any
// moment. Nothing here writes through one.
import { randomBytes } from "node:crypto";
import { constants, lstatSync, realpathSync } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import {
	isForcedAttachmentName,
	isPlayableMediaFile,
	UPLOAD_MAX_BYTES,
	UPLOAD_MEDIA_MAX_BYTES,
} from "../shared/media-limits.ts";
import { sniffFile } from "./file-sniff.ts";

export { UPLOAD_MAX_BYTES, UPLOAD_MEDIA_MAX_BYTES };

/** The folder (inside the workspace) and its prefix in the paths the API speaks. */
export const UPLOADS_DIR = "uploads";
/** Leading bytes buffered and sniffed before creating the destination file (never buffers the whole upload). */
const SNIFF_PREFIX_BYTES = 64 * 1024;
/** Longest stored name, in UTF-8 bytes (the stamp + random part come on top). */
const MAX_NAME_BYTES = 120;
/** An extension longer than this is not kept apart when the name is cut. */
const MAX_EXT_BYTES = 20;
/** How many random parts are tried when the file name already exists. */
const NAME_TRIES = 5;

/**
 * `refused`: `uploads/` is not a plain folder in the workspace, or was swapped while writing (HTTP 409).
 * `busy`: no free name found (409). `too-large`: declared length or streamed total exceeded the effective cap (413).
 */
export class UploadError extends Error {
	readonly problem: "refused" | "busy" | "too-large";
	constructor(problem: "refused" | "busy" | "too-large", message: string) {
		super(message);
		this.name = "UploadError";
		this.problem = problem;
	}
}

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

/** `text` cut to at most `bytes` UTF-8 bytes, never in the middle of a character. */
function cutBytes(text: string, bytes: number): string {
	let out = "";
	let used = 0;
	for (const char of text) {
		const size = byteLength(char);
		if (used + size > bytes) break;
		out += char;
		used += size;
	}
	return out;
}

/**
 * The name a client sent, made safe to store: the last path segment (either separator), NFC, control characters and
 * `/ \ :` dropped, leading dots stripped (the Library skips dot names), surrounding spaces trimmed, cut to about 120
 * UTF-8 bytes keeping the extension, and "file" when nothing is left. Unicode (Vietnamese…) is kept.
 */
export function sanitizeUploadName(raw: string): string {
	const last = raw.slice(0, 2048).toWellFormed().split(/[\\/]/).pop() ?? "";
	let name = last
		.normalize("NFC")
		.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}/\\:]/gu, "")
		.replace(/^[.\s]+/, "")
		.trim();
	if (byteLength(name) > MAX_NAME_BYTES) {
		const dot = name.lastIndexOf(".");
		const ext = dot > 0 && byteLength(name.slice(dot)) <= MAX_EXT_BYTES ? name.slice(dot) : "";
		name =
			cutBytes(name.slice(0, name.length - ext.length), MAX_NAME_BYTES - byteLength(ext)) + ext;
	}
	return name === "" ? "file" : name;
}

/** `20261118-093015`: the UTC second, so uploads sort by time in a listing. */
function utcStamp(ms: number): string {
	return new Date(ms)
		.toISOString()
		.replace(/\.\d+Z$/, "")
		.replace(/[-:]/g, "")
		.replace("T", "-");
}

export type SavedUpload = { path: string; name: string; size: number };

/** Hooks for tests; production passes none. */
export type SaveUploadOptions = {
	now?: () => number;
	/** The 4-character random part (default: 4 hex digits). */
	rand?: () => string;
	/** Runs once the file is open and written, before the final checks (the window a swap can happen in). */
	afterOpen?: (fullPath: string) => Promise<void> | void;
};

/** Options for streaming an upload straight to disk without buffering the full body in RAM. */
export type SaveUploadStreamOptions = SaveUploadOptions & {
	/** Declared `Content-Length` from the request header, if present and validated. */
	declaredLength?: number;
	/** Declared `Content-Type` header from the request, if present (widens only the pre-read length cap before sniffing). */
	contentType?: string;
};

const insideOf = (root: string, child: string) => child.startsWith(root + path.sep);

function tooLargeError(limit: number): UploadError {
	return new UploadError("too-large", `upload too large (limit ${limit} bytes)`);
}

function toBuffer(chunk: Uint8Array): Buffer {
	return Buffer.isBuffer(chunk)
		? chunk
		: Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

async function writeAll(
	handle: Awaited<ReturnType<typeof open>>,
	data: Buffer,
	startOffset: number,
): Promise<number> {
	let offset = 0;
	while (offset < data.length) {
		const { bytesWritten } = await handle.write(
			data,
			offset,
			data.length - offset,
			startOffset + offset,
		);
		if (bytesWritten === 0) throw new Error("short write returned 0 bytes");
		offset += bytesWritten;
	}
	return startOffset + data.length;
}

/**
 * Stream `stream` directly to `<workspace>/uploads/<utcstamp>-<rand4>-<safe name>` without buffering the full body in
 * RAM. Buffers only the first `<= 64 KiB` BEFORE opening the destination file so non-media or forced-attachment files
 * declared above `20 MiB` (or spoofed extensions) fail with `UploadError("too-large")` with zero bytes written to disk.
 * Playable video/audio (by sniffed bytes, never `.html`/`.htm`/`.svg`/`.xhtml`) may reach `100 MiB`; all other files
 * stay capped at `20 MiB`. Note: byte sniffing stops naive renames and RAM buffering, not crafted polyglot headers.
 */
export async function saveUploadStream(
	workspace: string,
	rawName: string,
	stream: AsyncIterable<Uint8Array>,
	options: SaveUploadStreamOptions = {},
): Promise<SavedUpload> {
	const refused = () => new UploadError("refused", "the uploads folder of this bot is not usable");
	const name = sanitizeUploadName(rawName);
	const headerMax = isPlayableMediaFile({ name, type: options.contentType })
		? UPLOAD_MEDIA_MAX_BYTES
		: UPLOAD_MAX_BYTES;
	if (options.declaredLength !== undefined && options.declaredLength > headerMax) {
		throw tooLargeError(headerMax);
	}

	const iterator = stream[Symbol.asyncIterator]();
	let iteratorClosed = false;
	const closeIterator = async (): Promise<void> => {
		if (iteratorClosed) return;
		iteratorClosed = true;
		await iterator.return?.().catch(() => undefined);
	};

	const prefixParts: Buffer[] = [];
	let prefixBytes = 0;
	let overflow: Buffer | undefined;
	let eof = false;

	try {
		while (prefixBytes < SNIFF_PREFIX_BYTES) {
			const step = await iterator.next();
			if (step.done) {
				eof = true;
				iteratorClosed = true;
				break;
			}
			const chunk = toBuffer(step.value);
			if (chunk.length === 0) continue;
			const remaining = SNIFF_PREFIX_BYTES - prefixBytes;
			if (chunk.length > remaining) {
				prefixParts.push(chunk.subarray(0, remaining));
				overflow = chunk.subarray(remaining);
				prefixBytes = SNIFF_PREFIX_BYTES;
			} else {
				prefixParts.push(chunk);
				prefixBytes += chunk.length;
			}
		}

		const prefix =
			prefixParts.length === 1 ? (prefixParts[0] as Buffer) : Buffer.concat(prefixParts);
		const sniffed = sniffFile(prefix, { prefix: !eof });
		const isPlayableMedia =
			!isForcedAttachmentName(name) && (sniffed.kind === "video" || sniffed.kind === "audio");
		const effectiveCap = isPlayableMedia ? UPLOAD_MEDIA_MAX_BYTES : UPLOAD_MAX_BYTES;
		const bufferedTotal = prefix.length + (overflow?.length ?? 0);
		if (
			(options.declaredLength !== undefined && options.declaredLength > effectiveCap) ||
			bufferedTotal > effectiveCap
		) {
			throw tooLargeError(effectiveCap);
		}

		const root = path.resolve(workspace);
		await mkdir(root, { recursive: true });
		const uploads = path.join(root, UPLOADS_DIR);
		let dir = await lstat(uploads).catch(() => undefined);
		if (!dir) {
			await mkdir(uploads).catch(() => undefined); // a racing create is fine: lstat below decides
			dir = await lstat(uploads).catch(() => undefined);
		}
		const realRoot = await realpath(root);
		const realUploads = await realpath(uploads).catch(() => undefined);
		if (!dir?.isDirectory() || !realUploads || !insideOf(realRoot, realUploads)) throw refused();

		const now = options.now ?? Date.now;
		const rand = options.rand ?? (() => randomBytes(2).toString("hex"));
		for (let attempt = 0; attempt < NAME_TRIES; attempt++) {
			const stored = `${utcStamp(now())}-${rand()}-${name}`;
			const full = path.join(uploads, stored);
			let handle: Awaited<ReturnType<typeof open>>;
			try {
				handle = await open(
					full,
					constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
					0o644,
				);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
				throw error;
			}
			let written: { dev: number; ino: number } | undefined;
			let totalWritten = 0;
			try {
				const opened = await handle.stat({ bigint: false });
				written = { dev: opened.dev, ino: opened.ino };
				if (process.platform === "linux") {
					let fdReal: string;
					try {
						fdReal = await realpath(`/proc/self/fd/${handle.fd}`);
					} catch {
						throw refused();
					}
					if (!insideOf(realUploads, fdReal)) throw refused();
				} else {
					// macOS lacks /proc/self/fd; re-verify synchronously before writing so no JS task can interleave.
					try {
						const dirNow = lstatSync(uploads);
						const dirRealNow = realpathSync(uploads);
						const fileNow = lstatSync(full);
						if (
							!dirNow.isDirectory() ||
							dirNow.isSymbolicLink() ||
							dirNow.dev !== dir.dev ||
							dirNow.ino !== dir.ino ||
							!insideOf(realRoot, dirRealNow) ||
							!fileNow.isFile() ||
							fileNow.isSymbolicLink() ||
							fileNow.dev !== opened.dev ||
							fileNow.ino !== opened.ino
						) {
							throw refused();
						}
					} catch {
						throw refused();
					}
				}
				totalWritten = await writeAll(handle, prefix, totalWritten);
				if (overflow && overflow.length > 0) {
					totalWritten = await writeAll(handle, overflow, totalWritten);
				}
				if (!eof) {
					for (;;) {
						const step = await iterator.next();
						if (step.done) {
							iteratorClosed = true;
							break;
						}
						const chunk = toBuffer(step.value);
						if (chunk.length === 0) continue;
						if (totalWritten + chunk.length > effectiveCap) throw tooLargeError(effectiveCap);
						totalWritten = await writeAll(handle, chunk, totalWritten);
					}
				}
			} catch (error) {
				await handle.close().catch(() => undefined);
				await removeIfSame(full, written);
				throw error;
			}
			await handle.close().catch(() => undefined);

			let ok = false;
			try {
				await options.afterOpen?.(full);
				const dirNow = await lstat(uploads);
				const fileNow = await lstat(full);
				ok =
					dirNow.isDirectory() &&
					dirNow.dev === dir.dev &&
					dirNow.ino === dir.ino &&
					fileNow.isFile() &&
					fileNow.dev === written?.dev &&
					fileNow.ino === written?.ino;
			} catch {
				ok = false;
			}
			if (!ok) {
				await removeIfSame(full, written);
				throw refused();
			}
			return { path: `${UPLOADS_DIR}/${stored}`, name: stored, size: totalWritten };
		}
		throw new UploadError("busy", "could not pick a free file name; try again");
	} finally {
		await closeIterator();
	}
}

/**
 * Write `bytes` as `<workspace>/uploads/<utcstamp>-<rand4>-<safe name>` and return its workspace-relative path.
 * Delegates to `saveUploadStream` so size, sniffing, and symlink-safe checks stay in one place.
 */
export async function saveUpload(
	workspace: string,
	rawName: string,
	bytes: Buffer,
	options: SaveUploadOptions = {},
): Promise<SavedUpload> {
	async function* singleChunk(): AsyncIterable<Uint8Array> {
		if (bytes.length > 0) yield bytes;
	}
	return saveUploadStream(workspace, rawName, singleChunk(), {
		...options,
		declaredLength: bytes.length,
	});
}

/** Delete `full` when it is the very file written (same dev/ino): never whatever else a swap put there. */
async function removeIfSame(
	full: string,
	written: { dev: number; ino: number } | undefined,
): Promise<void> {
	if (!written) return;
	try {
		const now = await lstat(full);
		if (now.dev === written.dev && now.ino === written.ino) await unlink(full);
	} catch {
		// gone already, or unreadable: nothing of ours to remove
	}
}
