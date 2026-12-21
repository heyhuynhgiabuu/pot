// The Library of a bot (info pane slice 6a, docs/info-pane-plan.md): the files in its workspace
// `<dataDir>/workspace/<slug>`, listed and read for the owner's browser. The bot writes there, so everything in it is
// UNTRUSTED: names, symlinks, sizes and bytes. Nothing here follows a symlink out of the workspace or throws on an
// entry it cannot read.
import { constants, lstatSync, realpathSync, type Stats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { RUNS_MOUNT } from "../sandbox/run-folders.ts";

import {
	isForcedAttachmentName,
	LIBRARY_DOC_MAX_BYTES,
	LIBRARY_MAX_FILE_BYTES,
	LIBRARY_MEDIA_MAX_BYTES,
} from "../shared/media-limits.ts";
import { sniffFile } from "./file-sniff.ts";

export { LIBRARY_DOC_MAX_BYTES, LIBRARY_MAX_FILE_BYTES, LIBRARY_MEDIA_MAX_BYTES };

/** Entries returned by `listLibrary`. */
export const LIBRARY_MAX_ENTRIES = 500;
/** Regular files looked at before the walk stops (a bot with a huge tree must not stall the server); beyond it `truncated`. */
export const LIBRARY_MAX_SCANNED = 20_000;
/** Directory levels walked. */
export const LIBRARY_MAX_DEPTH = 24;
/** Longest `path` accepted. */
const MAX_PATH_CHARS = 4096;

export type LibraryFile = { path: string; size: number; mtime: number };
export type LibraryListing = { files: LibraryFile[]; truncated: boolean };
/** Physical roots that compose one bot's workspace view. */
export type LibraryRoots = { workspace: string; runs: string };

/** `bad-path` (400), `not-found` (404), `conflict` (409: stale If-Match), `too-large` (413). */
export type LibraryProblem = "bad-path" | "not-found" | "conflict" | "too-large";

/** Strong ETag derived from file size and whole-ms mtime, shared by GET and PUT. */
export function libraryEtag(size: number, mtimeMs: number): string {
	return `"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`;
}

/** True when a workspace-relative path names a Markdown file eligible for in-app editing (`.md`, `.markdown`). */
export function isEditableMarkdownPath(relative: string): boolean {
	const name = relative.slice(relative.lastIndexOf("/") + 1);
	const dot = name.lastIndexOf(".");
	if (dot <= 0) return false;
	const ext = name.slice(dot + 1).toLowerCase();
	return ext === "md" || ext === "markdown";
}

export class LibraryError extends Error {
	readonly problem: LibraryProblem;
	constructor(problem: LibraryProblem, message: string) {
		super(message);
		this.name = "LibraryError";
		this.problem = problem;
	}
}

/**
 * The regular files under `root`, newest `mtime` first (ties: path ascending), at most `LIBRARY_MAX_ENTRIES`. Paths are
 * relative to `root` and "/"-separated. Symlinks, anything that is not a regular file or directory, and every path
 * segment starting with "." are skipped; an unreadable entry or directory is skipped; a missing `root` is an empty
 * library. The mounted run files appear at `runs/`.
 * `truncated` when the tree held more than the caps allowed.
 */
export async function listLibrary(roots: LibraryRoots): Promise<LibraryListing> {
	const found: LibraryFile[] = [];
	let truncated = false;
	// Breadth-first, so a limit cuts the deepest levels first. EVERY entry a level yields counts toward the scan cap —
	// files, directories, skipped ones — and the walk stops there: a huge tree costs a bounded number of lstats however
	// it is shaped (a cap on files alone would still lstat every sibling and queue every directory).
	let scanned = 0;
	let level: { dir: string; rel: string }[] = [{ dir: roots.workspace, rel: "" }];
	walk: for (let depth = 0; level.length > 0; depth++) {
		if (depth > LIBRARY_MAX_DEPTH) {
			truncated = true;
			break;
		}
		const next: { dir: string; rel: string }[] = [];
		if (depth === 0) next.push({ dir: roots.runs, rel: RUNS_MOUNT });
		for (const { dir, rel } of level) {
			let names: string[];
			try {
				names = await readdir(dir);
			} catch {
				continue; // missing, not a directory, unreadable
			}
			for (const name of names) {
				if (++scanned > LIBRARY_MAX_SCANNED) {
					truncated = true;
					break walk;
				}
				if (name.startsWith(".") || (rel === "" && name === RUNS_MOUNT)) continue;
				const full = path.join(dir, name);
				const relative = rel === "" ? name : `${rel}/${name}`;
				let info: Awaited<ReturnType<typeof lstat>>;
				try {
					info = await lstat(full);
				} catch {
					continue;
				}
				if (info.isDirectory()) next.push({ dir: full, rel: relative });
				else if (info.isFile())
					found.push({ path: relative, size: info.size, mtime: Math.floor(info.mtimeMs) });
			}
		}
		level = next;
	}
	found.sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	if (found.length > LIBRARY_MAX_ENTRIES) truncated = true;
	return { files: found.slice(0, LIBRARY_MAX_ENTRIES), truncated };
}

/**
 * What a workspace-relative path may not be, before the disk is touched: empty, too long, absolute, a NUL or a
 * backslash in it, or any `..` segment. Every one is `bad-path` (HTTP 400); nothing here reads the disk. A pin (slice
 * 7a, `PUT /api/bots/:slug/pins`) applies exactly these rules too.
 */
export function checkRelativeBaggage(relative: string): void {
	if (relative === "") throw new LibraryError("bad-path", "path is required");
	if (relative.length > MAX_PATH_CHARS) throw new LibraryError("bad-path", "path is too long");
	if (relative.includes("\0")) throw new LibraryError("bad-path", "path contains a NUL");
	if (relative.includes("\\")) throw new LibraryError("bad-path", "path contains a backslash");
	if (relative.startsWith("/")) throw new LibraryError("bad-path", "path must be relative");
	if (relative.split("/").includes("..")) throw new LibraryError("bad-path", 'path contains ".."');
}

/** `checkRelativeBaggage`, then the dot-segment rule the list follows; returns the "/"-separated segments. */
function checkRelativePath(relative: string): string[] {
	checkRelativeBaggage(relative);
	const segments = relative.split("/");
	// A dot segment is never in the library (the list skips them); serving one directly would contradict it.
	if (segments.some((s) => s.startsWith(".")))
		throw new LibraryError("not-found", "no such file in the library");
	return segments;
}

export type LibraryRead = { bytes: Buffer; size: number; mtimeMs: number };

/** Single-fd handle over a verified library file so sniffing, ETag, and byte-range streaming never reopen by path. */
export type LibraryHandle = {
	size: number;
	mtimeMs: number;
	/** Read up to `maxBytes` from offset 0 without mutating any stream position. */
	readPrefix(maxBytes: number): Promise<Buffer>;
	/** Stream inclusive byte range `[start, end]` from this descriptor, closing it when done or destroyed. */
	createRangeStream(start: number, end: number): Readable;
	/** Close the underlying file descriptor (idempotent). */
	close(): Promise<void>;
};

const STREAM_CHUNK_BYTES = 64 * 1024;

type OpenedVerifiedFd = {
	handle: Awaited<ReturnType<typeof open>>;
	opened: Stats;
};

/**
 * Open a regular file under `realRoot` without trusting pre-open leaf `lstat`:
 * walks every parent segment with `lstat`, opens directly with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, then verifies the
 * open descriptor post-open (`/proc/self/fd/<fd>` on Linux; zero-yield sync parent/realpath/dev+ino re-check on macOS).
 */
export async function openVerifiedWorkspaceFd(
	realRoot: string,
	segments: readonly string[],
	maxBytes: number,
	notFound: () => LibraryError,
	tooLargeMessage: string,
	openFlags: number = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
): Promise<OpenedVerifiedFd> {
	const parents: Array<{ dirPath: string; dev: number; ino: number }> = [];
	let cursor = realRoot;
	try {
		for (let i = 0; i < segments.length - 1; i++) {
			cursor = path.join(cursor, segments[i] as string);
			const dirInfo = await lstat(cursor);
			if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) throw notFound();
			parents.push({ dirPath: cursor, dev: dirInfo.dev, ino: dirInfo.ino });
		}
	} catch (error) {
		throw error instanceof LibraryError ? error : notFound();
	}
	const target = path.join(realRoot, ...segments);
	if (!target.startsWith(realRoot + path.sep)) throw notFound();
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		// O_NONBLOCK prevents opening a workspace FIFO from hanging indefinitely and stalling libuv workers.
		handle = await open(target, openFlags);
	} catch {
		throw notFound();
	}
	try {
		const opened = await handle.stat();
		if (!opened.isFile()) throw notFound();
		if (process.platform === "linux") {
			const fdReal = await realpath(`/proc/self/fd/${handle.fd}`);
			if (!fdReal.startsWith(realRoot + path.sep)) throw notFound();
			const postLeaf = await lstat(fdReal);
			if (
				!postLeaf.isFile() ||
				postLeaf.isSymbolicLink() ||
				postLeaf.dev !== opened.dev ||
				postLeaf.ino !== opened.ino
			) {
				throw notFound();
			}
		} else {
			// macOS lacks /proc/self/fd; re-verify synchronously with zero await yields so no JS task can interleave.
			for (const parent of parents) {
				const dirInfo = lstatSync(parent.dirPath);
				if (
					!dirInfo.isDirectory() ||
					dirInfo.isSymbolicLink() ||
					dirInfo.dev !== parent.dev ||
					dirInfo.ino !== parent.ino
				) {
					throw notFound();
				}
			}
			const postReal = realpathSync(target);
			if (!postReal.startsWith(realRoot + path.sep)) throw notFound();
			const postLeaf = lstatSync(target);
			if (
				!postLeaf.isFile() ||
				postLeaf.isSymbolicLink() ||
				postLeaf.dev !== opened.dev ||
				postLeaf.ino !== opened.ino
			) {
				throw notFound();
			}
		}
		if (opened.size > maxBytes) throw new LibraryError("too-large", tooLargeMessage);
		return { handle, opened };
	} catch (error) {
		await handle.close().catch(() => {});
		throw error instanceof LibraryError ? error : notFound();
	}
}

