// OAuth grants in the connector vault (docs/app-catalog-design.md §4, PR B1): one entry per server account under
// `connector-oauth:`, written through the same 0600 atomic queue as every other entry, read back only in the shape
// connector-vault.ts wrote, and a refresh that saves nothing once the entry is gone. No caller wires these in yet.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	type ConnectorOAuthGrant,
	type ConnectorOAuthGrantRead,
	createConnectorVault,
} from "../src/core/connector-vault.ts";

function withDir<T>(run: (file: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-oauth-vault-"));
	return run(path.join(dir, "vault.json")).finally(() =>
		rmSync(dir, { recursive: true, force: true }),
	);
}

const KEY = "connector-oauth:app-notion:default";
const REDIRECT = "https://bot.example/api/connectors/oauth/callback/notion";
/** A grant as PR B2's finish writes it, in pi-mcp's own shapes; the canaries would be obvious in a wrong place. */
const GRANT: ConnectorOAuthGrant = {
	clientInformation: {
		client_id: "CLIENT-CANARY",
		client_name: "pi-bot",
		redirect_uris: [REDIRECT],
		token_endpoint_auth_method: "none",
	},
	tokens: {
		access_token: "ACCESS-CANARY",
		token_type: "Bearer",
		expires_in: 28800,
		refresh_token: "REFRESH-CANARY",
		scope: "default",
	},
	tokensExpireAt: Date.UTC(2026, 10, 23, 12) + 28_800_000,
	discovery: { authorizationServerUrl: "https://mcp.notion.com" },
	scope: "default",
	redirectUri: REDIRECT,
};
const ROTATED: ConnectorOAuthGrant = {
	...GRANT,
	tokens: { ...GRANT.tokens, access_token: "ACCESS-2", refresh_token: "REFRESH-2" },
};
const rawFile = (file: string): Record<string, { type: string; key?: string }> =>
	JSON.parse(readFileSync(file, "utf8"));

/** The grant of a `present` read; anything else fails the test. */
async function grantOf(read: Promise<ConnectorOAuthGrantRead>): Promise<ConnectorOAuthGrant> {
	const held = await read;
	if (held.state !== "present")
		throw new assert.AssertionError({ message: `the grant is not present: ${held.state}` });
	return held.grant;
}

test("a grant round-trips under connector-oauth:<server>:<account>, per server and account, in the api-key envelope", async () =>
	withDir(async (file) => {
		const vault = createConnectorVault(file);
		assert.deepEqual(await vault.readOAuth("app-notion", "default"), { state: "missing" });
		await vault.writeOAuth("app-notion", "default", GRANT);
		assert.deepEqual(await grantOf(vault.readOAuth("app-notion", "default")), GRANT);
		assert.deepEqual(Object.keys(rawFile(file)), [KEY]);
		assert.equal(rawFile(file)[KEY]?.type, "api_key");
		assert.deepEqual(JSON.parse(rawFile(file)[KEY]?.key ?? ""), GRANT);
		await vault.writeOAuth("app-linear", "default", { ...GRANT, scope: "read" });
		assert.deepEqual(Object.keys(rawFile(file)).sort(), [
			"connector-oauth:app-linear:default",
			KEY,
		]);
		assert.deepEqual(await vault.readOAuth("app-notion", "work"), { state: "missing" });
		// The key refuses what `connector:` refuses: a read answers `error` (fail closed, as `read` does), a write rejects.
		const badKey = await vault.readOAuth("a:b", "default");
		assert.match(badKey.state === "error" ? badKey.detail : badKey.state, /must not contain ":"/);
		await assert.rejects(
			vault.writeOAuth("app-notion", "bad account", GRANT),
			/connector account must be/,
		);
		// A grant that would read back as missing is refused before the file; the message names fields, never a value.
		await assert.rejects(
			vault.writeOAuth("app-todoist", "default", { ...GRANT, tokensExpireAt: Number.NaN }),
			(error: unknown) => {
				assert.match(String(error), /a finite tokensExpireAt/);
				assert.equal(String(error).includes("CANARY"), false);
				return true;
			},
		);
		assert.equal(rawFile(file)["connector-oauth:app-todoist:default"], undefined);
		// Only the grant's own fields are stored: a whole pi-mcp state object leaves its PKCE verifier and state behind.
		const withFlowState = { ...GRANT, codeVerifier: "VERIFIER-CANARY", oauthState: "STATE-CANARY" };
		await vault.writeOAuth("app-todoist", "default", withFlowState);
		await vault.replaceOAuth("app-todoist", "default", withFlowState);
		const stored = readFileSync(file, "utf8");
		assert.equal(stored.includes("VERIFIER-CANARY"), false);
		assert.equal(stored.includes("STATE-CANARY"), false);
		assert.deepEqual(await grantOf(vault.readOAuth("app-todoist", "default")), GRANT);
	}));

test("the file stays 0600 after every grant write and removal", async () =>
	withDir(async (file) => {
		const vault = createConnectorVault(file);
		await vault.writeOAuth("app-notion", "default", GRANT);
		assert.equal(statSync(file).mode & 0o777, 0o600);
		await vault.replaceOAuth("app-notion", "default", ROTATED);
		assert.equal(statSync(file).mode & 0o777, 0o600);
		await vault.removeOAuth("app-notion", "default");
		assert.equal(statSync(file).mode & 0o777, 0o600);
	}));

test("a refresh saves only while the entry exists: after a Disconnect it is a no-op and the file is unchanged", async () =>
	withDir(async (file) => {
		const vault = createConnectorVault(file);
		// Never connected: nothing to refresh, nothing written (no file at all).
		assert.equal(await vault.replaceOAuth("app-notion", "default", ROTATED), false);
		assert.equal(existsSync(file), false);
		await vault.writeOAuth("app-notion", "default", GRANT);
		assert.equal(await vault.replaceOAuth("app-notion", "default", ROTATED), true);
		assert.equal(
			(await grantOf(vault.readOAuth("app-notion", "default"))).tokens.refresh_token,
			"REFRESH-2",
		);
		// The Disconnect that lands while a refresh is in flight: the refresh's save finds nothing and writes nothing.
		await vault.removeOAuth("app-notion", "default");
		assert.equal(await vault.replaceOAuth("app-notion", "default", ROTATED), false);
		assert.deepEqual(await vault.readOAuth("app-notion", "default"), { state: "missing" });
		assert.deepEqual(rawFile(file), {});
		assert.equal(readFileSync(file, "utf8").includes("CANARY"), false);
		await vault.removeOAuth("app-notion", "default"); // idempotent
		assert.deepEqual(rawFile(file), {});
	}));

test("a malformed entry is ignored (missing, not an error); a vault that cannot be read is an error", async () =>
	withDir(async (file) => {
		const vault = createConnectorVault(file);
		const store = (entry: unknown) =>
			writeFileSync(file, JSON.stringify({ [KEY]: entry }), { mode: 0o600 });
		for (const entry of [
			{ type: "api_key", key: "{not json" },
			{ type: "api_key", key: JSON.stringify({ tokens: { access_token: "ACCESS-CANARY" } }) },
			// A NaN expiry became null in the file: not a grant we can time.
			{ type: "api_key", key: JSON.stringify({ ...GRANT, tokensExpireAt: null }) },
			{ type: "api_key", key: JSON.stringify({ ...GRANT, discovery: {} }) },
			{
				type: "api_key",
				key: JSON.stringify({ ...GRANT, tokens: { ...GRANT.tokens, refresh_token: 7 } }),
			},
			{ type: "oauth", refresh: "r", access: "a", expires: 1 }, // another writer's entry in the slot
			{ type: "api_key" }, // no key at all
		]) {
			store(entry);
			assert.deepEqual(await vault.readOAuth("app-notion", "default"), { state: "missing" });
		}
		// Fail closed as for a bearer secret: the detail is the file's, never an entry's value.
		writeFileSync(file, "{not json", { mode: 0o600 });
		const broken = await vault.readOAuth("app-notion", "default");
		assert.match(broken.state === "error" ? broken.detail : broken.state, /not valid JSON/);
	}));

test("the other entries are untouched: secrets and named secrets survive grant writes and removals through one queue, and never read as grants", async () =>
	withDir(async (file) => {
		const vault = createConnectorVault(file);
		await vault.write("app-notion", "default", "bearer-secret-1");
		await vault.writeSecret("wifi", "passphrase 1");
		// Concurrent with a grant write and another secret write: one queue, nothing lost.
		await Promise.all([
			vault.writeOAuth("app-notion", "default", GRANT),
			vault.write("app-linear", "default", "bearer-secret-2"),
			vault.replaceOAuth("app-notion", "default", ROTATED),
		]);
		assert.deepEqual(await vault.read("app-notion", "default"), {
			state: "present",
			secret: "bearer-secret-1",
		});
		assert.deepEqual(await vault.read("app-linear", "default"), {
			state: "present",
			secret: "bearer-secret-2",
		});
		assert.deepEqual(
			(await vault.listSecrets()).map((secret) => secret.name),
			["wifi"],
		);
		assert.deepEqual(await vault.readSecrets(), new Map([["wifi", "passphrase 1"]]));
		// A bearer secret is not a grant, and a grant is not a bearer secret: the two keys are distinct.
		assert.deepEqual(await vault.readOAuth("app-linear", "default"), { state: "missing" });
		await vault.removeOAuth("app-notion", "default");
		await vault.removeOAuth("app-linear", "default");
		assert.deepEqual(await vault.read("app-notion", "default"), {
			state: "present",
			secret: "bearer-secret-1",
		});
		assert.equal((await vault.readSecrets()).get("wifi"), "passphrase 1");
		assert.deepEqual(Object.keys(rawFile(file)).sort(), [
			"_secret:wifi",
			"connector:app-linear:default",
			"connector:app-notion:default",
		]);
	}));

test("removeServer drops every account's grant of that server and no other server's (PR B2)", async () =>
	withDir(async (file) => {
		const vault = createConnectorVault(file);
		await vault.write("app-notion", "default", "api-key-secret");
		await vault.writeOAuth("app-notion", "default", GRANT);
		await vault.writeOAuth("app-notion", "work", ROTATED);
		await vault.writeOAuth("app-linear", "default", GRANT);
		// `keepAccount` names a kept api-key secret (web.ts); it never keeps a grant.
		await vault.removeServer("app-notion", "default");
		assert.deepEqual(Object.keys(rawFile(file)).sort(), [
			"connector-oauth:app-linear:default",
			"connector:app-notion:default",
		]);
		await vault.removeServer("app-notion");
		assert.deepEqual(Object.keys(rawFile(file)), ["connector-oauth:app-linear:default"]);
		assert.equal((await vault.readOAuth("app-linear", "default")).state, "present");
	}));

test("(M10 slice A) a static-client grant holds only tokens: no clientInformation, no discovery, and it round-trips", async () =>
	withDir(async (file) => {
		const vault = createConnectorVault(file);
		// docs/google-design.md D6: the client lives in its own key, so a Google app's grant is tokens, expiry, scope, redirect.
		const staticGrant: ConnectorOAuthGrant = {
			tokens: {
				access_token: "GOOGLE-ACCESS-CANARY",
				token_type: "Bearer",
				expires_in: 3599,
				refresh_token: "GOOGLE-REFRESH-CANARY",
				scope: "https://www.googleapis.com/auth/gmail.readonly",
			},
			tokensExpireAt: Date.UTC(2026, 11, 1, 10),
			scope: "https://www.googleapis.com/auth/gmail.readonly",
			redirectUri: "https://bot.example.com/api/connectors/oauth/callback/gmail",
		};
		await vault.writeOAuth("app-gmail", "default", staticGrant);
		assert.deepEqual(await grantOf(vault.readOAuth("app-gmail", "default")), staticGrant);
		const stored = JSON.parse(
			rawFile(file)["connector-oauth:app-gmail:default"]?.key ?? "null",
		) as Record<string, unknown>;
		assert.deepEqual(Object.keys(stored).sort(), [
			"redirectUri",
			"scope",
			"tokens",
			"tokensExpireAt",
		]);
		// A registered grant is UNTOUCHED: the old shape still round-trips and still requires its client (PR B1).
		await vault.writeOAuth("app-notion", "default", GRANT);
		assert.deepEqual(await grantOf(vault.readOAuth("app-notion", "default")), GRANT);
		// Half a client is not a grant this module wrote: either both fields or neither.
		const half = (value: unknown) => JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
		for (const broken of [
			{ ...staticGrant, discovery: { authorizationServerUrl: "https://accounts.google.com" } },
			{ ...staticGrant, clientInformation: { client_id: "CLIENT-CANARY" } },
			{ ...GRANT, discovery: undefined },
		]) {
			writeFileSync(
				file,
				JSON.stringify({ [KEY]: { type: "api_key", key: JSON.stringify(half(broken)) } }),
				{ mode: 0o600 },
			);
			assert.deepEqual(await vault.readOAuth("app-notion", "default"), { state: "missing" });
		}
	}));

test("(M10 slice A) the owner's Google client lives in ONE key, 0600, apart from every grant and secret", async () =>
	withDir(async (file) => {
		const vault = createConnectorVault(file);
		assert.deepEqual(await vault.readGoogleClient(), { state: "missing" });
		await vault.writeGoogleClient({
			clientId: "1234-owner.apps.googleusercontent.com",
			clientSecret: "CANARY-SECRET-google",
		});
		assert.deepEqual(await vault.readGoogleClient(), {
			state: "present",
			client: {
				clientId: "1234-owner.apps.googleusercontent.com",
				clientSecret: "CANARY-SECRET-google",
			},
		});
		const raw = rawFile(file);
		assert.deepEqual(Object.keys(raw), ["google-client"]);
		assert.equal(raw["google-client"]?.type, "api_key");
		assert.equal(statSync(file).mode & 0o777, 0o600);
		// One place for the Google setup: a grant and a bearer secret live under their own keys and are never read as one.
		await vault.writeOAuth("app-gmail", "default", {
			tokens: { access_token: "A", token_type: "Bearer" },
			tokensExpireAt: 1,
			scope: "s",
			redirectUri: "https://bot.example.com/cb",
		});
		await vault.write("app-gmail", "default", "bearer-secret");
		assert.deepEqual(rawFile(file)["google-client"], raw["google-client"]);
		assert.equal(
			(await vault.readGoogleClient()).state,
			"present",
			"another entry does not disturb it",
		);
		// A server removal (removeServer) never drops the install-wide client.
		await vault.removeServer("app-gmail");
		assert.equal((await vault.readGoogleClient()).state, "present");
		// Replacing it, then clearing it: idempotent, and the file keeps the mode.
		await vault.writeGoogleClient({ clientId: "2.apps", clientSecret: "second-CANARY" });
		assert.deepEqual(await vault.readGoogleClient(), {
			state: "present",
			client: { clientId: "2.apps", clientSecret: "second-CANARY" },
		});
		await vault.removeGoogleClient();
		assert.deepEqual(await vault.readGoogleClient(), { state: "missing" });
		await vault.removeGoogleClient();
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.equal(readFileSync(file, "utf8").includes("CANARY-SECRET-google"), false);
		// A refused value never reaches the file, and its message names no value.
		await assert.rejects(
			vault.writeGoogleClient({ clientId: "3.apps", clientSecret: "has a space" }),
			(error: unknown) => {
				assert.match(String(error), /client ID and a client secret/);
				assert.equal(String(error).includes("has a space"), false);
				return true;
			},
		);
		await assert.rejects(vault.writeGoogleClient({ clientId: "", clientSecret: "s" }));
		await assert.rejects(vault.writeGoogleClient({ clientId: "bad:id", clientSecret: "s" }));
		await assert.rejects(vault.writeGoogleClient({ clientId: "bad id", clientSecret: "s" }));
		await assert.rejects(vault.writeGoogleClient({ clientId: "bad\nid", clientSecret: "s" }));
		await assert.rejects(vault.writeGoogleClient({ clientId: "3.apps", clientSecret: "a\u2603b" }));
		assert.equal(readFileSync(file, "utf8").includes("has a space"), false);
		// A hand-edited entry that is not one we wrote reads as missing (a secret none of our checks saw).
		for (const entry of [
			{ type: "api_key", key: "{not json" },
			{ type: "api_key", key: JSON.stringify({ clientId: "x" }) },
			{ type: "api_key", key: JSON.stringify({ clientId: "x:y", clientSecret: "s" }) },
			{ type: "api_key", key: JSON.stringify({ clientId: "x y", clientSecret: "s" }) },
			{ type: "api_key", key: JSON.stringify({ clientId: "x\x7f", clientSecret: "s" }) },
			{ type: "api_key", key: JSON.stringify({ clientId: "x", clientSecret: "a b" }) },
			{ type: "api_key", key: JSON.stringify({ clientId: "x", clientSecret: "a\u2603b" }) },
			{ type: "oauth", key: "x" },
		]) {
			writeFileSync(file, JSON.stringify({ "google-client": entry }), { mode: 0o600 });
			assert.deepEqual(await vault.readGoogleClient(), { state: "missing" });
		}
	}));
