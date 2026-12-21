// Static files of the browser UI (M2b), built by `npm run build:ui` into `dist/ui/`. Only a fixed allowlist is ever
// served: the request path is looked up as a whole in a Map, it is never joined onto a directory, so `..`, encoded
// separators, backslashes or odd names cannot reach any other file (they are simply not in the list: 404).
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { CONNECTOR_PRESETS } from "../shared/connector-presets.ts";
import { HttpError } from "./http.ts";
import { APP_CSP, HTML_CSP } from "./page.ts";

/** Where `npm run build:ui` writes (repo root `dist/ui`). */
export const DEFAULT_UI_DIR = path.resolve(import.meta.dirname, "..", "..", "dist", "ui");

/** Build-generated manifest inside `uiDir` listing valid chunk files and first-load JS paths. Never served over HTTP. */
export const UI_MANIFEST_FILE = "ui-manifest.json";

export type UiManifest = {
	chunks: string[];
	firstLoad: string[];
};

const CHUNK_FILE = /^chunks\/[A-Za-z0-9._-]+\.(?:js|js\.map)$/;
const FIRST_LOAD_FILE = /^(?:app\.js|chunks\/[A-Za-z0-9._-]+\.js)$/;

export type StaticFile = {
	file: string;
	type: string;
	html: boolean;
	/** Override `HTML_CSP` for this specific HTML response (used only by authenticated `GET /`). */
	csp?: string;
	/** Extra response headers (the service worker's scope). */
	headers?: Record<string, string>;
	/** Text placed inside `<div id="root">` until the app's script replaces it (the import shell only). */
	rootFallback?: string;
};

/** The icon files `scripts/pwa-icons.ts` writes; the manifest, the favicon and the apple-touch-icon point at them. */
export const PWA_ICONS = [
	"icon-192.png",
	"icon-512.png",
	"icon-maskable-512.png",
	"apple-touch-icon.png",
] as const;

/** URL path → file name inside the UI directory (and its content type). The complete list of public paths. */
export const UI_FILES: ReadonlyMap<string, StaticFile> = new Map([
	["/", { file: "index.html", type: "text/html; charset=utf-8", html: true, csp: APP_CSP }],
	["/app.js", { file: "app.js", type: "text/javascript; charset=utf-8", html: false }],
	["/app.js.map", { file: "app.js.map", type: "application/json; charset=utf-8", html: false }],
	["/app.css", { file: "app.css", type: "text/css; charset=utf-8", html: false }],
	[
		"/appearance.js",
		{ file: "appearance.js", type: "text/javascript; charset=utf-8", html: false },
	],
	[
		"/voice-worklet.js",
		{ file: "voice-worklet.js", type: "text/javascript; charset=utf-8", html: false },
	],
]);

/**
 * The installable-app files (M7a, docs/m7-design.md D1), answered WITHOUT the session cookie: the browser fetches the
 * manifest (unless `crossorigin="use-credentials"`), the icons and, on iOS, the touch icon without one. Fixed bytes, no
 * user data, nothing that the page's own tags do not already say. A second whole-path allowlist, like `IMPORT_FILES`.
 */
export const PWA_FILES: ReadonlyMap<string, StaticFile> = new Map([
	[
		"/manifest.webmanifest",
		{ file: "manifest.webmanifest", type: "application/manifest+json", html: false },
	],
	[
		"/sw.js",
		{
			file: "sw.js",
			type: "text/javascript; charset=utf-8",
			html: false,
			headers: { "Service-Worker-Allowed": "/" },
		},
	],
	["/offline.html", { file: "offline.html", type: "text/html; charset=utf-8", html: true }],
	...PWA_ICONS.map((icon) => [`/${icon}`, { file: icon, type: "image/png", html: false }] as const),
]);

/**
 * The recipient's way in (docs/share-plan.md D5, slice S5): `/import` is the app's own shell (the very bytes `/` serves)
 * but answered WITHOUT the session cookie, because a cross-site top-level navigation drops the SameSite=Strict cookie. It
 * carries no data of any kind: the payload rides in the URL fragment, which no server ever sees. The shell's script reads
 * it, strips it from the address bar, keeps it in `sessionStorage` and hops same-site to `/`, where the cookie is sent
 * again and the ordinary import dialog opens (`web/src/import-link.ts`).
 */
export const IMPORT_PATH = "/import";

/**
 * What a recipient who is NOT signed in sees: the script that does the hand-off is itself behind the session cookie, so
 * without it the page would stay blank. Neutral wording, because for a signed-in recipient it shows for a blink before
 * the script hops away.
 */
const IMPORT_FALLBACK_TEXT =
	"Opening your Pi Bot… If nothing happens you are not signed in: open the one-time sign-in link printed when the server started, then open this link again.";

/** The allowlisted paths of the import page: one, and it is the app's index. A whole-path lookup, never joined onto a dir. */
export const IMPORT_FILES: ReadonlyMap<string, StaticFile> = new Map([
	[
		IMPORT_PATH,
		{
			file: "index.html",
			type: "text/html; charset=utf-8",
			html: true,
			rootFallback: IMPORT_FALLBACK_TEXT,
		},
	],
]);

/** The path a provider redirects back to after an app sign-in (docs/app-catalog-design.md §5): one per app. */
export const OAUTH_CALLBACK_PREFIX = "/api/connectors/oauth/callback/";

const OAUTH_CALLBACK_FALLBACK_TEXT =
	"Finishing sign-in… If nothing happens you are not signed in: open the one-time sign-in link printed when the server started, then connect the app again.";

