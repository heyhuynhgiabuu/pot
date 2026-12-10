// HTTP & SSE tests for the Live Browser Side Pane API (docs/browser-design.md Slice 3)
// plus `DELETE /api/bots/:slug/browser/data` CSRF content-type check.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import http from "node:http";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
	type BrowserEngine,
	type BrowserFrameEvent,
	type BrowserTabInfo,
	VIEWPORT_PRESETS,
	type ViewportPreset,
} from "../../src/core/browser-cdp.ts";
import { fileCredentialStore } from "../../src/core/credentials.ts";
import { openBotHarness } from "../../src/core/harness.ts";
import { createBotModels } from "../../src/core/models.ts";
import { USER_ENTRY_KIND } from "../../src/core/user-input.ts";
import { startWebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER } from "../helpers/faux-bot.ts";
import { httpRequest, openSse, signIn, tempDir } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;

function makeApiMockEngine(): {
	engine: BrowserEngine;
	humanInputs: unknown[];
	navs: string[];
} {
	const humanInputs: unknown[] = [];
	const navs: string[] = [];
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
	const frames = new Map<string, { seq: number; bytes: Buffer; mimeType: "image/jpeg" }>();

	const engine: BrowserEngine = {
		async open(botKey, url) {
			sessions.set(botKey, {
				tabs: [{ tabId: "t1", url, title: "Live Page", active: true }],
				activeTabId: "t1",
				gen: 1,
				viewport: "desktop",
				width: VIEWPORT_PRESETS.desktop.width,
				height: VIEWPORT_PRESETS.desktop.height,
				control: false,
			});
			return {
				url,
				title: "Live Page",
				tabId: "t1",
				tabs: [{ tabId: "t1", url, title: "Live Page", active: true }],
				nodes: [{ nodeId: "root", role: { value: "RootWebArea" } }],
				gen: 1,
			};
		},
		async snapshot(botKey) {
			const s = sessions.get(botKey);
			if (!s) throw new Error("No active browser tab.");
			const active = s.tabs[0] as BrowserTabInfo;
			return {
				url: active.url,
				title: active.title,
				tabId: active.tabId,
				tabs: s.tabs,
				nodes: [{ nodeId: "root", role: { value: "RootWebArea" } }],
				gen: s.gen,
			};
		},
		async screenshot() {
			return {
				url: "https://example.com/",
				title: "Live Page",
				tabId: "t1",
				data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"),
				mimeType: "image/jpeg",
			};
		},
		async activePage(botKey) {
			const s = sessions.get(botKey);
			const active = s?.tabs[0];
			if (!s || !active) return undefined;
			return { url: active.url, title: active.title, tabId: active.tabId, gen: s.gen };
		},
		async inspectElement() {
			return { tag: "button", isSubmit: false, inForm: false, isSearch: false, label: "OK" };
		},
		async act(botKey, command) {
			const s = sessions.get(botKey);
			if (!s) throw new Error("No active browser tab.");
			s.gen += 1;
			return {
				url: s.tabs[0]?.url ?? "",
				title: s.tabs[0]?.title ?? "",
				tabId: s.activeTabId,
				summary: `Executed ${command.kind}.`,
				gen: s.gen,
			};
		},
		async fillLogin() {
			return {
				url: "https://example.com/",
				title: "Live Page",
				filledUsername: true,
				filledPassword: true,
				submitted: true,
				gen: 2,
			};
		},
		async upload() {
			return { url: "https://example.com/", title: "Live Page", fileName: "a.txt", gen: 2 };
		},
		async tabs(botKey) {
			const s = sessions.get(botKey);
			return { tabs: s?.tabs ?? [], activeTabId: s?.activeTabId };
		},
		async setViewport(_botKey, preset) {
			const m = VIEWPORT_PRESETS[preset];
			return { preset, width: m.width, height: m.height };
		},
		async resizeViewport(botKey, width, height, dpr = 1) {
			const s = sessions.get(botKey);
			if (s) {
				s.width = width;
				s.height = height;
			}
			return { width, height, dpr };
		},
		async status(botKey) {
			const s = sessions.get(botKey);
			const active = s?.tabs[0];
			return {
				active: Boolean(active),
				...(active
					? {
							url: active.url,
							title: active.title,
							host: new URL(active.url).host,
							tabId: active.tabId,
						}
					: {}),
				tabCount: s?.tabs.length ?? 0,
				width: s?.width ?? VIEWPORT_PRESETS.desktop.width,
				height: s?.height ?? VIEWPORT_PRESETS.desktop.height,
				control: Boolean(s?.control),
				fillingLogin: false,
				frameSeq: frames.get(botKey)?.seq ?? 0,
			};
		},
		setControl(botKey, enabled) {
			const s = sessions.get(botKey);
			if (!s) return false;
			s.control = enabled;
			return s.control;
		},
		subscribeFrames(botKey, onFrame: (frame: BrowserFrameEvent) => void) {
			const s = sessions.get(botKey);
			if (s) {
				const seq = (frames.get(botKey)?.seq ?? 0) + 1;
				const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
				frames.set(botKey, { seq, bytes, mimeType: "image/jpeg" });
				const m = VIEWPORT_PRESETS[s.viewport];
				onFrame({ seq, width: m.width, height: m.height });
			}
			return () => {};
		},
		latestFrame(botKey, seq) {
			const f = frames.get(botKey);
			if (!f) return undefined;
			if (seq !== undefined && f.seq !== seq) return undefined;
			return { seq: f.seq, bytes: f.bytes, mimeType: f.mimeType };
		},
		async dispatchHumanInput(botKey, event) {
			if (!sessions.has(botKey)) throw new Error("No active browser tab.");
			humanInputs.push(event);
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
			navs.push(url ? `${op}:${url}` : op);
			if (op === "goto" && url) {
				await engine.open(botKey, url);
			}
		},
		async closeBot(botKey) {
			sessions.delete(botKey);
			frames.delete(botKey);
		},
		async clearBotData(botKey) {
			return sessions.delete(botKey);
		},
		activeBots() {
			return sessions.size;
		},
		async close() {
			sessions.clear();
			frames.clear();
		},
	};
	return { engine, humanInputs, navs };
}

