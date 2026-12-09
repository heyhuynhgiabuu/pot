// The one Google setup check (docs/google-design.md §5 "One setup check, two doors", M10 Google slice A): per step, ok or
// what to fix — the address, the owner's saved client, and each app's last sign-in/refresh — in plain words, never with the
// secret or a token. Pure over the state it is given: the fake state here is the shape `connector-oauth.ts` answers with,
// and test/google-oauth.test.ts runs the same function over a real vault.
import assert from "node:assert/strict";
import test from "node:test";
import type { OAuthLastWorked } from "../src/core/connector-oauth.ts";
import { checkGoogleSetup, type GoogleSetupOptions } from "../src/core/google-setup.ts";
import type { ConnectorPreset } from "../src/shared/connector-presets.ts";
import {
	GOOGLE_CLIENT_MISSING_TEXT,
	GOOGLE_SIGN_IN_AGAIN_TEXT,
	googleTurnOnAppText,
} from "../src/shared/google-errors.ts";

const GOOGLE_ISSUER = "https://accounts.google.com";

function googleApp(id: "gmail" | "google-calendar", label: string): ConnectorPreset {
	return {
		id,
		label,
		description: "Find and read.",
		developer: "Google",
		category: "Productivity",
		website: "google.com",
		icon: "todoist",
		url: `https://${id === "gmail" ? "gmailmcp" : "calendarmcp"}.googleapis.com/mcp/v1`,
		scope: "https://www.googleapis.com/auth/readonly",
		auth: { kind: "static-oauth", issuer: GOOGLE_ISSUER },
		oauthOrigins: ["https://accounts.google.com", "https://oauth2.googleapis.com"],
		allowWrite: true,
		readTools: ["search"],
		skill: `src/core/connector-skills/${id}/SKILL.md`,
	};
}

const GMAIL = googleApp("gmail", "Gmail");
const CALENDAR = googleApp("google-calendar", "Calendar");

/** The state `connector-oauth.ts` answers with, per (server, account): enough for the check, with no vault. */
function setup(options: {
	client: { clientId: string; secretLast4: string } | "missing";
	worked?: Record<string, OAuthLastWorked>;
	presets?: readonly ConnectorPreset[];
}): GoogleSetupOptions {
	return {
		origin: "https://bot.example.com",
		presets: options.presets ?? [GMAIL, CALENDAR],
		oauth: {
			googleClientState: async () =>
				options.client === "missing"
					? { state: "missing" }
					: { state: "present", ...options.client },
			lastWorked: async (server) => options.worked?.[server] ?? { state: "never" },
		},
	};
}

test("every step ok: the address, the client, and each app's last sign-in or refresh", async () => {
	const check = await checkGoogleSetup(
		setup({
			client: { clientId: "1234.apps.googleusercontent.com", secretLast4: "9f3a" },
			worked: {
				"app-gmail": { state: "worked", at: 1 },
				"app-google-calendar": { state: "worked", at: null },
			},
		}),
	);
	assert.equal(check.ok, true);
	assert.deepEqual(
		check.steps.map((step) => [step.id, step.title, step.ok, step.fix]),
		[
			["address", "Your address", true, undefined],
			["client", "Your Google client", true, undefined],
			["app", "Gmail", true, undefined],
			["app", "Calendar", true, undefined],
		],
	);
	// An app step names the catalog app (the `app-<id>` registry name), never a URL and never a secret.
	assert.equal(check.steps[2]?.app, "app-gmail");
	assert.equal(check.steps[3]?.app, "app-google-calendar");
	// workedAt: epoch ms number when observed in this run, null when only the stored grant proves it.
	assert.equal(check.steps[2]?.workedAt, 1);
	assert.equal(check.steps[3]?.workedAt, null);
});

test("a private address fails the first step with the §5 sentence, and the others still report", async () => {
	const check = await checkGoogleSetup({
		...setup({
			client: { clientId: "1234.apps", secretLast4: "0000" },
			worked: {
				"app-gmail": { state: "worked", at: 1 },
				"app-google-calendar": { state: "worked", at: 1 },
			},
		}),
		origin: "http://127.0.0.1:8787",
	});
	assert.equal(check.ok, false);
	const address = check.steps[0];
	assert.equal(address?.id, "address");
	assert.equal(address?.ok, false);
	assert.equal(
		address?.fix,
		"Google only signs in to an https address with a public name. Yours is http://127.0.0.1:8787.",
	);
	// The rest is answered anyway: the owner fixes one thing and sees what is left.
	assert.deepEqual(
		check.steps.slice(1).map((step) => step.ok),
		[true, true, true],
	);
});

