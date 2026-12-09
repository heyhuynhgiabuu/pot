// Google's refusals as pi-bot's own words (docs/google-design.md §5 "Errors in plain words", M10 Google slice A): one table,
// each row asserted against the exact sentence §5 gives, and every unmatched code falling through to the existing status.
// Pure: no network. The "fake issuer" half of each row lives in test/google-oauth.test.ts, where a real sign-in and refresh
// produce the codes this table maps.
import assert from "node:assert/strict";
import test from "node:test";
import {
	GOOGLE_CANCEL_TEXT,
	GOOGLE_CLIENT_MISSING_TEXT,
	GOOGLE_DELETED_CLIENT_TEXT,
	GOOGLE_INVALID_CLIENT_TEXT,
	GOOGLE_SIGN_IN_AGAIN_TEXT,
	googleApiFailure,
	googleOAuthFailure,
	googleTurnOnAppText,
} from "../src/shared/google-errors.ts";

const ACTIVATION =
	"https://console.developers.google.com/apis/api/gmailmcp.googleapis.com/overview?project=1";

test("the §5 sentences are the design's, word for word", () => {
	assert.equal(GOOGLE_CANCEL_TEXT, "You pressed Cancel on Google. Try again.");
	assert.equal(
		GOOGLE_INVALID_CLIENT_TEXT,
		"The Google client secret is wrong or was changed — set up Google again.",
	);
	assert.equal(
		GOOGLE_DELETED_CLIENT_TEXT,
		"The Google client was deleted. Restore it in Google within 30 days, or set up Google again.",
	);
	assert.equal(GOOGLE_SIGN_IN_AGAIN_TEXT, "Sign in to Google again");
	assert.equal(googleTurnOnAppText("Gmail"), "Turn on Gmail in Google");
	assert.equal(GOOGLE_CLIENT_MISSING_TEXT, "Set up Google first: add your client ID and secret.");
});

test("the OAuth rows: cancel, the client (setup), a dead sign-in on refresh, and everything else unchanged", () => {
	assert.deepEqual(googleOAuthFailure("access_denied", "authorize"), {
		kind: "cancel",
		message: GOOGLE_CANCEL_TEXT,
	});
	assert.deepEqual(googleOAuthFailure("access_denied", "exchange"), {
		kind: "cancel",
		message: GOOGLE_CANCEL_TEXT,
	});
	assert.deepEqual(googleOAuthFailure("invalid_client", "exchange"), {
		kind: "setup",
		code: "invalid_client",
		message: GOOGLE_INVALID_CLIENT_TEXT,
	});
	assert.deepEqual(googleOAuthFailure("invalid_client", "refresh"), {
		kind: "setup",
		code: "invalid_client",
		message: GOOGLE_INVALID_CLIENT_TEXT,
	});
	assert.deepEqual(googleOAuthFailure("deleted_client", "refresh"), {
		kind: "setup",
		code: "deleted_client",
		message: GOOGLE_DELETED_CLIENT_TEXT,
	});
	// `invalid_grant` means a dead sign-in only on a REFRESH (§5's row); in the exchange it is a bad code, not a grant.
	assert.deepEqual(googleOAuthFailure("invalid_grant", "refresh"), {
		kind: "sign-in-again",
		message: GOOGLE_SIGN_IN_AGAIN_TEXT,
	});
	// Anything the table does not name keeps the caller's existing status, in any phase.
	for (const code of [
		"invalid_grant",
		"server_error",
		"unauthorized_client",
		"redirect_uri_mismatch",
		"",
	])
		for (const phase of ["authorize", "exchange", "refresh"] as const)
			if (code === "invalid_grant" && phase === "refresh") continue;
			else
				assert.deepEqual(
					googleOAuthFailure(code, phase),
					{ kind: "unchanged" },
					`${code} ${phase}`,
				);
});

