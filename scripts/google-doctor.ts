#!/usr/bin/env node
// The Google setup doctor (docs/google-design.md §5 "One setup check, two doors", M10 Google slice B): `checkGoogleSetup()`
// over THIS install's data directory, printed step by step, so support can ask "what does the doctor say" instead of
// guessing. It is the same function the Settings page's Test connection calls (`POST /api/connectors/google-client/check`,
// src/web/google-client-api.ts): one implementation, two doors.
//
// What it reads: pi-bot's own address (the `PI_BOT_PUBLIC_URL` the owner set, or the first argument), the vault's one
// `google-client` key, and each Google app's last sign-in or refresh (the stored grant, plus what this process saw — which
// here is nothing, so a grant reads as "worked"). It opens NO MCP connection and makes NO request: every step is a fact
// about this machine's files and its own address.
//
// What it never prints: the client secret and any token. The client step answers "saved" with the last 4 characters at most
// (D6), and every other line is a fixed sentence of pi-bot's own (`google-setup.ts`, `google-errors.ts`, `google-address.ts`).
//
// Exit 0 when every step is ok, 1 when a step needs a fix, 2 on a wrong argument.
//   node scripts/google-doctor.ts [https://your-pi-bot-address]
import path from "node:path";
import { createConnectorOAuth } from "../src/core/connector-oauth.ts";
import { createConnectorVault, DEFAULT_ACCOUNT } from "../src/core/connector-vault.ts";
import { addressLabel } from "../src/core/google-address.ts";
import { checkGoogleSetup } from "../src/core/google-setup.ts";
import { botDataDir } from "../src/core/harness.ts";
import { CONNECTOR_PRESETS, type ConnectorPreset } from "../src/shared/connector-presets.ts";
import { GOOGLE_ISSUER } from "../src/shared/google-oauth-origins.ts";

function usage(message: string): never {
	console.error(`pi-bot google doctor: ${message}`);
	console.error(
		"usage: node scripts/google-doctor.ts [https://your-pi-bot-address]\n" +
			"  the address defaults to PI_BOT_PUBLIC_URL, else this machine's own (which Google will refuse)",
	);
	process.exit(2);
}

/** The address the owner reaches pi-bot at: the argument, else the configured public URL, else none at all. */
function originOf(argument: string | undefined): string {
	if (argument !== undefined) {
		if (argument.trim() === "") usage("the address argument is empty");
		return argument.trim();
	}
	return process.env.PI_BOT_PUBLIC_URL?.trim() ?? "";
}

/** The apps of this slice: every `static-oauth` preset (the four Google apps), never a discovered-client app. */
function googlePresets(): ConnectorPreset[] {
	return CONNECTOR_PRESETS.filter((preset) => preset.auth.kind === "static-oauth");
}

async function main(): Promise<number> {
	const origin = originOf(process.argv[2]);
	const dataDir = path.resolve(botDataDir());
	const presets = googlePresets();
	if (presets.length === 0) {
		console.log("no Google app ships in this build: nothing to check");
		return 0;
	}
	const vault = createConnectorVault(path.join(dataDir, "state", "vault.json"));
	const oauth = createConnectorOAuth({ vault, presets });
	console.log(
		// The address goes through the one scrubbing rule (`google-address.ts` `addressLabel`): a URL that carries a username
		// or a password — which a copy-pasted `PI_BOT_PUBLIC_URL` may — is never printed, and the step below refuses it in
		// the same words.
		`pi-bot google doctor: data ${dataDir}, address ${origin === "" ? "(not set)" : addressLabel(origin)}`,
	);
	console.log(`issuer ${GOOGLE_ISSUER}, apps ${presets.map((preset) => preset.id).join(", ")}`);
	const check = await checkGoogleSetup({ origin, presets, oauth });
	for (const step of check.steps)
		console.log(
			`${step.ok ? "ok  " : "FAIL"} ${step.title}${step.ok ? "" : ` — ${step.fix ?? ""}`}`,
		);
	// The owner's client as the setup form shows it: the id (not a secret) and the last 4 characters, never the secret (D6).
	const client = await oauth.googleClientState();
	if (client.state === "present")
		console.log(`     client ${client.clientId}, secret ends ${client.secretLast4}`);
	// Each app's last outcome across all signed-in accounts, so a dead sign-in is named rather than guessed.
	for (const preset of presets) {
		const app = `app-${preset.id}`;
		const listed = await oauth.listAccounts(app).catch(() => [] as string[]);
		const accounts = listed.length > 0 ? listed : [DEFAULT_ACCOUNT];
		for (const account of accounts) {
			const worked = await oauth.lastWorked(app, account);
			if (worked.state === "never") continue;
			const tag = account === DEFAULT_ACCOUNT ? preset.label : `${preset.label} (${account})`;
			console.log(
				`     ${tag}: ${worked.state === "worked" ? "last sign-in or refresh worked" : worked.message}`,
			);
		}
	}
	console.log(
		check.ok
			? "Google is set up. Connect an app in Connect apps."
			: "Google is not set up yet: fix the FAIL lines above, then run this again.",
	);
	return check.ok ? 0 : 1;
}

main().then(
	(code) => {
		process.exitCode = code;
	},
	(error: unknown) => {
		// Never the error's message if it could quote a value (a vault error names a file, and a step's is pi-bot's own).
		console.error(
			`pi-bot google doctor: the check could not run: ${error instanceof Error ? error.name : "unknown"}`,
		);
		process.exitCode = 1;
	},
);