test("no client saved: the client step and every app step say to set Google up first", async () => {
	const check = await checkGoogleSetup(setup({ client: "missing" }));
	assert.equal(check.ok, false);
	assert.deepEqual(
		check.steps.map((step) => [step.id, step.ok, step.fix]),
		[
			["address", true, undefined],
			["client", false, GOOGLE_CLIENT_MISSING_TEXT],
			["app", false, GOOGLE_CLIENT_MISSING_TEXT],
			["app", false, GOOGLE_CLIENT_MISSING_TEXT],
		],
	);
});

test("an app that never signed in asks for a sign-in; a refusal shows the §5 sentence of its row", async () => {
	const check = await checkGoogleSetup(
		setup({
			client: { clientId: "1234.apps", secretLast4: "0000" },
			worked: {
				"app-gmail": {
					state: "failed",
					at: 2,
					reason: "provider",
					message: GOOGLE_SIGN_IN_AGAIN_TEXT,
				},
				// A disabled Google service says what to turn on (the row's own words, from google-errors.ts).
				"app-google-calendar": {
					state: "failed",
					at: 3,
					reason: "provider",
					message: googleTurnOnAppText("Calendar"),
				},
			},
		}),
	);
	assert.equal(check.ok, false);
	assert.deepEqual(
		check.steps.slice(2).map((step) => step.fix),
		[GOOGLE_SIGN_IN_AGAIN_TEXT, "Turn on Calendar in Google"],
	);
	for (const step of check.steps.slice(2)) assert.equal("workedAt" in step, false);
	// A sign-in nobody tried yet is not a failure: it says what to do.
	const fresh = await checkGoogleSetup(
		setup({ client: { clientId: "1234.apps", secretLast4: "0000" } }),
	);
	assert.deepEqual(
		fresh.steps.slice(2).map((step) => step.fix),
		["Sign in to Gmail in Connect apps.", "Sign in to Calendar in Connect apps."],
	);
	for (const step of fresh.steps.slice(2)) assert.equal("workedAt" in step, false);
});

test("a vault that cannot be read is not the owner's mistake, and no step ever carries a secret", async () => {
	const check = await checkGoogleSetup({
		origin: "https://bot.example.com",
		presets: [GMAIL],
		oauth: {
			// The state itself carries no detail at all (connector-oauth.ts): an unreadable vault says only that.
			googleClientState: async () => ({ state: "error" }),
			lastWorked: async () => ({ state: "never" }),
		},
	});
	assert.equal(check.ok, false);
	assert.equal(
		check.steps[1]?.fix,
		"Pi-bot could not read its vault. Try again, or restart pi-bot.",
	);
	// Nothing of a vault's own message is here, because the state no longer carries one.
	assert.equal(JSON.stringify(check).includes("not valid JSON"), false);
	// Shape: every step has a title and ok, and only a failing one has a fix.
	for (const step of check.steps) {
		assert.equal(typeof step.title, "string");
		assert.equal(typeof step.ok, "boolean");
		assert.equal(step.fix === undefined, step.ok, step.title);
	}
});

test("userinfo in the origin is never echoed in the address step, and non-Google presets are skipped", async () => {
	const todoist: ConnectorPreset = {
		id: "todoist",
		label: "Todoist",
		description: "Tasks.",
		developer: "Doist",
		category: "Productivity",
		website: "todoist.com",
		icon: "todoist",
		url: "https://ai.todoist.net/mcp",
		scope: "data:read_write",
		auth: { kind: "mcp-oauth" },
		oauthOrigins: ["https://ai.todoist.net", "https://todoist.com"],
		allowWrite: true,
		readTools: ["find"],
		skill: "src/core/connector-skills/todoist/SKILL.md",
	};
	const check = await checkGoogleSetup({
		origin: "https://alice:CANARY-PW@bot.example.com",
		presets: [todoist, GMAIL],
		oauth: {
			googleClientState: async () => ({
				state: "present",
				clientId: "1234.apps",
				secretLast4: "0000",
			}),
			lastWorked: async () => ({ state: "worked", at: 1 }),
		},
	});
	assert.equal(check.ok, false);
	assert.equal(check.steps[0]?.ok, false);
	assert.equal(check.steps[0]?.fix?.includes("CANARY-PW"), false);
	assert.equal(check.steps[0]?.fix?.includes("alice"), false);
	assert.deepEqual(
		check.steps.map((step) => step.title),
		["Your address", "Your Google client", "Gmail"],
	);
});
