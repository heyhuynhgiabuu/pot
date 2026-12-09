// The Google pre-check (docs/google-design.md D5, §5 "Pre-check", M10 Google slice A): pi-bot's own address must be https,
// not a raw IP, and not a private or single-label name — the rules Google published for a redirect URI (read 2026-12-01,
// §8), decided offline, with the plain sentence §5 gives. Pure: no network, no clock, no store.
import assert from "node:assert/strict";
import test from "node:test";
import {
	checkGoogleAddress,
	type GoogleAddressProblem,
	googleAddressMessage,
} from "../src/core/google-address.ts";

const YES = "Google only signs in to an https address with a public name.";

test("a public https origin passes, and comes back as its origin", () => {
	for (const address of [
		"https://bot.example.com",
		"https://pibot.acme.co.uk",
		"https://pibot.tail1a2b3c.ts.net",
	]) {
		const check = checkGoogleAddress(address);
		assert.deepEqual(check, { ok: true, origin: address }, address);
	}
	// A path or a port is not part of the decision, and the answer is the origin alone.
	assert.deepEqual(checkGoogleAddress("https://bot.example.com:8443/app?x=1#y"), {
		ok: true,
		origin: "https://bot.example.com:8443",
	});
});

test("an address Google would refuse is refused here, with the rule and the §5 sentence", () => {
	const cases: [string, GoogleAddressProblem][] = [
		["", "not-a-url"],
		["not a url", "not-a-url"],
		["http://bot.example.com", "not-https"],
		["http://127.0.0.1:8787", "not-https"],
		["https://user:pw@bot.example.com", "not-a-url"],
		// Raw IP literals, v4 and v6, public or not: "Hosts cannot be raw IP addresses" (D5, §8).
		["https://93.184.216.34", "ip-address"],
		["https://127.0.0.1:8787", "ip-address"],
		["https://10.0.0.5", "ip-address"],
		["https://[::1]", "ip-address"],
		["https://[2606:2800:220:1:248:1893:25c8:1946]", "ip-address"],
		// Private or machine-local names.
		["https://pibot.local", "private-name"],
		["https://pibot.local.", "private-name"],
		["https://mac.lan", "private-name"],
		["https://nas.home", "private-name"],
		["https://box.internal", "private-name"],
		["https://local", "private-name"],
		// A single label only resolves inside a search domain: never a public name.
		["https://pibot", "single-label"],
	];
	for (const [address, reason] of cases) {
		const check = checkGoogleAddress(address);
		assert.equal(check.ok, false, address);
		if (check.ok) throw new Error("unreachable");
		assert.equal(check.reason, reason, address);
		assert.equal(check.message, googleAddressMessage(address), address);
	}
});

test("userinfo is never echoed: a password in the address is scrubbed from every message", () => {
	const cases: [string, GoogleAddressProblem][] = [
		["https://alice:CANARY-PW@bot.example.com", "not-a-url"],
		["http://alice:CANARY-PW@127.0.0.1:8787", "not-https"],
		["https://alice:CANARY-PW@bad host", "not-a-url"],
		["https://:CANARY-PW@bot.example.com", "not-a-url"],
	];
	for (const [address, reason] of cases) {
		const check = checkGoogleAddress(address);
		assert.equal(check.ok, false, address);
		if (check.ok) throw new Error("unreachable");
		assert.equal(check.reason, reason, address);
		assert.equal(check.message, googleAddressMessage(address), address);
		assert.equal(check.message.includes("CANARY-PW"), false, address);
		assert.equal(check.message.includes("alice"), false, address);
	}
});

test("the sentence is the design's, quotes the address, and says so when there is none", () => {
	assert.equal(
		googleAddressMessage("http://127.0.0.1:8787"),
		`${YES} Yours is http://127.0.0.1:8787.`,
	);
	assert.equal(googleAddressMessage(""), `${YES} Yours is not set.`);
	// A name that only LOOKS private is left to Google: the suffix list is Google's, and a wrong "no" would block an owner
	// whose address works (§5: "refuses what is decidable offline … and leaves anything else to Google").
	for (const address of [
		"https://notlocal.example",
		"https://local.example.com",
		"https://in.home.arpa",
	])
		assert.equal(checkGoogleAddress(address).ok, true, address);
});
