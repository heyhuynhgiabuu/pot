// A real-Chrome check of the reader's place (docs/design.md §6 "The reader's place"), run by hand and by CI's
// browser-checks: builds the UI into a temp dir, serves it with a faux-provider bot over a FRESH temp data dir (never the
// live one), seeds 60 turns and then 49 answers of the bot's own straight into the bot's conversation (three pages of
// transcript, and a newest page without a message of the owner's), then asks Chrome over CDP at 1272x677:
//   - "Load older messages" keeps what the reader looks at where it is, also when the newest page holds no message of
//     the owner's and the older page does (without that part of the fix the chat jumped to the bottom), and when things
//     land below the reader's line while the page loads: 300 px of height and a copy of the line's own words (with the
//     copy taken for the line, the reader moved by its 44 px);
//   - a message sent from higher up is followed: the sent message is in the window and the chat is at its end;
//   - something that moves from below the reader to above while the page loads (a job card drawn at its first entry
//     once that entry is in; here the last block, moved up by CSS `order`) does not shift the place, although the
//     transcript's height did not change (by height alone the reader shifted by that block), and a scroll of the
//     reader's meanwhile is kept (the line comes back where they scrolled it to).
// Always cleaned up in `finally`. Not part of `npm test`; prints every check and exits non-zero if any failed.
//
//   node scripts/reader-place-browser.ts
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { AssistantEntry, type EntryDraft } from "@earendil-works/pi-durable";
import { startWebServer } from "../src/web/app.ts";
import { Auth, loadOwnerKey } from "../src/web/auth.ts";
import { SessionStore } from "../src/web/session-store.ts";
import { openFauxBot } from "../test/helpers/faux-bot.ts";
import { buildUi } from "./build-ui.ts";
import { spawnChrome, waitForChromePort } from "./chrome.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const dirs: string[] = [];
let chrome: ChildProcess | undefined;
let failed = false;

function expect(ok: boolean, what: string): void {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (!ok) failed = true;
}

type Reply = Record<string, unknown> & { result?: { value?: unknown }; exceptionDetails?: unknown };

const answer = (n: number): string =>
	`ANSWER ${n}\n\n${Array.from({ length: 10 }, (_, line) => `Line ${line + 1} of answer ${n}.`).join("\n\n")}`;
const SEEDED = 60;
/** Answers of the bot's own after the seeded turns, so the newest page (50 entries) holds no message of the owner's. */
const TAILS = 49;

