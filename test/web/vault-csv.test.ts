// Vault V3 browser parser: supported exporters, quoted cells and rejected rows.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { MAX_IMPORT_LOGINS } from "../../src/shared/vault-login-input.ts";
import { parseVaultCsv } from "../../web/src/vault-csv.ts";

const fakeSample = () => `fake-csv-${randomUUID()}`;
const WEBSITE = `https://Team.Example.test/path?sample=${fakeSample()}`;
const USERNAME = `${fakeSample()}@example.test`;
const QUOTED_CELL = [" ", fakeSample(), ', "quoted"\r\nsecond line '].join("");
const NOTE = "synthetic ignored private note";

function csv(rows: string[][]) {
	return rows
		.map((row) => row.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(","))
		.join("\r\n");
}

const apple = [
	["Title", "URL", "Username", "Password", "Notes", "OTPAuth"],
	["Example", WEBSITE, USERNAME, QUOTED_CELL, NOTE, "unused-otp"],
];
const chromium = [
	["name", "url", "username", "password", "note"],
	["Example", WEBSITE, USERNAME, QUOTED_CELL, NOTE],
];
test("CSV: each supported exporter provides only username, canonical host and original password", async (t) => {
	const fixtures = {
		"1Password": [
			["Title", "Url", "Username", "Password", "OTPAuth", "Favorite", "Archived", "Tags", "Notes"],
			["Example", WEBSITE, USERNAME, QUOTED_CELL, "unused-otp", "", "", "", NOTE],
		],
		Chrome: chromium,
		Edge: chromium,
		Safari: apple,
		"Apple Passwords": apple,
		Firefox: [
			[
				"url",
				"username",
				"password",
				"httpRealm",
				"formActionOrigin",
				"guid",
				"timeCreated",
				"timeLastUsed",
				"timePasswordChanged",
			],
			[WEBSITE, USERNAME, QUOTED_CELL, "", "", "", "", "", ""],
		],
		Bitwarden: [
			[
				"folder",
				"favorite",
				"type",
				"name",
				"notes",
				"fields",
				"reprompt",
				"login_uri",
				"login_username",
				"login_password",
				"login_totp",
			],
			["", "", "login", "Example", NOTE, "", "", WEBSITE, USERNAME, QUOTED_CELL, "unused-otp"],
		],
		LastPass: [
			["url", "username", "password", "extra", "name", "grouping", "fav"],
			[WEBSITE, USERNAME, QUOTED_CELL, NOTE, "Example", "Work", "0"],
		],
	};
	for (const [name, rows] of Object.entries(fixtures)) {
		await t.test(name, () => {
			const { rows: parsed, truncated } = parseVaultCsv(`\uFEFF${csv(rows)}\r\n`);
			assert.equal(truncated, false);
			assert.equal(parsed.length, 1);
			const row = parsed[0];
			assert.equal(row.kind, "login");
			assert.equal(row.row, 2);
			assert.deepEqual(row.login.websites, ["team.example.test"]);
			assert.equal(row.login.password === QUOTED_CELL, true);
			assert.equal(row.login.username, USERNAME);
			assert.equal(row.login.hints, "");
		});
	}
});

test("CSV: Bitwarden lists multiple websites inside one quoted login URI cell", () => {
	const row = parseVaultCsv(
		csv([
			["type", "login_uri", "login_username", "login_password"],
			["login", `${WEBSITE}, https://account.example.org/login`, USERNAME, QUOTED_CELL],
		]),
	).rows[0];
	assert.equal(row.kind, "login");
	assert.deepEqual(row.login.websites, ["team.example.test", "account.example.org"]);
});

test("CSV: Bitwarden splits newlines and commas inside a quoted URI cell", () => {
	const { rows } = parseVaultCsv(
		csv([
			["type", "login_uri", "login_username", "login_password"],
			[
				"login",
				`${WEBSITE}\r\nhttps://account.example.org,https://shop.example.net`,
				USERNAME,
				QUOTED_CELL,
			],
		]),
	);
	const row = rows[0];
	assert.equal(row.kind, "login");
	assert.deepEqual(row.login.websites, [
		"team.example.test",
		"account.example.org",
		"shop.example.net",
	]);
});

test("CSV: preview keeps the first 2,000 records even when the tail is malformed", () => {
	const data = csv([
		["url", "username", "password"],
		...Array.from({ length: MAX_IMPORT_LOGINS }, (_, i) => [WEBSITE, String(i), QUOTED_CELL]),
	]);
	assert.equal(parseVaultCsv(`${data}\r\n\r\n`).truncated, false);
	const { rows, truncated } = parseVaultCsv(`${data}\r\n"`);
	assert.equal(truncated, true);
	assert.equal(rows.length, MAX_IMPORT_LOGINS);
	assert.equal(rows.at(-1)?.row, MAX_IMPORT_LOGINS + 1);
});

test("CSV: skip non-login records, incomplete logins and rows with ambiguous fields", () => {
	const { rows } = parseVaultCsv(
		csv([
			["folder", "type", "login_uri", "login_username", "login_password"],
			["", "card", WEBSITE, "", QUOTED_CELL],
			["", "login", WEBSITE, "", ""],
			["", "login", WEBSITE, "", QUOTED_CELL, NOTE],
			["", "login", WEBSITE, "", QUOTED_CELL],
		]),
	);
	assert.deepEqual(
		rows.map(({ row, kind }) => [row, kind]),
		[
			[2, "skipped"],
			[3, "skipped"],
			[4, "skipped"],
			[5, "login"],
		],
	);
	const { rows: lastPass } = parseVaultCsv(
		csv([
			["url", "username", "password", "extra", "name", "grouping", "fav"],
			["http://sn", "", "", NOTE, "Example", "", "0"],
		]),
	);
	assert.deepEqual(lastPass, [{ row: 2, kind: "skipped", reason: "Not a login" }]);
});

test("CSV: unrecognized files and malformed quotes fail with value-free errors", () => {
	assert.throws(() => parseVaultCsv(`first,second\n${NOTE},${QUOTED_CELL}`), /needs website/);
	assert.throws(
		() => parseVaultCsv(`url,username,password\nexample.test,,"${NOTE}`),
		/unclosed quote/,
	);
	assert.throws(
		() => parseVaultCsv(`url,username,password\nexample.test,,some"text`),
		/misplaced quote/,
	);
});
