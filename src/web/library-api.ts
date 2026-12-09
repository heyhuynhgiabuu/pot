// HTTP handlers of the bot's Library (info pane slice 6a, docs/info-pane-plan.md): the list of the files in its
// workspace and the strict serving of one. The files are written by the bot: UNTRUSTED. The listing and the path /
// containment rules are in core/library.ts, the byte sniffing in core/file-sniff.ts; this file is the HTTP shape.
import { lstatSync, realpathSync, type Stats, unlinkSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { BotPinsError, setBotPin } from "../core/bots.ts";
import { sniffFile } from "../core/file-sniff.ts";
import type { BotHarness } from "../core/harness.ts";
import {
	checkRelativeBaggage,
	LibraryError,
	listLibrary,
	statLibraryFile,
} from "../core/library.ts";
import { RUNS_MOUNT } from "../sandbox/run-folders.ts";
import type { ApiResult } from "./api.ts";
import { resolveBot } from "./api.ts";
import { HttpError } from "./http.ts";

/** Largest file served `inline`; a bigger one is an attachment (5 MiB). */
export const LIBRARY_INLINE_MAX_BYTES = 5 * 1024 * 1024;

/** A name the browser would run as a page or a script if it were served inline, whatever its bytes are. */
const ALWAYS_ATTACHMENT = /\.(?:html?|svg|xhtml)$/i;

/**
 * `GET /api/bots/:slug/library` → `{ files: [{ path, size, mtime, pinned? }], truncated }`: the regular files of the
 * bot's workspace, newest first, at most 500 (`truncated`), see `listLibrary`. A missing workspace is an empty library.
 * Each file the user pinned carries `pinned: true` (absent otherwise, so the shape is unchanged for a bot with no pins);
 * a pin whose file is gone shows nowhere — the walk only lists what exists. 404 for an unknown bot.
 */
export async function libraryApi(bot: BotHarness, slug: string): Promise<ApiResult> {
	const { record } = await resolveBot(bot, slug);
	const listing = await listLibrary(bot.libraryRootsFor(record.slug));
	const pins = record.pins ?? [];
	if (pins.length === 0) return { status: 200, json: listing };
	const pinned = new Set(pins);
	return {
		status: 200,
		json: {
			...listing,
			files: listing.files.map((file) =>
				pinned.has(file.path) ? { ...file, pinned: true as const } : file,
			),
		},
	};
}

/**
 * `PUT /api/bots/:slug/pins { path: string, pinned: boolean }` → 200 `{ pins }` (info pane slice 7a): pin or unpin one
 * library file of the bot. 404 for an unknown bot; 400 when `path` is not a string or `pinned` is not a boolean, when the
 * path is not a plain relative one (empty, absolute, `..`, NUL, backslash — the serving rules), or for a 51st pin; 404
 * when pinning a file that is not in the library (missing, a symlink, a directory, outside the workspace); 413 for a file
 * over 20 MiB (it cannot be pinned either: it cannot be opened). Unpinning checks nothing: the bot may have deleted the
 * file, and an unknown path is a no-op success. The whole operation is one commit under the bot's slug lock, like an
 * avatar change.
 */
export async function putPinsApi(
	bot: BotHarness,
	slug: string,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	await resolveBot(bot, slug); // 404 first
	const { path: relative, pinned } = body;
	if (typeof relative !== "string") throw new HttpError(400, '"path" must be a string');
	if (typeof pinned !== "boolean") throw new HttpError(400, '"pinned" must be true or false');
	// The path rules hold in both directions (a stored pin is always such a path); only the file's existence is
	// pinning's business.
	try {
		checkRelativeBaggage(relative);
	} catch (error) {
		throw libraryHttpError(error);
	}
	let record: Awaited<ReturnType<typeof setBotPin>>;
	try {
		record = await setBotPin(bot, slug, relative, pinned);
	} catch (error) {
		if (error instanceof LibraryError) throw libraryHttpError(error);
		if (error instanceof BotPinsError) throw new HttpError(400, error.message);
		if (error instanceof Error && /^unknown bot /.test(error.message))
			throw new HttpError(404, error.message); // deleted while this request waited for the slug lock
		throw error;
	}
	return { status: 200, json: { pins: record.pins ?? [] } };
}

/** `a b.txt` → `filename="a b.txt"`; a name with non-ASCII also gets the RFC 5987 `filename*=UTF-8''…` form. */
function contentDisposition(disposition: "inline" | "attachment", name: string): string {
	const fallback = name.replace(/[^\x20-\x7e]|["\\%;]/g, "_");
	let value = `${disposition}; filename="${fallback}"`;
	if (fallback !== name) {
		const encoded = Array.from(Buffer.from(name, "utf8"), (byte) =>
			/[A-Za-z0-9!#$&+.^_`|~-]/.test(String.fromCharCode(byte))
				? String.fromCharCode(byte)
				: `%${byte.toString(16).toUpperCase().padStart(2, "0")}`,
		).join("");
		value += `; filename*=UTF-8''${encoded}`;
	}
	return value;
}

/** Does `If-None-Match` name `etag` (a list, `*`, or weak `W/` forms)? */
function matches(header: string | undefined, etag: string): boolean {
	if (!header) return false;
	return header
		.split(",")
		.map((part) => part.trim().replace(/^W\//, ""))
		.some((part) => part === "*" || part === etag);
}

/**
 * `GET /api/bots/:slug/library/file?path=<relative path>` (HEAD: no body): the raw bytes of one workspace file. 400 for
 * a missing, empty, absolute path, one with `..`, NUL or a backslash; 404 for an unknown bot, a missing file, a symlink,
 * or anything that resolves outside the workspace; 413 over 20 MiB. Writes its own response.
 *
 * The type comes from the BYTES, never the name: PNG/JPEG/GIF/WebP/PDF are served `inline` with their real type, UTF-8
 * text without NUL as `text/plain; charset=utf-8` inline, everything else as `application/octet-stream` attachment.
 * A name ending `.html`/`.htm`/`.svg`/`.xhtml` is always an attachment (octet-stream), and nothing over 5 MiB is
 * inline. Every response carries the sandbox CSP, `nosniff` and CORP same-origin (the latter two from
 * `setSecurityHeaders`), `Cache-Control: no-store`, and an ETag from size + mtime (`If-None-Match` → 304).
 */
export async function libraryFileApi(
	bot: BotHarness,
	slug: string,
	req: IncomingMessage,
	res: ServerResponse,
	url: URL,
): Promise<undefined> {
	const { record } = await resolveBot(bot, slug); // 404 first
	let stat: Awaited<ReturnType<typeof statLibraryFile>>;
	try {
		stat = await statLibraryFile(
			bot.libraryRootsFor(record.slug),
			url.searchParams.get("path") ?? "",
		);
	} catch (error) {
		throw libraryHttpError(error);
	}
	const etag = `"${stat.size.toString(16)}-${stat.mtimeMs.toString(16)}"`;
	const common = {
		"Content-Security-Policy": "default-src 'none'; sandbox",
		"Cross-Origin-Resource-Policy": "same-origin",
		"Cache-Control": "no-store",
		ETag: etag,
	};
	if (matches(req.headers["if-none-match"], etag)) {
		res.writeHead(304, common);
		res.end();
		return undefined;
	}
	let read: Awaited<ReturnType<typeof stat.open>>;
	try {
		read = await stat.open();
	} catch (error) {
		throw libraryHttpError(error);
	}
	const name = url.searchParams.get("path")?.split("/").filter(Boolean).pop() || "file";
	const sniffed = sniffFile(read.bytes);
	const inline =
		sniffed.kind !== "binary" &&
		!ALWAYS_ATTACHMENT.test(name) &&
		read.size <= LIBRARY_INLINE_MAX_BYTES;
	const type = ALWAYS_ATTACHMENT.test(name) ? "application/octet-stream" : sniffed.type;
	res.writeHead(200, {
		...common,
		"Content-Type": type,
		"Content-Disposition": contentDisposition(inline ? "inline" : "attachment", name),
		"Content-Length": read.bytes.length,
	});
	res.end(req.method === "HEAD" ? undefined : read.bytes);
	return undefined;
}

function isMissingFsError(error: unknown): boolean {
	const code =
		error && typeof error === "object" && "code" in error
			? (error as { code?: unknown }).code
			: undefined;
	return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * `DELETE /api/bots/:slug/library/file?path=<relative path>` → 200 `{ ok: true, path }`: delete one regular file
 * strictly inside `/workspace/<slug>` and remove any matching pin on `BotDoc`. Refuses traversal/invalid paths,
 * symlinks anywhere along the path, non-regular files (directories/FIFOs/sockets) with 400, and missing files or
 * unknown bots with 404.
 */
export async function deleteLibraryFileApi(
	bot: BotHarness,
	slug: string,
	url: URL,
): Promise<ApiResult> {
	const { record } = await resolveBot(bot, slug); // 404 first
	const relative = url.searchParams.get("path") ?? "";
	try {
		checkRelativeBaggage(relative);
	} catch (error) {
		throw libraryHttpError(error);
	}
	const segments = relative.split("/");
	if (segments.some((segment) => segment === "")) {
		throw new HttpError(400, "path contains an empty segment");
	}
	if (segments.some((segment) => segment.startsWith("."))) {
		throw new HttpError(404, "no such file in the library");
	}
	if (segments[0] === RUNS_MOUNT) {
		throw new HttpError(400, "run files cannot be deleted");
	}

	const workspaceRoot = path.resolve(bot.workspaceFor(record.slug));
	let realRoot: string;
	try {
		realRoot = realpathSync(workspaceRoot);
	} catch (error) {
		if (isMissingFsError(error)) throw new HttpError(404, "no such file in the library");
		throw error;
	}

	const lexicalTarget = path.resolve(workspaceRoot, ...segments);
	if (!lexicalTarget.startsWith(workspaceRoot + path.sep)) {
		throw new HttpError(400, "path leaves the workspace");
	}

	let cursor = workspaceRoot;
	for (let i = 0; i < segments.length; i++) {
		cursor = path.join(cursor, segments[i] as string);
		let stat: Stats;
		try {
			stat = lstatSync(cursor);
		} catch (error) {
			if (isMissingFsError(error)) throw new HttpError(404, "no such file in the library");
			throw error;
		}
		if (stat.isSymbolicLink()) {
			throw new HttpError(400, "symlinks cannot be deleted");
		}
		if (i < segments.length - 1) {
			if (!stat.isDirectory()) throw new HttpError(404, "no such file in the library");
		} else if (!stat.isFile()) {
			throw new HttpError(400, "only regular files can be deleted");
		}
	}

	let realParent: string;
	try {
		realParent = realpathSync(path.dirname(lexicalTarget));
	} catch (error) {
		if (isMissingFsError(error)) throw new HttpError(404, "no such file in the library");
		throw error;
	}
	if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) {
		throw new HttpError(400, "path leaves the workspace");
	}

	const safeTarget = path.join(realParent, segments[segments.length - 1] as string);
	try {
		const finalStat = lstatSync(safeTarget);
		if (finalStat.isSymbolicLink()) throw new HttpError(400, "symlinks cannot be deleted");
		if (!finalStat.isFile()) throw new HttpError(400, "only regular files can be deleted");
		unlinkSync(safeTarget);
	} catch (error) {
		if (error instanceof HttpError) throw error;
		if (isMissingFsError(error)) throw new HttpError(404, "no such file in the library");
		throw error;
	}

	try {
		await setBotPin(bot, record.slug, relative, false);
	} catch (error) {
		if (!(error instanceof Error && /^unknown bot /.test(error.message))) throw error;
	}
	return { status: 200, json: { ok: true, path: relative } };
}

function libraryHttpError(error: unknown): unknown {
	if (!(error instanceof LibraryError)) return error;
	return new HttpError(
		error.problem === "bad-path" ? 400 : error.problem === "too-large" ? 413 : 404,
		error.message,
	);
}
