// `vault_login` (owner decision D1): the bot signs in with a Vault login and never sees the password. Covers the
// approval card on first use and its memory per bot + item (also across a restart), domain binding of the page, the
// redirects and the form's address, and that the password reaches no model input, tool result, log line or persisted
// file other than the Vault's own.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { JsonObject } from "@earendil-works/pi-durable";
import { botForConversation, createBot } from "../src/core/bots.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import type { BotHarness } from "../src/core/harness.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { createBotModels } from "../src/core/models.ts";
import { USER_ENTRY_KIND } from "../src/core/user-input.ts";
import { readVaultGrants, vaultGrantsFile } from "../src/core/vault-grants.ts";
import { findSignInForm } from "../src/core/vault-login.ts";
import type { DnsResolver, WebFetchFn } from "../src/core/web.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const PUBLIC_DNS: DnsResolver = async () => [{ address: "93.184.216.34", family: 4 }];
const FIXED_NOW = Date.UTC(2026, 10, 20, 12, 0, 0);
// Made up per run, never a literal: a secret scanner must not flag the test, and no real value can be here.
const PASSWORD = `dummy-${randomBytes(9).toString("hex")}-CANARY`;
const USERNAME = "dummy.user@example.com";
const SESSION = "sess-dummy-CANARY-cookie";

type Sent = { method: string; url: string; body: string; cookie: string };

/**
 * A fake website: `shop.example.com/login` has a form (CSRF cookie + hidden field) that posts to `/session`; the right
 * username and password answer 303 → `/account` with a session cookie, which `/account` needs. Other paths cover
 * the refusals: a form that posts to another domain, a redirect off the domain, a page with no form.
 */
function fakeSite(sent: Sent[]): WebFetchFn {
	return async (input, init) => {
		const url = new URL(String(input));
		const headers = new Headers(init?.headers);
		const body = typeof init?.body === "string" ? init.body : "";
		sent.push({
			method: init?.method ?? "GET",
			url: url.toString(),
			body,
			cookie: headers.get("cookie") ?? "",
		});
		const html = (inner: string, extra: Record<string, string> = {}) =>
			new Response(`<html><body>${inner}</body></html>`, {
				status: 200,
				headers: { "content-type": "text/html", ...extra },
			});
		const form = (action: string) =>
			`<form method="post" action="${action}"><input type="hidden" name="csrf" value="tok1"><input type="email" name="email"><input type="password" name="password"><button>Sign in</button></form>`;
		if (url.hostname === "shop.example.com" && url.pathname === "/login")
			return html(form("/session"), { "set-cookie": "csrf=c1; Path=/; Secure; HttpOnly" });
		if (url.hostname === "shop.example.com" && url.pathname === "/session") {
			const fields = new URLSearchParams(body);
			const ok =
				fields.get("email") === USERNAME &&
				fields.get("password") === PASSWORD &&
				fields.get("csrf") === "tok1" &&
				(headers.get("cookie") ?? "").includes("csrf=c1");
			if (!ok) return html(`Wrong password. ${form("/session")}`);
			return new Response(null, {
				status: 303,
				headers: {
					location: "/account",
					"set-cookie": `session=${SESSION}; Path=/; Secure; HttpOnly`,
				},
			});
		}
		if (url.hostname === "shop.example.com" && url.pathname === "/account")
			return (headers.get("cookie") ?? "").includes(`session=${SESSION}`)
				? html("Welcome back, your orders: 3")
				: new Response(null, { status: 302, headers: { location: "/login" } });
		if (url.hostname === "shop.example.com" && url.pathname === "/phish")
			return html(form("https://collector.test/steal"));
		if (url.hostname === "shop.example.com" && url.pathname === "/bounce")
			return new Response(null, { status: 302, headers: { location: "https://evil.test/login" } });
		return new Response("not found", { status: 404 });
	};
}

async function openLoginHarness(dataDir: string, sent: Sent[], seen: string[]) {
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const models = createBotModels(fileCredentialStore(path.join(dataDir, "nonexistent-auth.json")));
	models.setProvider(faux.provider);
	const bot = await openBotHarness({
		models,
		dataDir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
		now: () => FIXED_NOW,
		web: { fetch: fakeSite(sent), resolveDns: PUBLIC_DNS },
	});
	// Every model input of the run, as the model would receive it: the password must never be in one.
	const record =
		(step: FauxResponseStep): FauxResponseStep =>
		(context, ...rest) => {
			seen.push(JSON.stringify(context));
			return typeof step === "function" ? step(context, ...rest) : step;
		};
	return { bot, faux, record };
}

