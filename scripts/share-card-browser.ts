// A headless Chrome check of the share staging dialog (docs/share-plan.md D7, D8, docs/tool-model-redesign.md
// Slice 3), run by hand: a real server, real clicks — Share → Create a copy calls `POST /api/bots/scout/share/stage`
// and opens the staging dialog, remove a memory, Publish, and the dialog turns Published with Copy link.
// Not part of `npm test` (it needs a browser and takes a few seconds); prints what it saw and exits non-zero on the
// first failed expectation.
//
//   node scripts/share-card-browser.ts            # PI_BOT_PUBLIC_URL set: Publish → Copy link
//   node scripts/share-card-browser.ts --no-url   # no address: Publish disabled with the hint, the file still downloads
//   node scripts/share-card-browser.ts --stale    # the draft is re-staged under the open dialog: Publish says it changed
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { botBySlug, createBot } from "../src/core/bots.ts";
import { BotMemoryDoc } from "../src/core/memory.ts";
import { ShareDoc } from "../src/core/share-store.ts";
import { startWebServer } from "../src/web/app.ts";
import { Auth, loadOwnerKey } from "../src/web/auth.ts";
import { SessionStore } from "../src/web/session-store.ts";
import { openFauxBot } from "../test/helpers/faux-bot.ts";
import type { ShareState } from "../web/src/share-state.ts";
import { spawnChrome, waitForChromePort } from "./chrome.ts";

const NO_URL = process.argv.includes("--no-url");
const STALE = process.argv.includes("--stale");
const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-chrome-share-"));
const profile = mkdtempSync(path.join(os.tmpdir(), "pibot-chrome-profile-"));
const NOTES = [
	"Review a pull request: read the diff, then the tests.",
	"Never suggest em dashes.",
	"Mail ana@example.com for briefs.",
];