test("the API row: a 403 SERVICE_DISABLED with an activationUrl is 'Turn on <app> in Google'", () => {
	// Google's own error shape (developers.google.com/…/understand-errors, §8): the reason nested in details.
	const body = JSON.stringify({
		error: {
			code: 403,
			message: "Gmail MCP API has not been used in project 1 before or it is disabled.",
			status: "PERMISSION_DENIED",
			details: [
				{
					"@type": "type.googleapis.com/google.rpc.ErrorInfo",
					reason: "SERVICE_DISABLED",
					metadata: { activationUrl: ACTIVATION },
				},
			],
		},
	});
	assert.deepEqual(googleApiFailure({ status: 403, body, app: "Gmail" }), {
		kind: "turn-on-app",
		app: "Gmail",
		activationUrl: ACTIVATION,
		message: "Turn on Gmail in Google",
	});
	// The MCP servers' 403 shape is undocumented (§8 "Still unconfirmed"), so a flat body matches too — and so does the
	// snake_case spelling.
	for (const flat of [
		JSON.stringify({ status: "SERVICE_DISABLED", activationUrl: ACTIVATION }),
		JSON.stringify({ error: "SERVICE_DISABLED", activation_url: ACTIVATION }),
	]) {
		const row = googleApiFailure({ status: 403, body: flat, app: "Calendar" });
		assert.equal(row.kind, "turn-on-app", flat);
		if (row.kind !== "turn-on-app") throw new Error("unreachable");
		assert.equal(row.activationUrl, ACTIVATION);
		assert.equal(row.message, "Turn on Calendar in Google");
	}
});

test("a URL on a host that is not Google's is dropped: a copied shape does not become a button", () => {
	// Google's own activation pages are on console.cloud.google.com / console.developers.google.com: under google.com.
	for (const url of [
		"https://console.cloud.google.com/apis/api/gmailmcp.googleapis.com/overview",
		"https://console.developers.google.com/apis/api/gmailmcp.googleapis.com/overview",
		"https://google.com/apis/enable",
		"https://gmailmcp.googleapis.com/enable",
	]) {
		const row = googleApiFailure({
			status: 403,
			body: JSON.stringify({ reason: "SERVICE_DISABLED", activationUrl: url }),
			app: "Gmail",
		});
		assert.equal(row.kind, "turn-on-app", url);
		if (row.kind !== "turn-on-app") throw new Error("unreachable");
		assert.equal(row.activationUrl, url);
	}
	// Anywhere else is not Google, whatever the key and the reason say: the row falls back to the app's own status.
	for (const url of [
		"https://evil.example/apis/enable",
		"https://google.com.evil.example/apis/enable",
		"https://notgoogle.com/apis/enable",
		"https://googleapis.com.evil.example/enable",
		"https://accounts.google.com@evil.example/enable",
	]) {
		const row = googleApiFailure({
			status: 403,
			body: JSON.stringify({ reason: "SERVICE_DISABLED", activationUrl: url }),
			app: "Gmail",
		});
		assert.equal(row.kind, "unchanged", url);
	}
});

test("everything else falls back to the existing status: no SERVICE_DISABLED, another status, no URL, a non-https URL", () => {
	const failed = (body: string, status = 403) =>
		googleApiFailure({ status, body, app: "Gmail" }).kind === "unchanged";
	// Another status: only a 403 is the row.
	assert.equal(
		failed(JSON.stringify({ reason: "SERVICE_DISABLED", activationUrl: ACTIVATION }), 401),
		true,
	);
	assert.equal(
		failed(JSON.stringify({ reason: "SERVICE_DISABLED", activationUrl: ACTIVATION }), 500),
		true,
	);
	// A 403 that is not SERVICE_DISABLED (a missing scope, a refusal): the app's own status stays.
	assert.equal(
		failed(
			JSON.stringify({
				error: { status: "PERMISSION_DENIED", reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" },
			}),
		),
		true,
	);
	// A disabled service Google gave no (or a non-https) activation URL for: nothing to open, so nothing to say.
	assert.equal(failed(JSON.stringify({ reason: "SERVICE_DISABLED" })), true);
	assert.equal(
		failed(
			JSON.stringify({ reason: "SERVICE_DISABLED", activationUrl: "http://console.example/x" }),
		),
		true,
	);
	assert.equal(
		failed(JSON.stringify({ reason: "SERVICE_DISABLED", activationUrl: "javascript:alert(1)" })),
		true,
	);
	// A body that is not JSON at all (Google's HTML error page) is the app's own status.
	assert.equal(failed("<html><body>403 Forbidden</body></html>"), true);
	assert.equal(failed(""), true);
});

test("a body's text never travels: only Google's own https activationUrl leaves the table", () => {
	const secretish = "CANARY-secret-9f3a";
	const body = JSON.stringify({
		error: {
			code: 403,
			message: `${secretish} was in the request`,
			status: "PERMISSION_DENIED",
			details: [
				{
					reason: "SERVICE_DISABLED",
					metadata: { activationUrl: ACTIVATION, token: secretish },
				},
			],
		},
	});
	const row = googleApiFailure({ status: 403, body, app: "Gmail" });
	const text = JSON.stringify(row);
	assert.equal(text.includes(secretish), false);
	assert.equal(text.includes("was in the request"), false);
});
