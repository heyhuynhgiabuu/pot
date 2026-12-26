// The app sign-in's return page (docs/app-catalog-design.md §5, PR C). The provider sends the browser back to
// `/api/connectors/oauth/callback/<app>?code=…&state=…` — a cross-site navigation, so the SameSite=Strict session cookie is
// not sent and the server answers with the app shell and never reads the query. This script, booted from `main.tsx`, does
// the rest in the browser: it takes `code`, `state`, `iss` and `error` out of the address bar ONCE (`history.replaceState` to
// the bare path, before any request, so the address bar, the history and a screenshot lose the code), POSTs them to `finish`
// (same-site now, so the cookie and the `Origin` header go with it) and shows one fixed sentence. The provider's
// `error_description` is never read, sent or shown.

/** The path prefix the server serves the shell on (a copy: the bundle cannot import server code). */
export const OAUTH_CALLBACK_PREFIX = "/api/connectors/oauth/callback/";
const FINISH_URL = "/api/connectors/oauth/finish";

/** What the page shows for each outcome. Fixed text: nothing a provider or the server said is ever part of it. */
export const OAUTH_CALLBACK_TEXT = {
	connected: "Connected.",
	cancelled: "Sign-in was cancelled. Nothing changed.",
	expired: "Sign-in took too long. Please try again.",
	failed: "Sign-in didn't work. Please try again.",
	signedOut:
		"You are not signed in. Open the one-time sign-in link printed when the server started, then try again.",
	unavailable: "App sign-in isn't available here. Open Pot through its secure address.",
} as const;

export type OAuthCallbackOutcome = keyof typeof OAUTH_CALLBACK_TEXT;

/** What the shell needs of the browser (a test hands over fakes). */
export type OAuthCallbackNav = {
	/** `location.pathname` and `location.search`. */
	pathname: string;
	search: string;
	/** `history.replaceState(null, "", url)`: no navigation, no new history entry. */
	replace(url: string): void;
	/** `fetch`. */
	post(url: string, body: string): Promise<{ status: number; json(): Promise<unknown> }>;
};

/** The app a callback path names, or undefined when the path is not a callback. */
export function callbackPresetId(pathname: string): string | undefined {
	if (!pathname.startsWith(OAUTH_CALLBACK_PREFIX)) return undefined;
	// The catalog's ids are lowercase words joined by "-" (`google-calendar`), and nothing else: a path that carries a
	// separator, a dot or an escape is no app of this catalog (`static.ts` OAUTH_CALLBACK_FILES is the server's own list).
	const id = pathname.slice(OAUTH_CALLBACK_PREFIX.length);
	return /^[a-z]+(?:-[a-z]+)*$/u.test(id) ? id : undefined;
}

/**
 * Finish the sign-in this page was opened for, returning both the fixed outcome and the server-confirmed account id (when
 * present). The query is read once and stripped FIRST; returns undefined when this is not a callback page.
 */
export async function finishOAuthCallbackDetail(
	nav: OAuthCallbackNav,
): Promise<{ outcome: OAuthCallbackOutcome; account?: string } | undefined> {
	const presetId = callbackPresetId(nav.pathname);
	if (presetId === undefined) return undefined;
	const query = new URLSearchParams(nav.search);
	nav.replace(nav.pathname);
	const state = query.get("state");
	const code = query.get("code");
	const error = query.get("error");
	// `error_description` is deliberately never read.
	if (!state || (code === null) === (error === null)) return { outcome: "failed" };
	const iss = query.get("iss");
	const body = JSON.stringify({
		presetId,
		state,
		...(code === null ? { error: error as string } : { code }),
		...(iss === null ? {} : { iss }),
	});
	try {
		const reply = await nav.post(FINISH_URL, body);
		if (reply.status === 401) return { outcome: "signedOut" };
		if (reply.status === 403) return { outcome: "unavailable" };
		if (reply.status !== 200) return { outcome: "failed" };
		const parsed = (await reply.json()) as { kind?: unknown; account?: unknown };
		const outcome: OAuthCallbackOutcome =
			parsed.kind === "connected" || parsed.kind === "cancelled" || parsed.kind === "expired"
				? parsed.kind
				: "failed";
		const account =
			typeof parsed.account === "string" && parsed.account !== "" ? parsed.account : undefined;
		return { outcome, ...(account ? { account } : {}) };
	} catch {
		return { outcome: "failed" };
	}
}

