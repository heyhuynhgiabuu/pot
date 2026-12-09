// A real-Chrome check of the notification controls (M7c, docs/m7-design.md), run by hand: builds the UI into a temp dir,
// serves it with a faux-provider bot over a FRESH temp data dir (never the live one), then asks Chrome over CDP at
// 375x812 with touch emulation (an iPhone-shaped window):
//   - Settings › General's device row in each state reachable without a push service (off, blocked, not available, an
//     iPhone tab that needs the app installed) — and never a dead button;
//   - a bot's "Notify me" switch: off, one tap writes `notify` through PATCH (the server's list says so), and it is still
//     on after a reload;
//   - 375px: no horizontal scroll on the chat or the settings page, the new controls are 44px tall, the composer's field
//     is 16px (no iOS zoom), and the served CSS keeps the safe-area insets.
// Always cleaned up in `finally`. Not part of `npm test`; prints every check and exits non-zero on the first failure.
//
//   node scripts/notify-browser.ts
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startWebServer } from "../src/web/app.ts";
import { Auth, loadOwnerKey } from "../src/web/auth.ts";
import { SessionStore } from "../src/web/session-store.ts";
import { openFauxBot } from "../test/helpers/faux-bot.ts";
import { buildUi } from "./build-ui.ts";
import { spawnChrome, waitForChromePort } from "./chrome.ts";

const IPHONE_UA =
	"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const dirs: string[] = [];
let chrome: ChildProcess | undefined;
let failed = false;

function expect(ok: boolean, what: string): void {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (!ok) failed = true;
}

type Reply = Record<string, unknown> & { result?: { value?: unknown }; exceptionDetails?: unknown };

