// The one check pi-bot can make about its own address before the owner starts Google setup (docs/google-design.md D5, §5
// "Pre-check", M10 Google slice A). Google's redirect-URI rule (checked 2026-12-01, §8
// developers.google.com/identity/protocols/oauth2/web-server#uri-validation): a redirect URI "must use the HTTPS scheme, not
// plain HTTP", "Hosts cannot be raw IP addresses", and its host must sit under a public suffix (only localhost is exempt,
// and the catalog keeps no loopback exception).
//
// What this decides OFFLINE (and so what it deliberately leaves to Google): an IP literal (v4 or v6), a private or
// machine-local name (`.local`, `.lan`, `.home`, `.internal`), and a single-label name are refused here, because each is
// decidable without the network. Everything else — a name under a suffix that is in fact public — is left alone: the real
// suffix list is Google's, and a wrong "no" would stop an owner whose address works.
//
// The answer is a tagged result, never a thrown error: the caller shows it as a setup step and keeps going with the rest.
// The words are plain (§4/§5: for non-technical users) and quote the address the owner typed, never a token.
import net from "node:net";

/** The suffixes that can never be a public name, whatever DNS says (RFC 6762 .local, and the usual home/business ones). */
const PRIVATE_SUFFIXES: readonly string[] = [".local", ".lan", ".home", ".internal"];

/** What the pre-check decided about pi-bot's own address. */
export type GoogleAddressCheck =
	/** Google accepts an https redirect to this address. `origin` is the normalized origin. */
	| { ok: true; origin: string }
	/** Google would refuse its redirect URI: `reason` is the rule, `message` the plain sentence the owner reads. */
	| { ok: false; reason: GoogleAddressProblem; message: string };

/** Why an address cannot be used for Google's redirect URI. */
export type GoogleAddressProblem =
	| "not-a-url"
	| "not-https"
	| "ip-address"
	| "private-name"
	| "single-label";

/** The sentence the guide shows for a refused address (§5: "Google only signs in to an https address with a public name. Yours is …"). */
export function googleAddressMessage(address: string): string {
	return `Google only signs in to an https address with a public name. Yours is ${addressLabel(address)}.`;
}

/**
 * An address as a sentence may show it (docs/google-design.md §5): itself, or a scrubbed label when it carries URL userinfo
 * (which may hold a password) or is not a URL at all. Exported so every line about an address — a setup step, the doctor's
 * own header — uses the one rule.
 */
export function addressLabel(address: string): string {
	if (address === "") return "not set";
	try {
		const url = new URL(address);
		if (url.username !== "" || url.password !== "") return "an address with a username or password";
		return address;
	} catch {
		return address.includes("@") ? "not a valid address" : address;
	}
}

/**
 * Whether pi-bot's own origin (`https://bot.example.com`, as the request's Origin carries it) can receive Google's
 * redirect. Pure: the clock, the network and the store play no part.
 */
export function checkGoogleAddress(address: string): GoogleAddressCheck {
	let url: URL;
	try {
		url = new URL(address);
	} catch {
		return refuse("not-a-url", address);
	}
	if (url.protocol !== "https:") return refuse("not-https", address);
	// A userinfo password in a published address is not an address Google could redirect to, and it is a secret in a URL.
	if (url.username !== "" || url.password !== "") return refuse("not-a-url", address);
	// `new URL().hostname` keeps IPv6 in brackets; `net.isIP` wants it bare.
	const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (host === "" || net.isIP(host) !== 0) return refuse("ip-address", address);
	// A trailing dot is the same name to DNS ("pibot.local." is pibot.local): refuse it as the name it is.
	const bare = host.endsWith(".") ? host.slice(0, -1) : host;
	for (const suffix of PRIVATE_SUFFIXES)
		if (bare === suffix.slice(1) || bare.endsWith(suffix)) return refuse("private-name", address);
	// A single label ("pibot") is a name DNS only resolves inside a search domain: never a public name.
	if (!bare.includes(".")) return refuse("single-label", address);
	return { ok: true, origin: url.origin };
}

function refuse(reason: GoogleAddressProblem, address: string): GoogleAddressCheck {
	return { ok: false, reason, message: googleAddressMessage(address) };
}
