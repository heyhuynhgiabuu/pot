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
	LIBRARY_MAX_FILE_BYTES,
	LIBRARY_MEDIA_MAX_BYTES,
	LibraryError,
	libraryEtag,
	listLibrary,
	openLibraryFile,
	readWidgetSidecarFile,
	WidgetDataConflictError,
	writeLibraryMarkdownFile,
	writeWidgetSidecarFile,
} from "../core/library.ts";
import { RUNS_MOUNT } from "../sandbox/run-folders.ts";
import {
	isForcedAttachmentName,
	isHtmlWidgetPath,
	LIBRARY_WIDGET_MAX_BYTES,
} from "../shared/media-limits.ts";
import type { ApiResult } from "./api.ts";
import { resolveBot } from "./api.ts";
import { HttpError, onlyFields, sendJson } from "./http.ts";

/** Largest file served `inline`; a bigger one is an attachment (5 MiB). */
export const LIBRARY_INLINE_MAX_BYTES = 5 * 1024 * 1024;
/** Maximum JSON body size for `PUT /api/bots/:slug/library/file` (room for JSON-escaped 512 KiB Markdown). */
export const LIBRARY_DOC_BODY_LIMIT = 3 * 1024 * 1024;
/** Maximum JSON body size for `PUT /api/bots/:slug/library/widget/data` (compact 1 MiB sidecar plus envelope). */
export const LIBRARY_WIDGET_DATA_BODY_LIMIT = Math.floor(1.25 * 1024 * 1024);
/** Strict offline sandbox CSP for HTML widget previews framed by authenticated `GET /`. */
export const WIDGET_CSP =
	"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts; frame-ancestors 'self'";
const WIDGET_PERMISSIONS_POLICY =
	"camera=(), microphone=(), geolocation=(), payment=(), usb=(), clipboard-read=(), clipboard-write=()";
// Self-contained window.pi bridge injected only when ?bridge=1 is requested.
const WIDGET_BRIDGE_SCRIPT = `<script>(function(){"use strict";var w=window,p=w.parent,sendRaw=p&&p!==w&&typeof p.postMessage==="function"?p.postMessage.bind(p):null,pending=new Map(),seq=0;function post(msg){if(sendRaw)try{sendRaw(msg,"*");}catch(_){}}function call(payload){if(!sendRaw)return Promise.reject(new Error("bridge unavailable"));var id="w-"+(++seq);return new Promise(function(resolve,reject){var timer=payload.type==="pot:send"?null:setTimeout(function(){pending.delete(id);reject(new Error("timeout"));},30000);pending.set(id,{resolve:resolve,reject:reject,timer:timer});try{var m={id:id};for(var k in payload)if(Object.prototype.hasOwnProperty.call(payload,k))m[k]=payload[k];sendRaw(m,"*");}catch(err){if(timer!==null)clearTimeout(timer);pending.delete(id);reject(err);}});}w.addEventListener("message",function(e){if(e.source!==p)return;var d=e.data;if(!d||typeof d!=="object"||d.type!=="pot:reply")return;var item=pending.get(d.id);if(!item)return;pending.delete(d.id);if(item.timer!==null)clearTimeout(item.timer);if(d.ok)item.resolve(d.value);else item.reject(new Error(typeof d.error==="string"?d.error:"request failed"));});w.addEventListener("error",function(e){if(e.target&&e.target!==w)return;var msg=e.message||(e.error&&e.error.message)||"Script error";post({type:"pot:error",message:String(msg),source:typeof e.filename==="string"?e.filename:undefined,line:Number.isInteger(e.lineno)?e.lineno:undefined,col:Number.isInteger(e.colno)?e.colno:undefined});},true);w.addEventListener("unhandledrejection",function(e){var r=e.reason,msg=r instanceof Error?r.message:String(r);post({type:"pot:error",message:msg||"Unhandled rejection"});},true);Object.defineProperty(w,"pi",{value:Object.freeze({version:1,load:function(){return call({type:"pot:load"});},save:function(data){if(data===undefined)return Promise.reject(new Error("invalid"));return call({type:"pot:save",data:data});},send:function(text){if(typeof text!=="string")return Promise.reject(new Error("invalid"));return call({type:"pot:send",text:text});}}),writable:false,configurable:false,enumerable:true});})();</script>`;