async function main(): Promise<void> {
	const uiDir = mkdtempSync(path.join(os.tmpdir(), "pibot-notify-ui-"));
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-notify-data-"));
	const profile = mkdtempSync(path.join(os.tmpdir(), "pibot-notify-profile-"));
	dirs.push(uiDir, dataDir, profile);
	await buildUi(uiDir);
	const bot = await openFauxBot(dataDir, {});
	const web = await startWebServer({
		bot,
		auth: new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir)),
		host: "127.0.0.1",
		port: 0,
		uiDir,
		log: () => {},
	});
	try {
		chrome = spawnChrome(profile);
		const port = await waitForChromePort(profile, chrome);
		const version = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as {
			webSocketDebuggerUrl: string;
		};
		const socket = new WebSocket(version.webSocketDebuggerUrl);
		await new Promise((resolve, reject) => {
			socket.addEventListener("open", resolve);
			socket.addEventListener("error", reject);
		});
		let next = 0;
		const waiting = new Map<number, (value: Reply) => void>();
		socket.addEventListener("message", (event: MessageEvent) => {
			const message = JSON.parse(String(event.data)) as {
				id?: number;
				result?: Reply;
				error?: unknown;
			};
			if (message.id !== undefined)
				waiting.get(message.id)?.(message.result ?? { exceptionDetails: message.error });
		});
		const send = (method: string, params?: unknown, sessionId?: string): Promise<Reply> => {
			const id = ++next;
			return new Promise((resolve) => {
				waiting.set(id, resolve);
				socket.send(JSON.stringify({ id, method, params, sessionId }));
			});
		};
		const { targetId } = (await send("Target.createTarget", { url: "about:blank" })) as {
			targetId: string;
		};
		const { sessionId } = (await send("Target.attachToTarget", { targetId, flatten: true })) as {
			sessionId: string;
		};
		const page = (method: string, params?: unknown) => send(method, params, sessionId);
		const evaluate = async (expression: string): Promise<unknown> => {
			const result = await page("Runtime.evaluate", {
				expression,
				awaitPromise: true,
				returnByValue: true,
			});
			if (result.exceptionDetails)
				throw new Error(`evaluate ${expression}: ${JSON.stringify(result.exceptionDetails)}`);
			return result.result?.value;
		};
		await page("Page.enable");
		await page("Network.enable");
		// An iPhone-shaped window with a finger: 375x812, touch, coarse pointer.
		await page("Emulation.setDeviceMetricsOverride", {
			width: 375,
			height: 812,
			deviceScaleFactor: 3,
			mobile: true,
		});
		await page("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });

		/**
		 * Load the app at `hash` afresh and wait until `selector` is on screen. It goes through `about:blank` first: the app
		 * is a single page, so a hash-only navigation changes nothing loaded — and the device row reads the push status once,
		 * at mount, which is exactly what a fresh load shows.
		 */
		const open = async (hash: string, selector: string): Promise<void> => {
			await page("Page.navigate", { url: "about:blank" });
			await page("Page.navigate", { url: `${web.url}/${hash}` });
			for (let i = 0; i < 150; i++) {
				await sleep(100);
				if (await evaluate(`document.querySelector(${JSON.stringify(selector)}) !== null`)) {
					await sleep(400); // the dialog's opening animation scales it: measure it at rest
					return;
				}
			}
			throw new Error(`${selector} never appeared at ${hash}`);
		};
		const text = (selector: string): Promise<string> =>
			evaluate(
				`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.innerText : ""; })()`,
			) as Promise<string>;
		const heightOf = (selector: string): Promise<number> =>
			evaluate(
				`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.getBoundingClientRect().height : -1; })()`,
			) as Promise<number>;
		// A finger, not a mouse: with touch emulation on, Chrome only sends a click after a touch sequence (a bare mouse
		// press/release is not a tap here).
		const tap = async (selector: string): Promise<void> => {
			const box = (await evaluate(
				`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
			)) as { x: number; y: number };
			const session = sessionId as string;
			await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [box] }, session);
			await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, session);
		};
		const noSideScroll = (what: string): Promise<void> =>
			evaluate(
				`(() => { const d = document.documentElement; return { ok: d.scrollWidth <= window.innerWidth + 1, width: d.scrollWidth, view: window.innerWidth }; })()`,
			).then((value) => {
				const seen = value as { ok: boolean; width: number; view: number };
				expect(seen.ok, `${what}: no horizontal scroll (${seen.width} <= ${seen.view})`);
			});

		// Sign in (the one-time link), then load the app.
		await page("Page.navigate", { url: web.signinUrl() });
		await sleep(800);
		await open("", ".app");

		// ── the chat at 375px ──
		await open("", ".composer textarea");
		const chatScroll = await evaluate(
			`(() => { const d = document.documentElement; return { ok: d.scrollWidth <= window.innerWidth + 1, width: d.scrollWidth, view: window.innerWidth }; })()`,
		);
		const chat = chatScroll as { ok: boolean; width: number; view: number };
		expect(chat.ok, `the chat at 375px: no horizontal scroll (${chat.width} <= ${chat.view})`);
		const fieldSize = (await evaluate(
			`getComputedStyle(document.querySelector(".composer textarea")).fontSize`,
		)) as string;
		expect(
			Number.parseFloat(fieldSize) >= 16,
			`the composer's field is ${fieldSize} (16px or more: no iOS zoom)`,
		);
		const composerHeight = await heightOf(".composer");
		expect(composerHeight >= 44, `the composer is ${composerHeight}px tall (a finger fits)`);

		// ── the device row: off, with an Enable button that is big enough for a finger ──
		await open("#/settings/general", "#phone-title");
		const row = await text('[aria-labelledby="phone-title"] .setting-row');
		expect(
			/Notifications on this device/.test(row) && /Off/.test(row) && /Enable/.test(row),
			`the device row says Off with an Enable button (${JSON.stringify(row)})`,
		);
		const enableHeight = await heightOf(
			'[aria-labelledby="phone-title"] > .setting-card > .setting-row .setting-control button',
		);
		expect(enableHeight >= 44, `its Enable button is ${enableHeight}px tall (44px or more)`);
		const foldedClosed = await evaluate(
			`(() => { const d = document.querySelector('[aria-labelledby="phone-title"] details.notify-details'); return d !== null && !d.open && d.querySelector("summary")?.innerText?.trim() === "Why it might not arrive"; })()`,
		);
		expect(
			Boolean(foldedClosed),
			"the long notification notes start folded behind Why it might not arrive",
		);
		await evaluate(
			`document.querySelector('[aria-labelledby="phone-title"] details.notify-details summary')?.click()`,
		);
		const suggestions = await text('[aria-labelledby="phone-title"]');
		expect(
			/push service \(Google, Apple or Mozilla\)/.test(suggestions) &&
				/secure address, or on this computer itself/.test(suggestions) &&
				/Home Screen/.test(suggestions) &&
				/contact address: it is set on the computer that runs Pot/.test(suggestions) &&
				!/HTTPS|PI_BOT_|Anthropic/.test(suggestions),
			"the row explains the push service, the secure address, the iPhone and the contact address — in plain words",
		);
		await noSideScroll("the settings page at 375px");
		// The served CSS keeps the safe-area insets (a notched phone's own numbers are 0 in Chrome's emulation).
		// Walk nested `cssRules` so rules inside `@layer` and `@media` blocks are inspected.
		const safeArea = (await evaluate(
			`(() => { const walk = (list) => [...list].flatMap(r => r.cssRules ? [r, ...walk(r.cssRules)] : [r]); const rules = [...document.styleSheets].flatMap(s => { try { return walk(s.cssRules); } catch { return []; } }); const texts = rules.map(r => r.cssText); const app = texts.find(t => /^\\.app\\s*\\{/.test(t)) ?? ""; const drawer = texts.find(t => /^\\.sidebar\\s*\\{/.test(t) && /position:\\s*fixed/.test(t)) ?? ""; return { app: /env\\(safe-area-inset-(top|left|bottom|right)\\)/.test(app), drawer: /env\\(safe-area-inset-(top|left|bottom|right)\\)/.test(drawer) }; })()`,
		)) as { app: boolean; drawer: boolean };
		expect(
			safeArea.app && safeArea.drawer,
			"the app and the narrow drawer keep the safe-area insets",
		);

		// ── blocked: the browser refuses notifications, so there is nothing to click ──
		await send(
			"Browser.setPermission",
			{ permission: { name: "notifications" }, setting: "denied", origin: web.url },
			sessionId as string,
		);
		await open("#/settings/general", "#phone-title");
		const blocked = await text('[aria-labelledby="phone-title"]');
		expect(
			/Blocked/.test(blocked),
			`a blocked browser says Blocked (${JSON.stringify(blocked.slice(0, 60))})`,
		);
		const blockedButtons = (await evaluate(
			`document.querySelectorAll('[aria-labelledby="phone-title"] > .setting-card > .setting-row button').length`,
		)) as number;
		expect(blockedButtons === 0, "a blocked browser gets no button (never a dead one)");
		await send(
			"Browser.setPermission",
			{ permission: { name: "notifications" }, setting: "prompt", origin: web.url },
			sessionId as string,
		);

		// ── an old browser without PushManager: explained, no button ──
		const strip = (await page("Page.addScriptToEvaluateOnNewDocument", {
			source:
				"try { delete window.PushManager; } catch {} if (window.PushManager) Object.defineProperty(window, 'PushManager', { value: undefined });",
		})) as { identifier: string };
		await open("#/settings/general", "#phone-title");
		const unsupported = await text('[aria-labelledby="phone-title"]');
		expect(
			/Not available here/.test(unsupported) && /can't show notifications/.test(unsupported),
			`a browser without push explains itself (${JSON.stringify(unsupported.slice(0, 60))})`,
		);
		expect(
			((await evaluate(
				`document.querySelectorAll('[aria-labelledby="phone-title"] > .setting-card > .setting-row button').length`,
			)) as number) === 0,
			"and offers no button",
		);

		// ── an iPhone tab: the same state, with the iPhone rule ──
		await page("Emulation.setUserAgentOverride", {
			userAgent: IPHONE_UA,
			platform: "iPhone",
		});
		await open("#/settings/general", "#phone-title");
		const ios = await text('[aria-labelledby="phone-title"]');
		expect(
			/Add Pot to your Home Screen first/.test(ios) && /Add to Home Screen/.test(ios),
			`an iPhone Safari tab is told to install the app (${JSON.stringify(ios.slice(0, 80))})`,
		);
		await page("Page.removeScriptToEvaluateOnNewDocument", { identifier: strip.identifier });
		await page("Emulation.setUserAgentOverride", { userAgent: "" });

		// ── a bot's Notify switch: off, one tap, the server's list, a reload ──
		await open("#/settings/bots/pi", "#notifications");
		const switchSelector = '#notifications [role="switch"]';
		const before = (await evaluate(
			`(() => { const b = document.querySelector(${JSON.stringify(switchSelector)}); return { checked: b.getAttribute("aria-checked"), label: b.getAttribute("aria-label"), text: b.innerText }; })()`,
		)) as { checked: string; label: string; text: string };
		expect(
			before.checked === "false" && /Off/.test(before.text),
			`a bot's switch starts off (${JSON.stringify(before)})`,
		);
		expect(
			/^Notify me when .+ answers$/.test(before.label),
			`and is named for this bot (${JSON.stringify(before.label)})`,
		);
		const switchHeight = await heightOf(switchSelector);
		expect(switchHeight >= 44, `the switch is ${switchHeight}px tall (44px or more)`);
		const helper = await text("#notifications");
		expect(
			/Tell me on this device when this bot has answered or needs your OK/.test(helper),
			"the helper text is under it",
		);
		expect(
			/This device has notifications off, so this switch does nothing yet\./.test(helper),
			"and a device with notifications off is told the switch alone changes nothing",
		);
		await noSideScroll("a bot's settings page at 375px");
		await tap(switchSelector);
		let on = false;
		for (let i = 0; i < 50 && !on; i++) {
			await sleep(100);
			on =
				((await evaluate(
					`document.querySelector(${JSON.stringify(switchSelector)}).getAttribute("aria-checked")`,
				)) as string) === "true";
		}
		expect(on, "one tap turns the switch on");
		await sleep(300);
		const listed = (await evaluate(
			`fetch("/api/bots").then(r => r.json()).then(j => j.bots.find(b => b.slug === "pi").notify === true)`,
		)) as boolean;
		expect(listed, "the server has notify: true for that bot (it travelled through PATCH)");
		await open("#/settings/bots/pi", "#notifications");
		const after = (await evaluate(
			`(() => { const b = document.querySelector(${JSON.stringify(switchSelector)}); return { checked: b.getAttribute("aria-checked"), text: b.innerText }; })()`,
		)) as { checked: string; text: string };
		expect(
			after.checked === "true" && /On/.test(after.text),
			`the switch survives a reload (${JSON.stringify(after)})`,
		);
		await tap(switchSelector);
		let off = false;
		for (let i = 0; i < 50 && !off; i++) {
			await sleep(100);
			off =
				((await evaluate(
					`(() => { const b = document.querySelector(${JSON.stringify(switchSelector)}); return b.getAttribute("aria-checked") === "false" && b.innerText.includes("Off"); })()`,
				)) as boolean) === true;
		}
		expect(off, "a second tap turns it off again");
		await sleep(300);
		const listedOff = (await evaluate(
			`fetch("/api/bots").then(r => r.json()).then(j => j.bots.find(b => b.slug === "pi").notify === undefined)`,
		)) as boolean;
		expect(listedOff, "the server drops the flag when it is off (the list keeps its shape)");
		socket.close();
	} finally {
		await web.close().catch(() => {});
		await bot.close().catch(() => {});
	}
}

try {
	await main();
} catch (error) {
	console.error(error);
	failed = true;
} finally {
	chrome?.kill("SIGKILL");
	await sleep(300);
	for (const dir of dirs) {
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		} catch {}
	}
}
process.exit(failed ? 1 : 0);
