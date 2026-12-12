// Settings › Permissions (M3b, docs/settings-design.md item 3): the words, the page's first render (the rule, the link to
// the Websites page, no layout jump while loading), and the pins that keep it honest (the server's sentence + Retry, the
// 401 path, one request per click). The page in a real browser against a real server is the headless Chrome check in the
// work report; effects do not run in a server render, so the loaded states are covered there.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { isToolEnabled } from "../../web/src/connectors.ts";
import {
	ALLOW_ALL_RULES_NOTICE,
	APPROVAL_DESCRIPTIONS,
	cardTime,
	historyStatusWords,
	NO_REQUESTS,
	PERMISSION_RULES,
	requestLine,
	statusWords,
	whenWords,
} from "../../web/src/permission-words.ts";
import { uiCss } from "../helpers/ui-css.ts";

const root = path.resolve(import.meta.dirname, "../..");
const source = (name: string): string => readFileSync(path.join(root, "web", "src", name), "utf8");
const css = uiCss();

test("the rule says every point of the design, in plain words", () => {
	const text = PERMISSION_RULES.join(" ");
	assert.match(text, /asks you before it sends your data to a website/);
	assert.match(text, /not a plain read/);
	assert.match(text, /Reading a web address from you or a web search does not ask/);
	assert.match(text, /Opening an address found in untrusted text still asks in every mode/);
	assert.match(text, /that one request/);
	assert.match(text, /Global Approvals mode is a fixed rule/);
	assert.doesNotMatch(text, /Auto-review uses a fixed rule/);
	assert.match(text, /Your rules are checked by your default model/);
	assert.match(text, /Safety checks always apply/);
	assert.doesNotMatch(text, /\b(slug|allowlist|egress|hosts?)\b/i);
});