/**
 * Inject the self-contained `window.pi` bridge script immediately after optional UTF-8 BOM + leading whitespace/HTML
 * comments + optional `<!doctype ...>` (or immediately after BOM when no doctype is present).
 */
export function injectWidgetBridgeHtml(rawBytes: Buffer): Buffer {
	const html = rawBytes.toString("utf8");
	const bomLen = html.startsWith("\uFEFF") ? 1 : 0;
	let pos = bomLen;
	while (pos < html.length) {
		const ch = html.charCodeAt(pos);
		if (ch === 32 || ch === 9 || ch === 10 || ch === 12 || ch === 13) {
			pos++;
			continue;
		}
		if (html.startsWith("<!--", pos)) {
			const endComment = html.indexOf("-->", pos + 4);
			if (endComment < 0) break;
			pos = endComment + 3;
			continue;
		}
		break;
	}
	let insertAt = bomLen;
	if (html.slice(pos, pos + 9).toLowerCase() === "<!doctype") {
		let quote: string | undefined;
		for (let i = pos + 9; i < html.length; i++) {
			const ch = html[i] as string;
			if (quote) {
				if (ch === quote) quote = undefined;
			} else if (ch === '"' || ch === "'") {
				quote = ch;
			} else if (ch === ">") {
				insertAt = i + 1;
				break;
			}
		}
	}
	return Buffer.from(
		`${html.slice(0, insertAt)}${WIDGET_BRIDGE_SCRIPT}${html.slice(insertAt)}`,
		"utf8",
	);
}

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
 * over 20 MiB (or 100 MiB for sniffed playable video/audio; it cannot be pinned either: it cannot be opened). Unpinning checks nothing: the bot may have deleted the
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

/** Parsed outcome of a single HTTP `Range: bytes=...` request header. */
export type ByteRangeResult =
	{ kind: "none" } | { kind: "range"; start: number; end: number } | { kind: "unsatisfiable" };

/**
 * Parse a single HTTP byte-range header against `size`. Returns `none` for absent, multi-range, or malformed headers
 * (serve full `200`), `unsatisfiable` for `416`, or inclusive `{ start, end }` for `206`.
 */
export function parseByteRange(header: string | undefined, size: number): ByteRangeResult {
	if (header === undefined) return { kind: "none" };
	const trimmed = header.trim();
	if (trimmed === "" || trimmed.includes(",")) return { kind: "none" };
	const match = /^bytes=(\d*)-(\d*)$/.exec(trimmed);
	if (!match) return { kind: "none" };
	const [, rawStart, rawEnd] = match;
	if (rawStart === "" && rawEnd === "") return { kind: "none" };
	if (size <= 0) return { kind: "unsatisfiable" };
	if (rawStart === "") {
		const suffix = Number(rawEnd);
		if (!Number.isSafeInteger(suffix)) return { kind: "none" };
		if (suffix === 0) return { kind: "unsatisfiable" };
		const start = Math.max(0, size - suffix);
		return { kind: "range", start, end: size - 1 };
	}
	const start = Number(rawStart);
	if (!Number.isSafeInteger(start)) return { kind: "none" };
	if (start >= size) return { kind: "unsatisfiable" };
	if (rawEnd === "") {
		return { kind: "range", start, end: size - 1 };
	}
	const end = Number(rawEnd);
	if (!Number.isSafeInteger(end)) return { kind: "none" };
	if (end < start) return { kind: "unsatisfiable" };
	return { kind: "range", start, end: Math.min(end, size - 1) };
}