function fail(what: string): never {
	console.error(`FAIL: ${what}`);
	process.exit(1);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
	await (await import("./build-ui.ts")).buildUi();
	const bot = await openFauxBot(dataDir, {});
	await createBot(bot.harness, { slug: "scout", name: "Scout", role: "Scout.", dataDir });
	const record = await botBySlug(bot.harness, "scout");
	if (!record) fail("no scout bot");
	await bot.harness.commit(async (tx) => {
		const memory = await tx.doc(BotMemoryDoc, record.conversationId);
		memory.notes = NOTES.map((text, index) => ({
			id: `b${index + 1}`,
			text,
			at: 1_700_000_000_000 + index,
			task: 0,
		}));
		memory.next = NOTES.length + 1;
	}, BACKGROUND_CONTEXT);
	const auth = new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir));
	const web = await startWebServer({
		bot,
		auth,
		host: "127.0.0.1",
		port: 0,
		...(NO_URL ? {} : { publicUrl: "https://bots.example.com" }),
		log: () => {},
	});

	const signin = await fetch(web.signinUrl(), { redirect: "manual" });
	const cookie = (signin.headers.getSetCookie()[0] ?? "").split(";")[0];
	if (!cookie) fail("no session cookie");

	const chrome = spawnChrome(profile);
	const port = await waitForChromePort(profile, chrome).catch((err) => {
		chrome.kill();
		fail(err instanceof Error ? err.message : String(err));
	});

	const version = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as {
		webSocketDebuggerUrl: string;
	};
	const cdp = new Cdp(version.webSocketDebuggerUrl as string);
	await cdp.open();
	const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
	const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
	const session = typeof sessionId === "string" ? sessionId : undefined;
	const page = (method: string, params?: unknown) => cdp.send(method, params, session);

	// The cookie is host-only for 127.0.0.1: sign in the same way the browser would, then load the app.
	await page("Network.enable");
	await page("Network.setCookie", {
		name: cookie.split("=")[0],
		value: cookie.split("=").slice(1).join("="),
		domain: "127.0.0.1",
		path: "/",
	});
	await page("Page.enable");
	await page("Page.navigate", { url: `${web.url}/` });

	const pressEscape = async (): Promise<void> => {
		await page("Input.dispatchKeyEvent", {
			type: "keyDown",
			key: "Escape",
			code: "Escape",
			windowsVirtualKeyCode: 27,
		});
		await page("Input.dispatchKeyEvent", {
			type: "keyUp",
			key: "Escape",
			code: "Escape",
			windowsVirtualKeyCode: 27,
		});
	};

	const evaluate = async (expression: string): Promise<unknown> => {
		const result = await page("Runtime.evaluate", {
			expression,
			awaitPromise: true,
			returnByValue: true,
		});
		if (result.exceptionDetails)
			fail(`evaluate ${expression}: ${JSON.stringify(result.exceptionDetails)}`);
		const evaluated = result.result as { value?: unknown } | undefined;
		return evaluated?.value;
	};

	/** Wait for `expression` to be truthy, returning what it returned. */
	const until = async (expression: string, what: string, timeoutMs = 15_000): Promise<unknown> => {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const value = await evaluate(expression);
			if (value) return value;
			await sleep(100);
		}
		const body = await evaluate("document.querySelector('.sidebar')?.textContent?.slice(0, 800)");
		return fail(`timed out waiting for ${what}; body: ${String(body)}`);
	};

	// Open the bot's chat: the sidebar row with its name.
	const clickBot = `(() => {
		const row = [...document.querySelectorAll('.sidebar button')].find((b) => b.textContent.includes('Scout'));
		if (!row) return false;
		row.click();
		return true;
	})()`;
	await until(clickBot, "the sidebar row");
	await until(`Boolean(document.querySelector('.share-btn'))`, "the Share button");

	const openStaging = async (): Promise<void> => {
		await evaluate(`document.querySelector('.share-btn').click()`);
		await until(
			`document.querySelectorAll('.menu[role="menu"] button[role="menuitem"]').length > 0`,
			"the Share menu",
		);
		await evaluate(
			`[...document.querySelectorAll('.menu[role="menu"] button[role="menuitem"]')][0].click()`,
		);
		await until(`Boolean(document.querySelector('.template-dialog'))`, "the staging dialog");
	};

	await openStaging();

	const buttons = String(
		await evaluate(
			`[...document.querySelectorAll('.template-dialog .modal-actions button, .template-dialog .modal-actions a')].map((el) => el.textContent.trim()).join('|')`,
		),
	);
	console.log(`dialog actions: ${buttons}`);
	if (!buttons.includes("Publish")) fail("no Publish in the staging dialog");
	if (!buttons.includes("Download file")) fail("no Download file in the staging dialog");
	if (NO_URL) {
		const disabled = await evaluate(
			`[...document.querySelectorAll('.template-dialog .modal-actions button')].find((b) => b.textContent.trim() === 'Publish').disabled`,
		);
		const hint = String(
			await evaluate(`document.querySelector('.template-dialog .share-hint')?.textContent`),
		);
		console.log(`no url: disabled=${disabled} hint=${hint}`);
		if (disabled !== true) fail("Publish is enabled without a public address");
		if (!hint.includes("Set PI_BOT_PUBLIC_URL to publish a link")) fail(`hint says ${hint}`);
	}

	// The file really downloads: a plain <a download> to the route (the way out when no public address exists).
	const download = String(
		await evaluate(
			`document.querySelector('.template-dialog .share-download').getAttribute('href')`,
		),
	);
	const file = await fetch(`${web.url}${download}`, { headers: { Cookie: cookie } });
	console.log(`download ${download}: ${file.status} ${file.headers.get("content-disposition")}`);
	if (file.status !== 200) fail(`the download answers ${file.status}`);
	if (!String(file.headers.get("content-disposition")).startsWith("attachment;"))
		fail("the download is not an attachment");

	// Every memory, the count, the lint note on the memory that has one, an empty author field.
	const rows = String(
		await evaluate(`document.querySelectorAll('.template-memories .memory-row').length`),
	);
	if (rows !== "3") fail(`dialog lists ${rows} memories, expected 3`);
	const count = String(await evaluate(`document.querySelector('.share-count').textContent`));
	console.log(`count: ${count}`);
	if (count !== "3 of 3 memories will be shared") fail(`count line is ${count}`);
	const note = String(
		await evaluate(`document.querySelector('.memory-row .share-note')?.textContent`),
	);
	console.log(`lint note: ${note}`);
	if (!note.includes("email address")) fail(`no lint note on the memory: ${note}`);
	const author = await evaluate(`document.querySelector('#share-author').value`);
	if (author !== "") fail(`the author field is prefilled: ${String(author)}`);

	if (NO_URL) {
		console.log("OK: without a public address Publish is disabled and the file still downloads");
		await finish(web, cdp, chrome);
	}

	// The modal animates in (180ms): let it settle so the screenshot shows what a person sees.
	await sleep(400);
	await page("Page.captureScreenshot").then(async (shot) => {
		const { writeFileSync } = await import("node:fs");
		writeFileSync("/tmp/share-dialog.png", Buffer.from(shot.data as string, "base64"));
	});

	// Esc closes the staging dialog and focus returns to the Share button (dialog.ts's rule).
	await pressEscape();
	await until(`!document.querySelector('.template-dialog')`, "the dialog to close on Esc");
	const focused = String(await evaluate(`document.activeElement?.className ?? ''`));
	console.log(`after Esc the focus is on: ${focused}`);
	if (!focused.includes("share-btn"))
		fail(`the focus went to ${focused}, expected the Share button`);

	// Open it again via Share → Create a copy.
	await openStaging();

	// Remove the memory with the e-mail, then type an author.
	await evaluate(
		`[...document.querySelectorAll('.template-memories .memory-row')].find((row) => row.textContent.includes('ana@example.com')).querySelector('.memory-toggle').click()`,
	);
	const struck = String(
		await evaluate(`document.querySelectorAll('.template-memories .memory-row.removed').length`),
	);
	if (struck !== "1") fail(`removed rows: ${struck}, expected 1`);
	const afterRemove = String(await evaluate(`document.querySelector('.share-count').textContent`));
	console.log(`count after removing one: ${afterRemove}`);
	if (afterRemove !== "2 of 3 memories will be shared") fail(`count line is ${afterRemove}`);
	await evaluate(`(() => {
		const input = document.querySelector('#share-author');
		const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
		setter.call(input, 'Linh');
		input.dispatchEvent(new Event('input', { bubbles: true }));
	})()`);

	if (STALE) {
		// Re-stage under the open dialog: Publish must refuse, not publish a draft the person is no longer looking at.
		await bot.harness.commit(async (tx) => {
			const doc = await tx.doc(ShareDoc, "scout", "scout");
			if (!doc.draft) return;
			doc.draft = {
				...doc.draft,
				draftId: `d${doc.next}`,
				callId: "call_share_2",
				at: doc.draft.at + 1000,
				name: "Night Shift Editor v2",
			};
			doc.next += 1;
		}, BACKGROUND_CONTEXT);
		await evaluate(
			`[...document.querySelectorAll('.template-dialog .modal-actions button')].find((b) => b.textContent.trim() === 'Publish').click()`,
		);
		const said = String(
			await until(
				`[...document.querySelectorAll('.template-dialog .alert')].map((el) => el.textContent).find((text) => text.includes('draft changed')) ?? ''`,
				"the stale-draft message",
			),
		);
		console.log(`stale draft says: ${said}`);
		if (!said.includes("The draft changed — reopen it to see the latest"))
			fail(`the stale draft says ${said}`);
		const after = (await (
			await fetch(`${web.url}/api/bots/scout/share`, { headers: { Cookie: cookie } })
		).json()) as ShareState;
		if (after.published) fail("a stale Publish published something");
		console.log("OK: a stale draft refuses Publish and says why");
		await finish(web, cdp, chrome);
	}

	// Publish from the dialog: the server gets the removals, the author and the hash.
	await evaluate(
		`[...document.querySelectorAll('.template-dialog .modal-actions button')].find((b) => b.textContent.trim() === 'Publish').click()`,
	);
	await until(
		`[...document.querySelectorAll('.template-dialog .modal-actions button')].some((b) => b.textContent.trim() === 'Copy link')`,
		"the dialog to turn Published with Copy link",
	);
	const actions = String(
		await evaluate(
			`[...document.querySelectorAll('.template-dialog .modal-actions button')].map((el) => el.textContent.trim()).join('|')`,
		),
	);
	console.log(`dialog actions after Publish: ${actions}`);
	if (!actions.includes("Copy link")) fail(`no Copy link after Publish: ${actions}`);
	if (actions.includes("Publish")) fail(`the dialog still offers Publish: ${actions}`);

	// What the server kept: the link exists, and the draft it serves left the removed memory out.
	const state = (await (
		await fetch(`${web.url}/api/bots/scout/share`, { headers: { Cookie: cookie } })
	).json()) as ShareState;
	const published = state.published;
	console.log(`published: ${JSON.stringify(published)}`);
	if (!published?.url) fail("no link after Publish");
	if (published.memoryCount !== 2)
		fail(`the link carries ${published.memoryCount} memories, expected 2`);

	// Copy link: the clipboard write is stubbed (headless Chrome has no permission), and the toast follows.
	await evaluate(`(() => {
		window.__copied = undefined;
		navigator.clipboard.writeText = async (text) => { window.__copied = text; };
	})()`);
	await evaluate(
		`[...document.querySelectorAll('.template-dialog .modal-actions button')].find((b) => b.textContent.trim() === 'Copy link').click()`,
	);
	await until(`window.__copied`, "the clipboard write");
	const copied = String(await evaluate(`window.__copied`));
	console.log(`copied: ${copied}`);
	if (copied !== published.url) fail(`copied ${copied}, expected the link ${published.url}`);
	// The snapshot the link serves carries the author typed in the dialog and the two memories that stayed in.
	const doc = await bot.harness.snapshot(ShareDoc, "scout", BACKGROUND_CONTEXT);
	const snapshot = JSON.parse(doc?.published?.snapshot ?? "{}");
	console.log(`snapshot: author=${snapshot.author} memories=${snapshot.memories?.length}`);
	if (snapshot.author !== "Linh") fail(`the published author is ${snapshot.author}, expected Linh`);
	if (snapshot.memories?.length !== 2)
		fail(`the snapshot has ${snapshot.memories?.length} memories, expected 2`);
	const toast = String(
		await until(
			`[...document.querySelectorAll('.alert')].map((el) => el.textContent).find((text) => text.includes('copied')) ?? ''`,
			"the copied toast",
		),
	);
	console.log(`toast: ${toast}`);
	if (!toast.includes("Link has been copied to clipboard")) fail(`toast says ${toast}`);

	// A reload keeps it: the Share menu reads server state, not what this page remembered.
	await page("Page.reload", { ignoreCache: true });
	await sleep(500);
	await until(clickBot, "the sidebar row after a reload");
	await until(`Boolean(document.querySelector('.share-btn'))`, "the Share button after reload");
	await evaluate(`document.querySelector('.share-btn').click()`);
	const firstAfterReload = String(
		await until(
			`document.querySelector('.menu[role="menu"] button[role="menuitem"]')?.textContent ?? ''`,
			"the published Share menu after a reload",
		),
	);
	if (!firstAfterReload.includes("View template details"))
		fail(`after a reload the Share menu says ${firstAfterReload}`);
	console.log("after reload: Published");

	await page("Page.captureScreenshot").then(async (shot) => {
		const { writeFileSync } = await import("node:fs");
		writeFileSync("/tmp/share-card.png", Buffer.from(shot.data as string, "base64"));
	});

	console.log("OK: the share card works in headless Chrome");
	await finish(web, cdp, chrome);
}