test("status words, the request line and the time", () => {
	assert.deepEqual(
		(["pending", "allowed", "auto-allowed", "denied", "expired", "cancelled"] as const).map(
			(status) => statusWords(status),
		),
		["Waiting", "Allowed once", "Auto-allowed", "Denied", "Expired", "Cancelled"],
	);
	assert.equal(
		historyStatusWords({
			status: "auto-allowed",
			decidedBy: "auto-review",
			rule: { kind: "matched", text: "Internal notes" },
		}),
		"Auto-allowed by rule: Internal notes",
	);
	assert.equal(historyStatusWords({ status: "allowed", decidedBy: "user" }), "Allowed once");
	assert.equal(isToolEnabled({ tools: { append_note: "review" } }, "append_note"), true);
	assert.equal(isToolEnabled({ tools: { append_note: "off" } }, "append_note"), false);
	assert.doesNotMatch(APPROVAL_DESCRIPTIONS.auto, /fixed rule, not an AI/);
	assert.match(
		APPROVAL_DESCRIPTIONS.auto,
		/Auto-review run only when one of your Allow without asking rules matches/,
	);
	assert.equal(
		requestLine({ method: "POST", host: "api.example.com", pathPreview: "/v1/items?…" }),
		"POST api.example.com/v1/items?…",
	);
	assert.equal(cardTime({ decidedAt: 9, createdAt: 5 }), 9);
	assert.equal(cardTime({ decidedAt: null, createdAt: 5 }), 5);
	const now = Date.UTC(2026, 10, 19, 12, 0);
	assert.equal(whenWords(now - 5_000, now), "Just now");
	assert.equal(whenWords(now - 12 * 60_000, now), "12 min ago");
	assert.equal(whenWords(now - 3 * 3_600_000, now), "3 h ago");
	assert.match(whenWords(now - 3 * 86_400_000, now), /2026/);
	assert.equal(NO_REQUESTS, "No requests yet.");
	assert.equal(statusWords("allowed"), "Allowed once");
	assert.equal(statusWords("denied"), "Denied");
	assert.equal(
		requestLine({ kind: "computer", method: "bash", host: "computer", pathPreview: "echo hello" }),
		"bash: echo hello",
	);
	assert.equal(
		requestLine({
			kind: "web",
			method: "GET",
			host: "api.open-meteo.com",
			pathPreview: "https://api.open-meteo.com/v1/forecast?latitude=10.8",
		}),
		"GET https://api.open-meteo.com/v1/forecast?latitude=10.8",
	);
	assert.equal(
		requestLine({
			kind: "web",
			method: "ACT",
			host: "shop.example.com",
			pathPreview: 'Click "Buy Now" — https://shop.example.com/cart',
		}),
		'ACT Click "Buy Now" — https://shop.example.com/cart',
	);
	assert.equal(
		requestLine({
			kind: "web",
			method: "UPLOAD",
			host: "drive.example.com",
			pathPreview: "Upload report.pdf — https://drive.example.com/upload",
		}),
		"UPLOAD Upload report.pdf — https://drive.example.com/upload",
	);
	assert.equal(
		requestLine({ kind: "web", method: "GET", host: "example.com", pathPreview: "" }),
		"GET example.com",
	);
	assert.equal(
		requestLine({ kind: "tool", method: "search", host: "linear", pathPreview: "" }),
		"linear: search",
	);
	assert.equal(
		requestLine({ kind: "tool", method: "search", host: "linear", pathPreview: "issue:123" }),
		"linear: search issue:123",
	);
	assert.equal(
		requestLine({
			kind: "login",
			method: "LOGIN",
			host: "accounts.example.com",
			pathPreview: "accounts.example.com",
		}),
		"LOGIN accounts.example.com",
	);
	assert.equal(
		requestLine({ kind: "skill", method: "triage", host: "shared", pathPreview: "Sort mail" }),
		"shared: triage — Sort mail",
	);
	assert.equal(
		requestLine({
			kind: "bot",
			method: "Researcher",
			host: "new-bot",
			pathPreview: "Searches web",
		}),
		"new-bot: Researcher — Searches web",
	);
	assert.equal(
		requestLine({ kind: "app", method: "install", host: "pack", pathPreview: "Summary tool" }),
		"pack: install — Summary tool",
	);
	assert.equal(
		requestLine({
			method: "GET",
			host: "api.open-meteo.com",
			pathPreview: "https://api.open-meteo.com/v1/forecast",
		}),
		"GET https://api.open-meteo.com/v1/forecast",
	);
});

async function render(
	bots: unknown[] | undefined,
	options?: {
		initialPermissions?: unknown;
		defaultModeMenuOpen?: boolean;
		defaultHistoryOpen?: boolean;
		withConnectApps?: boolean;
	},
): Promise<string> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-perm-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		const entry = `
			import { renderToStaticMarkup } from "react-dom/server";
			import { PermissionsPage } from "./web/src/Permissions.tsx";
			export const html = (bots, options) => renderToStaticMarkup(
				<PermissionsPage
					bots={bots}
					onUnauthorized={() => {}}
					onConnectApps={options?.withConnectApps ? () => {} : undefined}
					initialPermissions={options?.initialPermissions}
					defaultModeMenuOpen={options?.defaultModeMenuOpen}
					defaultHistoryOpen={options?.defaultHistoryOpen}
				/>
			);
		`;
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "tsx", sourcefile: "perm-entry.tsx" },
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		const mod = createRequire(import.meta.url)(outfile) as {
			html(bots: unknown[] | undefined, options?: unknown): string;
		};
		return mod.html(bots, options);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const bot = (slug: string, name: string) => ({
	slug,
	name,
	pinned: false,
	hidden: false,
	hosts: [],
});