/**
 * `GET /api/bots/:slug/library/file?path=<relative path>` (HEAD: no body): streams one workspace file from a single
 * verified descriptor with HTTP `Range` (`206 Partial Content`) support. 400 for a missing, empty, absolute path, one
 * with `..`, NUL or a backslash; 404 for an unknown bot, a missing file, a symlink, or anything that resolves outside
 * the workspace; 413 over 20 MiB for non-media/forced-attachment files or 100 MiB for sniffed playable video/audio. Writes its own response.
 *
 * The type comes from the first 64 KiB of BYTES, never the name: PNG/JPEG/GIF/WebP/AVIF (<= 20 MiB), PDF (<= 5 MiB),
 * and safe video/audio (<= 100 MiB) are served `inline` with their real type, UTF-8 text without NUL in that 64 KiB
 * prefix (<= 5 MiB) as `text/plain; charset=utf-8` inline, everything else as `application/octet-stream` attachment. A
 * name ending `.html`/`.htm`/`.svg`/`.xhtml` is always an attachment (octet-stream). Every response carries the sandbox
 * CSP, `nosniff`, CORP same-origin, `Accept-Ranges: bytes`, `Cache-Control: no-store`, and an ETag from size + mtime
 * (`If-None-Match` → 304, `If-Range` gated).
 */
