// The Library tab of the info pane (docs/info-pane-plan.md, slice 6b): the files a bot made in its workspace, and the poll
// that keeps the list true. The server lists (GET /api/bots/:slug/library) and serves (…/library/file?path=…); the page only
// asks, ~10 s apart, while the pane is open, the Library tab is active and the tab is visible. No React: the clock, the
// visibility and the request are injected so a test drives them (same shape as computer.ts).
import {
	isHtmlWidgetPath,
	LIBRARY_DOC_MAX_BYTES,
	LIBRARY_WIDGET_MAX_BYTES,
	playableMediaKind,
} from "../../src/shared/media-limits.ts";
import { UnauthorizedError } from "./api.ts";

export { isHtmlWidgetPath, LIBRARY_DOC_MAX_BYTES, LIBRARY_WIDGET_MAX_BYTES };

/**
 * One file of the library: `path` is relative to the workspace and "/"-separated, `mtime` the server's modification time —
 * an ISO string, or epoch ms (the server sends a number; both are read, so either side may change without breaking the
 * pane). `pinned` is the user's own mark (slice 7a); absent, as the server sends it, when the file is not pinned.
 */
export type LibraryFile = { path: string; size: number; mtime: string | number; pinned?: true };

/** The list's answer: newest first, at most `LIBRARY_CAP` entries (`truncated` when there were more). */
export type LibraryList = { files: LibraryFile[]; truncated?: boolean };

/** How often the open Library tab asks. */
export const LIBRARY_POLL_MS = 10_000;

/** How long a row is hovered before its float card appears (Grok's own pause; a pass-over shows nothing). */
export const LIBRARY_HOVER_MS = 300;

/** The server's cap on the list (what "Newest 500 shown" says). */
export const LIBRARY_CAP = 500;

export type LibraryDocKind = "markdown" | "csv" | "tsv";

/** Which rich in-app viewer (if any) handles a Library file by its extension (case-insensitive). */
export function libraryDocKind(path: string): LibraryDocKind | undefined {
	const ext = extension(path);
	if (ext === "md" || ext === "markdown") return "markdown";
	if (ext === "csv") return "csv";
	if (ext === "tsv") return "tsv";
	return undefined;
}

/** The URL a row opens in a new tab: the bytes of one file (inline for images, text and PDF, a download for the rest). */
export function libraryFileUrl(slug: string, path: string): string {
	return `/api/bots/${encodeURIComponent(slug)}/library/file?path=${encodeURIComponent(path)}`;
}

/** The dedicated sandboxed preview URL for `.html`/`.htm` Library files framed by the authenticated app shell. */
export function libraryWidgetUrl(
	slug: string,
	path: string,
	options?: { bridge?: boolean },
): string {
	const base = `/api/bots/${encodeURIComponent(slug)}/library/widget?path=${encodeURIComponent(path)}`;
	return options?.bridge ? `${base}&bridge=1` : base;
}

export type FileKind = "image" | "video" | "audio" | "text" | "pdf" | "other";

export type MediaKind = "video" | "audio";

const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "svg"]);
const TEXT = new Set([
	"txt",
	"md",
	"markdown",
	"json",
	"csv",
	"tsv",
	"log",
	"html",
	"htm",
	"css",
	"js",
	"mjs",
	"ts",
	"tsx",
	"jsx",
	"py",
	"sh",
	"yaml",
	"yml",
	"toml",
	"xml",
	"sql",
]);

/** Browser-playable video or audio kind by extension (case-insensitive), or `undefined`. */
export function mediaKind(path: string): MediaKind | undefined {
	return playableMediaKind(path);
}

/** What a row's icon shows, from the name's extension only (the server decides what is really served inline). */
export function fileKind(path: string): FileKind {
	const ext = extension(path);
	if (ext === "pdf") return "pdf";
	if (IMAGE.has(ext)) return "image";
	const media = playableMediaKind(path);
	if (media) return media;
	return TEXT.has(ext) ? "text" : "other";
}

/** A path split for a row: the file's name, and the folder it is in ("" at the top, else "a/b"). */
export function splitPath(path: string): { name: string; dir: string } {
	const at = path.lastIndexOf("/");
	return at < 0 ? { name: path, dir: "" } : { name: path.slice(at + 1), dir: path.slice(0, at) };
}

/** The kinds the server serves inline as a picture; svg is served as an attachment, so it never gets a preview. */
const PREVIEW_IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico"]);

