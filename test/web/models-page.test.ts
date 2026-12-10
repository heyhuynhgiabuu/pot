// Settings → Models (web/src/model-providers.ts & web/src/ModelsPage.tsx): grouping, display names, alias search,
// connected-first layout, popular grid, More providers modal, focused Connect modal, LoginView, KeyPanel, and empty-model chat banner.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import type { ModelGroup, ProviderRow } from "../../web/src/api.ts";
import {
	cleanProviderName,
	filterProviders,
	groupModelProviders,
	mergeModelProviders,
	POPULAR_PROVIDER_IDS,
	providerStatusText,
} from "../../web/src/model-providers.ts";

const root = path.resolve(import.meta.dirname, "../..");
const clean = (html: string) => html.replaceAll("<!-- -->", "");

const entry = `
import { renderToString } from "react-dom/server";
import { createElement } from "react";
import {
	AddAccountSection,
	ConnectedAccounts,
	ConnectProviderModal,
	ImportPiAuthModal,
	KeyPanel,
	LoginView,
	ModelsPage,
	MoreProvidersModal,
	mergeProviders,
} from "./web/src/ModelsPage.tsx";
import { groupModelProviders } from "./web/src/model-providers.ts";
import { Chat } from "./web/src/Chat.tsx";
import { emptyChat } from "./web/src/state.ts";
const noop = () => {};
export { mergeProviders, groupModelProviders };
export const emptyNoModelChat = (model) => {
	const bot = { slug: "pi", name: "Pi Bot", role: "Helper.", busy: false, failed: false, lastActivityAt: 0, preview: "", hosts: [], hostsSource: "global", sandboxed: false, primary: true, pinned: false, pinnedAt: null, hidden: false, nextRun: null, model };
	const handle = { chat: { ...emptyChat(), loaded: true }, status: "live", error: undefined, loadingOlder: false, loadOlder: async () => {}, react: async () => {} };
	return renderToString(createElement(Chat, { bot, handle, onUnauthorized: noop, onOpenSites: noop }));
};
export const pageSections = (rows, groups, error) => {
	const grouped = groupModelProviders(rows, groups);
	return renderToString(createElement("section", { className: "models-page" },
		createElement(ConnectedAccounts, { providers: grouped.connected, error, onAction: noop, onSignOut: noop }),
		createElement(AddAccountSection, { popular: grouped.popular, moreCount: grouped.more.length, onPick: noop, onMore: noop }),
	));
};
export const modelsPage = () => renderToString(createElement(ModelsPage, { onUnauthorized: noop }));
export const moreModal = (providers, initialQuery) =>
	renderToString(createElement(MoreProvidersModal, { providers, initialQuery, onPick: noop, onClose: noop }));
export const connectModal = (provider, initialMode, isUpdate, confirmReplace) =>
	renderToString(createElement(ConnectProviderModal, { provider, initialMode, isUpdate, confirmReplace, onDone: noop, onClose: noop, onError: noop, onClearError: noop }));
export const login = (state) => renderToString(createElement(LoginView, { state, label: "Claude", onSubmit: noop, onRetry: noop }));
export const key = (tile, confirmReplace) => renderToString(createElement(KeyPanel, { tile, onSaved: noop, onClose: noop, onError: noop, confirmReplace }));
export const importPiModal = (allProviders, initialPreview) =>
	renderToString(createElement(ImportPiAuthModal, { allProviders, initialPreview, onImported: noop, onSignInProvider: noop, onClose: noop, onUnauthorized: noop }));
`;

type Ssr = {
	mergeProviders(
		rows: ProviderRow[],
		groups?: ModelGroup[],
	): ReturnType<typeof mergeModelProviders>;
	groupModelProviders(
		rows: ProviderRow[],
		groups?: ModelGroup[],
	): ReturnType<typeof groupModelProviders>;
	pageSections(
		rows: ProviderRow[],
		groups?: ModelGroup[],
		error?: { id?: string; message: string },
	): string;
	modelsPage(): string;
	moreModal(providers: ReturnType<typeof mergeModelProviders>, initialQuery?: string): string;
	connectModal(
		provider: ReturnType<typeof mergeModelProviders>[number],
		initialMode: "choose" | "login" | "key",
		isUpdate: boolean,
		confirmReplace?: boolean,
	): string;
	login(state: unknown): string;
	key(tile: unknown, confirmReplace?: boolean): string;
	importPiModal(allProviders: unknown[], initialPreview: unknown): string;
	emptyNoModelChat(model: { provider: string; modelId: string } | null | undefined): string;
};