async function main(): Promise<void> {
	const uiDir = mkdtempSync(path.join(os.tmpdir(), "pibot-place-ui-"));
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-place-data-"));
	const profile = mkdtempSync(path.join(os.tmpdir(), "pibot-place-profile-"));
	dirs.push(uiDir, dataDir, profile);
	await buildUi(uiDir);
	// One response per model call: the seeded turns, then the one sent from the browser.
	const bot = await openFauxBot(dataDir, {
		responses: [
			...Array.from({ length: SEEDED }, (_, n) => fauxAssistantMessage(answer(n + 1))),
			fauxAssistantMessage(answer(SEEDED + 1)),
		],
	});
	// Three pages of transcript, each turn a dozen lines, straight into the bot's conversation (no browser needed).
	const ctx = BACKGROUND_CONTEXT;
	for (let n = 1; n <= SEEDED; n++)
		await (await bot.root.submit({ type: "input", content: `Seed ${n}` }, ctx)).wait(ctx);
	const conversation = bot.root.id;
	for (let n = 1; n <= TAILS; n++) {
		const tail: EntryDraft = {
			kind: AssistantEntry.kind,
			model: [fauxAssistantMessage(`Tail ${n}`, { timestamp: 1_700_000_000_000 + SEEDED + n })],
		};
		await bot.root.commit((tx) => tx.appendEntry(conversation, tail), ctx);
	}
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
		const page = (method: string, params?: unknown): Promise<Reply> =>
			send(method, params, sessionId);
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
		await page("Emulation.setDeviceMetricsOverride", {
			width: 1272,
			height: 677,
			deviceScaleFactor: 1,
			mobile: false,
		});
		/** The transcript's scroll position, its distance from its end, and whether it overflows. */
		const place = (): Promise<{ top: number; gap: number; overflows: boolean }> =>
			evaluate(
				`(() => { const t = document.querySelector(".transcript"); return { top: t.scrollTop, gap: t.scrollHeight - t.scrollTop - t.clientHeight, overflows: t.scrollHeight > t.clientHeight + 40 }; })()`,
			) as Promise<{ top: number; gap: number; overflows: boolean }>;
		/** Where the line of text `text` sits in the window (null when it is not in the transcript). */
		const heightOf = (text: string): Promise<number | null> =>
			evaluate(
				`(() => { const el = [...document.querySelectorAll(".transcript .column *")].find(e => e.children.length === 0 && e.textContent.trim() === ${JSON.stringify(text)}); return el ? el.getBoundingClientRect().top : null; })()`,
			) as Promise<number | null>;
		// Scrolls so that the line of the reader's choice is the first one shown under the window's top edge.
		const lineToTop = async (text: string): Promise<void> => {
			await evaluate(
				`(() => { const line = [...document.querySelectorAll(".transcript .column *")].find(e => e.children.length === 0 && e.textContent.trim() === ${JSON.stringify(text)}); line.scrollIntoView({ block: "start" }); return true; })()`,
			);
			await sleep(400);
		};
		const olderReady = (): Promise<boolean> =>
			evaluate(
				`(() => { const b = document.querySelector(".transcript .older"); return b !== null && !b.disabled; })()`,
			) as Promise<boolean>;
		const type = async (text: string): Promise<void> => {
			await evaluate(
				`(() => { const el = document.querySelector(".composer textarea"); el.focus(); el.select(); return true; })()`,
			);
			await page("Input.insertText", { text });
		};
		const enter = async (): Promise<void> => {
			for (const kind of ["keyDown", "keyUp"])
				await page("Input.dispatchKeyEvent", {
					type: kind,
					key: "Enter",
					code: "Enter",
					windowsVirtualKeyCode: 13,
				});
		};
		const toTop = async (): Promise<void> => {
			await evaluate(
				`(() => { const t = document.querySelector(".transcript"); t.scrollTop = 0; return true; })()`,
			);
			await sleep(400);
		};

		// Sign in (the one-time link), then load the chat and wait for the newest page.
		await page("Page.navigate", { url: web.signinUrl() });
		await sleep(800);
		await page("Page.navigate", { url: `${web.url}/` });
		for (let i = 0; i < 150; i++) {
			await sleep(100);
			const ready = (await evaluate(
				`(() => { const t = document.querySelector(".transcript"); return t && t.innerText.includes("Tail ${TAILS}") && document.querySelector(".transcript .older") !== null; })()`,
			)) as boolean;
			if (ready) break;
		}
		await sleep(500);
		const newest = await place();
		expect(
			newest.overflows && newest.gap <= 1,
			`the newest page (50 entries) is in and overflows, the chat at its end (gap ${newest.gap})`,
		);

		// ── "Load older messages" keeps the reader's place, also when the newest page holds no message of the owner's ──
		await toTop();
		const first = "Tail 1"; // the first answer after the seeded turns: the older page below it holds "Seed 36" and more
		const before = await heightOf(first);
		const beforePlace = await place();
		await evaluate(`document.querySelector(".transcript .older").click()`);
		for (let i = 0; i < 100; i++) {
			await sleep(100);
			const done = (await evaluate(
				`document.querySelector(".transcript").innerText.includes("Seed 36")`,
			)) as boolean;
			if (done && (await olderReady())) break;
		}
		await sleep(500);
		const after = await heightOf(first);
		const afterPlace = await place();
		expect(
			before !== null && after !== null && Math.abs((after ?? 0) - (before ?? 0)) <= 2,
			`"${first}" stays where it was in the window while 50 entries land above (top ${before} → ${after}); the chat does not jump to the bottom for the old messages of the owner's in that page`,
		);
		expect(
			afterPlace.top > beforePlace.top + 1000,
			`the transcript scrolled down by what was added (scrollTop ${beforePlace.top} → ${afterPlace.top})`,
		);

		// ── output landing below while a page loads is not taken for the page ──
		const second = "Seed 36"; // the page that loads next starts at turn 11 of 60
		// The first line shown under the top edge is the one the chat keeps: so it is this one, and a copy of it below counts.
		await lineToTop(second);
		const beforeGrowth = await heightOf(second);
		// The page is held back for 600 ms, so the growth lands after the click's own render and before the page's.
		await page("Network.enable");
		await page("Network.emulateNetworkConditions", {
			offline: false,
			latency: 600,
			downloadThroughput: -1,
			uploadThroughput: -1,
		});
		await evaluate(`document.querySelector(".transcript .older").click()`);
		await sleep(300);
		// Below the reader: 300 px of padding, and a second line with the reader's own words, right under the first one.
		await evaluate(
			`(() => { const column = document.querySelector(".transcript .column"); column.style.paddingBottom = "300px";
				const line = [...column.querySelectorAll("*")].find(e => e.children.length === 0 && e.textContent.trim() === ${JSON.stringify(second)});
				const copy = document.createElement("p"); copy.id = "copy"; copy.textContent = ${JSON.stringify(second)};
				line.insertAdjacentElement("afterend", copy); return true; })()`,
		);
		for (let i = 0; i < 100; i++) {
			await sleep(100);
			const done = (await evaluate(
				`document.querySelector(".transcript").innerText.includes("Seed 11")`,
			)) as boolean;
			if (done && (await olderReady())) break;
		}
		await sleep(500);
		const afterGrowth = await heightOf(second);
		await page("Network.emulateNetworkConditions", {
			offline: false,
			latency: 0,
			downloadThroughput: -1,
			uploadThroughput: -1,
		});
		await evaluate(
			`(() => { document.querySelector(".transcript .column").style.paddingBottom = ""; document.getElementById("copy")?.remove(); return true; })()`,
		);
		await sleep(400);
		expect(
			beforeGrowth !== null &&
				afterGrowth !== null &&
				Math.abs((afterGrowth ?? 0) - (beforeGrowth ?? 0)) <= 2,
			`"${second}" stays where it was although 300 px and a copy of its words landed below during the load (top ${beforeGrowth} → ${afterGrowth})`,
		);

		// ── a message sent from higher up is followed: it is in the window and the chat is at its end ──
		const SENT = "From the top";
		await toTop();
		await type(SENT);
		await enter();
		for (let i = 0; i < 100; i++) {
			await sleep(100);
			const done = (await evaluate(
				`(() => { const t = document.querySelector(".transcript"); return t.innerText.includes("Line 10 of answer ${SEEDED + 1}.") && document.querySelector(".composer button.send") !== null; })()`,
			)) as boolean;
			if (done) break;
		}
		await sleep(500);
		const followed = await place();
		const bubble = (await evaluate(
			`(() => { const t = document.querySelector(".transcript"); const w = t.getBoundingClientRect(); const el = [...document.querySelectorAll(".transcript .column *")].find(e => e.children.length === 0 && e.textContent.trim() === ${JSON.stringify(SENT)}); if (!el) return null; const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, windowTop: w.top, windowBottom: w.bottom }; })()`,
		)) as { top: number; bottom: number; windowTop: number; windowBottom: number } | null;
		expect(
			followed.gap <= 1 &&
				bubble !== null &&
				bubble.top >= bubble.windowTop - 1 &&
				bubble.bottom <= bubble.windowBottom + 1,
			`the chat came to the sent message and its answer (gap ${followed.gap}; ${
				bubble
					? `the sent message ${Math.round(bubble.top)} to ${Math.round(bubble.bottom)} px, in a window ${Math.round(bubble.windowTop)} to ${Math.round(bubble.windowBottom)} px`
					: "the sent message was not found"
			})`,
		);

		// ── something that moves from below the reader to above while the page loads (a job card drawn at its first
		// entry once that entry is in) does not shift the place, although the transcript's height did not change; and a
		// scroll of the reader's meanwhile is kept ──
		await toTop();
		const third = "Seed 11"; // at the top now; the page that loads holds turns 1 to 10 and is the last
		const beforeMove = await heightOf(third);
		await page("Network.emulateNetworkConditions", {
			offline: false,
			latency: 600,
			downloadThroughput: -1,
			uploadThroughput: -1,
		});
		await evaluate(`document.querySelector(".transcript .older").click()`);
		await sleep(300);
		// The column is a flex column: `order: -1` moves its last child above everything without touching the DOM.
		await evaluate(
			`(() => { const column = document.querySelector(".transcript .column"); column.lastElementChild.style.order = "-1"; return true; })()`,
		);
		// The reader scrolls down 120 px meanwhile: the line comes back where they scrolled it to, not where it was at the click.
		const SCROLL = 120;
		await evaluate(
			`(() => { document.querySelector(".transcript").scrollTop += ${SCROLL}; return true; })()`,
		);
		for (let i = 0; i < 100; i++) {
			await sleep(100);
			if ((await evaluate(`document.querySelector(".transcript .older") === null`)) as boolean)
				break;
		}
		await sleep(500);
		const afterMove = await heightOf(third);
		const wanted = beforeMove === null ? null : beforeMove - SCROLL;
		await page("Network.emulateNetworkConditions", {
			offline: false,
			latency: 0,
			downloadThroughput: -1,
			uploadThroughput: -1,
		});
		await evaluate(
			`(() => { const column = document.querySelector(".transcript .column"); [...column.children].forEach((c) => { c.style.order = ""; }); return true; })()`,
		);
		expect(
			wanted !== null && afterMove !== null && Math.abs((afterMove ?? 0) - wanted) <= 2,
			`"${third}" comes back ${SCROLL} px higher, where the reader scrolled it to, although a block moved from below it to above (top ${beforeMove} → ${afterMove})`,
		);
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
