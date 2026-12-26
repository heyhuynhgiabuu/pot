// Unit tests and EN/VI golden corpus for `src/core/outbound-pii.ts` and `src/web/app-approval.ts` (PR 1b).
import assert from "node:assert/strict";
import test from "node:test";
import {
	argsOutboundSensitive,
	detectOutboundSensitive,
	redactOutboundArgs,
} from "../src/core/outbound-pii.ts";
import { looksLikeSecret } from "../src/core/secret-guard.ts";
import { appApproval } from "../src/web/app-approval.ts";

test("detectOutboundSensitive catches EN and VI PII and money transfers", () => {
	const cases: [string, string | undefined, "outbound-pii" | "outbound-money", string][] = [
		["CVV: 842", undefined, "outbound-pii", "a card security code"],
		["842", "cvc", "outbound-pii", "a card security code"],
		["Mã bảo mật thẻ là 1234", undefined, "outbound-pii", "a card security code"],
		["Số CCCD của tôi là 079201012345", undefined, "outbound-pii", "a national ID"],
		["079201012345", "cccd", "outbound-pii", "a national ID"],
		["SSN: 123-45-6789", undefined, "outbound-pii", "a national ID"],
		["Passport: C12345678", undefined, "outbound-pii", "a passport number"],
		["Hộ chiếu của tôi là B9876543", undefined, "outbound-pii", "a passport number"],
		["DE89370400440532013000", undefined, "outbound-pii", "a bank account number"],
		["STK 19034567890123 Techcombank", undefined, "outbound-pii", "a bank account number"],
		["19034567890123", "stk", "outbound-pii", "a bank account number"],
		["Gọi mình số 0901 234 567 nhé", undefined, "outbound-pii", "a phone number"],
		["Reach me at +1 (415) 555-0199", undefined, "outbound-pii", "a phone number"],
		["0901234567", "phone", "outbound-pii", "a phone number"],
		[
			"123/4A đường Nguyễn Thị Minh Khai, P. Bến Nghé, Q.1",
			undefined,
			"outbound-pii",
			"a street address",
		],
		["My home address is 742 Evergreen Terrace", undefined, "outbound-pii", "a street address"],
		["742 Evergreen St, Apt 4B", undefined, "outbound-pii", "a street address"],
		["Địa chỉ giao hàng: 45 Lê Lợi, Quận 1", undefined, "outbound-pii", "a street address"],
		["123 Main St", "address", "outbound-pii", "a street address"],
		["Please transfer $500 to Bob", undefined, "outbound-money", "a payment or money transfer"],
		[
			"Chuyển khoản 2.500.000 VND cho Nam",
			undefined,
			"outbound-money",
			"a payment or money transfer",
		],
		["500", "transfer_amount", "outbound-money", "a payment or money transfer"],
		["Please review the SSN policy.\nSSN: 123-45-6789", undefined, "outbound-pii", "a national ID"],
		[
			"Re: wire transfer\n\nPlease wire transfer $50,000 to Bob",
			undefined,
			"outbound-money",
			"a payment or money transfer",
		],
		["Regarding CCCD question:\nCCCD: 079201012345", undefined, "outbound-pii", "a national ID"],
		[
			"Bank account setup:\nBank account: 19034567890123",
			undefined,
			"outbound-pii",
			"a bank account number",
		],
		[
			"Ref AB12ABCDEFGHIJKLM -> DE89370400440532013000",
			undefined,
			"outbound-pii",
			"a bank account number",
		],
	];

	for (const [text, key, kind, category] of cases) {
		const hit = detectOutboundSensitive(text, key);
		assert.deepEqual(
			hit,
			{ kind, category },
			`expected {${kind}, ${category}} for text=${JSON.stringify(text)} key=${JSON.stringify(key)}`,
		);
	}
});

test("detectOutboundSensitive has zero false positives on timestamps, IDs, benign prices, and ordinary prose", () => {
	const safe: [string, string | undefined][] = [
		["1735142400", "timestamp"],
		["1735142400000", "updatedAt"],
		["550e8400-e29b-41d4-a716-446655440000", "id"],
		["Order #4829109912 confirmed", "note"],
		["Buy milk 50k", "title"],
		["Invoice #1234 $20 review", "subject"],
		["We talked about Wall Street trends today.", "body"],
		["Cuộc họp ở phường rất tốt.", "body"],
		["200", "status"],
		["PROJ-4829", "issue"],
		["1024", "cid"],
	];
	for (const [text, key] of safe) {
		assert.equal(
			detectOutboundSensitive(text, key),
			undefined,
			`unexpected hit for text=${JSON.stringify(text)} key=${JSON.stringify(key)}`,
		);
	}
});

test("secret-guard.ts continues permitting phone numbers and addresses in memory", () => {
	assert.equal(looksLikeSecret("My phone is 0901234567"), undefined);
	assert.equal(looksLikeSecret("Address: 742 Evergreen St, Springfield"), undefined);
});

test("argsOutboundSensitive and redactOutboundArgs preserve safe structural fields while masking PII leaves", () => {
	const args = {
		to: "alice@example.com",
		subject: "Delivery details",
		body: "Ship to 742 Evergreen St and call 0901234567",
		cccd: "079201012345",
	};
	const hit = argsOutboundSensitive(args);
	assert.equal(hit?.kind, "outbound-pii");
	const redacted = redactOutboundArgs(args) as Record<string, unknown>;
	assert.equal(redacted.to, "alice@example.com");
	assert.equal(redacted.subject, "Delivery details");
	assert.equal(redacted.body, "[redacted: a phone number]");
	assert.equal(redacted.cccd, "[redacted: a national ID]");
	assert.equal(argsOutboundSensitive(redacted), undefined);
});

test("appApproval handles generalized PR 1b redacted placeholders and legacy PII JSON previews cleanly", () => {
	const placeholder = "[redacted: arguments look like a national ID]";
	const res = appApproval("app-gmail", "send_message", placeholder, "card");
	assert.equal(res.pathPreview, placeholder);

	const legacyJson = JSON.stringify({
		to: "alice@example.com",
		cccd: "079201012345",
	});
	const legacy = appApproval("app-gmail", "send_message", legacyJson, "history");
	assert.equal(legacy.pathPreview, "");
	assert.ok(!JSON.stringify(legacy).includes("079201012345"));

	const truncatedPii = appApproval(
		"app-notion",
		"notion-search",
		'{ "query": "742 Evergreen St", "x": "aaa… (50 more characters) }',
		"history",
	);
	assert.equal(truncatedPii.appApproval.summary, undefined);
});
