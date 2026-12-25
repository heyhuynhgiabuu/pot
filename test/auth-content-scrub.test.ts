// Unit tests and EN/VI golden corpus for `src/core/auth-content-scrub.ts` (PR 1a).
import assert from "node:assert/strict";
import test from "node:test";
import {
	AUTH_CREDENTIAL_REDACTED,
	AUTH_LINK_REDACTED,
	OTP_REDACTED,
	scrubAuthHeaders,
	scrubAuthJson,
	scrubAuthText,
} from "../src/core/auth-content-scrub.ts";

test("scrubAuthText scrubs EN and VI context-anchored OTP codes (same-line and multiline)", () => {
	const cases: [string, string][] = [
		["Your verification code is 482910.", `Your verification code is ${OTP_REDACTED}.`],
		["OTP: 482 910 (valid for 5 min)", `OTP: ${OTP_REDACTED} (valid for 5 min)`],
		["Security code: G-829104", `Security code: ${OTP_REDACTED}`],
		["One-time passcode: 482-910", `One-time passcode: ${OTP_REDACTED}`],
		["Your login code is K9X4M2.", `Your login code is ${OTP_REDACTED}.`],
		["2FA code: A7B2-C9D4", `2FA code: ${OTP_REDACTED}`],
		[
			"Your verification code is:\n\n482 910\nDo not share it.",
			`Your verification code is:\n\n${OTP_REDACTED}\nDo not share it.`,
		],
		["Mã xác thực của bạn là 482910.", `Mã xác thực của bạn là ${OTP_REDACTED}.`],
		["Ma xac minh: 123 456", `Ma xac minh: ${OTP_REDACTED}`],
		["Mã đăng nhập OTP là 998877", `Mã đăng nhập OTP là ${OTP_REDACTED}`],
		["Mã bảo mật:\n654321", `Mã bảo mật:\n${OTP_REDACTED}`],
		[
			"G-829104 is your Google verification code.",
			`${OTP_REDACTED} is your Google verification code.`,
		],
		["482910 is your verification code.", `${OTP_REDACTED} is your verification code.`],
		["482 910 là mã xác thực của bạn.", `${OTP_REDACTED} là mã xác thực của bạn.`],
	];

	for (const [input, expected] of cases) {
		assert.equal(scrubAuthText(input), expected, `mismatch for input: ${JSON.stringify(input)}`);
	}
});

test("scrubAuthText skips lowercase words before an OTP code on the same line", () => {
	const input = "Your verification code for phase2a is 482910.";
	assert.equal(scrubAuthText(input), `Your verification code for phase2a is ${OTP_REDACTED}.`);
});

test("scrubAuthText scrubs password-reset, magic-login, Firebase, and redirect-wrapped auth URLs", () => {
	const urls = [
		"https://example.com/reset-password?token=abc12345xyz",
		"https://app.example.com/auth/magic?code=xyz98765",
		"https://accounts.example.com/action?mode=resetPassword&oobCode=AbCdEf123456",
		"https://example.com/verify-email/a1b2c3d4e5f6g7h8i9",
		"https://example.com/login?token=secretToken987654",
		"https://sendgrid.example.net/ls/click?url=https%3A%2F%2Fapp.example.com%2Freset-password%3Ftoken%3Dabc12345",
		"https://safelinks.example.com/track?target=https%253A%252F%252Fapp.example.com%252Fauth%252Fcallback%253Fcode%253Dxyz987",
		"https://app.example.com/login?foo=1&amp;token=secret123456",
		"https://app.example.com/login#token=abcdef123456",
	];
	for (const url of urls) {
		assert.equal(
			scrubAuthText(`Click here: ${url}.`),
			`Click here: ${AUTH_LINK_REDACTED}.`,
			`expected auth URL to be scrubbed: ${url}`,
		);
	}
});