test("page (SSR): compact layout order, App permissions card, expanded How it works, lazy History, skeletons while loading", async () => {
	const html = await render([bot("pi", "Pi"), bot("scout", "Scout")]);
	for (const line of PERMISSION_RULES) assert.ok(html.includes(line), line);
	// Loading: no mode description is shown before permissions load, and the button is disabled with Loading…
	for (const line of Object.values(APPROVAL_DESCRIPTIONS)) {
		assert.equal(html.includes(line), false, "no mode description while loading");
	}
	assert.match(html, /<button[^>]*class="perm-mode-btn"[^>]*disabled=""[^>]*>.*Loading…/);
	assert.match(html, /aria-haspopup="menu"[^>]*aria-expanded="false"/);
	// Section order: (Waiting now, only when something waits) → Approvals → Computer rule → Always ask → Allow without asking → App permissions → History → How it works
	assert.equal(html.includes("Waiting now"), false, "no empty Waiting now card");
	assert.ok(html.indexOf('id="perm-approvals-title"') < html.indexOf('id="perm-computer-title"'));
	assert.ok(html.indexOf('id="perm-computer-title"') < html.indexOf('id="perm-ask-rules-title"'));
	assert.ok(
		html.indexOf('id="perm-ask-rules-title"') < html.indexOf('id="perm-allow-rules-title"'),
	);
	assert.ok(html.indexOf('id="perm-allow-rules-title"') < html.indexOf('id="perm-apps-title"'));
	assert.ok(html.indexOf('id="perm-apps-title"') < html.indexOf("<summary>History"));
	assert.ok(html.indexOf("<summary>History") < html.indexOf("<summary>How it works"));
	// More options body has spacing wrapper
	assert.match(html, /<div class="perm-more-body">/);
	assert.match(css, /\.perm-more-body\s*\{[\s\S]*gap:\s*var\(--space-md\)/);
	// History is folded by default and lazy-mounts its body on expand
	assert.match(
		html,
		/<details id="perm-history" class="perm-how"><summary>History<\/summary><\/details>/,
	);
	assert.doesNotMatch(html, /<details id="perm-history"[^>]*open/);
	const source = readFileSync(path.join(root, "web/src/Permissions.tsx"), "utf8");
	assert.match(
		source,
		/if \(!state\.error && !\(state\.data && state\.data\.length > 0\)\) return null;/,
		"Waiting now renders nothing while loading or empty",
	);
	assert.ok(
		source.indexOf("<Waiting") < source.indexOf('aria-labelledby="perm-approvals-title"'),
		"Waiting now comes first",
	);
	assert.match(
		html,
		/Your bots check each action against your rules and ask when one needs your OK/,
	);
	// No duplicate outer heading above Approvals or App permissions cards
	assert.equal((html.match(/>Approvals<\/h2>/g) ?? []).length, 1);
	assert.equal((html.match(/>App permissions<\/h2>/g) ?? []).length, 1);
	assert.match(html, /<h2 id="perm-approvals-title" class="perm-card-title">Approvals<\/h2>/);
	assert.match(html, /<h2 id="perm-apps-title" class="perm-card-title">App permissions<\/h2>/);
	// App permissions card replaces the old per-bot tool switch list; Open apps is disabled when onConnectApps is omitted
	assert.match(html, /Your bots follow the approval settings you choose for each app&#x27;s tools/);
	assert.match(html, /<button type="button" class="perm-btn" disabled="">Open apps<\/button>/);
	const withConnect = await render([bot("pi", "Pi")], { withConnectApps: true });
	assert.match(withConnect, /<button type="button" class="perm-btn">Open apps<\/button>/);
	// defaultModeMenuOpen while disabled (loading) must keep aria-expanded="false" and not render the menu
	const openWhileDisabled = await render([bot("pi", "Pi")], { defaultModeMenuOpen: true });
	assert.doesNotMatch(openWhileDisabled, /role="menu"/);
	assert.doesNotMatch(openWhileDisabled, /aria-expanded="true"/);
	assert.doesNotMatch(html, /This app is no longer available|No rules yet\./);
	// How it works is expanded by default behind a native <details> disclosure
	assert.match(
		html,
		/<details id="perm-rule" class="perm-how" open=""><summary>How it works<\/summary>/,
	);
	assert.match(html, /<a href="#\/settings\/bots\/pi">Pi<\/a>/);
	assert.match(html, /Websites page/);
	// Closed History does not mount the picker or Log skeleton eagerly
	assert.equal(
		(html.match(/<select/g) ?? []).length,
		1,
		"only the Computer rule is a native select",
	);
	assert.doesNotMatch(html, /class="perm-pick"/);
	assert.doesNotMatch(html, /skeleton line perm-skeleton/);
	// When History is expanded, it uses the menu-button picker and reserved-height skeleton while loading
	const historyOpenHtml = await render([bot("pi", "Pi"), bot("scout", "Scout")], {
		defaultHistoryOpen: true,
	});
	assert.match(
		historyOpenHtml,
		/<div class="perm-pick"><span[^>]*>Bot<\/span><div class="perm-mode-wrap"><button[^>]*class="perm-mode-btn"[^>]*aria-haspopup="menu"[^>]*aria-expanded="false"[^>]*><span[^>]*>Pi<\/span>/,
	);
	assert.equal((historyOpenHtml.match(/skeleton line perm-skeleton/g) ?? []).length, 1);
	assert.doesNotMatch(historyOpenHtml, /Add Rule|Allow without Asking|Allow once<\/button>/);
	assert.match(css, /\.perm-skeleton\s*\{\s*min-height: 48px/);
});

test("page (SSR): Approvals shows only the active mode description and opens a Grok-style menu popover", async () => {
	const modes = [
		["ask", "Ask every time"],
		["auto", "Auto-review"],
		["allow-all", "Allow everything"],
	] as const;
	for (const [mode, label] of modes) {
		const html = await render([bot("pi", "Pi")], {
			initialPermissions: { mode, computer: "ask", askRules: [], allowRules: [] },
		});
		assert.match(
			html,
			new RegExp(`<button[^>]*class="perm-mode-btn"[^>]*aria-expanded="false"[^>]*>.*?${label}`),
		);
		assert.doesNotMatch(html, /role="menu"/);
		assert.doesNotMatch(html, /<option value="auto"/);
		for (const [otherMode, text] of Object.entries(APPROVAL_DESCRIPTIONS)) {
			assert.equal(
				html.includes(text),
				otherMode === mode,
				`${mode}: expected ${otherMode} description visibility to be ${otherMode === mode}`,
			);
			assert.doesNotMatch(
				text,
				/app tools set to Ask|App tools set to Never\b/,
				`${otherMode}: description uses menu labels (Needs approval / Blocked)`,
			);
		}
		// Open popover menu shows all three modes as menuitemradio with aria-checked on the active one
		const openHtml = await render([bot("pi", "Pi")], {
			initialPermissions: { mode, computer: "ask", askRules: [], allowRules: [] },
			defaultModeMenuOpen: true,
		});
		assert.match(
			openHtml,
			/<div[^>]*class="perm-mode-menu" role="menu" aria-label="Approvals mode">/,
		);
		assert.equal((openHtml.match(/role="menuitemradio"/g) ?? []).length, 3);
		assert.equal((openHtml.match(/aria-checked="true"/g) ?? []).length, 1);
		assert.equal((openHtml.match(/aria-checked="false"/g) ?? []).length, 2);
		assert.match(
			openHtml,
			new RegExp(`role="menuitemradio" aria-checked="true"[^>]*><span>${label}</span><svg`),
		);
	}
});

test("page (SSR): Always ask and Allow without asking render plain rows and show rules only when non-empty", async () => {
	const empty = await render([bot("pi", "Pi")], {
		initialPermissions: { mode: "auto", computer: "ask", askRules: [], allowRules: [] },
	});
	assert.match(empty, /<section id="perm-ask-rules" class="perm-rule-section"/);
	assert.match(empty, /<section id="perm-allow-rules" class="perm-rule-section"/);
	assert.match(empty, /Stop and ask when an action matches these rules/);
	assert.match(empty, /Continue automatically when an action matches these rules/);
	assert.match(empty, /These rules never skip sending data to a website/);
	assert.match(empty, /app tools set to Needs approval\./);
	assert.doesNotMatch(empty, /app tools set to Ask/);
	assert.doesNotMatch(empty, /No rules yet\.|perm-rule-list/);
	assert.equal(
		(empty.match(/class="ghost perm-add-btn"[^>]*>Add rule<\/button>/g) ?? []).length,
		2,
	);

	const populated = await render([bot("pi", "Pi")], {
		initialPermissions: {
			mode: "auto",
			computer: "ask",
			askRules: [{ id: "r1", text: "Delete important files", createdAt: 1 }],
			allowRules: [{ id: "r2", text: "Emails to my team at acme.com", createdAt: 2 }],
		},
	});
	assert.equal((populated.match(/class="perm-list perm-rule-list"/g) ?? []).length, 2);
	assert.match(populated, /Delete important files/);
	assert.match(populated, /Emails to my team at acme\.com/);
	assert.equal((populated.match(/>Remove<\/button>/g) ?? []).length, 2);
});

test("page (SSR): allow-all shows warning notice while keeping both rule sections active; ask and auto do not show the notice", async () => {
	const rules = {
		computer: "ask",
		askRules: [{ id: "r1", text: "Delete important files", createdAt: 1 }],
		allowRules: [{ id: "r2", text: "Emails to my team at acme.com", createdAt: 2 }],
	};
	for (const mode of ["ask", "auto"] as const) {
		const html = await render([bot("pi", "Pi")], {
			initialPermissions: { mode, ...rules },
		});
		assert.equal(html.includes(ALLOW_ALL_RULES_NOTICE), false, `${mode}: no allow-all notice`);
		assert.doesNotMatch(html, /warn-tone|perm-rule-section dimmed/);
		assert.doesNotMatch(html, /class="ghost perm-add-btn"[^>]*disabled/);
	}

	const allowAll = await render([bot("pi", "Pi")], {
		initialPermissions: { mode: "allow-all", ...rules },
	});
	// Warning notice card sits between Approvals (plus its mode description) and the rule rows, using status role (not alert).
	assert.match(
		allowAll,
		/<div class="alert warn-tone" role="status"><span class="alert-icon"><svg[^>]*>.*?<\/svg><\/span><div class="alert-body"><p>Always ask rules still apply\. Allow without asking rules only apply to app tools set to Auto-review\.<\/p><\/div><\/div>/,
	);
	const descIdx = allowAll.indexOf(APPROVAL_DESCRIPTIONS["allow-all"]);
	const noticeIdx = allowAll.indexOf('class="alert warn-tone"');
	const askIdx = allowAll.indexOf('id="perm-ask-rules"');
	const allowIdx = allowAll.indexOf('id="perm-allow-rules"');
	assert.ok(descIdx > 0 && noticeIdx > descIdx && askIdx > noticeIdx && allowIdx > askIdx);

	// Both Always ask and Allow without asking stay active (neither dimmed, Add rule enabled).
	assert.doesNotMatch(allowAll, /perm-rule-section dimmed/);
	assert.match(allowAll, /<section id="perm-ask-rules" class="perm-rule-section"/);
	assert.match(allowAll, /<section id="perm-allow-rules" class="perm-rule-section"/);
	const askSection = allowAll.slice(askIdx, allowIdx);
	const allowSection = allowAll.slice(allowIdx, allowAll.indexOf('id="perm-apps-title"'));
	assert.match(askSection, /<button type="button" class="ghost perm-add-btn">Add rule<\/button>/);
	assert.match(allowSection, /<button type="button" class="ghost perm-add-btn">Add rule<\/button>/);
	assert.doesNotMatch(allowSection, /disabled|aria-disabled/);
	assert.match(allowSection, /Emails to my team at acme\.com/);
	assert.match(allowSection, /<button type="button" class="ghost small">Remove<\/button>/);
});

test("page (SSR): expanded History with no bots says No requests yet; bots still loading shows no picker", async () => {
	assert.match(await render([], { defaultHistoryOpen: true }), /No requests yet\./);
	const loading = await render(undefined, { defaultHistoryOpen: true });
	assert.doesNotMatch(loading, /class="perm-pick"/);
	assert.match(loading, /<button[^>]*class="perm-mode-btn"[^>]*disabled=""/);
	assert.match(loading, /skeleton line perm-skeleton/);
});

test("pins: Settings uses the page; a 401 goes to onUnauthorized; a failure shows the server's sentence with Retry; one request per click", () => {
	assert.match(
		source("Settings.tsx"),
		/<PermissionsPage\s+bots=\{bots\}\s+onUnauthorized=\{onUnauthorized\}\s+onConnectApps=\{props\.onConnectApps\}/,
	);
	const page = source("Permissions.tsx");
	assert.doesNotMatch(page, /PermissionApps|<select/);
	assert.match(page, /import \{ OptionMenu \} from "\.\/OptionMenu\.tsx";/);
	const optionMenu = source("OptionMenu.tsx");
	assert.match(optionMenu, /const shown = open && !disabled && !busy;/);
	assert.match(optionMenu, /useEffect\(\(\) => \{\s*if \(!shown\) return;[\s\S]*?\}, \[shown\]\);/);
	assert.match(optionMenu, /onPointerDown=\{\(\) => \{\s*viaPointer\.current = true;\s*\}\}/);
	assert.match(optionMenu, /onPointerCancel=\{\(\) => \{\s*viaPointer\.current = false;\s*\}\}/);
	assert.match(optionMenu, /onBlur=\{\(\) => \{\s*viaPointer\.current = false;\s*\}\}/);
	assert.match(
		optionMenu,
		/if \(event\.key === "Enter" \|\| event\.key === " "\) \{\s*viaPointer\.current = false;/,
	);
	assert.match(optionMenu, /openedByKeyboard\.current = !byPointer;/);
	assert.match(optionMenu, /menu\.current\?\.focus\(\);/);
	assert.match(page, /disabled=\{!props\.onConnectApps\}/);
	assert.match(page, /useLoad\(api\.permissions, onUnauthorized\)/);
	assert.match(page, /useLoad<ApprovalInfo\[\]>\(api\.pendingApprovals, onUnauthorized\)/);
	assert.match(
		page,
		/useLoad<ApprovalInfo\[\]>\(\(\) => api\.approvalLog\(slug\), onUnauthorized\)/,
	);
	assert.match(page, /cause instanceof UnauthorizedError\) onUnauthorized\(\)/);
	assert.equal((page.match(/label: (?:"Retry"|tr\("Retry"\))/g) ?? []).length, 3);
	assert.match(page, /message=\{state\.error\}/);
	assert.match(page, /const id = key\(card\);/);
	assert.match(page, /if \(inFlight\.current\.has\(id\)\) return;/);
	assert.match(page, /disabled=\{busy\}/);
	// Cross-conversation keys: ids repeat across conversations, so neither the React key nor the answered map may use the id alone.
	assert.match(
		page,
		/const key = \(card: ApprovalInfo\): string => `\$\{card\.conversation\}:\$\{card\.id\}`;/,
	);
	assert.match(page, /<li key=\{id\} className="perm-row">/);
	assert.match(page, /<li key=\{cardKey\(card\)\} className="perm-row">/);
	assert.doesNotMatch(source("SettingsPages.tsx"), /Coming soon/);
	const rules = source("PermissionRules.tsx");
	assert.doesNotMatch(page, /<PermissionRules[^>]*mode=/);
	assert.doesNotMatch(rules, /dimmed/);
	assert.match(rules, /disabled=\{!value \|\| busy\}/);
	assert.match(rules, /useLoad\(api\.permissions, onUnauthorized\)/);
	assert.match(
		rules,
		/state\.error \? \(\s*<Alert message=\{state\.error\} action=\{\{ label: (?:"Retry"|tr\("Retry"\)), onClick: state\.reload \}\} \/>/,
	);
	assert.match(rules, /\{error \? <Alert message=\{error\} \/> : null\}/);
});
