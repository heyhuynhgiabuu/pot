// Unit tests for `externalBrowserLinkUrl` (web/src/browser-link.ts): plain left-clicks on external http/https links
// open in the Live Browser Side Pane, while modifier clicks, downloads, mailto:, and same-origin app routes stay native.
import assert from "node:assert/strict";
import test from "node:test";
import { externalBrowserLinkUrl } from "../../web/src/browser-link.ts";

const base = {
	hasDownload: false,
	button: 0,
	metaKey: false,
	ctrlKey: false,
	shiftKey: false,
	altKey: false,
	defaultPrevented: false,
	pageOrigin: "http://127.0.0.1:8787",
};

test("externalBrowserLinkUrl intercepts plain left-clicks on external http/https links only", () => {
	assert.equal(
		externalBrowserLinkUrl({ ...base, href: "https://example.com/docs?q=1" }),
		"https://example.com/docs?q=1",
	);
	assert.equal(
		externalBrowserLinkUrl({ ...base, href: "http://github.com/login" }),
		"http://github.com/login",
	);

	// Modifier clicks & non-primary buttons keep native browser behavior.
	assert.equal(
		externalBrowserLinkUrl({ ...base, href: "https://example.com", metaKey: true }),
		null,
	);
	assert.equal(
		externalBrowserLinkUrl({ ...base, href: "https://example.com", ctrlKey: true }),
		null,
	);
	assert.equal(
		externalBrowserLinkUrl({ ...base, href: "https://example.com", shiftKey: true }),
		null,
	);
	assert.equal(
		externalBrowserLinkUrl({ ...base, href: "https://example.com", altKey: true }),
		null,
	);
	assert.equal(externalBrowserLinkUrl({ ...base, href: "https://example.com", button: 1 }), null);
	assert.equal(
		externalBrowserLinkUrl({ ...base, href: "https://example.com", defaultPrevented: true }),
		null,
	);

	// Downloads, non-http schemes, and same-origin app routes are never intercepted.
	assert.equal(
		externalBrowserLinkUrl({ ...base, href: "https://example.com/a.pdf", hasDownload: true }),
		null,
	);
	assert.equal(externalBrowserLinkUrl({ ...base, href: "mailto:hi@example.com" }), null);
	assert.equal(externalBrowserLinkUrl({ ...base, href: "javascript:alert(1)" }), null);
	assert.equal(
		externalBrowserLinkUrl({ ...base, href: "/api/bots/pi/library/file?path=a.txt" }),
		null,
	);
	assert.equal(externalBrowserLinkUrl({ ...base, href: "#/settings/models" }), null);
	assert.equal(externalBrowserLinkUrl({ ...base, href: "http://127.0.0.1:8787/share/abc" }), null);
});
