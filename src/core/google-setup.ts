// The one Google setup check (docs/google-design.md §5 "One setup check, two doors", M10 Google slice A): per step, either
// ok or what to fix — the address, the owner's saved client, and each Google app's last sign-in or refresh.
//
// Two callers use it (slice B wires both): the Settings page's Test connection and `scripts/google-doctor.ts`. So it must
// be free of HTTP, of a browser and of a screen: it takes what it needs and answers tagged steps whose words an owner can
// read. Why one function: support asks "what does the doctor say", and two implementations would drift.
//
// What it never does: print, return or log the client secret or a token. The client step answers "saved" or "not saved";
// an app step answers "worked" or the §5 sentence for the refusal, which is pi-bot's own fixed text.
//
// Where its facts come from (D6, §5 "Where the setup state lives"): the pre-check is pure and offline
// (`google-address.ts`); "client saved" is the vault's one `google-client` key; "last worked" is the app's existing
// connector state, derived per call from the grant and what this process saw (`connector-oauth.ts` `lastWorked`). Neither
// is stored in the vault's grants and neither holds a secret.

import type { ConnectorPreset } from "../shared/connector-presets.ts";
import { presetServerName } from "../shared/connector-presets.ts";
import {
	GOOGLE_CLIENT_MISSING_TEXT,
	GOOGLE_VAULT_UNREADABLE_TEXT,
} from "../shared/google-errors.ts";
import type { ConnectorOAuth } from "./connector-oauth.ts";
import { DEFAULT_ACCOUNT } from "./connector-vault.ts";
import { checkGoogleAddress } from "./google-address.ts";

/** One step of the check: a name in plain words, and either "ok" or what to do about it. */
export type GoogleSetupStep = {
	/** The step's name: "Your address", "Your Google client", or an app's label ("Gmail"). */
	id: "address" | "client" | "app";
	/** The step as the screen names it (an app step carries the app's label). */
	title: string;
	ok: boolean;
	/** What is wrong and what to do, in plain words; absent when `ok` is true. */
	fix?: string;
	/** An app step only: the catalog app it is about (never a URL or a secret). */
	app?: string;
	/**
	 * An app step whose last sign-in or refresh worked: when it did (epoch ms), or null when only the stored grant proves it
	 * (a restart forgets the time, `connector-oauth.ts` `lastWorked`). Absent when it never worked or failed. Never a token.
	 */
	workedAt?: number | null;
};

/** The whole check: every step, and whether all of them are ok. */
export type GoogleSetupCheck = {
	ok: boolean;
	steps: readonly GoogleSetupStep[];
};

export type GoogleSetupOptions = {
	/** pi-bot's own address, as the owner reaches it (the request's `Origin`, or the configured public URL). */
	origin: string;
	/** The Google apps of the catalog; slice B passes its four, a test passes its own `static-oauth` preset. */
	presets: readonly ConnectorPreset[];
	/** The sign-in state: the saved client and each app's last sign-in/refresh (`connector-oauth.ts`). */
	oauth: Pick<ConnectorOAuth, "googleClientState" | "lastWorked"> &
		Partial<Pick<ConnectorOAuth, "listAccounts">>;
};

/**
 * Check, step by step, whether Google setup can work on this install. Never throws for a step that is merely not ok (those
 * are the answers), and never includes the client secret or a token.
 */
export async function checkGoogleSetup(options: GoogleSetupOptions): Promise<GoogleSetupCheck> {
	const address = checkGoogleAddress(options.origin);
	const client = await options.oauth.googleClientState();
	const steps: GoogleSetupStep[] = [
		{
			id: "address",
			title: "Your address",
			ok: address.ok,
			...(address.ok ? {} : { fix: address.message }),
		},
		{
			id: "client",
			title: "Your Google client",
			ok: client.state === "present",
			...(client.state === "present"
				? {}
				: { fix: client.state === "missing" ? GOOGLE_CLIENT_MISSING_TEXT : VAULT_UNREADABLE }),
		},
	];
	for (const preset of options.presets)
		if (preset.auth.kind === "static-oauth")
			steps.push(await appStep(preset, options.oauth, client.state));
	return { ok: steps.every((step) => step.ok), steps };
}

/** One app's step: ok only when the client is saved AND the app's last sign-in or refresh worked (§5). */
async function appStep(
	preset: ConnectorPreset,
	oauth: GoogleSetupOptions["oauth"],
	client: "present" | "missing" | "error",
): Promise<GoogleSetupStep> {
	const app = presetServerName(preset.id);
	const base = { id: "app" as const, title: preset.label, app };
	if (client === "error") return { ...base, ok: false, fix: VAULT_UNREADABLE };
	if (client === "missing") return { ...base, ok: false, fix: GOOGLE_CLIENT_MISSING_TEXT };
	let accounts: string[];
	try {
		accounts = oauth.listAccounts ? await oauth.listAccounts(app) : [DEFAULT_ACCOUNT];
	} catch {
		return { ...base, ok: false, fix: VAULT_UNREADABLE };
	}
	const checked = accounts.length > 0 ? accounts : [DEFAULT_ACCOUNT];
	let bestWorked: { found: true; at: number | null } | undefined;
	let firstFailure: string | undefined;
	for (const account of checked) {
		const worked = await oauth.lastWorked(app, account);
		if (worked.state === "failed") {
			if (worked.reason === "setup") return { ...base, ok: false, fix: worked.message };
			if (firstFailure === undefined) firstFailure = worked.message;
		} else if (worked.state === "worked") {
			if (bestWorked === undefined) bestWorked = { found: true, at: worked.at };
			else if (worked.at !== null && (bestWorked.at === null || worked.at > bestWorked.at))
				bestWorked = { found: true, at: worked.at };
		}
	}
	if (bestWorked) return { ...base, ok: true, workedAt: bestWorked.at };
	// A refusal's sentence is the §5 row (pi-bot's own words, never Google's text); a sign-in nobody tried yet is that.
	return {
		...base,
		ok: false,
		fix: firstFailure ?? `Sign in to ${preset.label} in Connect apps.`,
	};
}

/** What a vault that cannot be read means for the owner: the setup cannot be checked, which is not their mistake. */
const VAULT_UNREADABLE = GOOGLE_VAULT_UNREADABLE_TEXT;
