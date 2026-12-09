// The Google setup page inside Connect apps (docs/google-design.md §3 D2/D5/D6, §4 "What the owner does once", §5, §9, M10
// Google slice C), both halves of it:
//
//  - the rules in web/src/google-setup.ts — Google's own quick-setup link, the four sign-in addresses this install must give
//    Google, the state of the one form (a secret that is in it only until the press), the downloaded file, "last worked", and
//    the one link a Google service that is off may appear with;
//  - the pages, server-rendered through esbuild like the other web tests: the setup page in every state (no answer yet, a
//    failed pre-check with the server's own sentence and no guide behind it, a saved client, a refused file, a refused save,
//    the check's steps, the Remove question), and what the four apps' pages and the catalog row add (Set up Google first,
//    last worked, the service-off link, the Sheets hint, pi-bot's own sentence after going back).
//
// The rules that matter most, and that a wrong change would break:
//
//  - the secret is never rendered and never survives in the form's state, so no screenshot, no DOM dump and no re-render
//    carries it; the page shows "Saved" and the last 4 characters only (D6);
//  - no console link is invented: Google's `flows/enableapi` pages of §4 step 1 have no exact URL in the design (§8), so the
//    only Google link besides the quick-setup page is the check's own `activationUrl` ("Turn on <app> in Google");
//  - every sentence is pi-bot's own, and a server's sentence is shown in the server's words rather than replaced by a
//    generic one.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { PRESET_UNAVAILABLE_REASON } from "../../src/shared/connector-presets.ts";
import {
	GOOGLE_CLIENT_MISSING_TEXT,
	GOOGLE_VAULT_UNREADABLE_TEXT,
} from "../../src/shared/google-errors.ts";
import type {
	ConnectorPresetInfo,
	ConnectorStatusInfo,
	GoogleClientInfo,
	GoogleSetupCheck,
} from "../../web/src/api.ts";
import { GOOGLE_SETUP_MARK } from "../../web/src/app-logos.ts";
import { presetOutcomes, presetView } from "../../web/src/connectors.ts";
import {
	appGoogleView,
	copyGoogleText,
	GOOGLE_AGENT_TICK,
	GOOGLE_APP_IDS,
	GOOGLE_COPIED,
	GOOGLE_COPY_FALLBACK,
	GOOGLE_FILE_NOT_CLIENT,
	GOOGLE_FILE_UNREADABLE,
	GOOGLE_FORM_START,
	GOOGLE_PERSONAL_MODE_HINT,
	GOOGLE_REMOVE_QUESTION,
	GOOGLE_REMOVED_TEXT,
	GOOGLE_SECRET_WARNING,
	GOOGLE_SETUP_URL,
	googleAddressOk,
	googleAppStep,
	googleDisabledApp,
	googleFileBody,
	googleFormReducer,
	googleFormSubmit,
	googleRedirects,
	googleStep,
	googleVaultErrorText,
	isGoogleApp,
	isGoogleSetupScreen,
	lastWorkedText,
	MAX_GOOGLE_FILE_CHARS,
	savedClientText,
} from "../../web/src/google-setup.ts";
import { OAUTH_CALLBACK_PREFIX } from "../../web/src/oauth-callback.ts";

const root = path.resolve(import.meta.dirname, "../..");
const ORIGIN = "https://bot.example.com";

/** The four apps as `GET /api/connectors/servers` lists them (their names, labels and icons are the catalog's own). */
const GOOGLE_PRESETS: ConnectorPresetInfo[] = [
	["gmail", "Gmail", "Find and read your mail."],
	["google-calendar", "Calendar", "See what's coming up."],
	["google-drive", "Drive", "Find your files."],
	["google-sheets", "Sheets", "Read and fill in spreadsheets."],
].map(([id, label, description]) => ({
	id: id as string,
	label: label as string,
	description: description as string,
	developer: "Google",
	category: "Productivity",
	website: "google.com",
	icon: id as "gmail",
	allowWrite: true,
	readOnlyGrant: true,
	state: "not-connected",
	connected: false,
}));

/** A check as `POST …/google-client/check` answers it: the address, the client, then one step per Google app. */
function check(
	steps: {
		id: "address" | "client" | "app";
		ok: boolean;
		fix?: string;
		app?: string;
		workedAt?: number | null;
	}[],
): GoogleSetupCheck {
	const address = steps.find((one) => one.id === "address");
	const client = steps.find((one) => one.id === "client");
	return {
		ok: steps.every((one) => one.ok),
		steps: [
			{
				id: "address",
				title: "Your address",
				ok: address?.ok ?? true,
				...(address?.fix === undefined ? {} : { fix: address.fix }),
			},
			{
				id: "client",
				title: "Your Google client",
				ok: client?.ok ?? false,
				...(client?.fix === undefined ? {} : { fix: client.fix }),
			},
			...steps
				.filter((one) => one.id === "app")
				.map((one) => {
					const preset = GOOGLE_PRESETS.find((each) => `app-${each.id}` === one.app);
					return {
						id: "app" as const,
						title: preset?.label ?? "App",
						ok: one.ok,
						app: one.app as string,
						...(one.fix === undefined ? {} : { fix: one.fix }),
						...(one.workedAt === undefined ? {} : { workedAt: one.workedAt }),
					};
				}),
		],
	};
}

const SAVED: GoogleClientInfo = {
	state: "present",
	clientId: "1234-owner.apps.googleusercontent.com",
	secretLast4: "9f3a",
};

const allAppsOk = (): GoogleSetupCheck =>
	check([
		{ id: "address", ok: true },
		{ id: "client", ok: true },
		...GOOGLE_PRESETS.map((one) => ({ id: "app" as const, ok: true, app: `app-${one.id}` })),
	]);

// ───────────────────────────── the rules ─────────────────────────────

