// The Library of a bot (info pane slice 6a, docs/info-pane-plan.md): the files in its workspace
// `<dataDir>/workspace/<slug>`, listed and read for the owner's browser. The bot writes there, so everything in it is
// UNTRUSTED: names, symlinks, sizes and bytes. Nothing here follows a symlink out of the workspace or throws on an
// entry it cannot read.
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { RUNS_MOUNT } from "../sandbox/run-folders.ts";

/** Entries returned by `listLibrary`. */
export const LIBRARY_MAX_ENTRIES = 500;
/** Regular files looked at before the walk stops (a bot with a huge tree must not stall the server); beyond it `truncated`. */
export const LIBRARY_MAX_SCANNED = 20_000;
/** Directory levels walked. */
export const LIBRARY_MAX_DEPTH = 24;
/** Largest file the library serves (20 MiB). */
export const LIBRARY_MAX_FILE_BYTES = 20 * 1024 * 1024;
/** Longest `path` accepted. */
const MAX_PATH_CHARS = 4096;

export type LibraryFile = { path: string; size: number; mtime: number };
export type LibraryListing = { files: LibraryFile[]; truncated: boolean };
/** Physical roots that compose one bot's workspace view. */
export type LibraryRoots = { workspace: string; runs: string };

/** `bad-path` (HTTP 400), `not-found` (404: missing, a symlink, not a regular file, or outside the workspace), `too-large` (413). */
export type LibraryProblem = "bad-path" | "not-found" | "too-large";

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

/** Size and mtime of a library file after every containment check, before its bytes are read. */
export type LibraryStat = { size: number; mtimeMs: number; open: () => Promise<LibraryRead> };

/**
 * One file of the library, checked in four layers, each failing closed: (1) the path is relative with no `..`, NUL or
 * backslash (400) and resolves inside `root`; (2) the entry itself is a regular file by `lstat` (a symlink is not
 * followed: 404); (3) its realpath is inside the realpath of `root`, which also catches a parent directory that is a
 * symlink out (404); (4) it is opened by that real path with `O_NOFOLLOW` and the opened handle must be a regular file
 * (a swap after the checks is a 404 too). Over `LIBRARY_MAX_FILE_BYTES` → `too-large`. `open()` reads the bytes, at most
 * the size seen when it was opened (a file growing meanwhile is cut at the cap). The path's first segment selects the
 * workspace root or the run mount before those checks.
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
	let realFile: string;
	let info: Awaited<ReturnType<typeof lstat>>;
	try {
		info = await lstat(lexical);
		if (!info.isFile()) throw notFound();
		realRoot = await realpath(resolvedRoot);
		realFile = await realpath(lexical);
	} catch (error) {
		throw error instanceof LibraryError ? error : notFound();
	}
	if (!realFile.startsWith(realRoot + path.sep)) throw notFound();
	if (info.size > LIBRARY_MAX_FILE_BYTES)
		throw new LibraryError("too-large", "that file is too big to open here (over 20 MiB)");
	return {
		size: info.size,
		mtimeMs: Math.floor(info.mtimeMs),
		open: async () => {
			let handle: Awaited<ReturnType<typeof open>>;
			try {
				handle = await open(realFile, constants.O_RDONLY | constants.O_NOFOLLOW);
			} catch {
				throw notFound();
			}
			try {
				const opened = await handle.stat();
				if (!opened.isFile()) throw notFound();
				// The entry was swapped (a parent turned symlink) after the checks above: the opened file is not the one
				// that was vetted.
				if (opened.dev !== info.dev || opened.ino !== info.ino) throw notFound();
				if (opened.size > LIBRARY_MAX_FILE_BYTES)
					throw new LibraryError("too-large", "that file is too big to open here (over 20 MiB)");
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
		info = await lstat(lexical);
		if (!info.isFile()) throw notFound();
		realRoot = await realpath(resolvedRoot);
		realFile = await realpath(lexical);
	} catch (error) {
		throw error instanceof LibraryError ? error : notFound();
	}
	if (!realFile.startsWith(realRoot + path.sep)) throw notFound();
	if (info.size > LIBRARY_MAX_FILE_BYTES) {
		throw new LibraryError("too-large", "that file is too big to upload (over 20 MiB)");
	}
	return { realPath: realFile, size: info.size };
}