export async function libraryFileApi(
	bot: BotHarness,
	slug: string,
	req: IncomingMessage,
	res: ServerResponse,
	url: URL,
): Promise<undefined> {
	const { record } = await resolveBot(bot, slug); // 404 first
	let handle: Awaited<ReturnType<typeof openLibraryFile>>;
	try {
		handle = await openLibraryFile(
			bot.libraryRootsFor(record.slug),
			url.searchParams.get("path") ?? "",
		);
	} catch (error) {
		throw libraryHttpError(error);
	}
	let handedOff = false;
	try {
		if (res.destroyed || res.closed) return undefined;
		const name = url.searchParams.get("path")?.split("/").filter(Boolean).pop() || "file";
		const alwaysAttachment = isForcedAttachmentName(name);
		let prefix: Buffer | undefined;
		let sniffed: ReturnType<typeof sniffFile> | undefined;
		if (handle.size > LIBRARY_MAX_FILE_BYTES) {
			if (alwaysAttachment) {
				throw new HttpError(413, "that file is too big to open here (over 20 MiB)");
			}
			prefix = await handle.readPrefix(64 * 1024);
			if (res.destroyed || res.closed) return undefined;
			sniffed = sniffFile(prefix, { prefix: prefix.length < handle.size });
			const isPlayable = sniffed.kind === "video" || sniffed.kind === "audio";
			if (!isPlayable) {
				throw new HttpError(413, "that file is too big to open here (over 20 MiB)");
			}
		}
		const etag = libraryEtag(handle.size, handle.mtimeMs);
		const common = {
			"Content-Security-Policy": "default-src 'none'; sandbox",
			"Cross-Origin-Resource-Policy": "same-origin",
			"Cache-Control": "no-store",
			"Accept-Ranges": "bytes",
			ETag: etag,
		};
		if (matches(req.headers["if-none-match"], etag)) {
			res.writeHead(304, common);
			res.end();
			return undefined;
		}
		if (prefix === undefined || sniffed === undefined) {
			prefix = await handle.readPrefix(64 * 1024);
			if (res.destroyed || res.closed) return undefined;
			sniffed = sniffFile(prefix, { prefix: prefix.length < handle.size });
		}
		const isPlayableMedia = sniffed.kind === "video" || sniffed.kind === "audio";
		const inline =
			!alwaysAttachment &&
			(isPlayableMedia
				? handle.size <= LIBRARY_MEDIA_MAX_BYTES
				: sniffed.kind === "image"
					? handle.size <= LIBRARY_MAX_FILE_BYTES
					: sniffed.kind !== "binary" && handle.size <= LIBRARY_INLINE_MAX_BYTES);
		const type = alwaysAttachment ? "application/octet-stream" : sniffed.type;
		const ifRange = req.headers["if-range"];
		const rangeAllowed = typeof ifRange !== "string" || ifRange.trim() === etag;
		const parsedRange = rangeAllowed
			? parseByteRange(req.headers.range, handle.size)
			: ({ kind: "none" } as const);
		if (parsedRange.kind === "unsatisfiable") {
			res.writeHead(416, {
				...common,
				"Content-Range": `bytes */${handle.size}`,
				"Content-Length": 0,
			});
			res.end();
			return undefined;
		}
		const start = parsedRange.kind === "range" ? parsedRange.start : 0;
		const end = parsedRange.kind === "range" ? parsedRange.end : handle.size - 1;
		const contentLength = handle.size === 0 ? 0 : end - start + 1;
		const status = parsedRange.kind === "range" ? 206 : 200;
		res.writeHead(status, {
			...common,
			"Content-Type": type,
			"Content-Disposition": contentDisposition(inline ? "inline" : "attachment", name),
			"Content-Length": contentLength,
			...(parsedRange.kind === "range"
				? { "Content-Range": `bytes ${start}-${end}/${handle.size}` }
				: {}),
		});
		if (req.method === "HEAD" || contentLength === 0) {
			res.end();
			return undefined;
		}
		const stream = handle.createRangeStream(start, end);
		handedOff = true;
		const cleanup = (): void => {
			if (!stream.destroyed) stream.destroy();
			void handle.close();
		};
		res.once("close", cleanup);
		stream.once("error", () => {
			cleanup();
			if (!res.destroyed) res.destroy();
		});
		stream.pipe(res);
		return undefined;
	} finally {
		if (!handedOff) await handle.close();
	}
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

/**
 * `GET /api/bots/:slug/library/widget?path=<relative path>` (HEAD: no body): serve an `.html`/`.htm` workspace file
 * inline inside an isolated sandbox (`sandbox allow-scripts`, opaque origin, no network/cookies/app access, capped at
 * `LIBRARY_WIDGET_MAX_BYTES`). Leaves `GET /library/file` untouched as an `application/octet-stream` attachment.
 */
export async function libraryWidgetApi(
	bot: BotHarness,
	slug: string,
	req: IncomingMessage,
	res: ServerResponse,
	url: URL,
): Promise<undefined> {
	const { record } = await resolveBot(bot, slug); // 404 first
	if (req.headers["sec-fetch-site"] === "cross-site") {
		throw new HttpError(403, "cross-site widget requests are not allowed");
	}
	const rawPath = url.searchParams.get("path") ?? "";
	try {
		checkRelativeBaggage(rawPath);
	} catch (error) {
		throw libraryHttpError(error);
	}
	if (!isHtmlWidgetPath(rawPath)) {
		throw new HttpError(400, "only .html and .htm files can be previewed as widgets");
	}
	let handle: Awaited<ReturnType<typeof openLibraryFile>>;
	try {
		handle = await openLibraryFile(bot.libraryRootsFor(record.slug), rawPath);
	} catch (error) {
		throw libraryHttpError(error);
	}
	let handedOff = false;
	try {
		if (res.destroyed || res.closed) return undefined;
		if (handle.size > LIBRARY_WIDGET_MAX_BYTES) {
			throw new HttpError(413, "that HTML file is too big to preview here (over 1 MiB)");
		}
		const prefix = await handle.readPrefix(64 * 1024);
		if (res.destroyed || res.closed) return undefined;
		const sniffed = sniffFile(prefix, { prefix: prefix.length < handle.size });
		if (sniffed.kind !== "text") {
			throw new HttpError(400, "only UTF-8 text HTML files can be previewed as widgets");
		}
		const withBridge = url.searchParams.get("bridge") === "1";
		const baseEtag = libraryEtag(handle.size, handle.mtimeMs);
		const etag = withBridge ? `${baseEtag.slice(0, -1)}-b1"` : baseEtag;
		const common = {
			"Content-Security-Policy": WIDGET_CSP,
			"X-Frame-Options": "SAMEORIGIN",
			"X-Content-Type-Options": "nosniff",
			"Cross-Origin-Resource-Policy": "same-origin",
			"Referrer-Policy": "no-referrer",
			"Cache-Control": "no-store",
			"Permissions-Policy": WIDGET_PERMISSIONS_POLICY,
			ETag: etag,
		};
		if (matches(req.headers["if-none-match"], etag)) {
			res.writeHead(304, common);
			res.end();
			return undefined;
		}
		if (withBridge) {
			const raw = await handle.readPrefix(handle.size);
			if (res.destroyed || res.closed) return undefined;
			const injected = injectWidgetBridgeHtml(raw);
			res.writeHead(200, {
				...common,
				"Content-Type": "text/html; charset=utf-8",
				"Content-Disposition": "inline",
				"Content-Length": injected.length,
			});
			res.end(req.method === "HEAD" ? undefined : injected);
			return undefined;
		}
		res.writeHead(200, {
			...common,
			"Content-Type": "text/html; charset=utf-8",
			"Content-Disposition": "inline",
			"Content-Length": handle.size,
		});
		if (req.method === "HEAD" || handle.size === 0) {
			res.end();
			return undefined;
		}
		const stream = handle.createRangeStream(0, handle.size - 1);
		handedOff = true;
		const cleanup = (): void => {
			if (!stream.destroyed) stream.destroy();
			void handle.close();
		};
		res.once("close", cleanup);
		stream.once("error", () => {
			cleanup();
			if (!res.destroyed) res.destroy();
		});
		stream.pipe(res);
		return undefined;
	} finally {
		if (!handedOff) await handle.close();
	}
}

/**
 * `PUT /api/bots/:slug/library/file?path=<relative path>` `{ content: string, force?: boolean }` → 200
 * `{ ok: true, path, size, mtime, etag }`. Overwrites an existing workspace Markdown file (`.md`/`.markdown`, never
 * `runs/` or dot segments) over a verified FD with `If-Match` concurrency protection (409 on mismatch unless `force: true`).
 */
export async function putLibraryFileApi(
	bot: BotHarness,
	slug: string,
	req: IncomingMessage,
	url: URL,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const { record } = await resolveBot(bot, slug); // 404 first
	if (typeof body.content !== "string") {
		throw new HttpError(400, '"content" must be a string');
	}
	if (body.content.includes("\0")) {
		throw new HttpError(400, '"content" must not contain NUL bytes');
	}
	if (body.force !== undefined && typeof body.force !== "boolean") {
		throw new HttpError(400, '"force" must be true or false');
	}
	const force = body.force === true;
	const rawIfMatch = req.headers["if-match"];
	const ifMatch = typeof rawIfMatch === "string" ? rawIfMatch.trim() : "";
	if (!force && ifMatch === "") {
		throw new HttpError(400, '"If-Match" header is required unless force is true');
	}
	try {
		const saved = await writeLibraryMarkdownFile(
			bot.libraryRootsFor(record.slug),
			url.searchParams.get("path") ?? "",
			body.content,
			{ ifMatch: ifMatch || undefined, force },
		);
		return { status: 200, json: { ok: true, ...saved } };
	} catch (error) {
		throw libraryHttpError(error);
	}
}

/**
 * `GET /api/bots/:slug/library/widget/data?path=<html relative path>` → 200 `{ exists, data, etag }` with a strong
 * SHA-256 `ETag` when the `<dir>/<stem>.json` sidecar exists (`304` on matching `If-None-Match`).
 */
export async function getLibraryWidgetDataApi(
	bot: BotHarness,
	slug: string,
	req: IncomingMessage,
	res: ServerResponse,
	url: URL,
): Promise<undefined> {
	const { record } = await resolveBot(bot, slug); // 404 first
	if (req.headers["sec-fetch-site"] === "cross-site") {
		throw new HttpError(403, "cross-site widget requests are not allowed");
	}
	try {
		const result = await readWidgetSidecarFile(
			bot.libraryRootsFor(record.slug),
			url.searchParams.get("path") ?? "",
		);
		if (result.exists) {
			if (matches(req.headers["if-none-match"], result.etag)) {
				res.writeHead(304, { ETag: result.etag, "Cache-Control": "no-store" });
				res.end();
				return undefined;
			}
			sendJson(res, 200, result, { ETag: result.etag });
			return undefined;
		}
		sendJson(res, 200, result);
		return undefined;
	} catch (error) {
		throw libraryHttpError(error);
	}
}

/**
 * `PUT /api/bots/:slug/library/widget/data?path=<html relative path>` `{ data: <json> }` → 201 (create with
 * `If-None-Match: *`) or 200 (update with strong `If-Match`). Returns structured 409 on conflict.
 */
export async function putLibraryWidgetDataApi(
	bot: BotHarness,
	slug: string,
	req: IncomingMessage,
	res: ServerResponse,
	url: URL,
	body: Record<string, unknown>,
): Promise<undefined> {
	const { record } = await resolveBot(bot, slug); // 404 first
	if (req.headers["sec-fetch-site"] === "cross-site") {
		throw new HttpError(403, "cross-site widget requests are not allowed");
	}
	onlyFields(body, ["data"]);
	if (!Object.hasOwn(body, "data") || body.data === undefined) {
		throw new HttpError(400, '"data" is required');
	}
	const rawIfMatch =
		typeof req.headers["if-match"] === "string" ? req.headers["if-match"].trim() : "";
	const rawIfNoneMatch =
		typeof req.headers["if-none-match"] === "string" ? req.headers["if-none-match"].trim() : "";
	if (rawIfMatch !== "" && rawIfNoneMatch !== "") {
		throw new HttpError(400, "send either If-Match or If-None-Match, not both");
	}
	if (rawIfMatch === "" && rawIfNoneMatch === "") {
		throw new HttpError(400, 'If-Match or If-None-Match: "*" header is required');
	}
	if (rawIfNoneMatch !== "" && rawIfNoneMatch !== "*") {
		throw new HttpError(400, 'If-None-Match must be "*"');
	}
	if (rawIfMatch !== "") {
		const parts = rawIfMatch.split(",").map((part) => part.trim());
		if (parts.some((part) => part === "" || part === "*" || part.startsWith("W/"))) {
			throw new HttpError(400, "If-Match must be a strong ETag");
		}
	}
	try {
		const saved = await writeWidgetSidecarFile(
			bot.libraryRootsFor(record.slug),
			url.searchParams.get("path") ?? "",
			body.data,
			{
				...(rawIfMatch !== "" ? { ifMatch: rawIfMatch } : {}),
				...(rawIfNoneMatch === "*" ? { ifNoneMatch: "*" } : {}),
			},
		);
		sendJson(
			res,
			saved.created ? 201 : 200,
			{ path: saved.path, data: saved.data, etag: saved.etag },
			{ ETag: saved.etag },
		);
		return undefined;
	} catch (error) {
		if (error instanceof WidgetDataConflictError) {
			sendJson(res, 409, { error: error.message, ...(error.current ?? {}) });
			return undefined;
		}
		throw libraryHttpError(error);
	}
}

function libraryHttpError(error: unknown): unknown {
	if (!(error instanceof LibraryError)) return error;
	const status =
		error.problem === "bad-path"
			? 400
			: error.problem === "conflict"
				? 409
				: error.problem === "too-large"
					? 413
					: error.problem === "invalid-json"
						? 422
						: 404;
	return new HttpError(status, error.message);
}
