// M7c (docs/m7-design.md): the two notification controls — a bot's "Notify me" switch on its Settings page and Settings ›
// General's "Notifications on this device" row. The views are server-rendered through esbuild (no DOM here), the PATCH body
// and the click-only permission request are checked against fakes and as source text.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import type { BotInfo } from "../../web/src/api.ts";
import {
	DEVICE_OFF_NOTE,
	DEVICE_UNSUPPORTED_NOTE,
	deviceHint,
	deviceState,
	NOTIFY_HELP,
	PUSH_SERVICE_NOTE,
	ROOM_NOTE,
	SECURE_NOTE,
	SUBJECT_NOTE,
} from "../../web/src/notify-words.ts";
import type { PushStatus } from "../../web/src/push.ts";
import { uiCss } from "../helpers/ui-css.ts";

const root = path.resolve(import.meta.dirname, "../..");
const css = uiCss();
const source = (name: string) => readFileSync(path.join(root, "web", "src", name), "utf8");
const clean = (html: string) => html.replaceAll("<!-- -->", "");

const PLAIN: BotInfo = {
	slug: "pi",
	name: "Pi",
	role: "You are Pi.",
	busy: false,
	failed: false,
	lastActivityAt: 1000,
	preview: "",
	hosts: [],
	hostsSource: "global",
	sandboxed: true,
	pinned: false,
	pinnedAt: null,
	hidden: false,
	nextRun: null,
	primary: true,
};

// ───────────────────────────── the words ─────────────────────────────

