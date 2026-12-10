// M6 Vietnamese UI (docs/i18n-design.md v2): zero-duplication English keys + lazy-loaded Vietnamese dictionary.
// Keeps `First-load JS` untouched when English is active and loads `i18n-vi.ts` before first render when Vietnamese is selected.

export const LANG_KEY = "pibot.lang";
export type Locale = "en" | "vi";

let activeLocale: Locale = "en";
let activeMessages: Record<string, string> = {};

/** Parse a stored or user-provided locale string (`"vi"` -> `"vi"`, everything else -> `"en"`). */
export function parseLocale(raw: unknown): Locale {
	return raw === "vi" ? "vi" : "en";
}

type BrowserGlobals = {
	localStorage?: { getItem(key: string): string | null; setItem(key: string, value: string): void };
	document?: { documentElement?: { lang: string } };
};

function globals(): BrowserGlobals {
	return globalThis as unknown as BrowserGlobals;
}

/** Read the saved browser locale preference (`"en"` by default; safe under SSR or restricted storage). */
export function loadLocalePref(): Locale {
	try {
		return parseLocale(globals().localStorage?.getItem(LANG_KEY));
	} catch {
		return "en";
	}
}

/** Persist the browser's chosen locale (`"en"` or `"vi"`). */
export function saveLocalePref(next: Locale): void {
	try {
		globals().localStorage?.setItem(LANG_KEY, next);
	} catch {
		// Ignore storage quota or private-mode errors.
	}
}

/** Current active UI locale. */
export function locale(): Locale {
	return activeLocale;
}

/** Locale tag for `Intl` / `toLocale*` formatters (`"vi-VN"` in Vietnamese, `undefined` in English). */
export function dateLocale(): string | undefined {
	return activeLocale === "vi" ? "vi-VN" : undefined;
}

/** Load the active locale, optionally loading its message table via `loadMessages`, and set `<html lang>`. */
export async function bootLocale(
	loadMessages?: (lang: Locale) => Promise<Record<string, string> | undefined>,
): Promise<Locale> {
	const next = loadLocalePref();
	const docEl = globals().document?.documentElement;
	if (next === "vi" && loadMessages) {
		try {
			const loaded = await loadMessages(next);
			activeLocale = next;
			activeMessages = loaded ?? {};
			if (docEl) docEl.lang = next;
			return next;
		} catch (error) {
			activeLocale = "en";
			activeMessages = {};
			if (docEl) docEl.lang = "en";
			throw error;
		}
	}
	activeLocale = next;
	activeMessages = {};
	if (docEl) docEl.lang = next;
	return next;
}

function interpolate(template: string, vars?: Record<string, string | number>): string {
	if (!vars) return template;
	return template.replace(/\{(\w+)\}/g, (match, key: string) =>
		key in vars ? String(vars[key]) : match,
	);
}

/** Translate one UI string using its English text as key, with optional `{name}` placeholder substitution. */
export function tr(en: string, vars?: Record<string, string | number>): string {
	const template = activeLocale === "vi" ? (activeMessages[en] ?? en) : en;
	return interpolate(template, vars);
}

/** Translate a counted sentence (English picks `one`/`other`; Vietnamese looks up `other`). */
export function trPlural(
	n: number,
	one: string,
	other: string,
	vars?: Record<string, string | number>,
): string {
	const en = n === 1 ? one : other;
	const template = activeLocale === "vi" ? (activeMessages[other] ?? en) : en;
	return interpolate(template, { ...vars, n });
}

/** Switch active locale and dictionary synchronously inside unit / SSR tests. */
export function setLocaleForTest(next: Locale, messages?: Record<string, string>): void {
	activeLocale = next;
	activeMessages = next === "vi" ? (messages ?? {}) : {};
}