async function withSsr(use: (ssr: Ssr) => void): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-models-ssr-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "models-entry.ts" },
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		use(createRequire(import.meta.url)(outfile));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const ALL_SAMPLE_ROWS: ProviderRow[] = [
	{
		id: "xai",
		label: "xAI (Grok/X subscription)",
		kind: "subscription",
		connected: false,
		models: 0,
		providerName: "xAI",
		usesSubscription: true,
		saved: false,
	},
	{
		id: "xai",
		label: "xAI API key",
		kind: "api_key",
		connected: false,
		models: 0,
		providerName: "xAI",
		saved: false,
	},
	{
		id: "google",
		label: "Gemini API key",
		kind: "api_key",
		connected: false,
		models: 0,
		providerName: "Google",
		saved: false,
	},
	{
		id: "openrouter",
		label: "OpenRouter OAuth",
		kind: "subscription",
		connected: true,
		models: 200,
		providerName: "OpenRouter",
		usesSubscription: false,
		saved: true,
	},
	{
		id: "openrouter",
		label: "OpenRouter API key",
		kind: "api_key",
		connected: false,
		models: 200,
		providerName: "OpenRouter",
		saved: false,
	},
	{
		id: "openai-codex",
		label: "OpenAI (ChatGPT Plus/Pro)",
		kind: "subscription",
		connected: false,
		models: 0,
		providerName: "OpenAI Codex",
		usesSubscription: true,
		saved: false,
	},
	{
		id: "openai",
		label: "OpenAI (ChatGPT subscription)",
		kind: "subscription",
		connected: false,
		models: 0,
		providerName: "OpenAI",
		usesSubscription: true,
		saved: false,
	},
	{
		id: "openai",
		label: "OpenAI API key",
		kind: "api_key",
		connected: false,
		models: 0,
		providerName: "OpenAI",
		saved: false,
	},
	{
		id: "anthropic",
		label: "Anthropic (Claude Pro/Max)",
		kind: "subscription",
		connected: true,
		models: 3,
		providerName: "Anthropic",
		usesSubscription: true,
		saved: true,
	},
	{
		id: "anthropic",
		label: "Anthropic API key",
		kind: "api_key",
		connected: false,
		models: 3,
		providerName: "Anthropic",
		saved: false,
	},
	{
		id: "groq",
		label: "Groq API key",
		kind: "api_key",
		connected: true,
		models: 4,
		providerName: "Groq",
		saved: false,
	},
	{
		id: "github-copilot",
		label: "GitHub Copilot",
		kind: "subscription",
		connected: false,
		models: 0,
		providerName: "GitHub Copilot",
		usesSubscription: true,
		saved: false,
	},
	{
		id: "amazon-bedrock",
		label: "AWS credentials or bearer token",
		kind: "api_key",
		connected: false,
		models: 0,
		providerName: "Amazon Bedrock",
		saved: false,
	},
	{
		id: "deepseek",
		label: "DeepSeek API key",
		kind: "api_key",
		connected: false,
		models: 0,
		providerName: "DeepSeek",
		saved: false,
	},
];