/**
 * The app sign-in's return page (§5): the app's own shell, served WITHOUT the session cookie, exactly like `/import` and
 * for the same reason (the provider's redirect is a cross-site navigation, so a SameSite=Strict cookie is not sent). The
 * server never reads the query; the shell's script (`web/src/oauth-callback.ts`) takes it out of the address bar and
 * POSTs it to `finish`, which has the cookie. A whole-path allowlist (one entry per app), never joined onto a directory.
 */
export const OAUTH_CALLBACK_FILES: ReadonlyMap<string, StaticFile> = new Map(
	CONNECTOR_PRESETS.map((preset) => [
		`${OAUTH_CALLBACK_PREFIX}${preset.id}`,
		{
			file: "index.html",
			type: "text/html; charset=utf-8",
			html: true,
			rootFallback: OAUTH_CALLBACK_FALLBACK_TEXT,
			// The query (a code, a state) was in the request: nothing of this page may be kept.
			headers: { "Cache-Control": "no-store" },
		},
	]),
);

/** Standalone script and stylesheet served WITHOUT the session cookie on the 401 sign-in pages (never in `UI_FILES`). */
export const SIGNIN_FILES: ReadonlyMap<string, StaticFile> = new Map([
	["/signin.js", { file: "signin.js", type: "text/javascript; charset=utf-8", html: false }],
	["/signin.css", { file: "signin.css", type: "text/css; charset=utf-8", html: false }],
]);

export function isOAuthCallbackPath(pathname: string): boolean {
	return OAUTH_CALLBACK_FILES.has(pathname);
}

export function isPwaPath(pathname: string): boolean {
	return PWA_FILES.has(pathname);
}

export function isSigninStaticPath(pathname: string): boolean {
	return SIGNIN_FILES.has(pathname);
}

export function isStaticPath(pathname: string): boolean {
	return UI_FILES.has(pathname);
}

/** Read and validate `ui-manifest.json` from `uiDir`. Returns empty lists if the manifest does not exist yet. */
export async function readUiManifest(uiDir: string): Promise<UiManifest> {
	let raw: string;
	try {
		raw = await readFile(path.join(uiDir, UI_MANIFEST_FILE), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { chunks: [], firstLoad: [] };
		}
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { chunks: [], firstLoad: [] };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { chunks: [], firstLoad: [] };
	}
	const record = parsed as { chunks?: unknown; firstLoad?: unknown };
	const chunks = Array.isArray(record.chunks)
		? record.chunks.filter(
				(item): item is string => typeof item === "string" && CHUNK_FILE.test(item),
			)
		: [];
	const firstLoad = Array.isArray(record.firstLoad)
		? record.firstLoad.filter(
				(item): item is string => typeof item === "string" && FIRST_LOAD_FILE.test(item),
			)
		: [];
	return { chunks, firstLoad };
}

/** Build the whole-path allowlist map for generated chunks from `ui-manifest.json` inside `uiDir`. */
export async function loadChunkFiles(uiDir: string): Promise<ReadonlyMap<string, StaticFile>> {
	const { chunks } = await readUiManifest(uiDir);
	const map = new Map<string, StaticFile>();
	for (const file of chunks) {
		map.set(`/${file}`, {
			file,
			type: file.endsWith(".js.map")
				? "application/json; charset=utf-8"
				: "text/javascript; charset=utf-8",
			html: false,
			// Content-hashed esbuild output: cache aggressively behind the owner session cookie to cut cold-start RTTs.
			headers: { "Cache-Control": "private, max-age=31536000, immutable" },
		});
	}
	return map;
}

export function isImportPath(pathname: string): boolean {
	return IMPORT_FILES.has(pathname);
}

/**
 * Serve one allowlisted file (GET/HEAD). The files are read on each request, so a rebuild needs no restart. They are
 * not content-hashed, so the cache policy is `private, no-cache` + ETag: the browser revalidates (304) every time.
 */
export async function serveStatic(
	req: IncomingMessage,
	res: ServerResponse,
	pathname: string,
	uiDir: string,
	files: ReadonlyMap<string, StaticFile> = UI_FILES,
): Promise<void> {
	const entry = files.get(pathname);
	if (!entry) throw new HttpError(404, "not found");
	const method = req.method ?? "GET";
	if (method !== "GET" && method !== "HEAD") {
		throw new HttpError(405, "method not allowed", { Allow: "GET, HEAD" });
	}
	let content: Buffer;
	try {
		content = await readFile(path.join(uiDir, entry.file));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			throw new HttpError(503, "the web UI is not built: run `npm run build:ui`");
		}
		throw error;
	}
	if (entry.rootFallback !== undefined) {
		content = Buffer.from(
			content
				.toString("utf8")
				.replace('<div id="root"></div>', `<div id="root"><p>${entry.rootFallback}</p></div>`),
		);
	}
	const etag = `"${createHash("sha256").update(content).digest("base64url").slice(0, 22)}"`;
	const headers: Record<string, string | number> = {
		"Content-Type": entry.type,
		"Cache-Control": files === PWA_FILES ? "no-cache" : "private, no-cache",
		ETag: etag,
		...entry.headers,
	};
	if (entry.html) headers["Content-Security-Policy"] = entry.csp ?? HTML_CSP;
	if (req.headers["if-none-match"] === etag) {
		res.writeHead(304, headers);
		res.end();
		return;
	}
	headers["Content-Length"] = content.length;
	res.writeHead(200, headers);
	res.end(method === "HEAD" ? undefined : content);
}