/** The extension a name ends with, lower-cased ("" when it has none, or when it is a dot-name such as `.png`). */
function extension(path: string): string {
	const name = path.slice(path.lastIndexOf("/") + 1);
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/**
 * Can the hover card show an `<img>` of this file? Only the kinds the server sniffs and serves inline as a picture —
 * never svg, which it serves as an attachment (docs/info-pane-plan.md, slice 7b).
 */
export function filePreviewable(path: string): boolean {
	return PREVIEW_IMAGE.has(extension(path));
}

/** The kind word the hover card shows: Image / Video / Audio / Text / PDF / File (svg is File, never Image: it cannot be previewed). */
export function kindWord(path: string): "Image" | "Video" | "Audio" | "Text" | "PDF" | "File" {
	const kind = fileKind(path);
	if (kind === "image") return filePreviewable(path) ? "Image" : "File";
	if (kind === "video") return "Video";
	if (kind === "audio") return "Audio";
	if (kind === "text") return "Text";
	if (kind === "pdf") return "PDF";
	return "File";
}

// The browser's own locale and zone, made once ("Tue, Sep 29, 11:16 AM" in en-US). Never touches `window`: the server's
// render builds it too.
const FULL_DATE = new Intl.DateTimeFormat(undefined, {
	weekday: "short",
	month: "short",
	day: "numeric",
	hour: "numeric",
	minute: "2-digit",
});

/** The moment a file changed in full ("Tue, Sep 29, 11:16 AM"); "" when the date does not read. */
export function fullDate(at: number): string {
	return Number.isFinite(at) ? FULL_DATE.format(new Date(at)) : "";
}

/** One file's pin as the client last asked for it (`pinned` = what the toggle wanted). */
export type PinChange = { path: string; pinned: boolean };

/** The file without its pin mark (`pinned?: true` is additive: unpinning drops the key). */
function withoutPin(file: LibraryFile): LibraryFile {
	const { pinned, ...rest } = file;
	return rest;
}

/**
 * The rows split for the filter (docs/info-pane-plan.md, slice 8): the pinned files and the rest, each in the order it came
 * (the server's newest-first). The groups carry the order — the pinned block sits under its own header, the rest keeps the
 * server's — so nothing sorts pinned-first on top of them.
 */
export function groupLibrary(files: readonly LibraryFile[]): {
	pinned: LibraryFile[];
	rest: LibraryFile[];
} {
	const pinned: LibraryFile[] = [];
	const rest: LibraryFile[] = [];
	for (const file of files) {
		if (file.pinned === true) pinned.push(file);
		else rest.push(file);
	}
	return { pinned, rest };
}

/** The filter the pills under the Library tab's tabs pick (slice 8): "All" shows the pinned group then the rest. */
export type LibraryFilter = "all" | "pinned";

/** The remembered filter, one per browser (like the pane's own open state). */
export const LIBRARY_FILTER_KEY = "pibot.library.filter";

type Store = Pick<Storage, "getItem" | "setItem">;

/** The stored choice: only "pinned" filters; anything else (nothing stored, junk) is All. */
export function parseLibraryFilter(raw: string | null | undefined): LibraryFilter {
	return raw === "pinned" ? "pinned" : "all";
}

/** The filter this browser last chose (All when nothing is stored, storage is blocked, or there is no storage at all). */
export function loadLibraryFilter(store: Store | undefined = defaultStore()): LibraryFilter {
	try {
		return parseLibraryFilter(store?.getItem(LIBRARY_FILTER_KEY));
	} catch {
		return "all";
	}
}

/** Remember the filter (a blocked store keeps it for this page view only). */
export function saveLibraryFilter(
	filter: LibraryFilter,
	store: Store | undefined = defaultStore(),
): void {
	try {
		store?.setItem(LIBRARY_FILTER_KEY, filter);
	} catch {
		// not persisted: the choice still applies to this page view
	}
}

function defaultStore(): Store | undefined {
	try {
		return typeof localStorage === "undefined" ? undefined : localStorage;
	} catch {
		return undefined; // storage blocked
	}
}

/**
 * The list to show while a toggle is in flight: the last confirmed list with the pending pin marks applied (the pin shows
 * at once). `undefined` stays `undefined` (nothing has been answered yet).
 */
export function shownLibrary(
	confirmed: LibraryList | undefined,
	pending: readonly PinChange[],
): LibraryList | undefined {
	if (confirmed === undefined || pending.length === 0) return confirmed;
	const wanted = new Map(pending.map((change) => [change.path, change.pinned]));
	return {
		...confirmed,
		files: confirmed.files.map((file) => {
			const want = wanted.get(file.path);
			if (want === undefined) return file;
			return want ? { ...file, pinned: true as const } : withoutPin(file);
		}),
	};
}

/**
 * The list with its pin marks taken from a `PUT /api/bots/:slug/pins` reply (`pins` is the bot's whole list): what the
 * server last confirmed — the state a refused toggle goes back to.
 */
export function withPins(list: LibraryList, pins: readonly string[]): LibraryList {
	const set = new Set(pins);
	return {
		...list,
		files: list.files.map((file) =>
			set.has(file.path) ? { ...file, pinned: true as const } : withoutPin(file),
		),
	};
}

/**
 * The pending toggles still in doubt after the server's newest list arrived: one the list already agrees with is settled,
 * and one whose file is gone is moot (a pin whose file is gone just does not show). This is the poll reconciling a toggle.
 */
export function settlePending(pending: readonly PinChange[], list: LibraryList): PinChange[] {
	return pending.filter((change) => {
		const file = list.files.find((one) => one.path === change.path);
		return file !== undefined && (file.pinned === true) !== change.pinned;
	});
}

/** The one item the row's "…" menu offers, by the file's pin state (docs/info-pane-plan.md: never a dead item). */
export function pinItem(pinned: boolean): { action: "pin" | "unpin"; label: string } {
	return pinned ? { action: "unpin", label: "Unpin" } : { action: "pin", label: "Pin" };
}

/** A box in viewport pixels (a row, the pane, the card): only the edges the card's placement needs. */
type Box = { top: number; bottom: number; left: number; right: number };

/** The gap between the row (or the pane's edge) and the hover card. */
const CARD_GAP = 6;

/**
 * Where the hover card goes, in viewport pixels: right under the hovered row, pulled back inside the pane so it never
 * spills past its bottom or right edge (and never above its top or left).
 */
export function placeFloatCard(
	row: Pick<Box, "top" | "bottom" | "left">,
	pane: Box,
	card: { width: number; height: number },
): { top: number; left: number } {
	const top = Math.max(
		pane.top + CARD_GAP,
		Math.min(row.bottom + CARD_GAP, pane.bottom - card.height - CARD_GAP),
	);
	const left = Math.max(
		pane.left + CARD_GAP,
		Math.min(row.left, pane.right - card.width - CARD_GAP),
	);
	return { top, left };
}

/** "512 B", "1.5 KB", "12 KB", "3.4 MB": 1024-based, one decimal under 10. */
export function formatSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "";
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	const units = ["KB", "MB", "GB"];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	const text = value < 10 ? value.toFixed(1).replace(/\.0$/, "") : String(Math.round(value));
	return `${text} ${units[unit]}`;
}