test("model-providers: popular ordering (6 items) when none connected, clean display names, and subtitles", () => {
	const unconnected = ALL_SAMPLE_ROWS.map((row) => ({
		...row,
		connected: false,
		saved: false,
		models: 0,
	}));
	const grouped = groupModelProviders(unconnected);
	assert.equal(grouped.connected.length, 0);
	assert.deepEqual(
		grouped.popular.map((p) => p.id),
		[...POPULAR_PROVIDER_IDS],
	);
	assert.deepEqual(
		grouped.popular.map((p) => [p.displayName, p.subtitle]),
		[
			["Anthropic", "Claude subscription or API key"],
			["OpenAI", "API key or ChatGPT sign-in"],
			["ChatGPT (Codex)", "Sign in with ChatGPT"],
			["Google Gemini", "API key"],
			["OpenRouter", "Sign-in or API key"],
			["xAI (Grok)", "Grok subscription or API key"],
		],
	);
	assert.deepEqual(
		grouped.more.map((p) => p.displayName),
		["Amazon Bedrock", "DeepSeek", "GitHub Copilot", "Groq"],
	);
	assert.equal(cleanProviderName({ id: "groq", label: "Groq API key", providerName: "" }), "Groq");
});

test("model-providers: connected separation, deduplication, badge mapping, saved:false env status, and availableModels counts", () => {
	const groups: ModelGroup[] = [
		{
			provider: "anthropic",
			providerLabel: "Anthropic",
			models: [{ id: "claude-sonnet", name: "Claude Sonnet" }],
		},
		{
			provider: "openrouter",
			providerLabel: "OpenRouter",
			models: [
				{ id: "r1", name: "R1" },
				{ id: "r2", name: "R2" },
			],
		},
		{
			provider: "groq",
			providerLabel: "Groq",
			models: [
				{ id: "g1", name: "G1" },
				{ id: "g2", name: "G2" },
				{ id: "g3", name: "G3" },
			],
		},
	];
	const grouped = groupModelProviders(ALL_SAMPLE_ROWS, groups);
	assert.deepEqual(
		grouped.connected.map((p) => [
			p.id,
			p.displayName,
			p.activeMethod,
			p.saved,
			p.supportsBoth,
			p.models,
			providerStatusText(p),
		]),
		[
			["anthropic", "Anthropic", "Subscription", true, true, 1, "Connected · 1 model"],
			["groq", "Groq", "API key", false, false, 3, "Set up on this server · 3 models"],
			["openrouter", "OpenRouter", "Sign-in", true, true, 2, "Connected · 2 models"],
		],
	);
	// Connected popular providers (anthropic, openrouter) are excluded from Popular grid so they aren't duplicated.
	assert.deepEqual(
		grouped.popular.map((p) => p.id),
		["openai", "openai-codex", "google", "xai"],
	);
	assert.deepEqual(
		grouped.more.map((p) => p.id),
		["amazon-bedrock", "deepseek", "github-copilot"],
	);
});

test("model-providers: search and alias matching", () => {
	const providers = mergeModelProviders(ALL_SAMPLE_ROWS);
	const ids = (q: string) => filterProviders(providers, q).map((p) => p.id);
	assert.deepEqual(ids("claude"), ["anthropic"]);
	assert.deepEqual(ids("GEMINI"), ["google"]);
	assert.deepEqual(ids("gpt"), ["openai-codex", "openai"]);
	assert.deepEqual(ids("chatgpt"), ["openai-codex", "openai"]);
	assert.deepEqual(ids("grok"), ["xai"]);
	assert.deepEqual(ids("copilot"), ["github-copilot"]);
	assert.deepEqual(ids("bedrock"), ["amazon-bedrock"]);
	assert.deepEqual(ids("aws"), ["amazon-bedrock"]);
	assert.equal(filterProviders(providers, "   ").length, providers.length);
	assert.deepEqual(ids("does-not-exist"), []);
});

