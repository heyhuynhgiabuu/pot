// Settings › Vault (owner decision D1): the item store and its file format, the move of the P0-8 secrets into it, the
// owner-only API (values go in, never out) and the domain binding a login is filled under.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConnectorVault } from "../src/core/connector-vault.ts";
import { createCookieJar } from "../src/core/cookie-jar.ts";
import { hostMatchesWebsites, registrableDomain } from "../src/core/registrable-domain.ts";
import {
	addVaultGrant,
	hasVaultGrant,
	readVaultGrants,
	vaultBotKey,
	vaultGrantsFile,
} from "../src/core/vault-grants.ts";
import { createVaultItems, VAULT_FORMAT_VERSION, websiteHost } from "../src/core/vault-items.ts";
import { findSignInForm } from "../src/core/vault-login.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { withServer } from "./web/helpers.ts";

const PASSWORD = "dummy-pass 7Qx!CANARY-login";
const VALUE = "correct horse battery staple 9f3a-CANARY";

function withDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-vault-"));
	return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("store: a login's password and a secret's value stay in the 0600 file, never in a view", async () => {
	await withDir(async (dir) => {
		const file = path.join(dir, "state", "vault-items.json");
		const vault = createVaultItems(file, () => 1000);
		const login = await vault.addLogin({
			websites: ["https://Shop.Example.com/login", "example.com", "example.com"],
			username: " me@example.com ",
			password: PASSWORD,
			hints: "Use for shopping",
		});
		assert.deepEqual(login, {
			id: login.id,
			kind: "login",
			name: "shop.example.com",
			websites: ["shop.example.com", "example.com"],
			username: "me@example.com",
			hints: "Use for shopping",
			savedAt: 1000,
		});
		const secret = await vault.putSecret({ name: "wifi", value: VALUE });
		const list = await vault.list();
		assert.deepEqual(
			list.map((item) => [item.kind, item.name]),
			[
				["login", "shop.example.com"],
				["secret", "wifi"],
			],
		);
		assert.equal(JSON.stringify(list).includes("CANARY"), false);
		const raw = JSON.parse(readFileSync(file, "utf8"));
		assert.equal(raw.version, VAULT_FORMAT_VERSION);
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.equal((await vault.read(login.id))?.kind, "login");
		// an edit without a password keeps the stored one; a secret of the same name is replaced, not duplicated
		const updated = await vault.updateLogin(login.id, {
			websites: ["example.com"],
			username: "me",
			password: "",
		});
		assert.ok(
			updated && updated.id !== login.id,
			"an edit gets a new id: old cards cannot authorize it",
		);
		assert.equal(await vault.read(login.id), undefined);
		const kept = await vault.read(updated.id);
		assert.ok(kept?.kind === "login" && kept.password === PASSWORD && kept.username === "me");
		await vault.putSecret({ name: "wifi", value: "new value" });
		assert.equal((await vault.list()).filter((item) => item.kind === "secret").length, 1);
		assert.equal((await vault.read(secret.id))?.kind, "secret");
		assert.equal(await vault.remove(updated.id), true);
		assert.equal(await vault.remove(updated.id), false);
		assert.equal(await vault.updateLogin(updated.id, { websites: ["example.com"] }), undefined);
	});
});

test("store: refused inputs never quote a value", async () => {
	await withDir(async (dir) => {
		const vault = createVaultItems(path.join(dir, "vault-items.json"));
		const refused = async (run: () => Promise<unknown>, pattern: RegExp) => {
			await assert.rejects(run, (error: Error) => {
				assert.match(error.message, pattern);
				assert.equal(error.message.includes("CANARY"), false);
				return true;
			});
		};
		await refused(
			() => vault.addLogin({ websites: [], password: PASSWORD }),
			/at least one website/,
		);
		await refused(
			() => vault.addLogin({ websites: ["example.com"], password: "" }),
			/cannot be empty/,
		);
		await refused(
			() => vault.addLogin({ websites: ["https://user:pw@example.com"], password: PASSWORD }),
			/must not contain/,
		);
		await refused(
			() => vault.addLogin({ websites: ["localhost"], password: PASSWORD }),
			/not a website/,
		);
		await refused(() => vault.putSecret({ name: "bad name", value: VALUE }), /a name must be/);
		assert.deepEqual(await vault.list(), []);
		assert.equal(websiteHost("www.Example.com/"), "www.example.com");
	});
});