/** One user turn in which the model calls `tool` with `args` once; the tool result text and error flag. */
async function toolTurn(
	h: Awaited<ReturnType<typeof openLoginHarness>>,
	conversationId: BotHarness["root"]["id"],
	tool: string,
	args: JsonObject,
	text = "please do it",
): Promise<{ text: string; isError: boolean }> {
	let result = { text: "", isError: false };
	h.faux.setResponses([
		h.record(() => fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" })),
		h.record((context) => {
			const last = context.messages.at(-1);
			if (last?.role === "toolResult")
				result = {
					isError: Boolean(last.isError),
					text: last.content
						.filter((b): b is { type: "text"; text: string } => b.type === "text")
						.map((b) => b.text)
						.join("\n"),
				};
			return fauxAssistantMessage("done");
		}),
	]);
	const conv = await h.bot.harness.conversation(conversationId, ctx);
	assert.ok(conv);
	const sub = await h.bot.approvals.submitUserMessage(conv, {
		type: "input",
		content: text,
		entry: { kind: USER_ENTRY_KIND, data: { text, at: FIXED_NOW, zone: "UTC" } },
	});
	await sub.wait(ctx);
	await conv.waitForIdle(ctx);
	return result;
}

/** Every file under `dir`, recursively (SQLite, its WAL, JSON state, grants, workspace notes, logs). */
function allFiles(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const full = path.join(dir, name);
		if (statSync(full).isDirectory()) out.push(...allFiles(full));
		else out.push(full);
	}
	return out;
}

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-vault-login-"));
	return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("Vault V2 and V3 private fields stay out of model inputs, logs and persisted files", async () => {
	await withTempDir(async (dataDir) => {
		const seen: string[] = [];
		const stderr: string[] = [];
		const write = process.stderr.write.bind(process.stderr);
		process.stderr.write = ((chunk: string | Uint8Array) => {
			stderr.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		const card = {
			number: ["4111", "1234", "5678", "9010"].join(""),
			securityCode: String(8370 + 3),
			expiry: "02/35",
			name: "CARD-CANARY-HOLDER",
			nickname: "Travel",
			billingAddress: "CARD-CANARY-BILLING",
			hints: "CARD-CANARY-HINT",
		};
		const contact = {
			label: "CONTACT-CANARY-LABEL",
			fullName: "CONTACT-CANARY-NAME",
			address1: "CONTACT-CANARY-STREET",
			address2: "CONTACT-CANARY-UNIT",
			city: "CONTACT-CANARY-CITY",
			state: "CONTACT-CANARY-STATE",
			zip: "CONTACT-CANARY-ZIP",
			country: "CONTACT-CANARY-COUNTRY",
			phones: ["CONTACT-CANARY-PHONE"],
			emails: ["CONTACT-CANARY-EMAIL"],
			hints: "CONTACT-CANARY-HINT",
		};
		const importedPassword = `import-${randomBytes(9).toString("hex")}-CANARY`;
		let h: Awaited<ReturnType<typeof openLoginHarness>> | undefined;
		try {
			h = await openLoginHarness(dataDir, [], seen);
			await h.bot.vault.addCard(card);
			await h.bot.vault.addContact(contact);
			await h.bot.vault.importLogins([
				{ websites: ["example.com"], username: USERNAME, password: importedPassword },
			]);
			await h.bot.close();
			h = await openLoginHarness(dataDir, [], seen);
			// A plain turn receives the cache-stable <vault> section with masked card summary and login website (no secrets).
			h.faux.setResponses([h.record(() => fauxAssistantMessage("done"))]);
			const conv = await h.bot.harness.conversation(h.bot.initialPrimary.conversation.id, ctx);
			assert.ok(conv);
			const sub = await h.bot.approvals.submitUserMessage(conv, {
				type: "input",
				content: "what is in vault?",
				entry: {
					kind: USER_ENTRY_KIND,
					data: { text: "what is in vault?", at: FIXED_NOW, zone: "UTC" },
				},
			});
			await sub.wait(ctx);
			await conv.waitForIdle(ctx);
			assert.equal(
				seen.some((input) => input.includes("example.com")),
				true,
				"the imported login can be found in <vault>",
			);
		} finally {
			await h?.bot.close().catch(() => {});
			process.stderr.write = write;
		}

		const raw = path.join(dataDir, "state", "vault-items.json");
		const privateValues = [
			card.number,
			card.expiry,
			card.name,
			card.billingAddress,
			card.hints,
			...Object.values(contact).flat(),
			importedPassword,
		];
		const stored = readFileSync(raw);
		// Catch the code even in free text, without matching digits inside a longer timestamp or id.
		const securityCodeValue = new RegExp(`(?<!\\d)${card.securityCode}(?!\\d)`);
		assert.equal(securityCodeValue.test(stored.toString("utf8")), true);
		assert.equal(securityCodeValue.test(`code is ${card.securityCode}.`), true);
		assert.equal(securityCodeValue.test(`at: "1${card.securityCode}00"`), false);
		assert.ok(
			seen.some((input) =>
				input.includes(
					JSON.stringify('Saved cards:\n- {"nickname":"Travel","last4":"9010"}').slice(1, -1),
				),
			),
			"model input contains the public card summary",
		);
		for (const value of privateValues) {
			assert.equal(stored.includes(value), true, "a private value is missing from the Vault");
			assert.equal(
				seen.some((input) => input.includes(value)),
				false,
				"model input contains a private value",
			);
			assert.equal(
				stderr.some((line) => line.includes(value)),
				false,
				"logs contain a private value",
			);
		}
		assert.equal(
			seen.some((input) => securityCodeValue.test(input)),
			false,
			"model input contains the security code",
		);
		assert.equal(
			stderr.some((line) => securityCodeValue.test(line)),
			false,
			"logs contain the security code",
		);
		for (const file of allFiles(dataDir)) {
			if (file === raw) continue;
			const bytes = readFileSync(file);
			const label = path.relative(dataDir, file);
			assert.equal(
				privateValues.some((value) => bytes.includes(value)),
				false,
				`${label} contains a private value`,
			);
			assert.equal(
				securityCodeValue.test(bytes.toString("utf8")),
				false,
				`${label} contains the security code`,
			);
		}
	});
});

test("web_fetch.login: omitted when Vault has 0 logins, added on first login, removed when last login is deleted", async () => {
	await withTempDir(async (dataDir) => {
		const h = await openLoginHarness(dataDir, [], []);
		try {
			const hasLoginParam = async () => {
				const agent = await h.bot.initialPrimary.conversation.agent(ctx);
				const wf = agent.tools.find((tool) => tool.name === "web_fetch");
				const props =
					(wf?.parameters as { properties?: Record<string, unknown> })?.properties ?? {};
				return "login" in props;
			};
			assert.equal(await hasLoginParam(), false, "no login param when Vault has 0 logins");
			const added = await h.bot.vault.addLogin({
				websites: ["example.com"],
				username: USERNAME,
				password: PASSWORD,
			});
			assert.equal(await hasLoginParam(), true, "login param appears when Vault has >= 1 login");
			await h.bot.vault.remove(added.id);
			assert.equal(
				await hasLoginParam(),
				false,
				"login param disappears when last login is removed",
			);
		} finally {
			await h.bot.close().catch(() => {});
		}
	});
});

test("web_fetch.login: first use asks, Allow fills server-side, the next use is remembered; the password is in no other file", async () => {
	await withTempDir(async (dataDir) => {
		const sent: Sent[] = [];
		const seen: string[] = [];
		const stderr: string[] = [];
		const write = process.stderr.write.bind(process.stderr);
		process.stderr.write = ((chunk: string | Uint8Array) => {
			stderr.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		let h = await openLoginHarness(dataDir, sent, seen);
		try {
			const login = await h.bot.vault.addLogin({
				websites: ["example.com"],
				username: USERNAME,
				password: PASSWORD,
				hints: "Use for the shop",
			});
			const pi = h.bot.initialPrimary;
			const convId = pi.conversation.id;

			// 1. first use: a card, nothing sent anywhere (<vault> lists id, websites and hints; never username/password)
			const pageUrl = "https://shop.example.com/login";
			const first = await toolTurn(h, convId, "web_fetch", { url: pageUrl, login: "auto" });
			assert.equal(first.isError, true);
			assert.match(first.text, /Approval needed/);
			assert.ok(
				seen.some((input) =>
					input.includes(`id ${login.id}: example.com — when to use: Use for the shop`),
				),
				"<vault> section lists the saved login metadata",
			);
			assert.deepEqual(sent, [], "nothing is fetched before the owner allows");
			const cards = (await h.bot.approvals.list(convId)).filter((card) => card.kind === "login");
			assert.equal(cards.length, 1);
			const card = cards[0];
			assert.ok(card);
			assert.equal(card.status, "pending");
			assert.equal(card.host, "shop.example.com");
			assert.equal(card.pathPreview, "example.com");
			assert.equal(card.argsHash, login.id);

			// 2. Allow: remembered per bot + item, the retry fills on the server
			let retried = { text: "", isError: false };
			h.faux.setResponses([
				h.record(() =>
					fauxAssistantMessage([fauxToolCall("web_fetch", { url: pageUrl, login: "auto" })], {
						stopReason: "toolUse",
					}),
				),
				h.record((context) => {
					const last = context.messages.at(-1);
					if (last?.role === "toolResult")
						retried = {
							isError: Boolean(last.isError),
							text: last.content
								.filter((b): b is { type: "text"; text: string } => b.type === "text")
								.map((b) => b.text)
								.join("\n"),
						};
					return fauxAssistantMessage("signed in");
				}),
			]);
			const decided = await h.bot.approvals.decide(pi.slug, convId, card.id, "allow");
			assert.equal(decided?.status, "allowed");
			await (await h.bot.harness.conversation(convId, ctx))?.waitForIdle(ctx);
			assert.equal(retried.isError, false, retried.text);
			assert.match(retried.text, /^filled: signed in to shop\.example\.com/);
			assert.deepEqual(
				readVaultGrants(vaultGrantsFile(dataDir)).map((grant) => [grant.bot, grant.item]),
				[[`${pi.slug}#${Number(convId)}`, login.id]],
			);
			const post = (sent as Sent[]).find((request) => request.method === "POST");
			assert.ok(post, "the form was submitted");
			assert.equal(post.url, "https://shop.example.com/session");
			assert.match(post.cookie, /csrf=c1/);
			assert.equal(new URLSearchParams(post.body).get("password"), PASSWORD);

			// 3. the session works for web_fetch on that site (the URL is the user's, so no web card)
			const account = "https://shop.example.com/account";
			const fetched = await toolTurn(h, convId, "web_fetch", { url: account }, `open ${account}`);
			assert.equal(fetched.isError, false, fetched.text);
			assert.match(fetched.text, /Welcome back, your orders: 3/);
			assert.equal(fetched.text.includes(SESSION), false);

			// 4. second use by the same bot: no new card
			const again = await toolTurn(h, convId, "web_fetch", { url: pageUrl, login: "auto" });
			assert.equal(again.isError, false, again.text);
			assert.equal(
				(await h.bot.approvals.list(convId)).filter((c) => c.kind === "login").length,
				1,
			);

			// 5. another bot has to ask for itself
			const { conversation: scout } = await createBot(h.bot.harness, {
				slug: "scout",
				role: "Scout.",
			});
			const scoutTry = await toolTurn(h, scout.id, "web_fetch", {
				url: pageUrl,
				login: login.id,
			});
			assert.equal(scoutTry.isError, true);
			assert.match(scoutTry.text, /Approval needed/);

			// 6. remembered across a restart (the session cookie is not: memory only)
			await h.bot.close();
			h = await openLoginHarness(dataDir, sent, seen);
			const afterRestart = await toolTurn(h, convId, "web_fetch", {
				url: pageUrl,
				login: "auto",
			});
			assert.equal(afterRestart.isError, false, afterRestart.text);
			assert.equal(
				(await h.bot.approvals.list(convId)).filter((c) => c.kind === "login").length,
				1,
			);
		} finally {
			await h.bot.close().catch(() => {});
			process.stderr.write = write;
		}

		// The password never reached the model: not in any input, any tool result, the card, or a log line.
		assert.ok(seen.length > 0);
		for (const input of seen) {
			assert.equal(input.includes(PASSWORD), false, "a model input carries the password");
			assert.equal(input.includes(USERNAME), false, "a model input carries the username");
			assert.equal(input.includes(SESSION), false, "a model input carries the session cookie");
		}
		assert.equal(stderr.join("").includes(PASSWORD), false);
		// Every persisted file except the Vault itself: SQLite (transcripts, docs, memory), its WAL, grants, state.
		const vaultFile = path.join(dataDir, "state", "vault-items.json");
		const files = allFiles(dataDir);
		assert.ok(
			files.some(
				(file) => file.endsWith(".sqlite") || file.includes("sqlite") || file.endsWith(".db"),
			),
		);
		for (const file of files) {
			const bytes = readFileSync(file);
			if (file === vaultFile) {
				assert.ok(bytes.includes(PASSWORD), "the Vault keeps the password");
				continue;
			}
			assert.equal(
				bytes.includes(PASSWORD),
				false,
				`${path.relative(dataDir, file)} holds the password`,
			);
			assert.equal(
				bytes.includes(SESSION),
				false,
				`${path.relative(dataDir, file)} holds the session`,
			);
		}
	});
});

test("vault_login: a page, redirect or form address outside the login's websites is refused before anything is sent", async () => {
	await withTempDir(async (dataDir) => {
		const sent: Sent[] = [];
		const seen: string[] = [];
		const h = await openLoginHarness(dataDir, sent, seen);
		try {
			const login = await h.bot.vault.addLogin({
				websites: ["example.com"],
				username: USERNAME,
				password: PASSWORD,
			});
			const pi = h.bot.initialPrimary;
			const convId = pi.conversation.id;
			// approve once so the domain gates, not the card, decide below
			await toolTurn(h, convId, "web_fetch", {
				url: "https://shop.example.com/login",
				login: "auto",
			});
			const card = (await h.bot.approvals.list(convId)).find((c) => c.kind === "login");
			assert.ok(card);
			h.faux.setResponses([h.record(() => fauxAssistantMessage("ok"))]);
			await h.bot.approvals.decide(pi.slug, convId, card.id, "allow");
			await (await h.bot.harness.conversation(convId, ctx))?.waitForIdle(ctx);
			sent.length = 0;

			const cases: [string, RegExp][] = [
				["https://example.com.evil.test/login", /not for example\.com\.evil\.test/],
				["https://evilexample.com/login", /not for evilexample\.com/],
				["http://shop.example.com/login", /not https/],
				["https://shop.example.com/phish", /not for collector\.test/],
				["https://shop.example.com/bounce", /not for evil\.test/],
			];
			for (const [url, reason] of cases) {
				const result = await toolTurn(h, convId, "web_fetch", {
					url,
					login: login.id,
				});
				assert.equal(result.isError, true, url);
				assert.match(result.text, reason, url);
				assert.equal(result.text.includes(PASSWORD), false);
			}
			// Nothing was ever sent to a foreign host, and no request carried the password.
			for (const request of sent) {
				assert.equal(new URL(request.url).hostname, "shop.example.com", request.url);
				assert.equal(request.body.includes(PASSWORD), false, request.url);
			}
			// without an item, a page with no matching login is refused too
			const none = await toolTurn(h, convId, "web_fetch", {
				url: "https://other.test/login",
				login: "auto",
			});
			assert.match(none.text, /no login for other\.test/);
		} finally {
			await h.bot.close().catch(() => {});
		}
		for (const input of seen) assert.equal(input.includes(PASSWORD), false);
	});
});

test("vault_login: a wrong password reads as an error, and the Deny of a card stores no grant", async () => {
	await withTempDir(async (dataDir) => {
		const sent: Sent[] = [];
		const seen: string[] = [];
		const h = await openLoginHarness(dataDir, sent, seen);
		try {
			const wrong = await h.bot.vault.addLogin({
				websites: ["example.com"],
				username: USERNAME,
				password: `wrong-${randomBytes(6).toString("hex")}`,
			});
			const pi = h.bot.initialPrimary;
			const convId = pi.conversation.id;
			await toolTurn(h, convId, "web_fetch", {
				url: "https://shop.example.com/login",
				login: "auto",
			});
			const card = (await h.bot.approvals.list(convId)).find((c) => c.kind === "login");
			assert.ok(card);
			await h.bot.approvals.decide(pi.slug, convId, card.id, "deny");
			assert.deepEqual(readVaultGrants(vaultGrantsFile(dataDir)), []);
			assert.deepEqual(sent, []);
			// a new request asks again; this time allowed, the site rejects the password
			await toolTurn(h, convId, "web_fetch", {
				url: "https://shop.example.com/login",
				login: "auto",
			});
			const second = (await h.bot.approvals.list(convId)).find(
				(c) => c.kind === "login" && c.status === "pending",
			);
			assert.ok(second);
			h.faux.setResponses([h.record(() => fauxAssistantMessage("ok"))]);
			await h.bot.approvals.decide(pi.slug, convId, second.id, "allow");
			await (await h.bot.harness.conversation(convId, ctx))?.waitForIdle(ctx);
			const result = await toolTurn(h, convId, "web_fetch", {
				url: "https://shop.example.com/login",
				login: wrong.id,
			});
			assert.equal(result.isError, true);
			assert.match(result.text, /showed its sign-in form again/);
		} finally {
			await h.bot.close().catch(() => {});
		}
	});
});

test("vault_login: two first calls at once raise ONE card; a repeat finds it pending, then denied", async () => {
	await withTempDir(async (dataDir) => {
		const sent: Sent[] = [];
		const seen: string[] = [];
		const h = await openLoginHarness(dataDir, sent, seen);
		try {
			const login = await h.bot.vault.addLogin({
				websites: ["example.com"],
				username: USERNAME,
				password: PASSWORD,
			});
			const convId = h.bot.initialPrimary.conversation.id;
			const bot = await botForConversation(h.bot.harness, convId);
			assert.ok(bot);
			const ask = (task: number) =>
				h.bot.approvals.raiseLogin({
					bot,
					conversationId: convId,
					task,
					callId: `c${task}`,
					host: "shop.example.com",
					item: login.id,
					label: "example.com",
				});
			const outcomes = await Promise.all([ask(9001), ask(9002)]);
			assert.deepEqual(outcomes.map((outcome) => outcome.kind).sort(), ["duplicate", "raised"]);
			assert.equal(
				(await h.bot.approvals.list(convId)).filter((c) => c.kind === "login").length,
				1,
			);

			const pending = outcomes.find((outcome) => outcome.kind === "duplicate");
			assert.ok(pending?.kind === "duplicate" && pending.approval.status === "pending");
			const card = (await h.bot.approvals.list(convId)).find((c) => c.kind === "login");
			assert.ok(card);
			await h.bot.approvals.decide(bot.slug, convId, card.id, "deny");
			const denied = await ask(card.task); // the task that raised it asks again after the Deny
			assert.ok(denied.kind === "duplicate" && denied.approval.status === "denied");
			assert.deepEqual(sent, []);
		} finally {
			await h.bot.close().catch(() => {});
		}
	});
});

test("vault_login: the model calls of a turn that uses it count in the usage ledger like any other turn", async () => {
	await withTempDir(async (dataDir) => {
		const sent: Sent[] = [];
		const seen: string[] = [];
		const h = await openLoginHarness(dataDir, sent, seen);
		try {
			await h.bot.vault.addLogin({
				websites: ["example.com"],
				username: USERNAME,
				password: PASSWORD,
			});
			const convId = h.bot.initialPrimary.conversation.id;
			const before = (await h.bot.usage.report()).total.calls;
			const attempt = await toolTurn(h, convId, "web_fetch", {
				url: "https://other.test/login",
				login: "auto",
			});
			assert.equal(attempt.isError, true);
			// The call that asked for web_fetch(login) and the one that read its result; the tool itself calls no model.
			assert.equal((await h.bot.usage.report()).total.calls - before, 2);
		} finally {
			await h.bot.close().catch(() => {});
		}
	});
});

test("vault_login: JS-rendered sign-in page refusal hints browser open + fill_login", () => {
	const result = findSignInForm(
		"<html><body><div id='root'>Please enable JavaScript</div></body></html>",
		new URL("https://app.example.com/login"),
	);
	assert.equal(result.kind, "refused");
	assert.match(result.reason, /browser/i);
	assert.match(result.reason, /fill_login/);
});