test("deviceState: every status has a plain state, a reason, and at most one button — never a dead one", () => {
	const on = deviceState("on", { iosInstall: false, secure: true });
	assert.deepEqual(on.action, "disable");
	assert.equal(on.state, "On");
	const off = deviceState("off", { iosInstall: false, secure: true });
	assert.deepEqual(off.action, "enable");
	assert.equal(off.state, "Off");
	const denied = deviceState("denied", { iosInstall: false, secure: true });
	assert.equal(
		denied.action,
		undefined,
		"a blocked browser has nothing to click: the person changes it in the browser",
	);
	assert.equal(denied.state, "Blocked");
	// Unsupported: the reason changes with the cause (an iPhone tab, or plain http), and there is no button at all.
	const ios = deviceState("unsupported", { iosInstall: true, secure: true });
	assert.equal(ios.action, undefined);
	assert.match(ios.state, /Home Screen/);
	assert.match(ios.why, /Share, then Add to Home Screen/);
	const insecure = deviceState("unsupported", { iosInstall: false, secure: false });
	assert.match(insecure.why, /secure address/);
	const old = deviceState("unsupported", { iosInstall: false, secure: true });
	assert.match(old.why, /browser can't show notifications/);
	assert.equal(old.action, undefined);
	// Before the browser has answered: the row says it is looking and offers nothing (a button that cannot work yet).
	const waiting = deviceState(undefined, { iosInstall: false, secure: true });
	assert.equal(waiting.state, "Checking…");
	assert.equal(waiting.action, undefined);
	// Every state has words (a screen reader reads the state, so it is never empty).
	for (const status of ["on", "off", "denied", "unsupported"] as PushStatus[]) {
		const words = deviceState(status, { iosInstall: false, secure: true });
		assert.ok(words.state.length > 0 && words.why.length > 10, status);
	}
});

test("deviceHint: a bot's switch only says something when this device cannot deliver it", () => {
	assert.equal(deviceHint("on"), undefined, "nothing to say when this device is set up");
	assert.equal(deviceHint(undefined), undefined, "unknown state: the hint waits");
	assert.equal(deviceHint("off"), DEVICE_OFF_NOTE);
	assert.equal(deviceHint("denied"), DEVICE_OFF_NOTE);
	assert.equal(deviceHint("unsupported"), DEVICE_UNSUPPORTED_NOTE);
});

test("the sentences say who sees what, where notifications work, and about the iPhone — in plain words", () => {
	assert.match(NOTIFY_HELP, /Tell me on this device when this bot has answered or needs your OK/);
	assert.match(NOTIFY_HELP, /haven't looked after a few minutes/);
	assert.match(ROOM_NOTE, /group chat/);
	assert.match(ROOM_NOTE, /any bot/);
	assert.match(PUSH_SERVICE_NOTE, /Google, Apple or Mozilla/);
	assert.match(PUSH_SERVICE_NOTE, /never what it says/);
	// Where they work: the secure address or this computer (what HTTPS and localhost mean to an owner), and the iPhone's rule.
	assert.match(
		SECURE_NOTE,
		/^Notifications work only when you open Pot from its secure address, or on this computer itself\./,
	);
	assert.match(SECURE_NOTE, /On an iPhone, they work only in Pot added to the Home Screen\.$/);
	// The server's contact address (docs/m7-design.md P2 `PI_BOT_PUSH_SUBJECT`), by what it is.
	assert.match(
		SUBJECT_NOTE,
		/^If nothing arrives, whoever set up Pot may need to give the server a contact address: it is set on the computer that runs Pot, not on this page/,
	);
	assert.match(SUBJECT_NOTE, /push service asks for one/);
	// docs/design.md §10: no words a person would have to look up. "Push service" stays (it is the thing they choose to
	// use); the browser's own jargon does not.
	for (const words of [NOTIFY_HELP, ROOM_NOTE, PUSH_SERVICE_NOTE, SECURE_NOTE]) {
		assert.doesNotMatch(
			words,
			/\b(VAPID|subscription|endpoint|service worker|payload|token)\b/i,
			words,
		);
	}
});

// ───────────────────────────── the views ─────────────────────────────

const entry = `
import { renderToString as renderRaw } from "react-dom/server";
import { PrimaryContext as PrimaryAvatarContext } from "./web/src/icons.tsx";
const renderToString = (element) => renderRaw(createElement(PrimaryAvatarContext.Provider, { value: "pi" }, element));
import { createElement } from "react";
import { SettingsView } from "./web/src/Settings.tsx";
import { BotNotify } from "./web/src/BotNotify.tsx";

const noop = () => {};
export const PI = ${JSON.stringify(PLAIN)};
const bots = (extra) => [{ ...PI, ...extra }, { ...PI, slug: "scout", name: "Scout", primary: false }];
export function renderBot(botExtra, pushStatus, inGroupChat) {
	return renderToString(createElement(SettingsView, { place: { page: "bot", slug: "pi" }, bots: bots(botExtra), narrow: false, busyOf: () => false, detail: "simple", onDetail: noop, onBack: noop, onReplace: noop, onChanged: noop, onDeleted: noop, onUnauthorized: noop, focusSites: 0, onFocusedSites: noop, pushStatus, inGroupChat: () => inGroupChat === true }));
}
export function renderGeneral(pushStatus, pushState) {
	return renderToString(createElement(SettingsView, { place: { page: "general" }, bots: bots({}), narrow: false, busyOf: () => false, detail: "simple", onDetail: noop, onBack: noop, onReplace: noop, onChanged: noop, onDeleted: noop, onUnauthorized: noop, focusSites: 0, onFocusedSites: noop, pushStatus, pushState }));
}
export function renderNotifyRow(deviceStatus, inGroupChat, extra) {
	return renderToString(createElement(BotNotify, { bot: { ...PI, ...extra }, deviceStatus, inGroupChat, onChanged: noop, onUnauthorized: noop }));
}
`;

type Ssr = {
	renderBot(extra: Partial<BotInfo>, pushStatus?: PushStatus, inGroupChat?: boolean): string;
	renderGeneral(status?: PushStatus, state?: { iosInstall: boolean; secure: boolean }): string;
	renderNotifyRow(
		deviceStatus: PushStatus | undefined,
		inGroupChat?: boolean,
		extra?: Partial<BotInfo>,
	): string;
};

async function withSsr(use: (ssr: Ssr) => void): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-m7c-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "m7c-entry.ts" },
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

/** The Notifications card of a bot's page (the Notify switch lives there). */
function about(html: string): string {
	return /<section class="card" id="notifications"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
}

/** The On your phone group of Settings › General (where Notifications on this device lives). */
function notifications(html: string): string {
	return (
		/<section class="setting-group" aria-labelledby="phone-title">[\s\S]*?<\/section>/.exec(
			html,
		)?.[0] ?? ""
	);
}

test("a bot's page: a real switch (role=switch, aria-checked, the state in words), off by default, with the helper text", async () => {
	await withSsr((ssr) => {
		const off = about(clean(ssr.renderBot({})));
		assert.match(off, /<span class="setting-label">Notify me<\/span>/);
		assert.match(
			off,
			/<button type="button" role="switch" class="switch" aria-checked="false" aria-label="Notify me when Pi answers" aria-busy="false"><span class="switch-track" aria-hidden="true"><span class="switch-knob"><\/span><\/span><span class="switch-text">Off<\/span><\/button>/,
			"a switch, not a checkbox drawn as a switch: the role and the state are the browser's",
		);
		assert.match(off, /<p class="hint">Tell me on this device when this bot has answered/);
		// On: the server's `notify` flag drives the knob, the checked state and the word together.
		const on = about(clean(ssr.renderBot({ notify: true })));
		assert.match(on, /class="switch on" aria-checked="true"/);
		assert.match(on, /<span class="switch-text">On<\/span>/);
		// The name is the bot's, and a hostile one stays text (no markup, no attribute break).
		const evil = about(clean(ssr.renderBot({ name: '"><img src=x onerror=alert(1)>' })));
		assert.doesNotMatch(evil, /<img/);
		assert.match(
			evil,
			/aria-label="Notify me when &quot;&gt;&lt;img src=x onerror=alert\(1\)&gt; answers"/,
		);
	});
});

test("a bot's page: the switch survives a reload (the flag comes from the server), is per bot, and the main bot may have it", async () => {
	await withSsr((ssr) => {
		// Only this bot's row carries it: the page shows one bot's Notifications, and its state is the server's `notify`.
		const page = clean(ssr.renderBot({ notify: true }));
		assert.equal([...page.matchAll(/role="switch"/g)].length, 1, "one switch on the page");
		assert.match(page, /aria-checked="true"/);
		// The main bot is no exception (the server accepts `notify` for it: M7b1 N5).
		assert.match(
			source("BotPage.tsx"),
			/bot\.primary \?/,
			"the primary bot's page renders the same Notifications card",
		);
		// The value shown is the bot's own field, not a local guess: `bot.notify` is read on every render.
		assert.match(source("BotNotify.tsx"), /const on = shown \?\? bot\.notify === true;/);
	});
});

test("a bot's page: a device with notifications off gets a gentle hint under the switch; an on device gets none", async () => {
	await withSsr((ssr) => {
		const off = about(clean(ssr.renderBot({}, "off")));
		assert.match(off, /<p class="hint notify-device-hint">This device has notifications off/);
		const denied = about(clean(ssr.renderBot({}, "denied")));
		assert.match(denied, /This device has notifications off/);
		const unsupported = about(clean(ssr.renderBot({}, "unsupported")));
		assert.match(unsupported, /can&#x27;t show notifications/);
		const on = about(clean(ssr.renderBot({}, "on")));
		assert.doesNotMatch(on, /notify-device-hint/, "nothing to say when this device is set up");
		const unknown = about(clean(ssr.renderBot({}, undefined)));
		assert.doesNotMatch(unknown, /notify-device-hint/, "the hint waits for the browser's answer");
	});
});

test("a bot's page: a bot in a group chat says a room speaks when any member bot has this on; no room switch is invented", async () => {
	await withSsr((ssr) => {
		const inRoom = about(clean(ssr.renderBot({}, "on", true)));
		assert.match(
			inRoom,
			/<p class="hint">In a group chat, a message tells you when any bot in it has this on\./,
		);
		const alone = about(clean(ssr.renderBot({}, "on", false)));
		assert.doesNotMatch(alone, /group chat/);
		assert.equal(
			[...ssr.renderBot({}, "on", true).matchAll(/role="switch"/g)].length,
			1,
			"one switch",
		);
		// Settings has no room page and no room switch: rooms are not bots.
		assert.doesNotMatch(clean(ssr.renderGeneral("on")), /room/i);
	});
});

test("Settings › General: the device row in every state reachable without a push service — on, off, blocked, unsupported (iPhone, insecure page)", async () => {
	await withSsr((ssr) => {
		const on = notifications(clean(ssr.renderGeneral("on")));
		assert.match(on, /<span class="setting-label">Notifications on this device<\/span>/);
		assert.match(on, /<span class="setting-value">On<\/span>/);
		assert.match(
			on,
			/<button type="button" class="ghost small" aria-busy="false">Disable<\/button>/,
		);
		const off = notifications(clean(ssr.renderGeneral("off")));
		assert.match(off, /<span class="setting-value">Off<\/span>/);
		assert.match(off, />Enable<\/button>/);
		assert.doesNotMatch(off, />Disable<\/button>/);
		const denied = notifications(clean(ssr.renderGeneral("denied")));
		assert.match(denied, /<span class="setting-value">Blocked<\/span>/);
		assert.doesNotMatch(
			denied.slice(0, denied.indexOf("Quiet hours")),
			/<button/,
			"no dead button when the browser blocks it",
		);
		assert.match(denied, /Allow them for this page in the browser&#x27;s settings/);
		// Unsupported: the reason, never a button. An iPhone tab is told to install the app; a plain http page is told why.
		const ios = notifications(
			clean(ssr.renderGeneral("unsupported", { iosInstall: true, secure: true })),
		);
		assert.match(ios, /Add Pot to your Home Screen first/);
		assert.match(ios, /tap Share, then Add to Home Screen/);
		assert.doesNotMatch(ios.slice(0, ios.indexOf("Quiet hours")), /<button/);
		const insecure = notifications(
			clean(ssr.renderGeneral("unsupported", { iosInstall: false, secure: false })),
		);
		assert.match(insecure, /not on a secure address/);
		assert.doesNotMatch(insecure.slice(0, insecure.indexOf("Quiet hours")), /<button/);
		// Not read yet (the status is a promise, read once at mount): the row says so and offers nothing.
		const checking = notifications(clean(ssr.renderGeneral(undefined)));
		assert.match(checking, /<span class="setting-value">Checking…<\/span>/);
		assert.doesNotMatch(checking.slice(0, checking.indexOf("Quiet hours")), /<button/);
		// The honest sentences are there inside the disclosure even while checking: they do not depend on the answer.
		assert.match(checking, /push service \(Google, Apple or Mozilla\)/);
	});
});

test("Settings › General: the honest sentences fold behind a native <details> 'Why it might not arrive'", async () => {
	await withSsr((ssr) => {
		const html = notifications(clean(ssr.renderGeneral("off")));
		const detailsMatch = /<details class="notify-details">([\s\S]*?)<\/details>/.exec(html);
		assert.ok(detailsMatch, "long notification text folds inside a closed <details>");
		assert.match(detailsMatch[1] ?? "", /^<summary>Why it might not arrive<\/summary>/);
		assert.match(
			detailsMatch[1] ?? "",
			/<p class="hint">Messages go through your browser maker&#x27;s push service \(Google, Apple or Mozilla\)\. It can see that this device got a message and when, never what it says\.<\/p>/,
		);
		assert.match(
			detailsMatch[1] ?? "",
			/<p class="hint">Notifications work only when you open Pot from its secure address/,
		);
		assert.match(
			detailsMatch[1] ?? "",
			/<p class="hint">If nothing arrives, whoever set up Pot may need to give the server a contact address: it is set on the computer that runs Pot, not on this page/,
		);
		// The bot's switch and the device row never disagree: both read the same sentence list.
		assert.doesNotMatch(html, /You are Pi\./, "General shows no bot page");
	});
});

test("plain words only (Devin QA 2026-11-23): no variable name, no protocol name, no vendor name in what Settings › General shows", () => {
	// An environment variable's name (`PI_BOT_PUSH_SUBJECT`) or a protocol's (`HTTPS`, `localhost`) is setup jargon: the
	// owner reads what to do, not what to type into a file. Every sentence of the row and of the insecure state.
	const insecure = deviceState("unsupported", { iosInstall: false, secure: false });
	const sentences = [PUSH_SERVICE_NOTE, SECURE_NOTE, SUBJECT_NOTE, insecure.why, insecure.state];
	for (const words of sentences) {
		assert.doesNotMatch(words, /\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b/, `a variable name: ${words}`);
		assert.doesNotMatch(words, /\bHTTPS?\b|localhost|:\/\//i, `a protocol or address: ${words}`);
		assert.doesNotMatch(words, /Anthropic|OpenAI|VAPID|web push/i, `jargon or a vendor: ${words}`);
	}
	// The insecure state still says what is wrong and what to do.
	assert.match(
		insecure.why,
		/^This page is not on a secure address, and notifications need one: open Pot from its secure address, or on this computer itself\.$/,
	);
});

// ───────────────────────────── behaviour ─────────────────────────────

test("the Notify switch writes exactly { notify: boolean } through PATCH /api/bots/:slug", async () => {
	// A fake `fetch` shows the body the client sends; the switch is exercised through the same api module the page uses.
	const real = globalThis.fetch;
	const seen: { url: string; init: RequestInit }[] = [];
	globalThis.fetch = (async (url: string, init: RequestInit) => {
		seen.push({ url, init });
		return new Response(JSON.stringify({ bot: { ...PLAIN, notify: true } }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	}) as typeof fetch;
	try {
		const { api } = await import("../../web/src/api.ts");
		const saved = await api.patchBot("pi", { notify: true });
		assert.equal(saved.bot.notify, true);
		assert.equal(seen.length, 1);
		assert.equal(seen[0]?.url, "/api/bots/pi");
		assert.equal(seen[0]?.init.method, "PATCH");
		assert.deepEqual(JSON.parse(String(seen[0]?.init.body)), { notify: true });
		await api.patchBot("pi", { notify: false });
		assert.deepEqual(JSON.parse(String(seen[1]?.init.body)), { notify: false });
	} finally {
		globalThis.fetch = real;
	}
	// The switch sends nothing else, and shows the click before the answer comes (optimistic), then the server's bot.
	const switchSource = source("BotNotify.tsx");
	assert.match(switchSource, /api\s*\.patchBot\(bot\.slug, \{ notify: next \}\)/);
	assert.match(switchSource, /setShown\(next\);/);
	assert.match(switchSource, /onChanged\(saved\.bot\)/);
	assert.match(switchSource, /if \(saving\) return;/, "a second click waits for the first");
	assert.match(switchSource, /cause instanceof UnauthorizedError\) onUnauthorized\(\)/);
	assert.doesNotMatch(switchSource, /style=\{|innerHTML/);
});

test("the permission request happens only inside the click handler (enablePush is called from onClick, never on mount)", () => {
	const row = source("NotifyDevice.tsx");
	// The buttons: `onClick={() => turn(enablePush)}` / `turn(disablePush)`; `turn` is the only caller of the two.
	assert.match(row, /onClick=\{\(\) => turn\(enablePush\)\}/);
	assert.match(row, /onClick=\{\(\) => turn\(disablePush\)\}/);
	assert.equal(
		[...row.matchAll(/turn\(enablePush\)/g)].length,
		1,
		"enablePush is handed to the one click handler and nowhere else",
	);
	assert.doesNotMatch(row, /useEffect\([\s\S]*?enablePush/, "never on mount");
	// The module itself: `requestPermission` is the first thing enablePush does, and nothing else calls it.
	const push = source("push.ts");
	// Comments talk about the call too; only real code counts.
	const code = push
		.split("\n")
		.filter((line) => !line.trimStart().startsWith("//") && !line.trimStart().startsWith("*"))
		.join("\n");
	assert.equal(
		[...code.matchAll(/\.requestPermission\(\)/g)].length,
		1,
		"one call of it in the client (the type declaration declares it, nothing else asks)",
	);
	assert.match(
		push,
		/export async function enablePush\(env: PushEnv\)[\s\S]*?requestPermission\(\)/,
	);
	assert.doesNotMatch(
		push,
		/getStatus\([\s\S]{0,200}requestPermission/,
		"reading the status never prompts",
	);
	// `resubscribe` (the worker's rotation) has no prompt either: it refuses unless the permission is already granted.
	assert.match(push, /export async function resubscribe[\s\S]*?permission !== "granted"/);
	// usePushNotifications reads the status once; that read is `getStatus` and nothing else.
	const app = source("App.tsx");
	const pushHook = source("usePushNotifications.ts");
	assert.match(pushHook, /readPushStatus\(\)\.then/);
	assert.doesNotMatch(app, /enablePush|requestPermission/);
	assert.doesNotMatch(pushHook, /enablePush|requestPermission/);
	// The settings row shows a failure instead of pretending it worked.
	assert.match(
		row,
		/Couldn&#x27;t change the notifications on this device\.|Couldn't change the notifications on this device\./,
	);
});

test("the device row turns push on and off through the same module the worker's rotation uses, and remembers the choice", () => {
	const row = source("NotifyDevice.tsx");
	assert.match(row, /savePushWanted\(next === "on"\)/);
	const device = source("notify-device.ts");
	assert.match(device, /resubscribe\(env\)/, "renewing reuses the client module");
	assert.match(device, /loadPushWanted\(\)/, "only a device whose owner turned it on renews");
	assert.match(device, /pushChangedInMessage/, "the worker's message type is read, not assumed");
	const pushHook = source("usePushNotifications.ts");
	assert.match(pushHook, /isPushChangedMessage\(event\.data\)/);
	assert.match(pushHook, /void renewPush\(\)\.then/);
});

test("the service worker already posts its rotation message, so the client answers it: `pot-push-changed`", () => {
	const worker = readFileSync(path.join(root, "web", "sw.js"), "utf8");
	assert.match(worker, /addEventListener\("pushsubscriptionchange"/);
	assert.match(worker, /type: "pot-push-changed"/);
	assert.match(source("push.ts"), /=== "pot-push-changed"/);
});

test("app.css: the new controls are finger-sized on a touch screen (44px) and the fields stay at 16px", () => {
	assert.match(
		css,
		/@media \(hover: none\), \(max-width: 767px\) \{\s*\.setting-control \.switch,\s*\.setting-control button \{\s*min-height: 44px;/,
		"44px targets for Enable/Disable and the Notify switch",
	);
	assert.match(css, /:root :is\(input, textarea, select\) \{\s*font-size: 16px;/);
	// The switch keeps its own 32px target on a mouse, as the routines' and the send-key switch do.
	assert.match(css, /\.switch \{[^}]*min-height: 32px;/);
});