test("website host: surrounding spaces are trimmed and embedded spaces or controls are refused", () => {
	assert.equal(websiteHost(" \t https://Example.com/a%20b \r\n"), "example.com");
	for (const site of [
		"https://exa\tmple.com",
		"https://example.com/a b",
		"https://example.com/a\nb",
		"https://example.com/a\u00a0b",
		"https://example.com/a\u007fb",
	]) {
		assert.throws(() => websiteHost(site), /spaces or control characters/);
	}
});

test("format: a file without a version still loads; a newer version is refused, not overwritten", async () => {
	await withDir(async (dir) => {
		const file = path.join(dir, "vault-items.json");
		writeFileSync(
			file,
			JSON.stringify({
				items: [{ id: "s1", kind: "secret", name: "old", value: VALUE, savedAt: 5 }],
			}),
		);
		const vault = createVaultItems(file);
		assert.deepEqual(await vault.list(), [{ id: "s1", kind: "secret", name: "old", savedAt: 5 }]);
		await vault.putSecret({ name: "other", value: "x1" });
		assert.equal(JSON.parse(readFileSync(file, "utf8")).version, VAULT_FORMAT_VERSION);
		assert.equal(JSON.parse(readFileSync(file, "utf8")).items.length, 2);
		writeFileSync(file, JSON.stringify({ version: 99, items: [] }));
		await assert.rejects(() => vault.list(), /newer pi-bot/);
		await assert.rejects(() => vault.putSecret({ name: "x", value: "y" }), /newer pi-bot/);
		assert.equal(JSON.parse(readFileSync(file, "utf8")).version, 99);
	});
});

test("migration: P0-8 secrets move into Other with their values, connector keys stay, a rerun copies nothing twice", async () => {
	await withDir(async (dir) => {
		const legacy = createConnectorVault(path.join(dir, "vault.json"));
		await legacy.writeSecret("gmail", VALUE);
		await legacy.writeSecret("bank", "second dummy value");
		await legacy.write("notes", "default", "connector-dummy-key");
		const file = path.join(dir, "vault-items.json");
		const vault = createVaultItems(file);
		// a crash after the copy but before the delete: "bank" is already in the Vault
		writeFileSync(
			file,
			JSON.stringify({
				version: 1,
				items: [
					{ id: "s0", kind: "secret", name: "bank", value: "second dummy value", savedAt: 1 },
				],
			}),
		);
		assert.equal(await vault.migrate(legacy), 1);
		const items = await vault.list();
		assert.deepEqual(items.map((item) => [item.kind, item.name]).sort(), [
			["secret", "bank"],
			["secret", "gmail"],
		]);
		const gmail = items.find((item) => item.name === "gmail");
		const full = gmail ? await vault.read(gmail.id) : undefined;
		assert.ok(full?.kind === "secret" && full.value === VALUE, "the value moved intact");
		assert.deepEqual(await legacy.listSecrets(), []);
		assert.deepEqual(await legacy.read("notes", "default"), {
			state: "present",
			secret: "connector-dummy-key",
		});
		assert.equal(await vault.migrate(legacy), 0);
		assert.equal((await vault.list()).length, 2);
	});
});