test("ModelsPage sections (SSR): connected accounts above popular tiles, no duplicates, More providers button, and row actions", async () => {
	await withSsr((ssr) => {
		const html = clean(ssr.pageSections(ALL_SAMPLE_ROWS));
		assert.ok(
			html.indexOf("Connected accounts") < html.indexOf("Add an account"),
			"connected accounts render above popular tiles",
		);
		assert.equal([...html.matchAll(/<li class="model-account-row"/g)].length, 3);
		assert.equal([...html.matchAll(/<li class="provider-tile-item"/g)].length, 4);
		// Anthropic and OpenRouter are connected, so they appear in Connected accounts and not in Popular tiles.
		const popularSlice = html.slice(html.indexOf("Add an account"));
		assert.doesNotMatch(popularSlice, />Anthropic</);
		assert.doesNotMatch(popularSlice, />OpenRouter</);
		assert.match(popularSlice, />OpenAI</);
		assert.match(popularSlice, />ChatGPT \(Codex\)</);
		assert.match(popularSlice, />Google Gemini</);
		assert.match(popularSlice, />xAI \(Grok\)</);
		// Method badges and status text.
		assert.match(html, /class="model-account-type">Subscription</);
		assert.match(html, /class="model-account-type">Sign-in</);
		assert.match(html, /class="model-account-type">API key</);
		assert.match(html, /Connected · 3 models/);
		assert.match(html, /Connected · 200 models/);
		assert.match(html, /Set up on this server · 4 models/);
		// Actions: saved subscription/sign-in gets Reconnect + Sign out; env-only gets Set up without Sign out.
		assert.equal([...html.matchAll(/>Reconnect</g)].length, 2);
		assert.equal([...html.matchAll(/>Set up</g)].length, 1);
		assert.equal([...html.matchAll(/>Sign out</g)].length, 2);
		// More providers button with remaining count (3 unconnected non-popular: Amazon Bedrock, DeepSeek, GitHub Copilot).
		assert.match(html, /class="provider-tile provider-tile--more"/);
		assert.match(html, />More providers…<.*>3 providers</);
	});
});

test("MoreProvidersModal (SSR): searchable dialog with alias filtering and honest empty state", async () => {
	await withSsr((ssr) => {
		const more = ssr.groupModelProviders(ALL_SAMPLE_ROWS).more;
		const filtered = clean(ssr.moreModal(more, "aws"));
		assert.match(filtered, /^<dialog class="modal more-providers-modal"/);
		assert.match(filtered, /<search class="more-providers-search-form">/);
		assert.match(filtered, /id="more-providers-search" type="search"/);
		assert.match(filtered, />Amazon Bedrock</);
		assert.doesNotMatch(filtered, />DeepSeek</);
		const empty = clean(ssr.moreModal(more, "zzzz"));
		assert.match(empty, /No matching providers\./);
	});
});

test("ConnectProviderModal (SSR): dual-method choice vs direct KeyPanel / LoginPanel", async () => {
	await withSsr((ssr) => {
		const providers = ssr.mergeProviders(ALL_SAMPLE_ROWS);
		const openai = providers.find((p) => p.id === "openai");
		assert.ok(openai);
		const choose = clean(ssr.connectModal(openai, "choose", false));
		assert.match(choose, /<h2 id="connect-provider-title">Connect OpenAI<\/h2>/);
		assert.match(choose, /Choose how to connect to OpenAI models\./);
		assert.match(choose, />Sign in with ChatGPT</);
		assert.match(choose, />Use an API key</);

		const groq = providers.find((p) => p.id === "groq");
		assert.ok(groq);
		const updateKey = clean(ssr.connectModal(groq, "key", true));
		assert.match(updateKey, /<h2 id="connect-provider-title">Update Groq<\/h2>/);
		assert.match(updateKey, /<label for="key-groq">Groq API key<\/label>/);
		assert.match(updateKey, /type="password"/);
	});
});

test("an open API key panel is labelled, masked, and says the key is never shown again", async () => {
	await withSsr((ssr) => {
		const groq = { id: "groq", label: "Groq" };
		const html = clean(ssr.key(groq));
		assert.match(html, /<label for="key-groq">Groq API key<\/label>/);
		assert.match(
			html,
			/<input id="key-groq" type="password" autoComplete="off"|<input id="key-groq" type="password" autocomplete="off"/,
		);
		assert.match(html, /Bots use the key; it is never shown again\./);
		assert.match(html, />Cancel</);
		assert.match(html, />Save</);
		assert.doesNotMatch(html, /This replaces/);
		const replace = clean(ssr.key({ id: "anthropic", label: "Anthropic" }, true));
		assert.match(replace, /This replaces your subscription sign-in for Anthropic\./);
		assert.match(replace, />Replace and save</);
	});
});