/**
 * Open one regular file in the library strictly once with full symlink-refusal and post-open FD containment verification.
 */
export async function openLibraryFile(
	roots: LibraryRoots,
	relative: string,
): Promise<LibraryHandle> {
	const rawSegments = checkRelativePath(relative);
	const notFound = () => new LibraryError("not-found", "no such file in the library");
	const segments = rawSegments.filter(Boolean);
	const mounted = segments[0] === RUNS_MOUNT;
	if (mounted) segments.shift();
	if (segments.length === 0) throw notFound();
	const resolvedRoot = path.resolve(mounted ? roots.runs : roots.workspace);
	const lexical = path.resolve(resolvedRoot, ...segments);
	if (!lexical.startsWith(resolvedRoot + path.sep)) {
		throw new LibraryError("bad-path", "path leaves the workspace");
	}
	let realRoot: string;
	try {
		realRoot = await realpath(resolvedRoot);
	} catch (error) {
		throw error instanceof LibraryError ? error : notFound();
	}
	const { handle, opened } = await openVerifiedWorkspaceFd(
		realRoot,
		segments,
		LIBRARY_MEDIA_MAX_BYTES,
		notFound,
		"that file is too big to open here (over 100 MiB)",
	);
	let closed = false;
	let closePromise: Promise<void> | undefined;
	const close = (): Promise<void> => {
		if (!closePromise) {
			closed = true;
			closePromise = handle.close().catch(() => {});
		}
		return closePromise;
	};
	return {
		size: opened.size,
		mtimeMs: Math.floor(opened.mtimeMs),
		async readPrefix(maxBytes: number): Promise<Buffer> {
			const target = Math.min(Math.max(0, maxBytes), opened.size);
			if (target === 0) return Buffer.alloc(0);
			const buf = Buffer.allocUnsafe(target);
			let read = 0;
			while (read < target) {
				const { bytesRead } = await handle.read(buf, read, target - read, read);
				if (bytesRead === 0) break;
				read += bytesRead;
			}
			return read === target ? buf : buf.subarray(0, read);
		},
		createRangeStream(start: number, end: number): Readable {
			let pos = Math.max(0, start);
			const last = Math.min(end, opened.size - 1);
			let reading = false;
			return new Readable({
				read() {
					if (reading) return;
					if (pos > last || closed) {
						void close();
						this.push(null);
						return;
					}
					reading = true;
					const want = Math.min(STREAM_CHUNK_BYTES, last - pos + 1);
					const buf = Buffer.allocUnsafe(want);
					const at = pos;
					void handle
						.read(buf, 0, want, at)
						.then(({ bytesRead }) => {
							reading = false;
							if (this.destroyed || closed) {
								void close();
								return;
							}
							if (bytesRead === 0) {
								void close();
								this.destroy(new Error("file truncated while reading"));
								return;
							}
							pos += bytesRead;
							this.push(bytesRead === want ? buf : buf.subarray(0, bytesRead));
							if (pos > last) {
								void close();
								this.push(null);
							}
						})
						.catch((error: unknown) => {
							reading = false;
							void close();
							this.destroy(error instanceof Error ? error : new Error(String(error)));
						});
				},
				destroy(error, callback) {
					void close().then(
						() => callback(error),
						() => callback(error),
					);
				},
			});
		},
		close,
	};
}

