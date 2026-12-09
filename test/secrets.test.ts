// P0-8: the secret detector and the template export filter (the Vault API itself: vault.test.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { argsLookLikeSecret, looksLikeSecret, redactSecretArgs } from "../src/core/secret-guard.ts";
import { draftTemplate } from "../src/core/share-template.ts";

test("template export drops memory notes the secret detector flags", () => {
	const template = draftTemplate({
		name: "n",
		description: "d",
		instructions: "i",
		memories: [
			{ id: "m1", text: "likes tea" },
			{ id: "m2", text: "gmail password: Hunter2!x" },
			{ id: "m3", text: "card 4111 1111 1111 1111" },
		],
	} as never);
	assert.deepEqual(template.memories, [{ text: "likes tea" }]);
	assert.equal(looksLikeSecret("likes tea"), undefined);
});

// P0-8 review (m5/m6), both directions per detector change: ordinary facts pass, natural phrasings are caught.
test("detector: non-credential values pass; natural phrasings are caught", () => {
	const fine = [
		"Prefers pass: window seat", // bare "pass" is not a key
		"Password: none set", // the value must look like a credential
		"password manager: 1Password", // a qualifier that names a tool, not a value
		"password hint: her usual one",
		"fixed by some-very-long-directory-name-2024-final", // dash-joined slug
		"head is a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0", // commit hash: pure hex, ≤64
		"id 550e8400-e29b-41d4-a716-446655440000", // UUID
		"the password is saved in the vault",
	];
	for (const text of fine) assert.equal(looksLikeSecret(text), undefined, text);

	const caught: ReadonlyArray<[string, string]> = [
		["my wifi password is hunter2hunter2", "a password"],
		["mật khẩu của google là abc123456xyz", "a password"],
		["the password is 'swordfish'", "a password"],
		["Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6", "an API key or token"],
		["postgres://user:pw@host/db", "a password"],
		["api key is abcd1234efgh5678", "an API key or token"],
		["api_key: abcd1234efgh5678", "an API key or token"],
		["access_token: abcd1234efgh5678", "an API key or token"],
		["token=abcd1234efgh5678", "an API key or token"],
	];
	for (const [text, kind] of caught) assert.equal(looksLikeSecret(text), kind, text);

	// unchanged directions: the separator and the well-known shapes still catch
	assert.equal(looksLikeSecret("gmail password: Hunter2!x"), "a password");
	assert.equal(looksLikeSecret("mật khẩu wifi: Matkhau123"), "a password");
	assert.equal(looksLikeSecret("token q8Zr3XkP9vLm2NwT7yBc5HdJ1fGs4AaE6uQ"), "a key or token");
});

test("argsLookLikeSecret inspects compact objects, nested headers and leaves after URLs", () => {
	assert.equal(argsLookLikeSecret({ password: "hunter2password" }), "a password");
	assert.equal(argsLookLikeSecret({ api_key: "abcd1234efgh5678" }), "an API key or token");
	assert.equal(argsLookLikeSecret({ token: "zyxw9876vuts5432" }), "an API key or token");
	assert.equal(
		argsLookLikeSecret({ headers: { Authorization: "Bearer abcdefghij1234567890" } }),
		"an API key or token",
	);
	assert.equal(
		argsLookLikeSecret({
			url: "https://example.com/path",
			note: "aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW",
		}),
		"a key or token",
	);
	assert.equal(argsLookLikeSecret({ url: "https://example.com/path", note: "hello" }), undefined);
	assert.deepEqual(
		redactSecretArgs({ headers: { Authorization: "Bearer abcdefghij1234567890" }, ok: "keep" }),
		{ headers: { Authorization: "[redacted]" }, ok: "keep" },
	);
});

test("argsLookLikeSecret checks object keys with non-primitive values and unkeyed numbers, while allowing benign IDs and URL titles", () => {
	assert.equal(
		argsLookLikeSecret({ url: "https://example.com", aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW: null }),
		"a key or token",
	);
	assert.equal(
		argsLookLikeSecret({ url: "https://example.com", aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW: {} }),
		"a key or token",
	);
	assert.equal(
		argsLookLikeSecret({ url: "https://example.com", aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW: [] }),
		"a key or token",
	);
	assert.equal(argsLookLikeSecret([4111111111111111]), "a card number");

	assert.deepEqual(
		redactSecretArgs({ url: "https://example.com", aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW: null }),
		{ url: "https://example.com", "[redacted]": null },
	);
	assert.deepEqual(redactSecretArgs([4111111111111111, 42]), ["[redacted]", 42]);

	// Benign IDs and URL titles remain allowed
	assert.equal(
		argsLookLikeSecret({ id: "550e8400-e29b-41d4-a716-446655440000" }),
		undefined,
		"uuid",
	);
	assert.equal(
		argsLookLikeSecret({ sha: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0" }),
		undefined,
		"git sha",
	);
	assert.equal(
		argsLookLikeSecret({ page_id: "1234567890abcdef1234567890abcdef" }),
		undefined,
		"Notion 32-hex id",
	);
	assert.equal(
		argsLookLikeSecret({
			url: "https://example.com/docs/overview",
			title: "Quarterly engineering roadmap review",
		}),
		undefined,
		"URL with title",
	);
});
