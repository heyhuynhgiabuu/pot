// Atomic `0600` persistent per-bot browser cookie storage (docs/browser-design.md Slice 2).
// Stored under `<dataDir>/state/browser-sessions/<slug>.json`; never logs or exposes cookie values.
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { hostMatchesWebsites } from "./registrable-domain.ts";

/** Subset of CDP `Network.CookieParam` persisted across browser restarts. */
export type BrowserCookie = {
	readonly name: string;
	readonly value: string;
	readonly domain: string;
	readonly path?: string;
	readonly secure?: boolean;
	readonly httpOnly?: boolean;
	readonly sameSite?: "Strict" | "Lax" | "None";
	readonly expires?: number;
};

/** On-disk per-bot browser session file shape (`0600`). */
export type BrowserSessionData = {
	readonly version: 1;
	readonly savedAt: number;
	readonly cookies: readonly BrowserCookie[];
};

/** Per-bot persistent browser session store. */
export type BrowserSessionStore = {
	/** Absolute path to the `0600` session file for `slug` (throws on invalid slug). */
	fileFor(slug: string): string;
	/** Load saved cookies for `slug`, or `undefined` when absent/invalid. */
	load(slug: string): BrowserSessionData | undefined;
	/** Atomically write `cookies` at `0600` (removes the file when `cookies` is empty). */
	save(slug: string, cookies: readonly BrowserCookie[]): void;
	/** Remove saved session data for `slug`; returns `true` iff a file was deleted. */
	clear(slug: string): boolean;
	/** Whether `slug` currently has a saved session file on disk. */
	hasData(slug: string): boolean;
	/** Remove all saved cookies matching any host in `websites` across every bot session file on disk. */
	forgetWebsites(websites: readonly string[]): void;
	/** Remove saved cookies matching any host in `websites` for one bot only; returns `true` iff any cookie was removed. */
	forgetBotWebsites(slug: string, websites: readonly string[]): boolean;
};

const VALID_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_COOKIES = 2_000;

function assertValidSlug(slug: string): string {
	if (!VALID_SLUG_RE.test(slug)) {
		throw new Error(`invalid browser session slug: ${JSON.stringify(slug)}`);
	}
	return slug;
}

function isValidCookie(raw: unknown): raw is BrowserCookie {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	const c = raw as Record<string, unknown>;
	if (typeof c.name !== "string" || c.name === "") return false;
	if (typeof c.value !== "string") return false;
	if (typeof c.domain !== "string" || c.domain === "") return false;
	if (c.path !== undefined && typeof c.path !== "string") return false;
	if (c.secure !== undefined && typeof c.secure !== "boolean") return false;
	if (c.httpOnly !== undefined && typeof c.httpOnly !== "boolean") return false;
	if (
		c.sameSite !== undefined &&
		c.sameSite !== "Strict" &&
		c.sameSite !== "Lax" &&
		c.sameSite !== "None"
	) {
		return false;
	}
	if (c.expires !== undefined && (typeof c.expires !== "number" || !Number.isFinite(c.expires))) {
		return false;
	}
	return true;
}

/** Create an atomic `0600` per-bot browser session store under `<dataDir>/state/browser-sessions/`. */
export function createBrowserSessionStore(
	dataDir: string,
	now: () => number = Date.now,
): BrowserSessionStore {
	const dir = path.join(dataDir, "state", "browser-sessions");

	const fileFor = (slug: string): string => {
		const safe = assertValidSlug(slug);
		return path.join(dir, `${safe}.json`);
	};

	return {
		fileFor,

		load(slug) {
			if (!VALID_SLUG_RE.test(slug)) return undefined;
			const file = fileFor(slug);
			let raw: string;
			try {
				raw = readFileSync(file, "utf8");
			} catch {
				return undefined;
			}
			try {
				const parsed = JSON.parse(raw) as Partial<BrowserSessionData>;
				if (parsed.version !== 1 || !Array.isArray(parsed.cookies)) return undefined;
				const cookies = parsed.cookies.filter(isValidCookie).slice(0, MAX_COOKIES);
				return {
					version: 1,
					savedAt: typeof parsed.savedAt === "number" ? parsed.savedAt : 0,
					cookies,
				};
			} catch {
				return undefined;
			}
		},

		save(slug, cookies) {
			if (!VALID_SLUG_RE.test(slug)) return;
			const file = fileFor(slug);
			const valid = cookies.filter(isValidCookie).slice(0, MAX_COOKIES);
			if (valid.length === 0) {
				rmSync(file, { force: true });
				return;
			}
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const payload: BrowserSessionData = {
				version: 1,
				savedAt: now(),
				cookies: valid,
			};
			const tmp = `${file}.tmp-${process.pid}`;
			writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
			renameSync(tmp, file);
		},

		clear(slug) {
			if (!VALID_SLUG_RE.test(slug)) return false;
			const file = fileFor(slug);
			if (!existsSync(file)) return false;
			rmSync(file, { force: true });
			return true;
		},

		hasData(slug) {
			if (!VALID_SLUG_RE.test(slug)) return false;
			return existsSync(fileFor(slug));
		},

		forgetBotWebsites(slug, websites) {
			if (websites.length === 0 || !VALID_SLUG_RE.test(slug)) return false;
			const loaded = this.load(slug);
			if (!loaded) return false;
			const kept = loaded.cookies.filter((cookie) => {
				const host = cookie.domain.replace(/^\.+/, "").toLowerCase();
				return !host || !hostMatchesWebsites(host, websites);
			});
			if (kept.length === loaded.cookies.length) return false;
			this.save(slug, kept);
			return true;
		},

		forgetWebsites(websites) {
			if (websites.length === 0) return;
			let entries: string[];
			try {
				entries = readdirSync(dir);
			} catch {
				return;
			}
			for (const name of entries) {
				if (!name.endsWith(".json")) continue;
				const slug = name.slice(0, -".json".length);
				this.forgetBotWebsites(slug, websites);
			}
		},
	};
}
