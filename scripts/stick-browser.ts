// A real-Chrome check that the end of a chat stays in sight (docs/design.md §7 "The end stays in sight"), run by hand and
// by CI's browser-checks: builds the UI into a temp dir, serves it with a faux-provider bot over a FRESH temp data dir
// (never the live one), then asks Chrome over CDP at 1272x677 (Devin's smallest QA window):
//   - a chat whose transcript is at its end stays at its end when a line of the composer's own appears above the field
//     (here the slash guard's note, which grows the composer the same way the Stop line does), in light and in dark;
//   - the same when the chat itself gets taller with no new entry (a job card that fills in; here 120 px of padding),
//     and the next turn is still followed after that;
//   - the same when the growth lands in the frame of a new entry (as a job card does with the entry it comes in): the
//     chat's own jump then reports itself as a scroll event short of the new end, which used to turn the following off;
//   - a reader who scrolled up keeps their place through both;
//   - at the end, a smaller window keeps the end in sight.
// Always cleaned up in `finally`. Not part of `npm test`; prints every check and exits non-zero if any failed.
//
//   node scripts/stick-browser.ts
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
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

/** The transcript's content size, its distance from its end, and where it is. */
type Place = { content: number; gap: number; top: number; height: number };

async function main(): Promise<void> {
	const uiDir = mkdtempSync(path.join(os.tmpdir(), "pibot-stick-ui-"));
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-stick-data-"));
	const profile = mkdtempSync(path.join(os.tmpdir(), "pibot-stick-profile-"));
	dirs.push(uiDir, dataDir, profile);
	await buildUi(uiDir);
	// Each answer a dozen lines: four turns fill the transcript twice over at this window height.
	const answers = [1, 2, 3, 4, 5, 6, 7].map((n) =>
		fauxAssistantMessage(
			`ANSWER ${n}\n\n${Array.from({ length: 10 }, (_, line) => `Line ${line + 1} of answer ${n}.`).join("\n\n")}`,
		),
	);
	const bot = await openFauxBot(dataDir, { responses: answers });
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
		const place = (): Promise<Place> =>
			evaluate(
				`(() => { const t = document.querySelector(".transcript"); return { content: t.scrollHeight, gap: t.scrollHeight - t.scrollTop - t.clientHeight, top: t.scrollTop, height: t.clientHeight }; })()`,
			) as Promise<Place>;
		const composerHeight = (): Promise<number> =>
			evaluate(
				`document.querySelector(".composer-area").getBoundingClientRect().height`,
			) as Promise<number>;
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
		const dismissNote = async (): Promise<void> => {
			await evaluate(
				`(() => { const b = [...document.querySelectorAll(".composer-area .note-actions button")].find(b => b.textContent.trim() === "Dismiss"); if (b) b.click(); return b !== undefined; })()`,
			);
			await sleep(300);
		};
		// The chat grows with no new entry, as a job card that fills in or an image that loads: padding under the last turn.
		const growChat = async (px: number): Promise<void> => {
			await evaluate(
				`(() => { document.querySelector(".transcript .column").style.paddingBottom = ${JSON.stringify(`${px}px`)}; return true; })()`,
			);
			await sleep(400);
		};
		// One turn: send, wait for the answer's last line and for Send to come back.
		const turn = async (n: number): Promise<void> => {
			await type(`Question ${n}`);
			await enter();
			for (let i = 0; i < 100; i++) {
				await sleep(100);
				const done = (await evaluate(
					`(() => { const t = document.querySelector(".transcript"); return t.innerText.includes("Line 10 of answer ${n}.") && document.querySelector(".composer button.send") !== null; })()`,
				)) as boolean;
				if (done) break;
			}
			await sleep(500);
		};

		// Sign in (the one-time link), then load the chat.
		await page("Page.navigate", { url: web.signinUrl() });
		await sleep(800);
		await page("Page.navigate", { url: `${web.url}/` });
		for (let i = 0; i < 150; i++) {
			await sleep(100);
			if ((await evaluate(`document.querySelector(".composer textarea") !== null`)) === true) break;
		}
		await sleep(500);

		// ── four turns, each followed to its end ──
		for (const n of [1, 2, 3, 4]) await turn(n);
		const settled = await place();
		expect(
			settled.content > settled.height * 1.8 && settled.gap <= 1,
			`the transcript overflows (${settled.content}px of chat in a ${settled.height}px window) and sits at its end (gap ${settled.gap})`,
		);

		// ── a line of the composer's own appears: the end stays in sight, in light and in dark ──
		for (const scheme of ["light", "dark"]) {
			await page("Emulation.setEmulatedMedia", {
				features: [{ name: "prefers-color-scheme", value: scheme }],
			});
			await dismissNote();
			const short = await composerHeight();
			await type("/new");
			await enter();
			await sleep(600);
			const note = (await evaluate(
				`document.querySelector(".composer-area .note") !== null`,
			)) as boolean;
			const grown = await composerHeight();
			const seen = await place();
			expect(
				note && grown > short + 20,
				`${scheme}: the slash note stands above the field (composer ${short} → ${grown}px)`,
			);
			expect(
				seen.gap <= 1,
				`${scheme}: the last line stays in sight under the taller composer (gap ${seen.gap})`,
			);
		}
		await page("Emulation.setEmulatedMedia", { features: [] });
		await dismissNote();

		// ── the chat grows with no new entry: the end stays in sight, and the next turn is still followed ──
		const before = await place();
		await growChat(120);
		const grownChat = await place();
		expect(
			before.gap <= 1 && grownChat.gap <= 1,
			`the chat grew 120 px with no new entry: the end stays in sight (gap ${grownChat.gap})`,
		);
		await turn(5);
		const fifth = await place();
		expect(fifth.gap <= 1, `the next turn is still followed (gap ${fifth.gap})`);
		await growChat(0);

		// ── a growth in the frame of a new entry (Devin's job card): the chat's own jump lands short of the new end, and the
		// scroll event it causes must not count the reader as scrolled up ──
		await evaluate(
			`(() => { const column = document.querySelector(".transcript .column"); const mo = new MutationObserver(() => { mo.disconnect(); column.style.paddingBottom = "120px"; }); mo.observe(column, { childList: true }); return true; })()`,
		);
		await turn(6);
		const raced = await place();
		expect(
			raced.gap <= 1,
			`a growth in the frame of a new entry: the end stays in sight (gap ${raced.gap})`,
		);
		await turn(7);
		const after = await place();
		expect(after.gap <= 1, `and the next turn is still followed (gap ${after.gap})`);
		await growChat(0);

		// ── a reader who scrolled up keeps their place ──
		await evaluate(
			`(() => { const t = document.querySelector(".transcript"); t.scrollTop = 0; return true; })()`,
		);
		await sleep(300);
		const away = await place();
		await type("/new");
		await enter();
		await sleep(600);
		const kept = await place();
		await growChat(120);
		const keptAfterGrowth = await place();
		expect(
			away.top <= 1 &&
				Math.abs(kept.top - away.top) <= 1 &&
				Math.abs(keptAfterGrowth.top - away.top) <= 1,
			`a reader away from the end is not moved (top ${away.top} → ${kept.top} → ${keptAfterGrowth.top})`,
		);
		await dismissNote();
		await growChat(0);

		// ── a smaller window: at the end, still at the end ──
		await evaluate(
			`(() => { const t = document.querySelector(".transcript"); t.scrollTop = t.scrollHeight; return true; })()`,
		);
		await sleep(300);
		await page("Emulation.setDeviceMetricsOverride", {
			width: 1272,
			height: 560,
			deviceScaleFactor: 1,
			mobile: false,
		});
		await sleep(600);
		const smaller = await place();
		expect(smaller.gap <= 1, `a smaller window keeps the end in sight (gap ${smaller.gap})`);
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