/** Size and mtime of a library file after every containment check, before its bytes are read. */
export type LibraryStat = { size: number; mtimeMs: number; open: () => Promise<LibraryRead> };

/**
 * One file of the library, checked in four layers, each failing closed: (1) the path is relative with no `..`, NUL or
 * backslash (400) and resolves inside `root`; (2) the entry itself is a regular file by `lstat` (a symlink is not
 * followed: 404); (3) its realpath is inside the realpath of `root`, which also catches a parent directory that is a
 * symlink out (404); (4) `open()` opens `target` via `openVerifiedWorkspaceFd` with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`
 * and verifies the descriptor post-open before reading. Over `LIBRARY_MAX_FILE_BYTES` (20 MiB) — or
 * `LIBRARY_MEDIA_MAX_BYTES` (100 MiB) for sniffed playable video/audio — → `too-large`. `open()` reads the bytes, capped
 * at `LIBRARY_MAX_FILE_BYTES` (20 MiB) even for media, at most the size seen when it was opened (a file growing meanwhile
 * is cut at the cap). The path's first segment selects the workspace root or the run mount before those checks.
 */
export async function statLibraryFile(roots: LibraryRoots, relative: string): Promise<LibraryStat> {
	const segments = checkRelativePath(relative);
	const notFound = () => new LibraryError("not-found", "no such file in the library");
	const mounted = segments[0] === RUNS_MOUNT;
	if (mounted) segments.shift();
	if (segments.length === 0) throw notFound();
	const resolvedRoot = path.resolve(mounted ? roots.runs : roots.workspace);
	const lexical = path.resolve(resolvedRoot, ...segments);
	if (!lexical.startsWith(resolvedRoot + path.sep))
		throw new LibraryError("bad-path", "path leaves the workspace");
	let realRoot: string;
	let info: Awaited<ReturnType<typeof lstat>>;
	try {
		realRoot = await realpath(resolvedRoot);
		let cursor = realRoot;
		for (let i = 0; i < segments.length - 1; i++) {
			cursor = path.join(cursor, segments[i] as string);
			const dirInfo = await lstat(cursor);
			if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) throw notFound();
		}
		const target = path.join(realRoot, ...segments);
		info = await lstat(target);
		if (!info.isFile() || info.isSymbolicLink()) throw notFound();
		const realFile = await realpath(target);
		if (!realFile.startsWith(realRoot + path.sep)) throw notFound();
	} catch (error) {
		throw error instanceof LibraryError ? error : notFound();
	}
	if (info.size > LIBRARY_MEDIA_MAX_BYTES)
		throw new LibraryError("too-large", "that file is too big to open here (over 100 MiB)");
	let statSize = info.size;
	let statMtimeMs = Math.floor(info.mtimeMs);
	if (info.size > LIBRARY_MAX_FILE_BYTES) {
		const { handle, opened } = await openVerifiedWorkspaceFd(
			realRoot,
			segments,
			LIBRARY_MEDIA_MAX_BYTES,
			notFound,
			"that file is too big to open here (over 100 MiB)",
		);
		try {
			const want = Math.min(64 * 1024, opened.size);
			const buf = Buffer.allocUnsafe(want);
			let read = 0;
			while (read < want) {
				const { bytesRead } = await handle.read(buf, read, want - read, read);
				if (bytesRead === 0) break;
				read += bytesRead;
			}
			const prefix = read === want ? buf : buf.subarray(0, read);
			const sniffed = sniffFile(prefix, { prefix: read < opened.size });
			const leafName = segments[segments.length - 1] ?? "";
			const isPlayableMedia =
				!isForcedAttachmentName(leafName) && (sniffed.kind === "video" || sniffed.kind === "audio");
			const effectiveMax = isPlayableMedia ? LIBRARY_MEDIA_MAX_BYTES : LIBRARY_MAX_FILE_BYTES;
			if (opened.size > effectiveMax) {
				throw new LibraryError("too-large", "that file is too big to open here (over 20 MiB)");
			}
			statSize = opened.size;
			statMtimeMs = Math.floor(opened.mtimeMs);
		} finally {
			await handle.close().catch(() => {});
		}
	}
	return {
		size: statSize,
		mtimeMs: statMtimeMs,
		open: async () => {
			const { handle, opened } = await openVerifiedWorkspaceFd(
				realRoot,
				segments,
				LIBRARY_MAX_FILE_BYTES,
				notFound,
				"that file is too big to open here (over 20 MiB)",
			);
			try {
				const bytes = Buffer.alloc(opened.size);
				let read = 0;
				while (read < bytes.length) {
					const { bytesRead } = await handle.read(bytes, read, bytes.length - read, read);
					if (bytesRead === 0) break; // shrank meanwhile
					read += bytesRead;
				}
				return {
					bytes: read === bytes.length ? bytes : bytes.subarray(0, read),
					size: read,
					mtimeMs: Math.floor(opened.mtimeMs),
				};
			} finally {
				await handle.close();
			}
		},
	};
}