test("scrubAuthText scrubs embedded raw credentials and PEM private keys", () => {
	const pem =
		"-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEF\n-----END PRIVATE KEY-----";
	assert.equal(scrubAuthText(`Key:\n${pem}`), `Key:\n${AUTH_CREDENTIAL_REDACTED}`);
	assert.equal(
		scrubAuthText("Authorization: Bearer abcdefghijklmnopqrstuvwx123456"),
		`Authorization: Bearer ${AUTH_CREDENTIAL_REDACTED}`,
	);
	assert.equal(
		scrubAuthText("postgres://alice:supersecret@db.example.com/app"),
		`postgres://${AUTH_CREDENTIAL_REDACTED}@db.example.com/app`,
	);
	assert.equal(
		scrubAuthText("Token sk-proj_1234567890abcdef1234567890"),
		`Token ${AUTH_CREDENTIAL_REDACTED}`,
	);
	assert.equal(
		scrubAuthText("JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc1234567890"),
		`JWT ${AUTH_CREDENTIAL_REDACTED}`,
	);
});

test("scrubAuthText has zero false positives on ordinary IDs, timestamps, ZIP codes, and normal URLs", () => {
	const safe = [
		"Order #482910 confirmed for 1.500.000 VND.",
		"Invoice 123456 paid on 2026-12-25.",
		"Đơn hàng 482910 đã giao thành công.",
		"Mã đơn hàng: 482910 — vận đơn 998877.",
		"Tracking PROJ-4829 updated at 1735142400.",
		"Ship to San Francisco, CA 94107.",
		"Issue link: https://github.com/org/repo/issues/123456",
		"Doc: https://docs.google.com/document/d/1a2b3c4d5e6f/edit",
		"Meeting: https://meet.google.com/abc-defg-hij",
		"Unsubscribe: https://example.com/unsubscribe?id=482910",
		"Share: https://example.com/share?id=abc123456",
		"Order 482910 — contact support if your verification code fails.",
	];
	for (const line of safe) {
		assert.equal(scrubAuthText(line), line, `unexpected scrub on safe text: ${line}`);
	}
});

test("scrubAuthHeaders redacts sensitive auth headers while preserving non-auth headers", () => {
	const cleaned = scrubAuthHeaders({
		"content-type": "application/json",
		"set-cookie": "sid=supersecret; HttpOnly",
		authorization: "Bearer secret-token-value-1234567890",
		"x-api-key": "k_live_123",
		"x-csrf-token": "csrf_xyz",
		"x-request-id": "req-482910",
		location: "https://app.example.com/reset-password?token=abc123456",
	});
	assert.equal(cleaned["content-type"], "application/json");
	assert.equal(cleaned["set-cookie"], AUTH_CREDENTIAL_REDACTED);
	assert.equal(cleaned.authorization, AUTH_CREDENTIAL_REDACTED);
	assert.equal(cleaned["x-api-key"], AUTH_CREDENTIAL_REDACTED);
	assert.equal(cleaned["x-csrf-token"], AUTH_CREDENTIAL_REDACTED);
	assert.equal(cleaned["x-request-id"], "req-482910");
	assert.equal(cleaned.location, AUTH_LINK_REDACTED);
});

test("scrubAuthJson handles numeric OTPs and credential keys while preserving pagination tokens and status codes", () => {
	const input = {
		code: 200,
		id: 482910,
		next_page_token: "ey_next_page_cursor_12345",
		pageToken: "CAEQARoBMg==",
		cursor: "c_99887766",
		otp: 482910,
		verification_code: "482 910",
		access_token: "ya29.secret_access_token",
		message: "Mã xác thực: 654321 — https://app.example.com/magic-link?token=xyz98765",
	};
	const { value, changed } = scrubAuthJson(input);
	assert.equal(changed, true);
	const out = value as Record<string, unknown>;
	assert.equal(out.code, 200);
	assert.equal(out.id, 482910);
	assert.equal(out.next_page_token, "ey_next_page_cursor_12345");
	assert.equal(out.pageToken, "CAEQARoBMg==");
	assert.equal(out.cursor, "c_99887766");
	assert.equal(out.otp, OTP_REDACTED);
	assert.equal(out.verification_code, OTP_REDACTED);
	assert.equal(out.access_token, AUTH_CREDENTIAL_REDACTED);
	assert.equal(out.message, `Mã xác thực: ${OTP_REDACTED} — ${AUTH_LINK_REDACTED}`);

	const unchanged = scrubAuthJson({ code: 200, id: 482910, next_page_token: "p2" });
	assert.equal(unchanged.changed, false);
});
