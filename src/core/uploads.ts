// Files the owner attaches to a message (attach-files slice 7a, docs/attach-files-plan.md): written INTO the bot's
// workspace `<dataDir>/workspace/<slug>/uploads/`, which the VM mounts live, so the bot reads them with its own tools and
// the Library lists them. The workspace is written by the bot: UNTRUSTED, so `uploads/` may turn into a symlink at any
// moment. Nothing here writes through one.
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import path from "node:path";

/** Largest file one message may carry (20 MiB, the same cap the Library serves). */
export const UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
/** The folder (inside the workspace) and its prefix in the paths the API speaks. */
export const UPLOADS_DIR = "uploads";
/** Longest stored name, in UTF-8 bytes (the stamp + random part come on top). */
const MAX_NAME_BYTES = 120;
/** An extension longer than this is not kept apart when the name is cut. */
const MAX_EXT_BYTES = 20;
/** How many random parts are tried when the file name already exists. */
const NAME_TRIES = 5;

/** `refused`: `uploads/` is not a plain folder in the workspace, or was swapped while writing (HTTP 409). `busy`: no free name found (409). */
export class UploadError extends Error {
	readonly problem: "refused" | "busy";
	constructor(problem: "refused" | "busy", message: string) {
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

const insideOf = (root: string, child: string) => child.startsWith(root + path.sep);

/**
 * Write `bytes` as `<workspace>/uploads/<utcstamp>-<rand4>-<safe name>` and return its workspace-relative path.
 * Order, each step failing closed: (1) the workspace is created if missing; (2) `uploads/` is lstat'd — it must be a REAL
 * directory (created if absent) whose realpath is inside the realpath of the workspace; (3) the file is opened with
 * `O_CREAT|O_EXCL|O_NOFOLLOW` (an existing name, even a symlink, is never opened: a new random part is tried); (4) after
 * the write `uploads/` must still be the same directory (dev/ino) and the file at the path must still be the one that was
 * written (dev/ino). Any mismatch deletes what is at the path when it is the file written and fails with
 * `UploadError("refused")`. What this cannot stop: a swap-and-restore INSIDE the open window (between the checks) —
 * one file with the owner's bytes then lands outside the workspace; accepted, it is read-only to the bot that planted it.
 */
export async function saveUpload(
	workspace: string,
	rawName: string,
	bytes: Buffer,
	options: SaveUploadOptions = {},
): Promise<SavedUpload> {
	const refused = () => new UploadError("refused", "the uploads folder of this bot is not usable");
	const name = sanitizeUploadName(rawName);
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
		try {
			const opened = await handle.stat({ bigint: false });
			written = { dev: opened.dev, ino: opened.ino };
			let offset = 0;
			while (offset < bytes.length) {
				const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset);
				offset += bytesWritten;
			}
		} catch (error) {
			await removeIfSame(full, written);
			throw error;
		} finally {
			await handle.close().catch(() => undefined);
		}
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
		return { path: `${UPLOADS_DIR}/${stored}`, name: stored, size: bytes.length };
	}
	throw new UploadError("busy", "could not pick a free file name; try again");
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