/**
 * Resolve a workspace-relative regular file strictly inside `workspaceDir` (no `..`, dot segments, symlinks, or
 * oversized files) and return its verified real path and size without reading its contents into memory.
 */
export async function resolveContainedWorkspaceFile(
	workspaceDir: string,
	relative: string,
): Promise<{ realPath: string; size: number }> {
	const segments = checkRelativePath(relative);
	const notFound = () => new LibraryError("not-found", "no such file in the workspace");
	const resolvedRoot = path.resolve(workspaceDir);
	const lexical = path.resolve(resolvedRoot, ...segments);
	if (!lexical.startsWith(resolvedRoot + path.sep)) {
		throw new LibraryError("bad-path", "path leaves the workspace");
	}
	let realRoot: string;
	let realFile: string;
	let info: Awaited<ReturnType<typeof lstat>>;
	try {
		realRoot = await realpath(resolvedRoot);
		let cursor = realRoot;
		for (let i = 0; i < segments.length - 1; i++) {
			cursor = path.join(cursor, segments[i] as string);
			const dirInfo = await lstat(cursor);
			if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) throw notFound();
		}
		const target = path.join(realRoot, ...segments);
		info = await lstat(target);
		if (!info.isFile() || info.isSymbolicLink()) throw notFound();
		realFile = await realpath(target);
	} catch (error) {
		throw error instanceof LibraryError ? error : notFound();
	}
	if (!realFile.startsWith(realRoot + path.sep)) throw notFound();
	if (info.size > LIBRARY_MAX_FILE_BYTES) {
		throw new LibraryError("too-large", "that file is too big to upload (over 20 MiB)");
	}
	return { realPath: realFile, size: info.size };
}