/**
 * Finish the sign-in this page was opened for. The query is read once and stripped FIRST; a request that fails for any
 * reason ends as a fixed sentence. Returns undefined when this is not a callback page.
 */
export async function finishOAuthCallback(
	nav: OAuthCallbackNav,
): Promise<OAuthCallbackOutcome | undefined> {
	return (await finishOAuthCallbackDetail(nav))?.outcome;
}

/** Where the shell leaves what happened, for the app page that opens after it (this tab's sessionStorage; nothing secret). */
export const OAUTH_RETURN_KEY = "pi-bot-app-return";

/** What the shell needs of `sessionStorage` (a test passes a fake; a refused store is survivable). */
export type OAuthReturnStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** The outcomes whose answer is a state on the app's page (the others stay a sentence on the shell's own page). */
export function rememberReturn(
	storage: OAuthReturnStorage | undefined,
	presetId: string,
	outcome: OAuthCallbackOutcome | undefined,
	account?: string,
): boolean {
	if (outcome !== "connected" && outcome !== "cancelled" && outcome !== "expired") return false;
	try {
		const payload =
			account !== undefined && account !== "" && account !== "default"
				? { presetId, outcome, account }
				: { presetId, outcome };
		storage?.setItem(OAUTH_RETURN_KEY, JSON.stringify(payload));
		return storage !== undefined;
	} catch {
		return false;
	}
}

/** What the shell left, or undefined. Read without removing (a re-render must not lose it); `clearReturn` removes it. */
export function peekReturn(
	storage: OAuthReturnStorage | undefined,
): { presetId: string; outcome: string; account?: string } | undefined {
	try {
		const raw = storage?.getItem(OAUTH_RETURN_KEY);
		const value = raw
			? (JSON.parse(raw) as { presetId?: unknown; outcome?: unknown; account?: unknown })
			: undefined;
		if (typeof value?.presetId !== "string" || typeof value.outcome !== "string") return undefined;
		const account =
			typeof value.account === "string" && value.account !== "" ? value.account : undefined;
		return {
			presetId: value.presetId,
			outcome: value.outcome,
			...(account ? { account } : {}),
		};
	} catch {
		return undefined;
	}
}

export function clearReturn(storage: OAuthReturnStorage | undefined): void {
	try {
		storage?.removeItem(OAUTH_RETURN_KEY);
	} catch {
		// Nothing to forget.
	}
}

/** Where the app page remembers which bot's card sent this tab to an app's sign-in (a slug and nothing else). */
export const OAUTH_LAUNCH_KEY = "pi-bot-app-launch";
/** How long a remembered launch counts: the server's own attempt lifetime, when `start` named none. */
export const OAUTH_LAUNCH_TTL_MS = 10 * 60_000;

/** What the app page stores before it sends the tab away: the app, the card's bot when a card asked, and when the attempt ends. */
export type OAuthLaunch = { presetId: string; bot?: string; expiresAt: number };

/** Remember a launch for the page that opens after the sign-in. One entry per tab; a refused store is survivable. */
export function rememberLaunch(
	storage: OAuthReturnStorage | undefined,
	launch: OAuthLaunch,
): boolean {
	try {
		storage?.setItem(OAUTH_LAUNCH_KEY, JSON.stringify(launch));
		return storage !== undefined;
	} catch {
		return false;
	}
}

/**
 * The bot an app's page is shown for after its sign-in came back — read ONCE and removed on that first read, whatever
 * the answer, so no later visit inherits it. Undefined for a return that did not connect, another app's launch (an
 * unrelated attempt replaced nothing), a launch past its attempt's end, a malformed entry or an unreadable store.
 */
export function takeLaunchBot(
	storage: OAuthReturnStorage | undefined,
	returned: { presetId: string; outcome: string } | undefined,
	now: number,
): string | undefined {
	try {
		const raw = storage?.getItem(OAUTH_LAUNCH_KEY);
		storage?.removeItem(OAUTH_LAUNCH_KEY);
		const value = raw
			? (JSON.parse(raw) as { presetId?: unknown; bot?: unknown; expiresAt?: unknown })
			: undefined;
		if (
			returned === undefined ||
			returned.outcome !== "connected" ||
			typeof value?.presetId !== "string" ||
			typeof value.expiresAt !== "number" ||
			value.presetId !== returned.presetId ||
			now >= value.expiresAt ||
			typeof value.bot !== "string" ||
			value.bot === ""
		)
			return undefined;
		return value.bot;
	} catch {
		return undefined;
	}
}
