// Unit, durability, and HTTP API tests for read-only pi CLI auth.json import (src/core/pi-auth-import.ts).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileCredentialStore, modelAuthPath } from "../src/core/credentials.ts";
import { createBotModels } from "../src/core/models.ts";
import { PI_AUTH_MAX_BYTES } from "../src/core/pi-auth-import.ts";
import { getDefaultModel } from "../src/core/routine-store.ts";
import { Subscriptions } from "../src/core/subscriptions.ts";
import { startWebServer } from "../src/web/app.ts";
import { Auth, loadOwnerKey } from "../src/web/auth.ts";
import { assignDefaultModelOnConnect } from "../src/web/models-api.ts";
import { SessionStore } from "../src/web/session-store.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

function makeTempDir(prefix: string): string {
	return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSubs(dir: string, piAuthPath: string) {
	const modelAuth = path.join(dir, "model-auth.json");
	const credentials = fileCredentialStore(modelAuth);
	const models = createBotModels(credentials);
	const connected: string[] = [];
	const subs = new Subscriptions({
		models,
		credentials,
		piAuthPath,
		log: () => {},
		onConnected: (providerId) => {
			connected.push(providerId);
		},
	});
	return { subs, credentials, models, modelAuth, connected };
}

test("previewPiAuthImport handles missing, invalid JSON, non-object, and oversized files without leaking content", async () => {
	const dir = makeTempDir("pot-import-pi-err-");
	try {
		const missingPath = path.join(dir, "missing.json");
		const { subs: s1 } = makeSubs(dir, missingPath);
		assert.deepEqual(await s1.previewPiAuthImport(), { found: false, items: [] });

		const canary = "sk-SUPER-SECRET-CANARY-99999";
		const badJson = path.join(dir, "bad.json");
		writeFileSync(badJson, `{"openai":{"type":"api_key","key":"${canary}"`, "utf8");
		const { subs: s2 } = makeSubs(dir, badJson);
		const p2 = await s2.previewPiAuthImport();
		assert.equal(p2.found, true);
		assert.deepEqual(p2.items, []);
		assert.match(p2.error ?? "", /valid JSON/i);
		assert.equal(JSON.stringify(p2).includes(canary), false);

		const arrJson = path.join(dir, "arr.json");
		writeFileSync(arrJson, JSON.stringify([canary]), "utf8");
		const { subs: s3 } = makeSubs(dir, arrJson);
		const p3 = await s3.previewPiAuthImport();
		assert.equal(p3.found, true);
		assert.match(p3.error ?? "", /JSON object/i);
		assert.equal(JSON.stringify(p3).includes(canary), false);

		const hugeJson = path.join(dir, "huge.json");
		writeFileSync(hugeJson, " ".repeat(PI_AUTH_MAX_BYTES + 16), "utf8");
		const { subs: s4 } = makeSubs(dir, hugeJson);
		const p4 = await s4.previewPiAuthImport();
		assert.equal(p4.found, true);
		assert.match(p4.error ?? "", /too large/i);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("preview and import classify api_key, oauth, !command, env-var ref, already_connected, and unknown; never copy oauth or touch source", async () => {
	const dir = makeTempDir("pot-import-pi-mix-");
	try {
		const piAuthFile = path.join(dir, "pi-auth.json");
		const secrets = [
			"sk-openai-literal-12345",
			"gsk-groq-command-ignored",
			"oauth-refresh-secret-abc",
			"oauth-access-secret-xyz",
			"existing-google-key-777",
			"cf-token-literal-888",
		];
		const sourcePayload = JSON.stringify(
			{
				openai: { type: "api_key", key: secrets[0] },
				"cloudflare-workers-ai": {
					type: "api_key",
					key: secrets[5],
					env: { CLOUDFLARE_ACCOUNT_ID: "acct-123" },
				},
				anthropic: {
					type: "oauth",
					refresh: secrets[2],
					access: secrets[3],
					expires: Date.now() + 3600_000,
				},
				groq: { type: "api_key", key: `!op read op://vault/groq/${secrets[1]}` },
				mistral: { type: "api_key", key: "MISTRAL_API_KEY" },
				google: { type: "api_key", key: "sk-should-not-overwrite" },
				"unknown-provider": { type: "api_key", key: "sk-unknown-999" },
				deepseek: { type: "api_key", key: "   " },
			},
			null,
			2,
		);
		writeFileSync(piAuthFile, sourcePayload, { mode: 0o600 });
		const beforeStat = statSync(piAuthFile);

		const { subs, credentials, modelAuth, connected } = makeSubs(dir, piAuthFile);
		await credentials.modify("google", async () => ({
			type: "api_key",
			key: secrets[4],
		}));

		const preview = await subs.previewPiAuthImport();
		assert.equal(preview.found, true);
		assert.equal(preview.error, undefined);

		// No secret byte may appear in preview output.
		const previewJson = JSON.stringify(preview);
		for (const secret of secrets) {
			assert.equal(previewJson.includes(secret), false, `preview must not leak ${secret}`);
		}

		const byId = new Map(preview.items.map((item) => [item.providerId, item]));
		assert.equal(byId.get("openai")?.status, "ready");
		assert.equal(byId.get("cloudflare-workers-ai")?.status, "ready");
		assert.equal(byId.get("anthropic")?.status, "oauth_signin_required");
		assert.equal(byId.get("google")?.status, "already_connected");
		assert.equal(byId.get("groq")?.status, "skipped_dynamic");
		assert.equal(byId.get("mistral")?.status, "skipped_dynamic");
		assert.equal(byId.get("unknown-provider")?.status, "unsupported");
		assert.equal(byId.get("deepseek")?.status, "invalid");

		// Even if a caller explicitly passes oauth, already_connected, and !command IDs, only ready literal api_keys import.
		const result = await subs.importPiAuth([
			"openai",
			"cloudflare-workers-ai",
			"anthropic",
			"google",
			"groq",
			"mistral",
		]);
		const resultJson = JSON.stringify(result);
		for (const secret of secrets) {
			assert.equal(resultJson.includes(secret), false, `import result must not leak ${secret}`);
		}
		assert.deepEqual(result.imported, ["openai", "cloudflare-workers-ai"]);
		assert.deepEqual(result.skipped, [
			{ providerId: "anthropic", reason: "oauth_signin_required" },
			{ providerId: "google", reason: "already_connected" },
			{ providerId: "groq", reason: "skipped_dynamic" },
			{ providerId: "mistral", reason: "skipped_dynamic" },
		]);
		assert.deepEqual(connected, ["openai", "cloudflare-workers-ai"]);

		// Verify persisted model-auth.json is 0600, has imported keys, preserved google, and has NO anthropic oauth.
		assert.equal(statSync(modelAuth).mode & 0o777, 0o600);
		assert.deepEqual(await credentials.read("openai"), { type: "api_key", key: secrets[0] });
		assert.deepEqual(await credentials.read("cloudflare-workers-ai"), {
			type: "api_key",
			key: secrets[5],
			env: { CLOUDFLARE_ACCOUNT_ID: "acct-123" },
		});
		assert.deepEqual(await credentials.read("google"), { type: "api_key", key: secrets[4] });
		assert.equal(await credentials.read("anthropic"), undefined);
		assert.equal(await credentials.read("groq"), undefined);

		// Source ~/.pi/agent/auth.json must be strictly untouched (same content & mtime).
		assert.equal(readFileSync(piAuthFile, "utf8"), sourcePayload);
		assert.equal(statSync(piAuthFile).mtimeMs, beforeStat.mtimeMs);

		// Reopen credential store (restart durability): imported keys survive.
		const reopened = fileCredentialStore(modelAuth);
		assert.deepEqual(await reopened.read("openai"), { type: "api_key", key: secrets[0] });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("HTTP /api/settings/subscriptions/import-pi enforces auth, validates body, imports cleanly, and assigns default model", async () => {
	const dir = makeTempDir("pot-import-pi-http-");
	const piAuthFile = path.join(dir, "pi-auth.json");
	const secretKey = "sk-http-import-secret-12345";
	writeFileSync(
		piAuthFile,
		JSON.stringify({
			openai: { type: "api_key", key: secretKey },
			anthropic: { type: "oauth", refresh: "r-secret", access: "a-secret", expires: 1 },
		}),
		{ mode: 0o600 },
	);

	const bot = await openFauxBot(dir);
	const credentials = fileCredentialStore(modelAuthPath(bot.stateDir));
	const models = createBotModels(credentials);
	const subs = new Subscriptions({
		models,
		credentials,
		piAuthPath: piAuthFile,
		log: () => {},
		onConnected: (providerId) => assignDefaultModelOnConnect(bot, models, providerId),
	});
	const auth = new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir));
	const web = await startWebServer({
		bot,
		auth,
		subscriptions: subs,
		host: "127.0.0.1",
		port: 0,
		log: () => {},
	});

	try {
		// Unauthenticated requests are refused with 401.
		const unauthGet = await fetch(`${web.url}/api/settings/subscriptions/import-pi`);
		assert.equal(unauthGet.status, 401);

		// Sign in via one-time link to obtain session cookie.
		const signinRes = await fetch(web.signinUrl(), { redirect: "manual" });
		const setCookie = signinRes.headers.get("set-cookie") ?? "";
		const cookie = setCookie.split(";")[0] ?? "";
		assert.ok(cookie.startsWith("pibot_session="));

		// GET preview returns metadata only, zero secrets.
		const previewRes = await fetch(`${web.url}/api/settings/subscriptions/import-pi`, {
			headers: { Cookie: cookie },
		});
		assert.equal(previewRes.status, 200);
		const previewText = await previewRes.text();
		assert.equal(previewText.includes(secretKey), false);
		assert.equal(previewText.includes("r-secret"), false);
		const preview = JSON.parse(previewText) as {
			found: boolean;
			items: { providerId: string; status: string }[];
		};
		assert.equal(preview.found, true);
		assert.equal(preview.items.find((i) => i.providerId === "openai")?.status, "ready");
		assert.equal(
			preview.items.find((i) => i.providerId === "anthropic")?.status,
			"oauth_signin_required",
		);

		// POST with invalid body -> 400.
		const badPost = await fetch(`${web.url}/api/settings/subscriptions/import-pi`, {
			method: "POST",
			headers: {
				Cookie: cookie,
				Origin: web.url,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ providerIds: [] }),
		});
		assert.equal(badPost.status, 400);

		// POST valid import -> 200, persists key, assigns default model on first connect.
		const okPost = await fetch(`${web.url}/api/settings/subscriptions/import-pi`, {
			method: "POST",
			headers: {
				Cookie: cookie,
				Origin: web.url,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ providerIds: ["openai", "anthropic"] }),
		});
		assert.equal(okPost.status, 200);
		const importBodyText = await okPost.text();
		assert.equal(importBodyText.includes(secretKey), false);
		const importBody = JSON.parse(importBodyText) as {
			imported: string[];
			skipped: { providerId: string; reason: string }[];
		};
		assert.deepEqual(importBody.imported, ["openai"]);
		assert.deepEqual(importBody.skipped, [
			{ providerId: "anthropic", reason: "oauth_signin_required" },
		]);

		const defaultModel = await getDefaultModel(bot.harness);
		assert.equal(defaultModel?.provider, "openai");
	} finally {
		await web.close();
		subs.close();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
