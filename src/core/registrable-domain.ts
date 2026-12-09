// Domain binding for Vault logins (owner decision D1, point 3): a login is filled only on a page whose host has the same
// registrable domain ("eTLD+1") as one of its websites — `mail.google.com` and `accounts.google.com` share `google.com`;
// `google.com.evil.test` does not. Built in, no dependency, and FAIL CLOSED: when unsure, a host's registrable domain is
// taken one label LONGER, so two strangers' sites are never one site (the cost is a login that must list one more host).
//  - a listed multi-label public suffix (`co.uk`, `github.io`, `myshopify.com`…) adds one label to it;
//  - an unlisted 2-letter country code whose second label is a generic one (`com.pk`, `ac.xx`, `gob.xx`…) is treated as
//    a public suffix too, so `evil.com.pk` and `bank.com.pk` stay apart;
//  - under a cloud suffix where every customer has a whole subtree (`*.amazonaws.com`, `*.cloudfront.net`) only the exact
//    host counts.
import net from "node:net";

/** Second labels that make an unlisted 2-letter country code a two-label public suffix (`com.pk`, `ac.xx`). */
const GENERIC_SECOND_LABELS = new Set(
	"com co net org gov edu ac or ne go gob web mil nom ltd plc sch".split(" "),
);

/**
 * Real sites that the generic-second-label rule would wrongly call a public suffix (`web.de` is a mail provider, not a
 * registry). Any other such site needs every address it signs in on listed in the login (docs/design.md "Vault").
 */
const NOT_PUBLIC_SUFFIXES = new Set(["web.de"]);

/** Cloud suffixes whose customers each own a whole subtree: only the exact host is a site. */
const EXACT_HOST_SUFFIXES = ["amazonaws.com", "cloudfront.net"];

/** Public suffixes with more than one label (ccTLD second levels and shared hosting platforms). */
const MULTI_LABEL_SUFFIXES = new Set([
	"uk.com",
	"eu.com",
	"us.com",
	"co.com",
	"de.com",
	"myshopify.com",
	"pythonanywhere.com",
	"azureedge.net",
	// country second levels
	"co.uk",
	"org.uk",
	"ac.uk",
	"gov.uk",
	"me.uk",
	"ltd.uk",
	"plc.uk",
	"net.uk",
	"sch.uk",
	"com.au",
	"net.au",
	"org.au",
	"edu.au",
	"gov.au",
	"id.au",
	"co.nz",
	"org.nz",
	"net.nz",
	"govt.nz",
	"ac.nz",
	"co.jp",
	"ne.jp",
	"or.jp",
	"ac.jp",
	"go.jp",
	"gr.jp",
	"co.kr",
	"or.kr",
	"ne.kr",
	"go.kr",
	"ac.kr",
	"com.vn",
	"net.vn",
	"org.vn",
	"edu.vn",
	"gov.vn",
	"info.vn",
	"biz.vn",
	"name.vn",
	"pro.vn",
	"health.vn",
	"ac.vn",
	"int.vn",
	"id.vn",
	"io.vn",
	"com.cn",
	"net.cn",
	"org.cn",
	"gov.cn",
	"edu.cn",
	"com.hk",
	"org.hk",
	"net.hk",
	"edu.hk",
	"gov.hk",
	"com.tw",
	"org.tw",
	"net.tw",
	"edu.tw",
	"gov.tw",
	"com.sg",
	"org.sg",
	"net.sg",
	"edu.sg",
	"gov.sg",
	"com.my",
	"org.my",
	"net.my",
	"edu.my",
	"gov.my",
	"co.th",
	"or.th",
	"in.th",
	"ac.th",
	"go.th",
	"co.id",
	"or.id",
	"web.id",
	"ac.id",
	"go.id",
	"com.ph",
	"org.ph",
	"net.ph",
	"edu.ph",
	"gov.ph",
	"co.in",
	"net.in",
	"org.in",
	"firm.in",
	"gen.in",
	"ind.in",
	"ac.in",
	"edu.in",
	"gov.in",
	"com.br",
	"net.br",
	"org.br",
	"gov.br",
	"edu.br",
	"com.ar",
	"com.mx",
	"org.mx",
	"gob.mx",
	"com.co",
	"com.pe",
	"com.tr",
	"org.tr",
	"gov.tr",
	"co.za",
	"org.za",
	"gov.za",
	"ac.za",
	"co.il",
	"org.il",
	"ac.il",
	"gov.il",
	"com.ua",
	"org.ua",
	"com.pl",
	"com.ru",
	"com.es",
	"com.pt",
	"com.gr",
	"co.at",
	"or.at",
	"com.sa",
	"com.eg",
	"com.ng",
	"co.ke",
	// shared hosting: every customer gets a subdomain, so each subdomain is its own site
	"github.io",
	"gitlab.io",
	"pages.dev",
	"workers.dev",
	"vercel.app",
	"netlify.app",
	"herokuapp.com",
	"firebaseapp.com",
	"web.app",
	"appspot.com",
	"azurewebsites.net",
	"blogspot.com",
	"wordpress.com",
	"glitch.me",
	"fly.dev",
	"onrender.com",
	"repl.co",
	"ngrok.io",
	"ngrok-free.app",
	"translate.goog",
]);

/** The registrable domain of `host` (lowercase, no trailing dot): an IP address is its own; undefined for a bare suffix. */
export function registrableDomain(rawHost: string): string | undefined {
	const host = rawHost
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.+$/, "");
	if (host === "") return undefined;
	if (net.isIP(host) !== 0) return host;
	const labels = host.split(".");
	if (labels.some((label) => label === "")) return undefined;
	if (labels.length < 2) return undefined;
	for (const suffix of EXACT_HOST_SUFFIXES) {
		if (host === suffix) return undefined;
		if (host.endsWith(`.${suffix}`)) return host;
	}
	// Longest listed suffix wins: `alice.github.io` -> suffix `github.io` -> registrable `alice.github.io`.
	for (let take = Math.min(labels.length - 1, 3); take >= 2; take--) {
		const suffix = labels.slice(-take).join(".");
		if (MULTI_LABEL_SUFFIXES.has(suffix)) return labels.slice(-(take + 1)).join(".");
	}
	if (MULTI_LABEL_SUFFIXES.has(host)) return undefined;
	const [second = "", tld = ""] = labels.slice(-2);
	if (
		tld.length === 2 &&
		GENERIC_SECOND_LABELS.has(second) &&
		!NOT_PUBLIC_SUFFIXES.has(`${second}.${tld}`)
	)
		return labels.length > 2 ? labels.slice(-3).join(".") : undefined;
	return labels.slice(-2).join(".");
}

/**
 * Whether a page on `pageHost` may receive a login saved for `websites`: the page's registrable domain equals one
 * website's registrable domain (so the page host ends with it). An IP address matches only itself.
 */
export function hostMatchesWebsites(pageHost: string, websites: readonly string[]): boolean {
	const page = registrableDomain(pageHost);
	if (page === undefined) return false;
	return websites.some((website) => registrableDomain(website) === page);
}