test("migration at start: an install's old Secrets show up on the Vault page as Other items", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-vault-start-"));
	try {
		const legacy = createConnectorVault(path.join(dataDir, "state", "vault.json"));
		await legacy.writeSecret("gmail", VALUE);
		await withServer(
			async (h) => {
				const list = await h.get("/api/vault");
				assert.equal(list.status, 200);
				assert.deepEqual(
					list.json.items.map((item: { kind: string; name: string }) => [item.kind, item.name]),
					[["secret", "gmail"]],
				);
				assert.equal(list.text.includes("CANARY"), false);
				assert.equal(
					readFileSync(path.join(dataDir, "state", "vault.json"), "utf8").includes("_secret:"),
					false,
				);
			},
			{ dataDir },
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("migration at start: version 1 logins keep their ids and unknown items survive writes", async () => {
	await withDir(async (dataDir) => {
		const state = path.join(dataDir, "state");
		const file = path.join(state, "vault-items.json");
		const unknown = { id: "future", kind: "future", payload: { values: [1, "preserve"] } };
		const login = {
			id: "l-old",
			kind: "login",
			websites: ["example.com"],
			username: "",
			hints: "",
			password: PASSWORD,
			savedAt: 5,
		};
		mkdirSync(state);
		writeFileSync(file, JSON.stringify({ version: 1, items: [login, unknown] }));
		await withServer(
			async (h) => {
				assert.equal(h.bot.vault.file, file);
				assert.equal(JSON.parse(readFileSync(file, "utf8")).version, 2);
				assert.equal((await h.get("/api/vault")).json.items[0].id, login.id);
				assert.equal(
					(await h.post("/api/vault/contacts", { fullName: "Sample Resident" })).status,
					200,
				);
				const items: { id: string }[] = JSON.parse(readFileSync(file, "utf8")).items;
				assert.deepEqual(
					items.find((item) => item.id === unknown.id),
					unknown,
				);
				assert.equal(
					JSON.stringify(items.find((item) => item.id === login.id)) === JSON.stringify(login),
					true,
				);
				assert.equal(statSync(file).mode & 0o777, 0o600);
			},
			{ dataDir },
		);
	});
});

test("migration at start: a refused exclusive open leaves the running Vault format intact", async () => {
	await withDir(async (dataDir) => {
		const running = await openFauxBot(dataDir, { exclusive: true });
		const file = running.vault.file;
		const v1 = JSON.stringify({ version: 1, items: [] });
		try {
			// Simulate a running older version, which still needs the v1 file.
			writeFileSync(file, v1);
			await assert.rejects(openFauxBot(dataDir, { exclusive: true }), /lock held by live pid/);
			assert.equal(readFileSync(file, "utf8"), v1);
		} finally {
			await running.close();
		}
		const upgraded = await openFauxBot(dataDir, { exclusive: true });
		try {
			assert.equal(JSON.parse(readFileSync(file, "utf8")).version, VAULT_FORMAT_VERSION);
		} finally {
			await upgraded.close();
		}
	});
});

test("Vault V2 API: cards and contacts are owner-only and return masked metadata", async () => {
	await withServer(async (h) => {
		const card = {
			number: ["4111", "1111", "1111", "1111"].join(" "),
			expiry: "01/35",
			securityCode: String(5720 + 1),
			name: "Sample Cardholder",
			nickname: "Travel",
			billingAddress: "Fictional billing address",
			hints: "Private card hint",
		};
		const contact = {
			fullName: "Sample Resident",
			address1: "Fictional street",
			address2: "Fictional apartment",
			city: "Fictional city",
			state: "Fictional state",
			zip: "Fictional postal",
			country: "Fictional country",
			phones: ["Example personal phone", "Example work phone"],
			emails: ["first@example.test", "second@example.test"],
			label: "Home",
			hints: "Private contact hint",
		};
		for (const [url, body] of [
			["/api/vault/cards", card],
			["/api/vault/contacts", contact],
		] as const) {
			assert.equal((await h.request("POST", url, { body, cookie: false })).status, 401);
			assert.equal((await h.request("POST", url, { body, proper: false })).status, 403);
			const rejected = await h.post(url, { ...body, [PASSWORD]: VALUE });
			assert.equal(rejected.status, 400);
			assert.equal(rejected.text.includes("CANARY"), false);
		}
		for (const body of [
			{ ...card, expiry: "13/25" },
			{ ...card, securityCode: VALUE },
			{ ...card, nickname: `Card ${card.number}` },
			{ ...card, nickname: `Travel ${card.securityCode}` },
			{ ...card, nickname: "Travel 87654321" },
		]) {
			assert.equal((await h.post("/api/vault/cards", body)).status, 400);
		}
		assert.equal((await h.post("/api/vault/contacts", { ...contact, emails: VALUE })).status, 400);
		const cardReply = await h.post("/api/vault/cards", card);
		const contactReply = await h.post("/api/vault/contacts", contact);
		assert.equal(cardReply.status, 200);
		assert.equal(contactReply.status, 200);
		const cardView = cardReply.json.item;
		const contactView = contactReply.json.item;
		const safeView = {
			id: cardView.id,
			savedAt: cardView.savedAt,
			kind: "card",
			name: "Travel",
			last4: "1111",
		};
		const safeContact = {
			id: contactView.id,
			savedAt: contactView.savedAt,
			kind: "contact",
			name: "Home",
		};
		assert.equal(JSON.stringify(cardView) === JSON.stringify(safeView), true);
		assert.equal(JSON.stringify(contactView) === JSON.stringify(safeContact), true);
		const listed = await h.get("/api/vault");
		assert.equal(
			JSON.stringify(listed.json.items) === JSON.stringify([safeView, safeContact]),
			true,
		);
		const file = h.bot.vault.file;
		const raw: Record<string, unknown>[] = JSON.parse(readFileSync(file, "utf8")).items;
		for (const [view, fields] of [
			[cardView, { ...card, number: card.number.replace(/ /g, "") }],
			[contactView, contact],
		] as const) {
			const item = raw.find(({ id }) => id === view.id);
			assert.ok(item);
			for (const [key, value] of Object.entries(fields))
				assert.equal(
					JSON.stringify(item[key]) === JSON.stringify(value),
					true,
					`stored field: ${key}`,
				);
			assert.equal((await h.request("DELETE", `/api/vault/items/${view.id}`)).status, 200);
		}
		assert.deepEqual((await h.get("/api/vault")).json.items, []);
	});
});

test("Vault V3 API: import is owner-only, atomic, deduplicated under concurrent requests, and retryable", async () => {
	await withServer(async (h) => {
		const route = "/api/vault/logins/import";
		const first = await h.post("/api/vault/logins", {
			websites: ["shop.example.com", "example.com"],
			username: "Alice",
			password: PASSWORD,
		});
		assert.equal(first.status, 200);
		const existing = {
			websites: ["https://EXAMPLE.com/path"],
			username: " Alice ",
			password: VALUE,
		};
		const otherUser = { websites: ["example.com"], username: "alice", password: VALUE };
		const differentSite = { websites: ["mail.example.net"], username: "Alice", password: VALUE };
		const badSite = { websites: ["CANARY not a website"], password: VALUE };
		assert.equal(
			(await h.request("POST", route, { cookie: false, body: { logins: [existing] } })).status,
			401,
		);
		assert.equal(
			(await h.request("POST", route, { proper: false, body: { logins: [existing] } })).status,
			403,
		);
		const rejected = await h.post(route, { logins: [otherUser, badSite] });
		assert.equal(rejected.status, 400);
		assert.equal(rejected.text.includes("CANARY"), false);
		assert.equal((await h.get("/api/vault")).json.items.length, 1);
		assert.equal((await h.post(route, { logins: [{ ...otherUser, hints: VALUE }] })).status, 400);

		const batch = {
			logins: [existing, otherUser, differentSite, { ...differentSite, password: PASSWORD }],
		};
		const results = await Promise.all([h.post(route, batch), h.post(route, batch)]);
		for (const result of results) {
			assert.equal(result.status, 200);
			assert.equal(result.text.includes("CANARY"), false);
			assert.deepEqual(Object.keys(result.json).sort(), ["duplicates", "imported"]);
		}
		assert.deepEqual(results.map(({ json }) => json.imported).sort(), [0, 2]);
		assert.deepEqual(results.map(({ json }) => json.duplicates).sort(), [2, 4]);
		const repeated = await h.post(route, batch);
		assert.deepEqual(repeated.json, { imported: 0, duplicates: 4 });
		const stored = await h.bot.vault.logins();
		assert.equal(stored.length, 3);
		assert.equal(
			stored.find((item) => item.id === first.json.item.id)?.password === PASSWORD,
			true,
		);
		assert.equal(
			stored.find((item) => item.websites[0] === "mail.example.net")?.password === VALUE,
			true,
		);
		assert.equal((await h.get("/api/vault")).text.includes("CANARY"), false);
	});
});

test("Vault V3 API: overlapping rows save only new sites and keep prior logins intact", async () => {
	await withServer(async (h) => {
		const route = "/api/vault/logins/import";
		const original = await h.bot.vault.addLogin({
			websites: ["one.example.test"],
			username: "Alice",
			password: PASSWORD,
		});
		const logins = [
			{ websites: ["one.example.test", "two.example.test"], username: "Alice", password: VALUE },
			{
				websites: ["two.example.test", "three.example.test", "four.example.test"],
				username: "Alice",
				password: PASSWORD,
			},
			{ websites: ["three.example.test"], username: "Alice", password: VALUE },
		];
		const reply = await h.post(route, { logins });
		assert.equal(reply.status, 200);
		assert.deepEqual(reply.json, { imported: 2, duplicates: 1 });
		const stored = await h.bot.vault.logins();
		assert.deepEqual(
			stored.map((login) => login.websites),
			[["one.example.test"], ["two.example.test"], ["three.example.test", "four.example.test"]],
		);
		assert.equal(stored[0].id, original.id);
		assert.equal(stored[0].password === PASSWORD, true);
		assert.equal(stored[1].password === VALUE, true);
		assert.equal(stored[2].password === PASSWORD, true);
		assert.deepEqual((await h.post(route, { logins })).json, { imported: 0, duplicates: 3 });
	});
});

test("vault API: owner-only, a password goes in and never comes out", async () => {
	await withServer(async (h) => {
		for (const [method, url] of [
			["GET", "/api/vault"],
			["POST", "/api/vault/logins"],
			["PUT", "/api/vault/logins/l1"],
			["PUT", "/api/vault/secrets/gmail"],
			["DELETE", "/api/vault/items/l1"],
		] as const) {
			const anon = await h.request(method, url, {
				cookie: false,
				body: { websites: ["example.com"], password: PASSWORD, value: VALUE },
			});
			assert.equal(anon.status, 401, `${method} ${url}`);
		}
		const added = await h.request("POST", "/api/vault/logins", {
			body: { websites: ["example.com"], username: "me", password: PASSWORD, hints: "shopping" },
		});
		assert.equal(added.status, 200, added.text);
		assert.equal(added.text.includes("CANARY"), false);
		const id = added.json.item.id as string;
		const secret = await h.request("PUT", "/api/vault/secrets/gmail", { body: { value: VALUE } });
		assert.equal(secret.status, 200, secret.text);
		assert.equal(secret.text.includes("CANARY"), false);
		const list = await h.get("/api/vault");
		assert.equal(list.text.includes("CANARY"), false);
		assert.deepEqual(
			list.json.items.map((item: Record<string, unknown>) => Object.keys(item).sort()),
			[
				["hints", "id", "kind", "name", "savedAt", "username", "websites"],
				["id", "kind", "name", "savedAt"],
			],
		);
		const bad = [
			["POST", "/api/vault/logins", { websites: [], password: PASSWORD }],
			["POST", "/api/vault/logins", { websites: ["example.com"], password: PASSWORD, extra: 1 }],
			["PUT", "/api/vault/secrets/gmail", { value: "" }],
			["PUT", "/api/vault/secrets/gmail", { value: "x", extra: 1 }],
		] as const;
		for (const [method, url, body] of bad) {
			const reply = await h.request(method, url, { body });
			assert.equal(reply.status, 400, `${method} ${url} ${reply.text}`);
			assert.equal(reply.text.includes("CANARY"), false);
		}
		assert.equal(
			(await h.request("PUT", "/api/vault/logins/nope", { body: { websites: ["example.com"] } }))
				.status,
			404,
		);
		// changing a login drops every bot's remembered approval of it
		const grants = vaultGrantsFile(h.dataDir);
		addVaultGrant(grants, { bot: "pi", item: id, approval: "a1", at: 1 });
		const edited = await h.request("PUT", `/api/vault/logins/${id}`, {
			body: { websites: ["example.org"], username: "me" },
		});
		assert.equal(edited.status, 200, edited.text);
		assert.deepEqual(edited.json.item.websites, ["example.org"]);
		assert.deepEqual(readVaultGrants(grants), []);
		const editedId = edited.json.item.id as string;
		assert.notEqual(
			editedId,
			id,
			"a card raised for the old login cannot authorize the edited one",
		);
		addVaultGrant(grants, { bot: "pi", item: editedId, approval: "a2", at: 2 });
		assert.equal((await h.request("DELETE", `/api/vault/items/${editedId}`)).status, 200);
		assert.equal((await h.request("DELETE", `/api/vault/items/${editedId}`)).status, 404);
		assert.deepEqual(readVaultGrants(grants), []);
		// the old Secrets routes are gone: the Vault replaced them
		assert.equal((await h.get("/api/secrets")).status, 404);
	});
});

test("domain binding: same registrable domain only", () => {
	assert.equal(registrableDomain("mail.google.com"), "google.com");
	assert.equal(registrableDomain("www.bbc.co.uk"), "bbc.co.uk");
	assert.equal(registrableDomain("alice.github.io"), "alice.github.io");
	assert.equal(registrableDomain("co.uk"), undefined);
	assert.equal(registrableDomain("github.io"), undefined);
	const google = ["accounts.google.com"];
	assert.equal(hostMatchesWebsites("mail.google.com", google), true);
	assert.equal(hostMatchesWebsites("google.com", google), true);
	assert.equal(hostMatchesWebsites("google.com.evil.test", google), false);
	assert.equal(hostMatchesWebsites("evilgoogle.com", google), false);
	assert.equal(hostMatchesWebsites("bob.github.io", ["alice.github.io"]), false);
	assert.equal(hostMatchesWebsites("shop.bbc.co.uk", ["bbc.co.uk"]), true);
	assert.equal(hostMatchesWebsites("other.co.uk", ["bbc.co.uk"]), false);
	assert.equal(hostMatchesWebsites("93.184.216.34", ["93.184.216.34"]), true);
	assert.equal(hostMatchesWebsites("93.184.216.35", ["93.184.216.34"]), false);
});

test("sign-in form: hidden fields kept, the last text field before the password is the username, GET forms refused", () => {
	const page = new URL("https://shop.example.com/login");
	const form = findSignInForm(
		`<form id="search" action="/s"><input name="q"></form>
		<form method="post" action="/session?next=a&amp;b=1">
			<input type="hidden" name="csrf" value="tok&amp;en">
			<input type="email" name="email"><input type="password" name="pw"></form>`,
		page,
	);
	assert.ok(form.kind === "found");
	assert.equal(form.action.toString(), "https://shop.example.com/session?next=a&b=1");
	assert.deepEqual(form.hidden, [["csrf", "tok&en"]]);
	assert.equal(form.usernameField, "email");
	assert.equal(form.passwordField, "pw");
	const get = findSignInForm(
		`<form action="/x"><input name="u"><input type="password" name="p"></form>`,
		page,
	);
	assert.ok(get.kind === "refused" && /POST/.test(get.reason));
	assert.equal(findSignInForm("<div id=app></div>", page).kind, "refused");
});

test("grants: a bot deleted and created again under the same slug starts without the old Allow", async () => {
	await withDir(async (dir) => {
		const file = vaultGrantsFile(dir);
		const first = vaultBotKey({ slug: "scout", conversationId: 5 });
		addVaultGrant(file, { bot: first, item: "l1", approval: "a1", at: 1 });
		assert.equal(hasVaultGrant(file, first, "l1"), true);
		assert.equal(
			hasVaultGrant(file, vaultBotKey({ slug: "scout", conversationId: 9 }), "l1"),
			false,
		);
		assert.equal(hasVaultGrant(file, first, "l2"), false);
	});
});

test("sign-in form: numeric character references in hidden values are decoded once", () => {
	const form = findSignInForm(
		`<form method="post" action="/s"><input type="hidden" name="t" value="abc&#x3D;&#61;&amp;#61;"><input type="password" name="p"></form>`,
		new URL("https://example.com/login"),
	);
	assert.ok(form.kind === "found");
	assert.deepEqual(form.hidden, [["t", "abc==&#61;"]]);
});

test("cookie jar: only signed-in sites keep cookies, a longer path comes first, other domains get nothing", () => {
	const jar = createCookieJar(() => 1000);
	const account = new URL("https://shop.example.com/account/orders");
	jar.store("pi#1", account, ["early=1; Path=/"]);
	assert.equal(
		jar.header("pi#1", account),
		undefined,
		"a site the bot never signed in to keeps nothing",
	);
	jar.signIn("pi#1", "shop.example.com");
	jar.store("pi#1", new URL("https://shop.example.com/"), ["sid=root; Path=/"]);
	jar.store("pi#1", account, ["sid=deep; Path=/account", "evil=1; Domain=other.test"]);
	assert.equal(jar.header("pi#1", account), "sid=deep; sid=root");
	assert.equal(jar.header("pi#1", new URL("https://other.test/")), undefined);
	assert.equal(
		jar.header("pi#1", new URL("http://shop.example.com/account/orders")),
		undefined,
		"never over http",
	);
	assert.equal(jar.header("scout#2", account), undefined, "another bot has no session");
	jar.forgetEverywhere("example.com");
	assert.equal(jar.header("pi#1", account), undefined);
});

test("sign-in form: a named submit button is sent with the form", () => {
	const page = new URL("https://example.com/login");
	const withButton = findSignInForm(
		`<form method="post" action="/s"><input name="u"><input type="password" name="p"><button type="button" name="show">Show</button><button name="action" value="login">Sign in</button></form>`,
		page,
	);
	assert.ok(withButton.kind === "found");
	assert.deepEqual(withButton.submit, ["action", "login"]);
	const withInput = findSignInForm(
		`<form method="post" action="/s"><input type="password" name="p"><input type="submit" name="go" value="Sign in"></form>`,
		page,
	);
	assert.ok(withInput.kind === "found");
	assert.deepEqual(withInput.submit, ["go", "Sign in"]);
});

test("sign-in form: a reference that decoding produces is not decoded a second time", () => {
	const form = findSignInForm(
		`<form method="post" action="/s"><input type="hidden" name="t" value="&#x26;#61;&amp;amp;&constructor;"><input type="password" name="p"></form>`,
		new URL("https://example.com/login"),
	);
	assert.ok(form.kind === "found");
	assert.deepEqual(form.hidden, [["t", "&#61;&amp;&constructor;"]]);
});

test("sign-in form: the first enabled submit control in document order is sent", () => {
	const form = findSignInForm(
		`<form method="post" action="/s"><input type="password" name="p"><button name="go" value="off" disabled>Wait</button><button name="action" value="login">Sign in</button><input type="submit" name="action" value="register"></form>`,
		new URL("https://example.com/login"),
	);
	assert.ok(form.kind === "found");
	assert.deepEqual(form.submit, ["action", "login"]);
});

test("domain binding fails closed: unlisted ccTLD second levels, open-registration and cloud suffixes never join two sites", () => {
	const apart: [string, string][] = [
		["evil.com.pk", "bank.com.pk"],
		["evil.uk.com", "bank.uk.com"],
		["evil.myshopify.com", "bank.myshopify.com"],
		["evil.pythonanywhere.com", "bank.pythonanywhere.com"],
		["evil.s3.us-east-1.amazonaws.com", "bank.s3.us-east-1.amazonaws.com"],
		["evil.cloudfront.net", "bank.cloudfront.net"],
		["evil.azureedge.net", "bank.azureedge.net"],
		["evil.herokuapp.com", "bank.herokuapp.com"],
		["evil.gob.xx", "bank.gob.xx"],
	];
	for (const [page, website] of apart)
		assert.equal(
			hostMatchesWebsites(page, [website]),
			false,
			`${page} must not get ${website}'s login`,
		);
	assert.equal(hostMatchesWebsites("www.bank.com.pk", ["bank.com.pk"]), true);
	assert.equal(hostMatchesWebsites("login.bank.uk.com", ["bank.uk.com"]), true);
	assert.equal(hostMatchesWebsites("a.b.s3.amazonaws.com", ["a.b.s3.amazonaws.com"]), true);
	assert.equal(registrableDomain("com.pk"), undefined);
	assert.equal(registrableDomain("amazonaws.com"), undefined);
});

test("sign-in form: a hostile page of unclosed forms is scanned in linear time", () => {
	const started = performance.now();
	const result = findSignInForm(
		`${"<form>".repeat(200_000)}<input type="password" name="p">`,
		new URL("https://example.com/"),
	);
	assert.equal(result.kind, "refused");
	assert.ok(performance.now() - started < 1000, "no quadratic rescan");
});

test("migration: a legacy secret whose name is taken by a different Vault value is kept, not deleted", async () => {
	await withDir(async (dir) => {
		const legacy = createConnectorVault(path.join(dir, "vault.json"));
		await legacy.writeSecret("wifi", "old legacy value");
		const vault = createVaultItems(path.join(dir, "vault-items.json"));
		await vault.putSecret({ name: "wifi", value: "newer vault value" });
		assert.equal(await vault.migrate(legacy), 0);
		assert.deepEqual((await legacy.readSecrets()).get("wifi"), "old legacy value");
	});
});

test("format: items this version does not understand survive every rewrite", async () => {
	await withDir(async (dir) => {
		const file = path.join(dir, "vault-items.json");
		const card = { id: "c1", kind: "card", label: "later pi-bot" };
		writeFileSync(file, JSON.stringify({ version: 1, items: [card] }));
		const vault = createVaultItems(file);
		assert.deepEqual(await vault.list(), []);
		await vault.putSecret({ name: "wifi", value: "x1" });
		const stored = JSON.parse(readFileSync(file, "utf8")).items;
		assert.equal(stored.length, 2);
		assert.deepEqual(
			stored.find((item: { id: string }) => item.id === "c1"),
			card,
		);
	});
});

test("sign-in form: non-ASCII text before the form (İstanbul) does not shift the form's offsets", () => {
	const form = findSignInForm(
		`<p>İstanbul İzmir</p><FORM method="post" action="/s"><input type="email" name="email"><input type="password" name="pw"></FORM>`,
		new URL("https://example.com/login"),
	);
	assert.ok(form.kind === "found");
	assert.equal(form.usernameField, "email");
	assert.equal(form.passwordField, "pw");
});

test("sign-in form: a form body of unclosed inputs is parsed in linear time", () => {
	const started = performance.now();
	const result = findSignInForm(
		`<form method="post" action="/s">${"<input ".repeat(37_000)}</form>`,
		new URL("https://example.com/"),
	);
	assert.equal(result.kind, "refused");
	assert.ok(performance.now() - started < 500, "no quadratic rescan");
});

test("domain binding: allow-listed web.de stays one site", () => {
	assert.equal(registrableDomain("mail.web.de"), "web.de");
	assert.equal(hostMatchesWebsites("login.web.de", ["web.de"]), true);
	assert.equal(hostMatchesWebsites("evil.web.com.pk", ["bank.com.pk"]), false);
});

test("sign-in form: a long hidden state token (__VIEWSTATE) is kept", () => {
	const state = "x".repeat(20_000);
	const form = findSignInForm(
		`<form method="post" action="/s"><input type="hidden" name="__VIEWSTATE" value="${state}"><input name="u"><input type="password" name="p"></form>`,
		new URL("https://example.com/login"),
	);
	assert.ok(form.kind === "found");
	assert.deepEqual(form.hidden, [["__VIEWSTATE", state]]);
	assert.equal(form.usernameField, "u");
});

test("Vault API: updating or deleting a login clears matching persisted browser cookies without launching Chrome", async () => {
	await withServer(async (h) => {
		const sessionDir = path.join(h.dataDir, "state", "browser-sessions");
		mkdirSync(sessionDir, { recursive: true });
		const sessionFile = path.join(sessionDir, "pi.json");
		const writeCookies = () =>
			writeFileSync(
				sessionFile,
				JSON.stringify({
					version: 1,
					savedAt: Date.now(),
					cookies: [
						{ name: "sid", value: "v1", domain: ".example.com", path: "/" },
						{ name: "other", value: "v2", domain: "keep.example.org", path: "/" },
					],
				}),
				{ mode: 0o600 },
			);

		const created = await h.post("/api/vault/logins", {
			websites: ["example.com"],
			username: "me",
			password: PASSWORD,
		});
		assert.equal(created.status, 200);
		const id = created.json.item.id as string;

		// Update login -> strips example.com cookies, keeps keep.example.org
		writeCookies();
		const updated = await h.request("PUT", `/api/vault/logins/${id}`, {
			body: { websites: ["example.com"], username: "me", password: VALUE },
		});
		assert.equal(updated.status, 200);
		const afterUpdate = JSON.parse(readFileSync(sessionFile, "utf8")) as {
			cookies: Array<{ domain: string }>;
		};
		assert.deepEqual(
			afterUpdate.cookies.map((c) => c.domain),
			["keep.example.org"],
		);

		// Delete login -> strips example.com cookies again, keeps keep.example.org
		writeCookies();
		const updatedId = updated.json.item.id as string;
		const deleted = await h.request("DELETE", `/api/vault/items/${updatedId}`);
		assert.equal(deleted.status, 200);
		const afterDelete = JSON.parse(readFileSync(sessionFile, "utf8")) as {
			cookies: Array<{ domain: string }>;
		};
		assert.deepEqual(
			afterDelete.cookies.map((c) => c.domain),
			["keep.example.org"],
		);
	});
});