test("the sign-in view draws each login state", async () => {
	await withSsr((ssr) => {
		const base = { id: "l1", providerId: "anthropic", kind: "subscription" };
		const url = clean(
			ssr.login({
				...base,
				status: "pending",
				url: "https://x.test/auth",
				instructions: "Sign in, then return.",
			}),
		);
		assert.match(
			url,
			/<a href="https:\/\/x\.test\/auth" target="_blank" rel="noopener noreferrer"[^>]*>Open sign-in page<\/a>/,
		);
		assert.match(url, /Sign in, then return\./);
		const device = clean(
			ssr.login({
				...base,
				status: "pending",
				userCode: "ABCD-1234",
				verificationUri: "https://x.test/device",
			}),
		);
		assert.match(device, /ABCD-1234/);
		assert.match(device, /Copy code/);
		assert.match(
			device,
			/href="https:\/\/x\.test\/device" target="_blank" rel="noopener noreferrer"/,
		);
		const secret = clean(
			ssr.login({
				...base,
				status: "needs_input",
				prompt: { type: "secret", message: "Paste the code" },
			}),
		);
		assert.match(secret, /<label for="login-anthropic-input">Paste the code<\/label>/);
		assert.match(secret, /type="password"/);
		assert.match(secret, />Submit</);
		const text = clean(
			ssr.login({
				...base,
				status: "needs_input",
				prompt: { type: "manual_code", message: "Code" },
			}),
		);
		assert.match(text, /type="text"/);
		const select = clean(
			ssr.login({
				...base,
				status: "needs_input",
				prompt: {
					type: "select",
					message: "Pick one",
					options: [
						{ id: "a", label: "Alpha" },
						{ id: "b", label: "Beta" },
					],
				},
			}),
		);
		assert.equal([...select.matchAll(/type="radio"/g)].length, 2);
		assert.match(select, /<legend>Pick one<\/legend>/);
		const failed = clean(ssr.login({ ...base, status: "failed", error: "Timed out" }));
		assert.match(failed, /role="alert">Timed out</);
		assert.match(failed, />Try again</);
	});
});

test("the page polls every 1.5 s, cancels on leaving, and moves focus into the panel (source)", () => {
	const src = readFileSync(path.join(root, "web", "src", "ModelsPage.tsx"), "utf8");
	assert.match(src, /POLL_MS = 1500/);
	assert.match(src, /clearTimeout\(timer\)/);
	assert.match(src, /api\.cancelLogin/);
	assert.match(src, /field\.current\?\.focus\(\)/);
	assert.match(src, /root\.current\?\.focus\(\)/);
});