test("Google's own quick-setup page: one link, a new tab, and the tick the owner must check (§4 steps 1–2)", () => {
	// The URL of §8 (read 2026-12-01): the Personal-mode agent client for a web app. Pinned, so a changed link is a decision.
	assert.equal(
		GOOGLE_SETUP_URL,
		"https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true",
	);
	assert.match(GOOGLE_AGENT_TICK, /Use this client for an AI-powered agent/);
	// The guide never invents the `flows/enableapi` links of §4 step 1: the design gives them in prose only (§8).
	assert.doesNotMatch(GOOGLE_SETUP_URL, /enableapi/);
});

test("the four sign-in addresses: one per Google app, from the check's own steps and the address pi-bot is open on (D5)", () => {
	// Nothing answered yet: no address is offered rather than four made up from the catalog.
	assert.deepEqual(googleRedirects(undefined, ORIGIN), []);
	const pending = check([
		{ id: "address", ok: true },
		{ id: "app", ok: false, app: "app-gmail" },
	]);
	assert.deepEqual(googleRedirects(pending, ORIGIN), [
		{ app: "gmail", label: "Gmail", address: `${ORIGIN}${OAUTH_CALLBACK_PREFIX}gmail` },
	]);
	// All four, in the check's order, each on its own app id: the path the server's callback route is mounted under.
	const all = googleRedirects(allAppsOk(), ORIGIN);
	assert.deepEqual(
		all.map((one) => one.app),
		[...GOOGLE_APP_IDS],
	);
	assert.deepEqual(
		all.map((one) => one.address),
		GOOGLE_APP_IDS.map((id) => `${ORIGIN}${OAUTH_CALLBACK_PREFIX}${id}`),
	);
	// `app-` is the registry name: a step that is not an app step, or has no app, carries no address.
	assert.deepEqual(
		googleRedirects(
			{
				ok: false,
				steps: [
					{ id: "address", title: "Your address", ok: true },
					{ id: "app", title: "Odd", ok: false, app: "gmail" },
				],
			},
			ORIGIN,
		),
		[],
	);
	assert.deepEqual(
		GOOGLE_PRESETS.map((one) => isGoogleApp(one.id)),
		[true, true, true, true],
	);
	assert.equal(isGoogleApp("todoist"), false);
	assert.equal(isGoogleApp("notion"), false);
	assert.equal(isGoogleApp("linear"), false);
	// Only the Google setup page and the four Google app pages need Google setup state.
	assert.equal(isGoogleSetupScreen("google", undefined), true);
	assert.equal(isGoogleSetupScreen("app", "gmail"), true);
	assert.equal(isGoogleSetupScreen("app", "google-sheets"), true);
	assert.equal(isGoogleSetupScreen("app", "todoist"), false);
	assert.equal(isGoogleSetupScreen("list", undefined), false);
	assert.equal(isGoogleSetupScreen("detail", undefined), false);
	assert.equal(isGoogleSetupScreen("manage", undefined), false);
});

test("the guide stops on a failed pre-check, in the server's own sentence (§4 step 0, D5)", () => {
	assert.equal(googleAddressOk(undefined), false, "no answer is not a pass");
	assert.equal(
		googleAddressOk(check([{ id: "address", ok: false, fix: "Yours is http://127.0.0.1:8080." }])),
		false,
	);
	assert.equal(googleAddressOk(allAppsOk()), true);
	assert.equal(googleStep(allAppsOk(), "address")?.ok, true);
	assert.equal(googleStep(allAppsOk(), "client")?.ok, true);
	assert.equal(googleStep(undefined, "address"), undefined);
	assert.equal(googleAppStep(allAppsOk(), "google-sheets")?.title, "Sheets");
	assert.equal(googleAppStep(allAppsOk(), "todoist"), undefined);
});

test("a saved client shows the id and the secret's last 4 characters only (D6)", () => {
	assert.equal(savedClientText(undefined), undefined);
	assert.equal(savedClientText({ state: "missing" }), undefined);
	assert.equal(savedClientText({ state: "error" }), undefined);
	assert.equal(
		savedClientText(SAVED),
		"Saved · client ID 1234-owner.apps.googleusercontent.com · secret ends 9f3a",
	);
});

test("the two fields: the secret is in the state only until the press, and a refusal never brings it back", () => {
	const typed = googleFormReducer(
		googleFormReducer(GOOGLE_FORM_START, { type: "clientId", value: " 1234-owner  " }),
		{ type: "clientSecret", value: "CANARY-secret-9f3a" },
	);
	const { send, next } = googleFormSubmit(typed);
	assert.deepEqual(send, { clientId: "1234-owner", clientSecret: "CANARY-secret-9f3a" });
	assert.equal(next.clientSecret, "", "the state the save renders holds no secret");
	assert.equal(JSON.stringify(next).includes("CANARY"), false);
	assert.equal(next.busy, true);
	// A refusal: the id is kept for a retry, the secret is not (nothing is left to send by accident).
	const failed = googleFormReducer(next, { type: "failed" });
	// The field still holds exactly what was typed (the owner may want to fix a character of it); only what is SENT is
	// trimmed, so a stray space can never be the reason Google refuses a correct id.
	assert.equal(failed.clientId, " 1234-owner  ");
	assert.equal(googleFormSubmit({ ...failed, clientSecret: "again" }).send?.clientId, "1234-owner");
	assert.equal(failed.busy, false);
	assert.equal(JSON.stringify(failed).includes("CANARY"), false);
	assert.equal(googleFormSubmit(failed).send, undefined);
	// The answer of the server forgets both, because the page now shows the id and the last 4 characters.
	assert.deepEqual(googleFormReducer(next, { type: "done" }), GOOGLE_FORM_START);
	// Nothing is sent from half a form, or twice.
	assert.equal(googleFormSubmit(GOOGLE_FORM_START).send, undefined);
	assert.equal(googleFormSubmit({ ...typed, busy: true }).send, undefined);
	assert.equal(googleFormSubmit({ ...GOOGLE_FORM_START, clientId: "x" }).send, undefined);
	assert.equal(googleFormSubmit({ ...GOOGLE_FORM_START, clientSecret: "y" }).send, undefined);
});