/**
 * Copy a workspace-relative regular file into a server-owned staging path (`destFilePath`) with full symlink-refusal
 * and post-open FD containment verification via `openVerifiedWorkspaceFd`, writing `destFilePath` with
 * `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` (mode `0600`).
 */
export async function stageContainedWorkspaceFile(
	workspaceDir: string,
	relative: string,
	destFilePath: string,
): Promise<{ size: number; basename: string }> {
	const segments = checkRelativePath(relative);
	const notFound = () => new LibraryError("not-found", "no such file in the workspace");
	const resolvedRoot = path.resolve(workspaceDir);
	let realRoot: string;
	try {
		const rootInfo = await lstat(resolvedRoot);
		if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw notFound();
		realRoot = await realpath(resolvedRoot);
	} catch (error) {
		throw error instanceof LibraryError ? error : notFound();
	}

	const lexical = path.resolve(resolvedRoot, ...segments);
	if (!lexical.startsWith(resolvedRoot + path.sep)) {
		throw new LibraryError("bad-path", "path leaves the workspace");
	}
	const { handle: srcHandle } = await openVerifiedWorkspaceFd(
		realRoot,
		segments,
		LIBRARY_MAX_FILE_BYTES,
		notFound,
		"that file is too big to upload (over 20 MiB)",
	);
	let dstHandle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		dstHandle = await open(
			destFilePath,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o600,
		);
		const buf = Buffer.allocUnsafe(64 * 1024);
		let total = 0;
		for (;;) {
			const { bytesRead } = await srcHandle.read(buf, 0, buf.length, null);
			if (bytesRead === 0) break;
			total += bytesRead;
			if (total > LIBRARY_MAX_FILE_BYTES) {
				throw new LibraryError("too-large", "that file is too big to upload (over 20 MiB)");
			}
			let written = 0;
			while (written < bytesRead) {
				const res = await dstHandle.write(buf, written, bytesRead - written);
				written += res.bytesWritten;
			}
		}
		return { size: total, basename: segments[segments.length - 1] as string };
	} catch (error) {
		if (dstHandle) {
			await dstHandle.close().catch(() => {});
			dstHandle = undefined;
			const { unlink } = await import("node:fs/promises");
			await unlink(destFilePath).catch(() => {});
		}
		throw error;
	} finally {
		await srcHandle.close().catch(() => {});
		if (dstHandle) await dstHandle.close().catch(() => {});
	}
}