test("an error shows on the connected row it came from, not at the top of the page", async () => {
	await withSsr((ssr) => {
		const html = clean(
			ssr.pageSections(ALL_SAMPLE_ROWS, undefined, { id: "groq", message: "provider said no" }),
		);
		const rows = html.split('<li class="model-account-row">').slice(1);
		const groq = rows.find((row) => row.includes(">Groq<")) ?? "";
		assert.match(groq, /Couldn&#x27;t update Groq\./);
		assert.match(groq, /<div class="alert">/);
		assert.equal([...html.matchAll(/Couldn&#x27;t update/g)].length, 1, "only the Groq row");
	});
});

test("the replace question submits with Enter (a submit button) and keeps the field", async () => {
	await withSsr((ssr) => {
		const html = clean(ssr.key({ id: "anthropic", label: "Anthropic" }, true));
		assert.match(
			html,
			/<button type="submit" class="primary" disabled="">Replace and save<\/button>/,
		);
		assert.match(html, /<input id="key-anthropic" type="password"/);
	});
});

test("a text prompt may be submitted blank (Copilot's github.com), a secret or code may not", async () => {
	await withSsr((ssr) => {
		const state = (type: string) => ({
			id: "l1",
			providerId: "github-copilot",
			kind: "subscription",
			status: "needs_input",
			prompt: { type, message: "GitHub Enterprise URL/domain (blank for github.com)" },
		});
		assert.match(
			clean(ssr.login(state("text"))),
			/<button type="submit" class="primary">Submit<\/button>/,
		);
		for (const type of ["secret", "manual_code"])
			assert.match(
				clean(ssr.login(state(type))),
				/<button type="submit" class="primary" disabled="">Submit<\/button>/,
			);
	});
});

test("a sign-in left before its first answer is still cancelled; a 409 keeps focus and clears the old error (source)", () => {
	const src = readFileSync(path.join(root, "web", "src", "ModelsPage.tsx"), "utf8");
	assert.match(src, /if \(!live\) return void api\.cancelLogin\(tile\.id, first\.id\)/);
	assert.match(src, /setConfirm\(true\);\s*\/\/[^\n]*\n\s*field\.current\?\.focus\(\);/);
	assert.match(src, /save\(confirm\)/);
	assert.match(
		src,
		/event\.key === "Enter" && event\.repeat\) event\.preventDefault\(\)/,
		"a held Enter never confirms",
	);
	assert.match(src, /props\.onClearError\?\.\(\)/);
});

test("ModelsPage (SSR): sr-only AI accounts heading and Web search group after the accounts", async () => {
	await withSsr((ssr) => {
		const html = clean(ssr.modelsPage());
		assert.match(html, /<h2 id="models-title" class="sr-only">AI accounts<\/h2>/);
		assert.match(html, /<h2 id="web-search-title">Web search<\/h2>/);
		assert.ok(
			html.indexOf('id="models-title"') < html.indexOf('id="web-search-title"'),
			"Web search sits after the AI accounts section",
		);
	});
});

test("empty chat shows Connect an AI account banner when bot.model is null and hides it once a model is set", async () => {
	await withSsr((ssr) => {
		const noModel = clean(ssr.emptyNoModelChat(null));
		assert.match(noModel, /href="#\/settings\/models"/);
		assert.match(noModel, /Connect an AI account/);
		assert.doesNotMatch(noModel, /class="chip-button"/);

		const withModel = clean(ssr.emptyNoModelChat({ provider: "openai", modelId: "gpt-5" }));
		assert.doesNotMatch(withModel, /href="#\/settings\/models"/);
		assert.match(withModel, /class="chip-button"/);
	});
});

test("ImportPiAuthModal (SSR): renders missing state, ready checkboxes, OAuth warning + Sign in button, skipped labels, and zero inline styles", async () => {
	await withSsr((ssr) => {
		const providers = ssr.mergeProviders(ALL_SAMPLE_ROWS);
		const missing = clean(ssr.importPiModal(providers, { found: false, items: [] }));
		assert.match(missing, /No pi CLI accounts found at ~\/\.pi\/agent\/auth\.json\./);
		assert.doesNotMatch(missing, /style="/);

		const mixed = clean(
			ssr.importPiModal(providers, {
				found: true,
				items: [
					{ providerId: "openai", providerLabel: "OpenAI", kind: "api_key", status: "ready" },
					{
						providerId: "anthropic",
						providerLabel: "Anthropic",
						kind: "oauth",
						status: "oauth_signin_required",
					},
					{
						providerId: "groq",
						providerLabel: "Groq",
						kind: "api_key",
						status: "already_connected",
					},
					{
						providerId: "mistral",
						providerLabel: "Mistral",
						kind: "api_key",
						status: "skipped_dynamic",
					},
				],
			}),
		);
		assert.match(mixed, /Ready to import/);
		assert.match(mixed, /type="checkbox"[^>]*checked=""/);
		assert.match(mixed, /Import selected/);
		assert.match(mixed, /Sign in separately \(OAuth\)/);
		assert.match(mixed, /rotating refresh tokens/);
		assert.match(mixed, />Sign in</);
		assert.match(mixed, /Already connected/);
		assert.match(mixed, /Uses a command or env var/);
		assert.match(mixed, /Read-only: ~\/\.pi\/agent\/auth\.json is never modified\./);
		assert.doesNotMatch(mixed, /style="/);
	});
});
