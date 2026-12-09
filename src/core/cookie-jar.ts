// Session cookies a Vault login leaves behind (vault-login.ts), per bot, in server memory only: never written to disk, a
// doc, a log or a tool result, and gone on restart (the bot signs in again). `web_fetch` sends them back on the same
// registrable domain, so "sign in, then read my orders page" works without the model ever holding the session.
// A domain is "signed in" only after a fill; other sites never get cookies stored, so web_fetch stays cookie-less there.
import { registrableDomain } from "./registrable-domain.ts";

/** One cookie as a site set it. */
type Cookie = {
	name: string;
	value: string;
	/** Host-only cookies match this exact host; a `Domain=` cookie matches it and its subdomains. */
	domain: string;
	hostOnly: boolean;
	path: string;
	secure: boolean;
	expiresAt: number | undefined;
};

/** Most cookies kept per bot (a misbehaving site cannot grow server memory without bound). */
const MAX_COOKIES_PER_BOT = 200;

/** The in-memory cookie jar shared by the Vault filler and `web_fetch`. */
export type CookieJar = {
	/** Mark `host`'s registrable domain as signed in for `bot`, so its cookies are kept. */
	signIn(bot: string, host: string): void;
	/** Whether `bot` has a session on `host`'s registrable domain. */
	signedIn(bot: string, host: string): boolean;
	/** The `Cookie` header for a request to `url`, or undefined when nothing applies. */
	header(bot: string, url: URL): string | undefined;
	/** Keep the `Set-Cookie` lines of a response from `url` (ignored on a domain that is not signed in). */
	store(bot: string, url: URL, setCookies: readonly string[]): void;
	/** Forget every session of `bot`'s on `host`'s registrable domain (e.g. the login was removed). */
	forget(bot: string, host: string): void;
	/** Forget every bot's session on `host`'s registrable domain (the owner removed or changed a login). */
	forgetEverywhere(host: string): void;
};

/** A fresh, empty jar; `now` decides cookie expiry. */
export function createCookieJar(now: () => number = Date.now): CookieJar {
	const jars = new Map<string, Cookie[]>();
	const sites = new Map<string, Set<string>>();
	const live = (bot: string): Cookie[] => {
		const t = now();
		const kept = (jars.get(bot) ?? []).filter((c) => c.expiresAt === undefined || c.expiresAt > t);
		jars.set(bot, kept);
		return kept;
	};
	return {
		signIn(bot, host) {
			const site = registrableDomain(host);
			if (!site) return;
			const set = sites.get(bot) ?? new Set<string>();
			set.add(site);
			sites.set(bot, set);
		},
		signedIn(bot, host) {
			const site = registrableDomain(host);
			return site !== undefined && (sites.get(bot)?.has(site) ?? false);
		},
		header(bot, url) {
			// A session never travels in clear text, whatever the cookie's own `Secure` flag says.
			if (url.protocol !== "https:") return undefined;
			const host = url.hostname.toLowerCase();
			const matching = live(bot).filter(
				(c) =>
					(c.hostOnly ? host === c.domain : host === c.domain || host.endsWith(`.${c.domain}`)) &&
					pathMatches(url.pathname, c.path) &&
					(!c.secure || url.protocol === "https:"),
			);
			if (matching.length === 0) return undefined;
			// RFC 6265 §5.4: longer paths first, so a site reading the first value gets the most specific cookie.
			matching.sort((a, b) => b.path.length - a.path.length);
			return matching.map((c) => `${c.name}=${c.value}`).join("; ");
		},
		store(bot, url, setCookies) {
			if (!this.signedIn(bot, url.hostname)) return;
			const host = url.hostname.toLowerCase();
			const cookies = live(bot);
			for (const line of setCookies) {
				const cookie = parseSetCookie(line, host, url.pathname, now());
				if (!cookie) continue;
				const at = cookies.findIndex(
					(c) => c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path,
				);
				if (at >= 0) cookies.splice(at, 1);
				if (cookie.expiresAt === undefined || cookie.expiresAt > now()) cookies.push(cookie);
			}
			if (cookies.length > MAX_COOKIES_PER_BOT)
				cookies.splice(0, cookies.length - MAX_COOKIES_PER_BOT);
		},
		forget(bot, host) {
			const site = registrableDomain(host);
			if (!site) return;
			sites.get(bot)?.delete(site);
			jars.set(
				bot,
				(jars.get(bot) ?? []).filter((c) => registrableDomain(c.domain) !== site),
			);
		},
		forgetEverywhere(host) {
			for (const bot of new Set([...jars.keys(), ...sites.keys()])) this.forget(bot, host);
		},
	};
}

/** RFC 6265 parsing, the parts a sign-in needs; a `Domain=` outside the response's registrable domain is refused. */
function parseSetCookie(
	line: string,
	host: string,
	requestPath: string,
	now: number,
): Cookie | undefined {
	const [pair = "", ...attributes] = line.split(";");
	const eq = pair.indexOf("=");
	if (eq <= 0) return undefined;
	const name = pair.slice(0, eq).trim();
	const value = pair.slice(eq + 1).trim();
	if (name === "") return undefined;
	let domain = host;
	let hostOnly = true;
	let cookiePath = defaultPath(requestPath);
	let secure = false;
	let expiresAt: number | undefined;
	let maxAgeSeen = false;
	for (const attribute of attributes) {
		const at = attribute.indexOf("=");
		const key = (at < 0 ? attribute : attribute.slice(0, at)).trim().toLowerCase();
		const val = at < 0 ? "" : attribute.slice(at + 1).trim();
		if (key === "domain" && val !== "") {
			const wanted = val.replace(/^\./, "").toLowerCase();
			const site = registrableDomain(host);
			if (!site || !(host === wanted || host.endsWith(`.${wanted}`)) || !wanted.endsWith(site))
				return undefined;
			domain = wanted;
			hostOnly = false;
		} else if (key === "path" && val.startsWith("/")) cookiePath = val;
		else if (key === "secure") secure = true;
		else if (key === "max-age" && /^-?\d+$/.test(val)) {
			expiresAt = now + Number(val) * 1000;
			maxAgeSeen = true;
		} else if (key === "expires" && !maxAgeSeen) {
			const t = Date.parse(val);
			if (!Number.isNaN(t)) expiresAt = t;
		}
	}
	return { name, value, domain, hostOnly, path: cookiePath, secure, expiresAt };
}

function defaultPath(requestPath: string): string {
	const last = requestPath.lastIndexOf("/");
	return last <= 0 ? "/" : requestPath.slice(0, last);
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
	if (requestPath === cookiePath) return true;
	if (!requestPath.startsWith(cookiePath)) return false;
	return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
}