/** Check whether an `If-Match` header strongly matches `etag` (comma list; weak `W/` and wildcard `*` rejected). */
function matchesIfMatch(header: string | undefined, etag: string): boolean {
	if (!header) return false;
	return header
		.split(",")
		.map((part) => part.trim())
		.some((part) => part !== "" && part !== "*" && part === etag);
}

/** Result of saving an edited workspace Markdown file over its verified descriptor. */
export type LibraryWriteResult = { path: string; size: number; mtime: number; etag: string };

/**
 * Overwrite an existing workspace Markdown file (`.md`/`.markdown`, never under `runs/` or dot segments) using a
 * single verified `O_WRONLY | O_NOFOLLOW | O_NONBLOCK` descriptor (no `O_CREAT`, no `O_TRUNC`, no temp+rename in a
 * VM-writable directory). Enforces `If-Match` against the open descriptor's ETag unless `force: true`.
 */
export async function writeLibraryMarkdownFile(
	roots: LibraryRoots,
	relative: string,
	content: string,
	options: { ifMatch?: string; force?: boolean },
): Promise<LibraryWriteResult> {
	const buf = Buffer.from(content, "utf8");
	if (buf.length > LIBRARY_DOC_MAX_BYTES) {
		throw new LibraryError("too-large", "Markdown file is too big to edit here (over 512 KiB)");
	}
	const segments = checkRelativePath(relative);
	if (segments.some((segment) => segment === "")) {
		throw new LibraryError("bad-path", "path contains an empty segment");
	}
	if (segments[0] === RUNS_MOUNT) {
		throw new LibraryError("bad-path", "run files cannot be edited");
	}
	if (!isEditableMarkdownPath(relative)) {
		throw new LibraryError("bad-path", "only Markdown files (.md, .markdown) can be edited");
	}
	const notFound = () => new LibraryError("not-found", "no such file in the library");
	const resolvedRoot = path.resolve(roots.workspace);
	const lexical = path.resolve(resolvedRoot, ...segments);
	if (!lexical.startsWith(resolvedRoot + path.sep)) {
		throw new LibraryError("bad-path", "path leaves the workspace");
	}
	let realRoot: string;
	try {
		realRoot = await realpath(resolvedRoot);
	} catch (error) {
		throw error instanceof LibraryError ? error : notFound();
	}
	const { handle, opened } = await openVerifiedWorkspaceFd(
		realRoot,
		segments,
		LIBRARY_DOC_MAX_BYTES,
		notFound,
		"Markdown file is too big to edit here (over 512 KiB)",
		constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const currentEtag = libraryEtag(opened.size, opened.mtimeMs);
		if (options.force !== true && !matchesIfMatch(options.ifMatch, currentEtag)) {
			throw new LibraryError("conflict", "file changed on disk since you opened it");
		}
		await handle.truncate(0);
		let written = 0;
		while (written < buf.length) {
			const { bytesWritten } = await handle.write(buf, written, buf.length - written, written);
			if (bytesWritten === 0) throw new Error("short write while saving Markdown file");
			written += bytesWritten;
		}
		const after = await handle.stat();
		const mtimeMs = Math.floor(after.mtimeMs);
		return {
			path: relative,
			size: after.size,
			mtime: mtimeMs,
			etag: libraryEtag(after.size, mtimeMs),
		};
	} finally {
		await handle.close();
	}
}