test("the downloaded file: parsed here, judged by the server, and never stored (§4 step 3, §5)", () => {
	// Google's file is `{"web": {…}}`; the body is that JSON exactly as Google wrote it, so the server's own checks
	// (`redirect_uris`, a Desktop `installed` client) answer in its own words.
	const body = googleFileBody(
		JSON.stringify({
			web: { client_id: "1234-owner", client_secret: "CANARY", redirect_uris: [] },
		}),
	);
	assert.equal(body.ok, true);
	assert.deepEqual(body.ok ? body.body : undefined, {
		web: { client_id: "1234-owner", client_secret: "CANARY", redirect_uris: [] },
	});
	// Not JSON at all, or JSON that is not an object: one sentence, in pi-bot's words.
	for (const text of ["", "not json", "[1,2,3]", "null", "42"]) {
		const refused = googleFileBody(text);
		assert.equal(refused.ok, false, text);
		assert.equal(refused.ok ? undefined : refused.message, GOOGLE_FILE_UNREADABLE);
	}
	assert.match(GOOGLE_FILE_UNREADABLE, /That file isn't the JSON file/);
	// A JSON object that is not a Google client file (`{}` or missing `web`/`installed`): plain sentence, client-side.
	for (const text of [
		"{}",
		JSON.stringify({ clientId: "123", clientSecret: "456" }),
		JSON.stringify({ foo: 1 }),
	]) {
		const notClient = googleFileBody(text);
		assert.equal(notClient.ok, false, text);
		assert.equal(
			notClient.ok ? undefined : notClient.message,
			"This isn't a Google client file. Download it again from Google, or type the two values.",
		);
		assert.equal(notClient.ok ? undefined : notClient.message, GOOGLE_FILE_NOT_CLIENT);
	}
	// A Desktop (`installed`) file still goes to the server so one place refuses it with the Desktop-app message.
	const desktop = googleFileBody(JSON.stringify({ installed: { client_id: "x" } }));
	assert.equal(desktop.ok, true);
	assert.deepEqual(desktop.ok ? desktop.body : undefined, { installed: { client_id: "x" } });
	// A file too big to be Google's is refused without being parsed; one at the limit goes to the server, which judges it.
	const atLimit = JSON.stringify({ web: { padding: "" } });
	assert.equal(
		googleFileBody(
			JSON.stringify({
				web: {
					padding: "x".repeat(
						MAX_GOOGLE_FILE_CHARS - JSON.stringify({ web: { padding: "x" } }).length,
					),
				},
			}),
		).ok,
		true,
		"the limit is a size, not a shape: a file at the limit is judged by the server",
	);
	assert.equal(googleFileBody(`${atLimit}${" ".repeat(MAX_GOOGLE_FILE_CHARS)}`).ok, false);
});

test("Copy: only over a clipboard that exists, and a refusal is told, not swallowed (the fallback is the text itself)", async () => {
	const written: string[] = [];
	const clipboard = {
		writeText: (data: string): Promise<void> => {
			written.push(data);
			return Promise.resolve();
		},
	};
	assert.equal(await copyGoogleText(clipboard, "x"), true);
	assert.deepEqual(written, ["x"]);
	// The two sentences the button can say: one per answer, never a third, and the fallback is not a success.
	assert.equal(GOOGLE_COPIED, "Copied");
	assert.equal(GOOGLE_COPY_FALLBACK, "Select it and copy it.");
	// An insecure page has no clipboard at all (the API is undefined), and a denial rejects.
	assert.equal(await copyGoogleText(undefined, "x"), false);
	assert.equal(await copyGoogleText({}, "x"), false);
	assert.equal(
		await copyGoogleText({ writeText: () => Promise.reject(new Error("denied")) }, "x"),
		false,
	);
});

test('"last worked" comes from the check, never from a second copy (§5)', () => {
	const now = Date.UTC(2026, 11, 1, 12, 0, 0);
	assert.equal(lastWorkedText(undefined, now), undefined);
	// A step that is not ok proves nothing about working (a refused refresh is not a last sign-in).
	assert.equal(lastWorkedText({ id: "app", title: "Gmail", ok: false }, now), undefined);
	assert.equal(lastWorkedText({ id: "app", title: "Gmail", ok: true }, now), undefined);
	assert.equal(
		lastWorkedText({ id: "app", title: "Gmail", ok: true, workedAt: now - 90 * 60_000 }, now),
		"Last worked 1 h ago.",
	);
	// A moment ago reads as a time inside this sentence, not as a sentence of its own.
	assert.equal(
		lastWorkedText({ id: "app", title: "Gmail", ok: true, workedAt: now - 5_000 }, now),
		"Last worked just now.",
	);
	// A grant from before a restart: the time is gone, and the page says so rather than inventing one.
	assert.equal(
		lastWorkedText({ id: "app", title: "Gmail", ok: true, workedAt: null }, now),
		"Last worked earlier. Pot restarted since, so the exact time is gone.",
	);
});

test("an app page's Google extras: Set up Google first, last worked, the service-off link, the Sheets hint (§4–§5, §9)", () => {
	const now = Date.UTC(2026, 11, 1, 12, 0, 0);
	// Todoist, Notion and Linear are not Google apps, so nothing is added to their pages.
	for (const id of ["todoist", "notion", "linear"]) {
		assert.equal(appGoogleView(id, SAVED, allAppsOk(), {}, now), undefined);
	}
	// No client saved: the page says "Set up Google first" (and nothing is claimed before the server answers or on error).
	assert.equal(appGoogleView("gmail", undefined, undefined, {}, now)?.needsSetup, false);
	assert.equal(appGoogleView("gmail", { state: "missing" }, undefined, {}, now)?.needsSetup, true);
	const errored = appGoogleView("gmail", { state: "error" }, undefined, {}, now);
	assert.equal(errored?.needsSetup, false);
	assert.equal(errored?.vaultError, GOOGLE_VAULT_UNREADABLE_TEXT);
	assert.equal(
		appGoogleView(
			"gmail",
			{ state: "error" },
			check([
				{ id: "address", ok: true },
				{ id: "client", ok: false, fix: GOOGLE_VAULT_UNREADABLE_TEXT },
				{ id: "app", ok: false, app: "app-gmail", fix: GOOGLE_VAULT_UNREADABLE_TEXT },
			]),
			{},
			now,
		)?.vaultError,
		GOOGLE_VAULT_UNREADABLE_TEXT,
	);
	assert.equal(googleVaultErrorText(undefined), GOOGLE_VAULT_UNREADABLE_TEXT);
	assert.equal(appGoogleView("gmail", SAVED, allAppsOk(), {}, now)?.needsSetup, false);
	// Last worked, from the check's step for THAT app.
	const worked = check([
		{ id: "address", ok: true },
		{ id: "app", ok: true, app: "app-gmail", workedAt: now - 5 * 60_000 },
		{ id: "app", ok: false, app: "app-google-drive" },
	]);
	assert.equal(
		appGoogleView("gmail", SAVED, worked, {}, now)?.lastWorked,
		"Last worked 5 min ago.",
	);
	assert.equal(appGoogleView("google-drive", SAVED, worked, {}, now)?.lastWorked, undefined);
	// Sheets points at Drive; the other three do not.
	assert.equal(appGoogleView("google-sheets", SAVED, undefined, {}, now)?.suggestDrive, true);
	assert.equal(appGoogleView("gmail", SAVED, undefined, {}, now)?.suggestDrive, false);
	// A service Google turned off: Google's own https link and the status's own words.
	const statuses: Record<string, readonly ConnectorStatusInfo[]> = {
		pi: [
			{
				server: "app-google-calendar",
				account: "default",
				state: "unavailable",
				detail: "Turn on Calendar in Google",
				activationUrl: "https://console.cloud.google.com/apis/library/calendar-json.googleapis.com",
			},
		],
	};
	assert.deepEqual(appGoogleView("google-calendar", SAVED, undefined, statuses, now)?.activation, {
		text: "Turn on Calendar in Google",
		url: "https://console.cloud.google.com/apis/library/calendar-json.googleapis.com",
	});
	assert.equal(appGoogleView("gmail", SAVED, undefined, statuses, now)?.activation, undefined);
});

test("the service-off link is checked twice: https, a Google host, no userinfo, and the status's own words (§5)", () => {
	const status = (
		extra: Partial<ConnectorStatusInfo>,
	): Record<string, readonly ConnectorStatusInfo[]> => ({
		pi: [{ server: "app-gmail", account: "default", state: "unavailable", ...extra }],
	});
	const good = "https://console.cloud.google.com/apis/library/gmail.googleapis.com";
	assert.deepEqual(
		googleDisabledApp("gmail", status({ detail: "Turn on Gmail in Google", activationUrl: good })),
		{
			text: "Turn on Gmail in Google",
			url: good,
		},
	);
	// Not a Google host, not https, or a URL with a password: never a link the owner could be sent to.
	for (const url of [
		"https://evil.example.com/apis",
		"http://console.cloud.google.com/apis",
		"https://user:pw@console.cloud.google.com/apis",
		"javascript:alert(1)",
		"not a url",
	]) {
		assert.equal(
			googleDisabledApp("gmail", status({ detail: "Turn on Gmail in Google", activationUrl: url })),
			undefined,
			url,
		);
	}
	// A link without the status's own "Turn on …" words is not shown either (the words are what the button says).
	assert.equal(googleDisabledApp("gmail", status({ activationUrl: good })), undefined);
	assert.equal(
		googleDisabledApp("gmail", status({ detail: "Gmail is slow", activationUrl: good })),
		undefined,
	);
	// Another app's status is not this app's.
	assert.equal(
		googleDisabledApp("gmail", {
			pi: [
				{
					server: "app-google-drive",
					account: "default",
					state: "unavailable",
					detail: "Turn on Drive in Google",
					activationUrl: good,
				},
			],
		}),
		undefined,
	);
});

test("pi-bot's sentence survives the way back to the catalog (review: the row must not drop it)", () => {
	// Slice B's review: `presetOutcomes` used to strip `message`, so a row said only "We couldn't reach Gmail." after the
	// owner had read "Set up Google first" on the page.
	assert.deepEqual(
		presetOutcomes({
			gmail: { outcome: "failed", message: "Set up Google first: add your client ID and secret." },
		}),
		{
			gmail: { outcome: "failed", message: "Set up Google first: add your client ID and secret." },
		},
	);
});

// ───────────────────────────── the pages ─────────────────────────────

type Ssr = {
	renderSetup(props: Record<string, unknown>): string;
	renderLoading(): string;
	renderApp(props: Record<string, unknown>): string;
	renderAppView(
		preset: ConnectorPresetInfo,
		context: Record<string, unknown>,
	): { text: string; tone: string; action?: string };
	renderRows(props: Record<string, unknown>): string;
	renderList(props: Record<string, unknown>): string;
};

const ENTRY = `
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { GoogleSetup, GoogleSetupLoading } from "./web/src/connect-apps/GoogleSetup.tsx";
import { AppDetail, appPresetView } from "./web/src/connect-apps/AppDetail.tsx";
import { ListView, PresetRows } from "./web/src/connect-apps/CatalogViews.tsx";
const noop = () => {};
const later = () => Promise.resolve();
export function renderSetup(props) {
	return renderToString(createElement(GoogleSetup, { origin: "${ORIGIN}", onSave: later, onRemove: later, onTest: later, ...props }));
}
export function renderLoading() {
	return renderToString(createElement(GoogleSetupLoading, {}));
}
export function renderApp(props) {
	return renderToString(createElement(AppDetail, { onConnect: later, onDisconnect: later, onUnauthorized: noop, ...props }));
}
export function renderAppView(preset, context) {
	return appPresetView(preset, context);
}
export function renderRows(props) {
	return renderToString(createElement(PresetRows, props));
}
export function renderList(props) {
	return renderToString(createElement(ListView, { servers: [], presets: [], checks: {}, onOpen: noop, onManage: noop, onAdded: later, onUnauthorized: noop, ...props }));
}
`;

async function withSsr(use: (ssr: Ssr) => void): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-google-setup-ssr-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: {
				contents: ENTRY,
				resolveDir: root,
				loader: "tsx",
				sourcefile: "google-setup-ssr.tsx",
			},
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		use(createRequire(import.meta.url)(outfile) as Ssr);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** The markup with React's text separators gone and its escaped apostrophes read back. */
const shown = (html: string): string =>
	html.replaceAll("<!-- -->", "").replaceAll("&#x27;", "'").replaceAll("&quot;", '"');

test("the setup page (SSR) with nothing answered yet: the address first, and no guide behind it", async () => {
	await withSsr((ssr) => {
		const html = shown(ssr.renderSetup({}));
		assert.match(html, />Google setup</);
		assert.match(
			html,
			/One Google client for Gmail, Google Calendar, Google Drive and Google Sheets\./,
		);
		assert.match(html, /<p class="google-address-bad">Checking this address…<\/p>/);
		// Standing still is a state, not a spinner on a button that could be pressed twice.
		assert.match(html, /<button type="button" class="ghost"[^>]*>Check again<\/button>/);
		// Nothing of §4's steps is drawn before the pre-check has passed: no Google link, no address, no fields.
		for (const later of [
			/Open Google setup/,
			/Add these sign-in addresses/,
			/Save your client/,
			/Test connection/,
			/Remove Google setup/,
			/google-client-id/,
			/google-client-secret/,
		]) {
			assert.doesNotMatch(html, later);
		}
		assert.match(shown(ssr.renderLoading()), />Google setup</);
		assert.match(shown(ssr.renderLoading()), /skeleton/);
	});
});

test("the setup page (SSR) on a failed pre-check: the server's sentence, the way out, and nothing else (§4 step 0)", async () => {
	await withSsr((ssr) => {
		const refused =
			"Google only signs in to an https address with a public name. Yours is bot.invalid.";
		const html = shown(
			ssr.renderSetup({
				check: check([
					{ id: "address", ok: false, fix: refused },
					{ id: "client", ok: false },
				]),
			}),
		);
		assert.ok(html.includes(refused), "the server's own words, as React text");
		assert.match(html, /<p class="google-address-bad">/);
		assert.doesNotMatch(html, /google-address-ok/);
		assert.match(
			html,
			/Open Pot on an https address with a public name \(a tunnel is one way\), then come back here\./,
		);
		assert.doesNotMatch(html, /Open Google setup/);
		assert.doesNotMatch(html, new RegExp(ORIGIN));
		// The check itself failed to answer: one sentence, and the address still stands still.
		const failed = shown(ssr.renderSetup({ checkError: "Pi-bot could not be reached." }));
		assert.match(failed, /Couldn't check Google setup\./);
		assert.match(failed, /Checking this address…/);
		// When the address check fails while a client IS saved, the guide stops but the saved client line and Remove remain.
		const failedWithClient = shown(
			ssr.renderSetup({
				check: check([
					{ id: "address", ok: false, fix: refused },
					{ id: "client", ok: true },
				]),
				client: SAVED,
			}),
		);
		assert.ok(failedWithClient.includes(refused));
		assert.doesNotMatch(failedWithClient, /Open Google setup/);
		assert.doesNotMatch(failedWithClient, /Add these sign-in addresses/);
		assert.doesNotMatch(failedWithClient, /Test connection/);
		assert.doesNotMatch(failedWithClient, /google-client-id/);
		assert.match(
			failedWithClient,
			/Saved · client ID 1234-owner\.apps\.googleusercontent\.com · secret ends 9f3a/,
		);
		assert.match(
			failedWithClient,
			/<button type="button" class="danger-ghost">Remove Google setup…<\/button>/,
		);
	});
});

test("the setup page (SSR), address ready and no client: Google's page, four addresses, the warning, both ways in (§4)", async () => {
	await withSsr((ssr) => {
		const html = shown(
			ssr.renderSetup({
				check: check([
					{ id: "address", ok: true },
					{ id: "client", ok: false, fix: "Not saved yet." },
					...GOOGLE_PRESETS.map((one) => ({ id: "app" as const, ok: false, app: `app-${one.id}` })),
				]),
				client: { state: "missing" },
			}),
		);
		// Step 1: Google's own page, in a new tab, the agent tick, and the Personal mode / 7-day warning (D2).
		assert.match(html, /<p class="google-address-ok">This address looks right for Google\.<\/p>/);
		// The markup escapes the URL's `&`; the address itself is the design's own (§8).
		assert.ok(
			html.includes(
				`<a class="primary google-open" href="${GOOGLE_SETUP_URL.replaceAll("&", "&amp;")}" target="_blank" rel="noopener noreferrer">Open Google setup</a>`,
			),
		);
		assert.ok(html.includes(GOOGLE_AGENT_TICK));
		assert.ok(html.includes(GOOGLE_PERSONAL_MODE_HINT));
		assert.match(html, /Personal mode/);
		assert.match(html, /External \/ Testing.*7 days/);
		// Step 2: the four sign-in addresses, each with a Copy button that names its app.
		for (const id of GOOGLE_APP_IDS) {
			assert.ok(html.includes(`${ORIGIN}${OAUTH_CALLBACK_PREFIX}${id}`), id);
			assert.match(html, /aria-label="Copy the sign-in address for /);
		}
		assert.equal(html.match(/class="google-redirect"/g)?.length, 4);
		// The words a screen reader hears are outside the button and start empty.
		assert.match(html, /<span class="google-copy-said" role="status"><\/span>/);
		// Step 3: the secret's warning (and the shown-once note), the file, and the two fields.
		assert.ok(html.includes(GOOGLE_SECRET_WARNING));
		assert.match(html, /Drop the file Google gives you here \(Download JSON\), or choose it\./);
		assert.match(html, /type="file"[^>]*accept="\.json,application\/json"/);
		assert.match(html, />Choose the file<\/button>/);
		assert.match(html, /<label for="google-client-id">Client ID<\/label>/);
		assert.match(html, /<label for="google-client-secret">Client secret<\/label>/);
		assert.match(html, /id="google-client-secret"[^>]*type="password"/);
		// A password field that the browser never offers to remember (React writes the attribute camel-cased in this render).
		assert.match(html, /id="google-client-secret"[^>]*autoComplete="off"/);
		assert.match(html, />Save<\/button>/);
		// The progress ticks, derived from the answers: no redundant "Your address" row, client not saved yet.
		const stepsList = /<ol class="google-steps"[^>]*>([\s\S]*?)<\/ol>/.exec(html)?.[1] ?? "";
		assert.doesNotMatch(stepsList, /Your address/);
		assert.match(stepsList, /<li class="google-step">[\s\S]*?Not saved yet\./);
		assert.equal(stepsList.match(/<li class="google-step/g)?.length, 2);
		// Step 4 and 5: Test connection and Remove.
		assert.match(html, />Test connection<\/button>/);
		assert.match(html, />Remove Google setup…<\/button>/);
		// Not one invented console link: `flows/enableapi` has no exact URL in the design (§4, §8).
		assert.doesNotMatch(html, /enableapi/);
		// The markup escapes the URL's `&`; the sentence is about which addresses appear, not how React wrote them.
		assert.deepEqual(
			[...html.matchAll(/href="(https:\/\/[^"]*)"/g)]
				.map((one) => one[1])
				.filter((one) => one.includes("google")),
			[GOOGLE_SETUP_URL.replaceAll("&", "&amp;")],
			"the quick-setup page is the only Google link on the page",
		);
	});
});

test('the setup page (SSR) with a client saved: "Saved" and the last 4 characters, never the secret (D6)', async () => {
	await withSsr((ssr) => {
		const html = shown(ssr.renderSetup({ check: allAppsOk(), client: SAVED }));
		assert.match(
			html,
			/<p class="quiet">Saved · client ID 1234-owner\.apps\.googleusercontent\.com · secret ends 9f3a<\/p>/,
		);
		assert.doesNotMatch(html, /CANARY/);
		// The form is empty: the value is in the server now, not in this page.
		assert.match(html, /id="google-client-id"[^>]*value=""/);
		assert.match(html, /id="google-client-secret"[^>]*value=""/);
		// Every tick is done once the check passes (two steps: client and one app).
		assert.equal(html.match(/class="google-step done"/g)?.length, 2);
		// One Google app signed in is ticked as soon as ONE app step is ok, even when check.ok is false.
		const oneSignedIn = shown(
			ssr.renderSetup({
				check: check([
					{ id: "address", ok: true },
					{ id: "client", ok: true },
					{ id: "app", ok: true, app: "app-gmail" },
					{
						id: "app",
						ok: false,
						app: "app-google-sheets",
						fix: "Sign in to Sheets in Connect apps.",
					},
				]),
				client: SAVED,
			}),
		);
		assert.match(oneSignedIn, /<li class="google-step done">[\s\S]*?One Google app signed in/);
		// A save that just landed is announced (a live region, so the sentence is not lost to a narrow screen).
		const justSaved = shown(
			ssr.renderSetup({ check: allAppsOk(), client: SAVED, justSaved: true }),
		);
		assert.match(
			justSaved,
			/<p class="connect-stored" role="status">Saved · client ID 1234-owner\.apps\.googleusercontent\.com · secret ends 9f3a<\/p>/,
		);
		assert.doesNotMatch(justSaved, /<p class="quiet">Saved ·/);
		// An error state says nothing about a saved client, never says "Not saved yet.", and shows the server's check text.
		const vaultErrorHtml = shown(
			ssr.renderSetup({
				check: check([
					{ id: "address", ok: true },
					{ id: "client", ok: false, fix: GOOGLE_VAULT_UNREADABLE_TEXT },
					{ id: "app", ok: false, app: "app-gmail", fix: GOOGLE_VAULT_UNREADABLE_TEXT },
				]),
				client: { state: "error" },
			}),
		);
		assert.doesNotMatch(vaultErrorHtml, /Saved ·/);
		assert.doesNotMatch(vaultErrorHtml, /Not saved yet\./);
		assert.ok(vaultErrorHtml.includes(GOOGLE_VAULT_UNREADABLE_TEXT));
	});
});

test("the setup page (SSR): a refused save and a refused file, in the words of whoever refused (§5)", async () => {
	await withSsr((ssr) => {
		const html = shown(
			ssr.renderSetup({
				check: check([
					{ id: "address", ok: true },
					{ id: "client", ok: false },
				]),
				client: { state: "missing" },
				problem: "A client for a Desktop app cannot be used. Make one for a web app.",
				saving: true,
			}),
		);
		assert.match(html, /A client for a Desktop app cannot be used\. Make one for a web app\./);
		// Busy: the Save button says so and cannot be pressed twice.
		assert.match(html, /<button type="submit" class="primary" disabled="">Save<\/button>/);
	});
});

test("the setup page (SSR): the check's steps, ok and to fix, and the line after them (§5)", async () => {
	await withSsr((ssr) => {
		const html = shown(
			ssr.renderSetup({
				check: check([
					{ id: "address", ok: true },
					{ id: "client", ok: true, fix: undefined },
					{ id: "app", ok: true, app: "app-gmail" },
					{ id: "app", ok: false, app: "app-google-sheets", fix: "Sign in to Sheets again." },
				]),
				client: SAVED,
			}),
		);
		assert.match(html, /<ul class="google-check" aria-label="Test connection result">/);
		assert.match(html, /<li class="google-check-step ok">[\s\S]*?Gmail[\s\S]*?done/);
		assert.match(
			html,
			/<li class="google-check-step needs-fix">[\s\S]*?Sheets[\s\S]*?needs a fix[\s\S]*?Sign in to Sheets again\./,
		);
		assert.match(html, /Fix the lines above, then test again\./);
		// All ok: the closing line tells the truth (all apps are already connected).
		const allDone = shown(ssr.renderSetup({ check: allAppsOk(), client: SAVED }));
		assert.match(allDone, /Google is set up\. All Google apps are connected\./);
		assert.doesNotMatch(allDone, /Connect an app in the list/);
	});
});

test("the setup page (SSR): Remove asks first, in the same pattern as every removal here, and says what it disconnects", async () => {
	await withSsr((ssr) => {
		const html = shown(ssr.renderSetup({ check: allAppsOk(), client: SAVED }));
		assert.match(html, /<h4 id="google-remove-title">Remove Google setup<\/h4>/);
		assert.match(html, />Remove Google setup…<\/button>/);
		// The question names the four apps: they share the one client, so removing it disconnects all of them (D3).
		assert.match(
			GOOGLE_REMOVE_QUESTION,
			/Gmail, Google Calendar, Google Drive and Google Sheets are disconnected/,
		);
		// A removal is announced, with the four apps it disconnected (D3): the page's live region, always mounted.
		const removed = shown(
			ssr.renderSetup({
				check: check([
					{ id: "address", ok: true },
					{ id: "client", ok: false },
				]),
				client: { state: "missing" },
				justRemoved: true,
			}),
		);
		assert.match(
			removed,
			new RegExp(
				`<p class="connect-stored" role="status">${GOOGLE_REMOVED_TEXT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</p>`,
			),
		);
		assert.match(
			GOOGLE_REMOVED_TEXT,
			/Gmail, Google Calendar, Google Drive and Google Sheets are disconnected/,
		);
		assert.doesNotMatch(
			shown(ssr.renderSetup({ check: allAppsOk(), client: SAVED })),
			new RegExp(GOOGLE_REMOVED_TEXT),
		);
		// With no client saved there is nothing to remove, so the button is not offered.
		const missing = shown(
			ssr.renderSetup({
				check: check([
					{ id: "address", ok: true },
					{ id: "client", ok: false },
				]),
				client: { state: "missing" },
			}),
		);
		assert.match(
			missing,
			/<button type="button" class="danger-ghost" disabled="">Remove Google setup…<\/button>/,
		);
	});
});

test("a Google app's page (SSR): Set up Google first instead of Connect, last worked, the service-off link, the Sheets hint", async () => {
	await withSsr((ssr) => {
		const preset = GOOGLE_PRESETS[0] as ConnectorPresetInfo;
		const page = (extra: Record<string, unknown> = {}): string =>
			shown(
				ssr.renderApp({
					preset,
					view: {
						text: "Set up Google first: add your client ID and secret.",
						tone: "not-connected",
					},
					...extra,
				}),
			);
		const setupFirst = page({
			google: {
				setupFirst: true,
				onOpenSetup: () => {},
				suggestDrive: false,
			},
		});
		assert.match(setupFirst, /aria-label="Set up Google first: Gmail"/);
		assert.match(setupFirst, />Set up Google first<\/button>/);
		assert.doesNotMatch(setupFirst, />Connect<\/button>/);
		// Last worked, under the state, as text.
		assert.match(
			page({ google: { lastWorked: "Last worked 1 h ago.", suggestDrive: false } }),
			/<span class="connect-row-origin">Last worked 1 h ago\.<\/span>/,
		);
		// A service Google turned off: its words and Google's own link, in a new tab.
		const off = page({
			google: {
				activation: {
					text: "Turn on Gmail in Google",
					url: "https://console.cloud.google.com/apis/library/gmail.googleapis.com",
				},
				suggestDrive: false,
			},
		});
		assert.match(off, /<div class="google-activation" role="status">/);
		assert.match(off, /This Google service is turned off for your project\./);
		assert.match(off, /Turn on Gmail in Google/);
		assert.match(
			off,
			/<a class="ghost small" href="https:\/\/console\.cloud\.google\.com\/apis\/library\/gmail\.googleapis\.com" target="_blank" rel="noopener noreferrer">Turn on Gmail in Google<\/a>/,
		);
		// Sheets points at Drive; Gmail does not.
		assert.match(
			page({ google: { setupFirst: true, onOpenSetup: () => {}, suggestDrive: true } }),
			/Google Sheets needs a spreadsheet's address\. Connect Google Drive too, so a bot can find the sheet for you\./,
		);
		assert.doesNotMatch(setupFirst, /Connect Google Drive too/);
		// Vault error on an app page: never says "Set up Google first", shows the server's check text instead.
		const vaultErrorView = ssr.renderAppView(preset, {
			statuses: {},
			googleError: GOOGLE_VAULT_UNREADABLE_TEXT,
		});
		assert.deepEqual(vaultErrorView, {
			text: GOOGLE_VAULT_UNREADABLE_TEXT,
			tone: "unavailable",
		});
		const vaultErrorPage = shown(ssr.renderApp({ preset, view: vaultErrorView }));
		assert.ok(vaultErrorPage.includes(GOOGLE_VAULT_UNREADABLE_TEXT));
		assert.doesNotMatch(vaultErrorPage, /Set up Google first/);
		assert.doesNotMatch(vaultErrorPage, new RegExp(GOOGLE_CLIENT_MISSING_TEXT));
	});
});

test("the catalog row (SSR) shows pi-bot's own sentence after the owner comes back, and the Google setup entry above the rows", async () => {
	await withSsr((ssr) => {
		const rows = shown(
			ssr.renderRows({
				presets: [GOOGLE_PRESETS[0] as ConnectorPresetInfo],
				outcomes: {
					gmail: {
						outcome: "failed",
						message: "Set up Google first: add your client ID and secret.",
					},
				},
				onOpen: () => {},
			}),
		);
		assert.match(rows, /Set up Google first: add your client ID and secret\./);
		assert.doesNotMatch(rows, /We couldn't reach Gmail/);
		// The way into the one client, above the owner's own rows (D3, §4).
		const list = shown(ssr.renderList({ onOpenGoogle: () => {} }));
		assert.match(list, /<ul class="google-entry" aria-label="Google setup">/);
		assert.match(list, /<span class="connect-row-name">Google setup<\/span>/);
		assert.match(list, /One Google client for the four Google apps/);
		assert.match(list, /aria-label="Open Google setup"/);
		// The row covers all four apps, so it wears Google's official 4-colour "G" — never one app's artwork.
		// Pinned by digest like the per-app marks: an accidental edit fails here, not in the tile.
		const googleEntry = list.match(/<ul class="google-entry"[\s\S]*?<\/ul>/)?.[0];
		assert.ok(googleEntry, "the Google setup entry renders");
		const rendered = [...googleEntry.matchAll(/<path d="([^"]+)" fill="([^"]+)"/g)].map(
			(match) => ({ path: match[1], fill: match[2] }),
		);
		assert.deepEqual(rendered, GOOGLE_SETUP_MARK.parts);
		assert.deepEqual(
			rendered.map((part) => part.fill),
			["#4285F4", "#34A853", "#FBBC05", "#EA4335"],
		);
		assert.equal(
			createHash("sha256")
				.update(rendered.map((part) => `${part.fill}:${part.path}`).join("\n"))
				.digest("hex"),
			"aa00a897292360b82516b79f3bc1358a181e0589f14e95a55e9d6dbf74f5169a",
		);
		// Nothing to open: no row (the dialog always passes the handler, so this is the view's own rule).
		assert.doesNotMatch(shown(ssr.renderList({})), /google-entry/);
	});
});

test("the catalog (SSR) shows confirmed missing Google setup without a sign-in attempt", async () => {
	await withSsr((ssr) => {
		const preset = GOOGLE_PRESETS[0] as ConnectorPresetInfo;
		const page = ssr.renderAppView(preset, { statuses: {}, needsGoogleSetup: true });
		const props = {
			presets: [preset, { ...preset, id: "todoist", label: "Todoist" }],
			onOpenApp: () => {},
		};
		const missing = shown(ssr.renderList({ ...props, googleClientMissing: true }));
		assert.ok(missing.includes(`<span class="connect-state not-connected">${page.text}</span>`));
		assert.match(missing, /aria-label="Open Gmail"/);
		assert.doesNotMatch(missing, /aria-label="Connect Gmail"/);
		assert.match(missing, /aria-label="Connect Todoist"/);
		const notMissing = shown(ssr.renderList(props));
		assert.ok(!notMissing.includes(GOOGLE_CLIENT_MISSING_TEXT));
		assert.match(notMissing, /aria-label="Connect Gmail"/);
	});
});

test("a Google preset with a custom server collision keeps its message and no action in the catalog and on its page", async () => {
	const colliding: ConnectorPresetInfo = {
		...(GOOGLE_PRESETS[0] as ConnectorPresetInfo),
		state: "unavailable",
		reason: PRESET_UNAVAILABLE_REASON,
		connected: false,
	};
	const view = presetView(colliding, { needsGoogleSetup: true });
	assert.deepEqual(view, {
		text: PRESET_UNAVAILABLE_REASON,
		tone: "unavailable",
	});
	await withSsr((ssr) => {
		const calendar = GOOGLE_PRESETS[1] as ConnectorPresetInfo;
		const html = shown(
			ssr.renderList({
				presets: [colliding, calendar],
				googleClientMissing: true,
				onOpenApp: () => {},
			}),
		);
		assert.ok(
			html.includes(`<span class="connect-state unavailable">${PRESET_UNAVAILABLE_REASON}</span>`),
		);
		assert.doesNotMatch(html, /aria-label="Open Gmail"/);
		assert.doesNotMatch(html, /aria-label="Connect Gmail"/);
		assert.match(html, /aria-label="Open Calendar"/);

		const detail = shown(
			ssr.renderApp({
				preset: colliding,
				view,
				google: { setupFirst: true, onOpenSetup: () => {} },
			}),
		);
		assert.ok(detail.includes(PRESET_UNAVAILABLE_REASON));
		assert.doesNotMatch(detail, /class="app-head-action\b/);
	});
});

test("the wiring (source): only the four Google apps get the setup prompt, and each visit to the page re-reads the server", () => {
	const dialog = readFileSync(
		path.join(root, "web/src/connect-apps/ConnectAppsDialog.tsx"),
		"utf8",
	);
	// A Google client is the four apps' alone: Todoist, Notion and Linear keep their plain Connect (the Chrome check caught a
	// version that sent every app to the setup page).
	assert.match(dialog, /const clientMissing = googleApp && google\.client\?\.state === "missing"/);
	assert.match(
		dialog,
		/useGoogleSetup\(\s*isGoogleSetupScreen\(at, app\?\.id\)/,
		"Google requests are gated to the Google setup screen and Google app pages",
	);
	assert.match(dialog, /appGoogleView\(/, "the app page's Google extras come from the one rule");
	assert.match(
		dialog,
		/view\.at === "google"[\s\S]*?data-google-setup="true"/,
		"Back from Google setup restores focus to the Google setup row",
	);
	assert.match(
		dialog,
		/if \(next\.at === "google"\) setGoogleVisit\(\(seen\) => seen \+ 1\)/,
		"entering the setup page counts as a visit in the same commit",
	);
	const hook = readFileSync(path.join(root, "web/src/connect-apps/useGoogleSetup.ts"), "utf8");
	assert.match(hook, /askedFor\.current === visit/, "one read per visit, not one per dialog");
	// The page's own confirm is the dialog's pattern: an alertdialog that swallows Esc, Cancel focused, and focus restored.
	const page = readFileSync(path.join(root, "web/src/connect-apps/GoogleSetup.tsx"), "utf8");
	assert.match(page, /role="alertdialog"/);
	assert.match(page, /event\.stopPropagation\(\)/, "Esc belongs to the confirm while it is open");
	assert.match(page, /cancelButton\.current\?\.focus\(\)/, "the focus starts on Cancel");
	assert.match(page, /useFocusAfterCommit\(\)/, "focus is restored after the confirm closes");
	assert.match(
		page,
		/setForm\(\(current\) => googleFormReducer\(current, \{ type: "failed" \}\)\)/,
		"a refused save updates from current form state so the typed secret cannot return",
	);
	// The secret reaches no words: the answer's shape holds the id and the last 4 only, and the page prints that sentence —
	// the typed value lives in the password field alone, and leaves it at the press (`googleFormSubmit`).
	assert.match(page, /savedClientText\(client\)/);
	assert.doesNotMatch(page, /secretLast4/);
	assert.match(page, /type="password"/);
});
