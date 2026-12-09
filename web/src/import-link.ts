// The recipient's way in (docs/share-plan.md D5, slice S5): a published link's "Add to my Pi Bot" opens THIS app's
// `/import#t=<base64url snapshot>`. That navigation comes from another site, so the browser drops the SameSite=Strict
// session cookie for the document itself — which is why `/import` is served without it — but the shell's own same-origin
// requests (`/app.js`, `GET /api/bots`) are same-site again and DO carry it. So the whole hand-off happens in one
// document: this module takes the payload out of the URL, puts it in `sessionStorage`, and the app opens the ordinary
// import dialog once a session has proved itself.
//
// The URL fragment is stripped before anything renders (`history.replaceState`), so the address bar, the history entry and
// every later screenshot carry no payload. Nothing here fetches anything: the payload is decoded in the browser
// (`import-link-decode.ts`) and only Add bot sends it, to the app's own `POST /api/templates/import` (the server
// re-parses it; src/core/bot-template.ts is the authority).

/** The address the hop goes to: the app itself. Nothing rides in the query (`/import#t=…` never becomes `/?t=…`). */
export const HOP_URL = "/";

/** The app's import page (src/web/app.ts serves the same shell on it). A copy: the bundle cannot import server code. */
export const IMPORT_PATH = "/import";
/** The fragment a landing page puts the snapshot in: `#t=<base64url>` (it never reaches a server, D5). */
export const IMPORT_HASH_PREFIX = "#t=";
/** Where the raw payload waits for the session (tab-scoped: a closed tab forgets it, another tab never sees it). */
export const IMPORT_STORAGE_KEY = "pibot.import";
/** Where the link page's referrer waits beside it: captured AT BOOT (the only moment it names the hand-off page). */
export const IMPORT_ORIGIN_KEY = "pibot.import.origin";

/** The payload of an import fragment, or undefined for no fragment, another one (`#/settings`) or an empty one. */
export function importHashPayload(hash: string): string | undefined {
	if (!hash.startsWith(IMPORT_HASH_PREFIX)) return undefined;
	const payload = hash.slice(IMPORT_HASH_PREFIX.length);
	return payload === "" ? undefined : payload;
}

/**
 * The URL to put in the address bar once the payload is taken: `/` (never `/import`, never a fragment), any query
 * kept as it was (the server ignores it; it is not ours to drop).
 */
export function importHomeUrl(href: string): string {
	const url = new URL(href);
	const path = url.pathname === IMPORT_PATH ? "/" : url.pathname;
	return `${path}${url.search}`;
}

/** What the hand-off needs of `sessionStorage` (a test passes a fake; a throwing store is survivable). */
export type ImportStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Keep the raw payload (and the referrer captured with it) for the rest of the tab's life. A disabled or full store keeps nothing, and says nothing. */
export function stashImport(
	storage: ImportStorage | undefined,
	payload: string,
	origin?: string,
): void {
	try {
		storage?.setItem(IMPORT_STORAGE_KEY, payload);
		if (origin) storage?.setItem(IMPORT_ORIGIN_KEY, origin);
	} catch {
		// Safari's private mode and a full quota throw here: the dialog still opens from the state it was booted with.
	}
}

/** The referrer a link import carried at boot (`stashImport`); undefined when none was seen. */
export function peekImportOrigin(storage: ImportStorage | undefined): string | undefined {
	try {
		const origin = storage?.getItem(IMPORT_ORIGIN_KEY);
		return origin === null || origin === "" ? undefined : origin;
	} catch {
		return undefined;
	}
}

/** The payload a wait for the session left behind (the same tab, after signing in). */
export function peekImport(storage: ImportStorage | undefined): string | undefined {
	try {
		const payload = storage?.getItem(IMPORT_STORAGE_KEY);
		return payload === null || payload === undefined || payload === "" ? undefined : payload;
	} catch {
		return undefined;
	}
}

/** Forget the payload: it was consumed (Add bot), cancelled, or refused. */
export function clearImport(storage: ImportStorage | undefined): void {
	try {
		storage?.removeItem(IMPORT_STORAGE_KEY);
		storage?.removeItem(IMPORT_ORIGIN_KEY);
	} catch {
		// nothing to do: the tab forgetting it is a nicety, not the guarantee (the payload is in memory until it closes)
	}
}

/** The two things booting reads from the browser, so a test can hand over fakes. */
export type ImportNav = {
	/** `location.hash` (`#t=…` on the import page). */
	hash: string;
	/** `location.href`. */
	href: string;
	/** `history.replaceState` — no navigation, no new history entry. */
	replace(url: string): void;
	/** `document.referrer` — the page whose "Add to my Pi Bot" handed the file over, captured at boot. */
	referrer?: string;
};

/** What booting found: the payload to import, and — on `/import` — the same-site hop that carries the cookie. */
export type ImportBoot = {
	/** The raw base64url payload the dialog decodes; absent = there is nothing to import. */
	payload?: string;
	/** Where to send the tab next (only from `/import`): the fragment is gone, and `/` gets the Strict cookie. */
	hop?: string;
};

/**
 * Read the payload at boot: from the fragment (then strip it and stash it), else the one a sign-in left in the tab.
 * No payload = the app is the ordinary app. The strip happens FIRST, before any render, so no address bar, history entry
 * or screenshot ever holds the payload. On `/import` the result also carries the hop to `/`, a same-site navigation
 * started by this page, which is what makes the browser send the SameSite=Strict session cookie.
 */
export function bootImport(
	nav: ImportNav | undefined,
	storage: ImportStorage | undefined,
): ImportBoot {
	if (!nav) return {};
	const onImportPage = new URL(nav.href).pathname === IMPORT_PATH;
	const fromHash = importHashPayload(nav.hash);
	if (fromHash === undefined) {
		const kept = peekImport(storage);
		return kept === undefined
			? onImportPage
				? { hop: HOP_URL }
				: {}
			: onImportPage
				? { payload: kept, hop: HOP_URL }
				: { payload: kept };
	}
	nav.replace(importHomeUrl(nav.href));
	stashImport(storage, fromHash, nav.referrer);
	return onImportPage ? { payload: fromHash, hop: HOP_URL } : { payload: fromHash };
}

/** `location`/`history` as `bootImport` wants them; undefined in a server-side render (and in an old browser). */
export function browserImportNav(): ImportNav | undefined {
	if (typeof window === "undefined") return undefined;
	const { location, history } = window;
	return {
		hash: location.hash,
		href: location.href,
		replace: (url) => history.replaceState(null, "", url),
		referrer: document.referrer || undefined,
	};
}

/** `sessionStorage`, or undefined when the browser refuses the property itself (a lock-down privacy mode). */
export function browserImportStorage(): ImportStorage | undefined {
	try {
		return typeof window === "undefined" ? undefined : window.sessionStorage;
	} catch {
		return undefined;
	}
}