/** The moment a file changed (epoch ms), or NaN when the reply's `mtime` is neither an ISO string nor epoch ms. */
export function mtimeMs(mtime: string | number): number {
	return typeof mtime === "number" ? mtime : Date.parse(mtime);
}

/** The list a reply carries, or undefined for anything that is not one (the panel then shows its quiet error). */
export function parseLibrary(value: unknown): LibraryList | undefined {
	if (typeof value !== "object" || value === null || !("files" in value)) return undefined;
	if (!Array.isArray(value.files)) return undefined;
	const files: LibraryFile[] = [];
	for (const item of value.files as unknown[]) {
		if (typeof item !== "object" || item === null) continue;
		const { path, size, mtime } = item as Record<string, unknown>;
		if (typeof path !== "string" || path === "") continue;
		files.push({
			path,
			size: typeof size === "number" ? size : 0,
			mtime: typeof mtime === "string" || typeof mtime === "number" ? mtime : "",
			// Only `true` is a pin (the server omits the key otherwise: the shape is unchanged for a bot with no pins).
			...("pinned" in item && (item as { pinned?: unknown }).pinned === true
				? { pinned: true as const }
				: {}),
		});
	}
	return { files, truncated: "truncated" in value && value.truncated === true };
}

export type LibraryWatch = {
	/** One request for the list (rejects with `UnauthorizedError` on a 401). */
	fetchList: () => Promise<unknown>;
	/** The latest truth; `undefined` = the request failed or the reply was not a list (a quiet error line, no banner). */
	onList: (list: LibraryList | undefined) => void;
	/** The session is gone: the app's own sign-in handling. Polling stops. */
	onUnauthorized: () => void;
	/** Is the tab in front? A hidden tab does not ask (it asks at once when it comes back). */
	visible: () => boolean;
	/** Run `listener` when the tab is shown or hidden; returns the way to stop. */
	onVisibility: (listener: () => void) => () => void;
	every: (tick: () => void, ms: number) => () => void;
};

/** Ask now (if the tab is visible), then every `LIBRARY_POLL_MS` and whenever the tab comes back; returns the stop. */
export function watchLibrary(watch: LibraryWatch): () => void {
	let stopped = false;
	let inFlight = false;
	const ask = (): void => {
		if (stopped || inFlight || !watch.visible()) return;
		inFlight = true;
		watch
			.fetchList()
			.then(
				(reply) => {
					if (!stopped) watch.onList(parseLibrary(reply));
				},
				(cause: unknown) => {
					if (stopped) return;
					if (cause instanceof UnauthorizedError) {
						stop();
						watch.onUnauthorized();
					} else watch.onList(undefined);
				},
			)
			.finally(() => {
				inFlight = false;
			});
	};
	const stopTimer = watch.every(ask, LIBRARY_POLL_MS);
	const stopVisibility = watch.onVisibility(ask);
	const stop = (): void => {
		stopped = true;
		stopTimer();
		stopVisibility();
	};
	ask();
	return stop;
}