function fetchBinary(
	url: string,
	headers: Record<string, string>,
): Promise<{ status: number; contentType: string; bytes: Buffer }> {
	return new Promise((resolve, reject) => {
		const req = http.request(url, { method: "GET", headers }, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk) => chunks.push(chunk));
			res.on("end", () => {
				resolve({
					status: res.statusCode ?? 0,
					contentType: String(res.headers["content-type"] ?? ""),
					bytes: Buffer.concat(chunks),
				});
			});
		});
		req.on("error", reject);
		req.end();
	});
}

test("Live Browser Side Pane HTTP & SSE routes enforce auth, CSRF, control gate, frames, nav, handoff, and clearData", async () => {
	const dataDir = tempDir();
	const mock = makeApiMockEngine();
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
	models.setProvider(faux.provider);
	const bot = await openBotHarness({
		models,
		dataDir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
		browser: { engine: mock.engine },
	});
	const auth = new Auth(loadOwnerKey(dataDir), new SessionStore(dataDir));
	const web = await startWebServer({
		bot,
		auth,
		host: "127.0.0.1",
		port: 0,
		uiDir: `${dataDir}/no-ui`,
	});
	const origin = `http://127.0.0.1:${web.port}`;
	const cookie = await signIn(web);
	const jsonHeaders = {
		Cookie: cookie,
		Origin: origin,
		"Content-Type": "application/json",
	};

	try {
		// 1. Initial status is inactive, no handoff.
		const s0 = await httpRequest(`${origin}/api/bots/pi/browser`, "GET", { Cookie: cookie });
		assert.equal(s0.status, 200);
		assert.equal(s0.json.active, false);
		assert.equal(s0.json.handoff, null);

		// 2. Missing JSON Content-Type is rejected with 415 on mutating routes.
		const noCt = await httpRequest(`${origin}/api/bots/pi/browser/input`, "POST", {
			Cookie: cookie,
			Origin: origin,
		});
		assert.equal(noCt.status, 415);

		const delNoCt = await httpRequest(`${origin}/api/bots/pi/browser/data`, "DELETE", {
			Cookie: cookie,
			Origin: origin,
		});
		assert.equal(delNoCt.status, 415);

		// 3. Open a page via the browser tool so the session is active.
		faux.setResponses([
			() =>
				fauxAssistantMessage(
					[fauxToolCall("browser", { action: "open", url: "https://example.com/" })],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage("opened"),
		]);
		const sub = await bot.approvals.submitUserMessage(bot.root, {
			type: "input",
			content: "Open https://example.com/",
			requestId: "web-s3:open",
			entry: {
				kind: USER_ENTRY_KIND,
				data: { text: "Open https://example.com/", at: bot.now(), zone: "UTC" },
			},
		});
		await sub.wait(ctx);

		// 4. Human input is rejected with 403 while control=false and handoff=null.
		const blocked = await httpRequest(
			`${origin}/api/bots/pi/browser/input`,
			"POST",
			jsonHeaders,
			JSON.stringify({ kind: "click", x: 10, y: 20 }),
		);
		assert.equal(blocked.status, 403);

		// 5. Enable Take control -> human input succeeds with 200.
		const ctrl = await httpRequest(
			`${origin}/api/bots/pi/browser/control`,
			"POST",
			jsonHeaders,
			JSON.stringify({ enabled: true }),
		);
		assert.equal(ctrl.status, 200);
		assert.equal(ctrl.json.control, true);

		const clicked = await httpRequest(
			`${origin}/api/bots/pi/browser/input`,
			"POST",
			jsonHeaders,
			JSON.stringify({ kind: "click", x: 12, y: 34, button: "left" }),
		);
		assert.equal(clicked.status, 200);
		assert.equal(mock.humanInputs.length, 1);

		const inspected = await httpRequest(
			`${origin}/api/bots/pi/browser/inspect`,
			"POST",
			jsonHeaders,
			JSON.stringify({ x: 10, y: 20 }),
		);
		assert.equal(inspected.status, 200);
		assert.equal(inspected.json.element.tag, "button");
		assert.equal(inspected.json.element.label, "Sign in");

		const badInspect = await httpRequest(
			`${origin}/api/bots/pi/browser/inspect`,
			"POST",
			jsonHeaders,
			JSON.stringify({ x: "bad", y: 20 }),
		);
		assert.equal(badInspect.status, 400);

		// 6. SSE stream emits `state` and `frame`; `/frame/:seq` serves JPEG bytes; unknown seq returns 404.
		const stream = await openSse(`${origin}/api/bots/pi/browser/stream`, { Cookie: cookie });
		try {
			const events = await stream.waitFor(
				(evts) => evts.some((e) => e.event === "state") && evts.some((e) => e.event === "frame"),
				3_000,
			);
			const frameEvt = events.find((e) => e.event === "frame");
			assert.ok(frameEvt);
			const seq = frameEvt.data.seq as number;
			const jpeg = await fetchBinary(`${origin}/api/bots/pi/browser/frame/${seq}`, {
				Cookie: cookie,
			});
			assert.equal(jpeg.status, 200);
			assert.equal(jpeg.contentType, "image/jpeg");
			assert.equal(jpeg.bytes[0], 0xff);
			assert.equal(jpeg.bytes[1], 0xd8);

			const missing = await fetchBinary(`${origin}/api/bots/pi/browser/frame/999999`, {
				Cookie: cookie,
			});
			assert.equal(missing.status, 404);
		} finally {
			stream.close();
			await stream.ended;
		}

		// 7. Viewport resize, nav reload & close, handoff resolve, and DELETE /browser/data.
		const badVp = await httpRequest(
			`${origin}/api/bots/pi/browser/viewport`,
			"POST",
			jsonHeaders,
			JSON.stringify({ width: "bad", height: 700 }),
		);
		assert.equal(badVp.status, 400);

		const vpRes = await httpRequest(
			`${origin}/api/bots/pi/browser/viewport`,
			"POST",
			jsonHeaders,
			JSON.stringify({ width: 520, height: 760, dpr: 2 }),
		);
		assert.equal(vpRes.status, 200);
		assert.equal(vpRes.json.width, 520);
		assert.equal(vpRes.json.height, 760);

		const reloaded = await httpRequest(
			`${origin}/api/bots/pi/browser/nav`,
			"POST",
			jsonHeaders,
			JSON.stringify({ op: "reload" }),
		);
		assert.equal(reloaded.status, 200);

		const fwd = await httpRequest(
			`${origin}/api/bots/pi/browser/nav`,
			"POST",
			jsonHeaders,
			JSON.stringify({ op: "forward" }),
		);
		assert.equal(fwd.status, 200);

		const gotoOk = await httpRequest(
			`${origin}/api/bots/pi/browser/nav`,
			"POST",
			jsonHeaders,
			JSON.stringify({ op: "goto", url: "example.com/docs" }),
		);
		assert.equal(gotoOk.status, 200);
		assert.equal(gotoOk.json.url, "https://example.com/docs");

		const gotoJs = await httpRequest(
			`${origin}/api/bots/pi/browser/nav`,
			"POST",
			jsonHeaders,
			JSON.stringify({ op: "goto", url: "javascript:alert(1)" }),
		);
		assert.equal(gotoJs.status, 400);

		const gotoFile = await httpRequest(
			`${origin}/api/bots/pi/browser/nav`,
			"POST",
			jsonHeaders,
			JSON.stringify({ op: "goto", url: "file:///etc/passwd" }),
		);
		assert.equal(gotoFile.status, 400);
		assert.deepEqual(mock.navs, ["reload", "forward", "goto:https://example.com/docs"]);

		const handoff = await httpRequest(
			`${origin}/api/bots/pi/browser/handoff`,
			"POST",
			jsonHeaders,
			JSON.stringify({ decision: "cancel" }),
		);
		assert.equal(handoff.status, 200);
		assert.equal(handoff.json.ok, true);

		const closed = await httpRequest(
			`${origin}/api/bots/pi/browser/nav`,
			"POST",
			jsonHeaders,
			JSON.stringify({ op: "close" }),
		);
		assert.equal(closed.status, 200);
		assert.equal(closed.json.active, false);

		const cleared = await httpRequest(`${origin}/api/bots/pi/browser/data`, "DELETE", jsonHeaders);
		assert.equal(cleared.status, 200);
	} finally {
		await web.close();
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("Live Browser SSE stream closes with signed-out end event on session revocation and closes on web.close()", async () => {
	const dataDir = tempDir();
	const mock = makeApiMockEngine();
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
	models.setProvider(faux.provider);
	const bot = await openBotHarness({
		models,
		dataDir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
		browser: { engine: mock.engine },
	});
	const auth = new Auth(loadOwnerKey(dataDir), new SessionStore(dataDir));
	const web = await startWebServer({
		bot,
		auth,
		host: "127.0.0.1",
		port: 0,
		uiDir: `${dataDir}/no-ui`,
		heartbeatMs: 50,
	});
	const origin = `http://127.0.0.1:${web.port}`;
	const cookie = await signIn(web);

	try {
		// 1. Revoking all sessions terminates open browser SSE stream with `event: end` reason "signed out"
		const stream = await openSse(`${origin}/api/bots/pi/browser/stream`, { Cookie: cookie });
		await stream.waitFor((evts) => evts.some((e) => e.event === "state"), 2_000);
		const revoked = await httpRequest(
			`${origin}/api/sessions/revoke-all`,
			"POST",
			{ Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
			"{}",
		);
		assert.equal(revoked.status, 200);
		const evts = await stream.waitFor(
			(list) => list.some((e) => e.event === "end" && e.data.reason === "signed out"),
			2_000,
		);
		assert.ok(evts.some((e) => e.event === "end" && e.data.reason === "signed out"));
		await stream.ended;

		// 2. Open browser SSE stream closes cleanly when web.close() shuts down the server
		const freshCookie = await signIn(web);
		const stream2 = await openSse(`${origin}/api/bots/pi/browser/stream`, { Cookie: freshCookie });
		await stream2.waitFor((list) => list.some((e) => e.event === "state"), 2_000);
		await web.close();
		await stream2.ended;
	} finally {
		await web.close().catch(() => {});
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});
