// `scripts/google-doctor.ts` (docs/google-design.md §5 "One setup check, two doors", M10 Google slice B): the same
// `checkGoogleSetup()` the Settings page's Test connection runs, printed step by step from this machine's files.
//
// The script is RUN, not imported: its exit code is the whole contract (0 every step ok, 1 a step to fix, 2 a wrong
// argument), and its stdout/stderr are what support reads. Two pins beyond the words: the client secret never appears in
// either stream (the client line shows at most its last 4 characters, D6), and an address that carries URL userinfo is
// scrubbed (`google-address.ts` `addressLabel`), because a copy-pasted `PI_BOT_PUBLIC_URL` may hold a password.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createConnectorVault, DEFAULT_ACCOUNT } from "../src/core/connector-vault.ts";
import { CONNECTOR_PRESETS, presetServerName } from "../src/shared/connector-presets.ts";

const repo = path.resolve(import.meta.dirname, "..");
const SCRIPT = path.join(repo, "scripts", "google-doctor.ts");
const CLIENT_ID = "1234-owner.apps.googleusercontent.com";
/** The secret the doctor must never print (its last 4 characters may, as the setup form shows them). */
const CANARY = "CANARY-doctor-secret-do-not-print-9f3a";

/** The four Google apps the doctor walks, as `scripts/google-doctor.ts` finds them. */
const GOOGLE_APPS = CONNECTOR_PRESETS.filter((preset) => preset.auth.kind === "static-oauth");

/** Run the doctor with `env` over `dataDir`; returns what it printed and its exit code. */
function run(
	dataDir: string,
	env: Record<string, string>,
	argument?: string,
): {
	status: number | null;
	out: string;
} {
	const result = spawnSync(
		process.execPath,
		[SCRIPT, ...(argument === undefined ? [] : [argument])],
		{
			cwd: repo,
			env: { ...process.env, PI_BOT_DATA: dataDir, ...env },
			encoding: "utf8",
		},
	);
	return { status: result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

/** A data directory whose vault holds the owner's client and a grant for every Google app (so every step is ok). */
async function setUpDataDir(signedIn: boolean): Promise<string> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-google-doctor-"));
	const vault = createConnectorVault(path.join(dir, "state", "vault.json"));
	await vault.writeGoogleClient({ clientId: CLIENT_ID, clientSecret: CANARY });
	if (signedIn)
		// A `static-oauth` grant holds tokens only (D6): no clientInformation, no discovery.
		for (const preset of GOOGLE_APPS)
			await vault.writeOAuth(presetServerName(preset.id), DEFAULT_ACCOUNT, {
				tokens: { access_token: "access-doctor", token_type: "Bearer" },
				tokensExpireAt: Date.UTC(2027, 0, 1),
				scope: preset.scope,
				redirectUri: `https://bot.example.com/api/connectors/oauth/callback/${preset.id}`,
			});
	return dir;
}

test("every step ok: exit 0, the client as the form shows it, and never the secret", async () => {
	const dir = await setUpDataDir(true);
	try {
		const { status, out } = run(dir, { PI_BOT_PUBLIC_URL: "https://bot.example.com" });
		assert.equal(status, 0, out);
		assert.match(out, /^ok {3}Your address$/m);
		assert.match(out, /^ok {3}Your Google client$/m);
		for (const preset of GOOGLE_APPS) assert.match(out, new RegExp(`^ok {3}${preset.label}$`, "m"));
		assert.match(out, /Google is set up\. Connect an app in Connect apps\./);
		// The last 4 characters are the most the client line ever shows (D6).
		assert.match(out, new RegExp(`client ${CLIENT_ID}, secret ends 9f3a`));
		assert.equal(out.includes(CANARY), false, "the secret is in no line");
		assert.equal(out.includes("access-doctor"), false, "and neither is a token");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a step to fix: exit 1, and stdout/stderr still hold no secret", async () => {
	const dir = await setUpDataDir(false);
	try {
		// The client is saved but no app has signed in: the app steps are what need a fix, and the whole check is not ok.
		const { status, out } = run(dir, { PI_BOT_PUBLIC_URL: "https://bot.example.com" });
		assert.equal(status, 1, out);
		assert.match(out, /^FAIL Gmail/m);
		assert.match(out, /Sign in to Gmail in Connect apps\./);
		assert.match(out, /Google is not set up yet/);
		assert.equal(out.includes(CANARY), false, "the saved secret is in no line");
		// With no client at all, the client step itself is the one to fix — and its sentence is the setup form's.
		rmSync(path.join(dir, "state", "vault.json"));
		const missing = run(dir, { PI_BOT_PUBLIC_URL: "https://bot.example.com" });
		assert.equal(missing.status, 1, missing.out);
		assert.match(missing.out, /^FAIL Your Google client — Set up Google first/m);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a wrong argument: exit 2, the usage, and nothing about this install", async () => {
	const dir = await setUpDataDir(true);
	try {
		const { status, out } = run(dir, { PI_BOT_PUBLIC_URL: "https://bot.example.com" }, "  ");
		assert.equal(status, 2, out);
		assert.match(out, /usage: node scripts\/google-doctor\.ts/);
		assert.equal(out.includes(CLIENT_ID), false, "the check never ran");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an address with a username or password is scrubbed: the printed line and the refused step never echo it", async () => {
	const dir = await setUpDataDir(true);
	try {
		// What a copy-pasted `PI_BOT_PUBLIC_URL` may hold: the password would otherwise land in a support transcript.
		const { status, out } = run(dir, {
			PI_BOT_PUBLIC_URL: `https://owner:${CANARY}@bot.example.com`,
		});
		assert.equal(status, 1, out);
		assert.match(
			out,
			/address an address with a username or password/,
			"the header names the shape, not the address",
		);
		assert.equal(out.includes(CANARY), false, "no userinfo reaches the output");
		assert.equal(out.includes("owner:"), false);
		assert.match(
			out,
			/Google only signs in to an https address with a public name\. Yours is an address with a username or password\./,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