/** Shut the check down cleanly (the browser, the server, the temp dirs), then end. */
async function finish(
	web: Awaited<ReturnType<typeof startWebServer>>,
	cdp: Cdp,
	chrome: ChildProcess,
): Promise<never> {
	await web.close();
	cdp.close();
	chrome.kill();
	// Chrome may still be writing its profile: a leftover temp dir is not a failure of the check.
	await sleep(300);
	rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	rmSync(dataDir, { recursive: true, force: true });
	process.exit(0);
}

/** A minimal CDP client over the browser's own WebSocket (Node's global WebSocket). */
type CdpResult = Record<string, unknown>;

class Cdp {
	private socket: WebSocket | undefined;
	private next = 0;
	private waiting = new Map<number, (value: CdpResult) => void>();
	private url: string;

	constructor(url: string) {
		this.url = url;
	}

	open(): Promise<void> {
		return new Promise((resolve, reject) => {
			const socket = new WebSocket(this.url);
			this.socket = socket;
			socket.addEventListener("open", () => resolve());
			socket.addEventListener("error", (event) => reject(event));
			socket.addEventListener("message", (event: MessageEvent) => {
				const message = JSON.parse(String(event.data)) as {
					id: number;
					result?: CdpResult;
					error?: unknown;
				};
				const waiter = this.waiting.get(message.id);
				if (waiter) {
					this.waiting.delete(message.id);
					waiter(message.result ?? { exceptionDetails: message.error });
				}
			});
		});
	}

	close(): void {
		this.socket?.close();
	}

	send(method: string, params?: unknown, sessionId?: string): Promise<CdpResult> {
		if (!this.socket) return Promise.reject(new Error("not open"));
		const id = ++this.next;
		return new Promise((resolve) => {
			this.waiting.set(id, resolve);
			this.socket?.send(JSON.stringify({ id, method, params, sessionId }));
		});
	}
}

await main();
