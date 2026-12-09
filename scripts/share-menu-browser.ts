// A headless Chrome check of the chat header's Share menu (docs/share-plan.md slice S6, docs/tool-model-redesign.md
// Slice 3), run by hand: a real server, real clicks. Share → one item before anything is published → "Create a copy"
// calls `POST /api/bots/:slug/share/stage` directly and opens the review/publish dialog (zero chat message / LLM turn)
// → Publish from the dialog → Share now offers Grok's three → View template details → Delete template asks first
// (Cancel focused, Esc cancels, nothing deleted) → Delete template turns the link off with a toast → Create a copy &
// Publish again → Update template opens the staging dialog with "Update link" (keeps the same linkId).
// Not part of `npm test` (it needs a browser and takes a few seconds); prints what it saw and exits non-zero on the
// first failed expectation.
//
//   node scripts/share-menu-browser.ts
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { botBySlug, createBot } from "../src/core/bots.ts";
import { BotMemoryDoc } from "../src/core/memory.ts";
import { startWebServer } from "../src/web/app.ts";
import { Auth, loadOwnerKey } from "../src/web/auth.ts";
import { SessionStore } from "../src/web/session-store.ts";
import { openFauxBot } from "../test/helpers/faux-bot.ts";
import type { ShareState } from "../web/src/share-state.ts";
import { spawnChrome, waitForChromePort } from "./chrome.ts";

const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-chrome-share-menu-"));
const profile = mkdtempSync(path.join(os.tmpdir(), "pibot-chrome-profile-"));
const NOTES = ["Review a pull request: read the diff, then the tests.", "Never suggest em dashes."];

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
		publicUrl: "https://bots.example.com",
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

	await page("Network.enable");
	await page("Network.setCookie", {
		name: cookie.split("=")[0],
		value: cookie.split("=").slice(1).join("="),
		domain: "127.0.0.1",
		path: "/",
	});
	await page("Page.enable");
	await page("Emulation.setDeviceMetricsOverride", {
		width: 1280,
		height: 900,
		deviceScaleFactor: 2,
		mobile: false,
	});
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

	const until = async (expression: string, what: string, timeoutMs = 20_000): Promise<unknown> => {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const value = await evaluate(expression);
			if (value) return value;
			await sleep(100);
		}
		const body = await evaluate("document.querySelector('.chat')?.textContent?.slice(0, 800)");
		return fail(`timed out waiting for ${what}; chat: ${String(body)}`);
	};

	const clickBot = `(() => {
		const row = [...document.querySelectorAll('.sidebar button')].find((b) => b.textContent.includes('Scout'));
		if (!row) return false;
		row.click();
		return true;
	})()`;
	await until(clickBot, "the sidebar row");

	// Share is in a bot's chat header, at the right end.
	const headerButtons = String(
		await evaluate(
			`[...document.querySelectorAll('.chat-head button')].map((el) => el.textContent.trim()).join('|')`,
		),
	);
	console.log(`header buttons: ${headerButtons}`);
	if (!headerButtons.includes("Share")) fail(`no Share in the header: ${headerButtons}`);

	/** The menu's items, in order: label and second line. */
	const menuRows = `(() => [...document.querySelectorAll('.menu[role="menu"] button[role="menuitem"]')].map((b) => b.textContent.trim()).join('|'))()`;
	const openShare = `document.querySelector('.chat-head .share-btn').click()`;

	// Nothing staged, nothing published: exactly one item, with its second line.
	await evaluate(openShare);
	await until(
		`document.querySelectorAll('.menu[role="menu"] button[role="menuitem"]').length > 0`,
		"the menu",
	);
	let rows = String(await evaluate(menuRows));
	console.log(`menu, nothing published: ${rows}`);
	if (rows !== "Create a copyShare a template link")
		fail(`the menu before publishing says: ${rows}`);

	// "Create a copy" calls POST /api/bots/scout/share/stage directly (zero chat turn) and opens the review/publish dialog.
	await evaluate(
		`[...document.querySelectorAll('.menu[role="menu"] button[role="menuitem"]')][0].click()`,
	);
	await until(`!document.querySelector('.menu[role="menu"]')`, "the menu to close after the press");
	await until(`Boolean(document.querySelector('.template-dialog'))`, "the staging review dialog");
	const stagedPublish = String(
		await until(
			`[...document.querySelectorAll('.template-dialog .modal-actions button')].map((b) => b.textContent.trim()).find((t) => t === 'Publish') ?? ''`,
			"the Publish button in the staging dialog",
		),
	);
	console.log(`staging dialog action: ${stagedPublish}`);
	// Esc closes the staging dialog without publishing; the Share menu still offers only "Create a copy".
	await pressEscape();
	await until(`!document.querySelector('.template-dialog')`, "the staging dialog to close on Esc");
	await evaluate(openShare);
	await until(
		`document.querySelectorAll('.menu[role="menu"] button[role="menuitem"]').length > 0`,
		"the menu",
	);
	rows = String(await evaluate(menuRows));
	if (rows !== "Create a copyShare a template link")
		fail(`a staged draft changed the menu: ${rows}`);
	// Re-open staging dialog and press Publish.
	await evaluate(
		`[...document.querySelectorAll('.menu[role="menu"] button[role="menuitem"]')][0].click()`,
	);
	await until(
		`Boolean(document.querySelector('.template-dialog'))`,
		"the staging dialog to reopen",
	);
	await evaluate(
		`[...document.querySelectorAll('.template-dialog .modal-actions button')].find((b) => b.textContent.trim() === 'Publish').click()`,
	);
	await until(
		`[...document.querySelectorAll('.template-dialog .modal-actions button')].some((b) => b.textContent.trim() === 'Copy link')`,
		"the dialog to turn Published with Copy link",
	);
	await pressEscape();
	await until(`!document.querySelector('.template-dialog')`, "the published dialog to close");

	// Now Grok's three, in order.
	await evaluate(openShare);
	await until(
		`document.querySelectorAll('.menu[role="menu"] button[role="menuitem"]').length > 0`,
		"the menu",
	);
	rows = String(await evaluate(menuRows));
	console.log(`menu, published: ${rows}`);
	const wanted = [
		"View template detailsSee the shared copy",
		"Update templateSync your latest changes",
		"Delete templateTurn off the public link",
	].join("|");
	if (rows !== wanted) fail(`the published menu says: ${rows}`);
	const danger = await evaluate(
		`[...document.querySelectorAll('.menu[role="menu"] button[role="menuitem"]')].map((b) => b.classList.contains('danger-item'))`,
	);
	if (JSON.stringify(danger) !== JSON.stringify([false, false, true]))
		fail(`the destructive item: ${JSON.stringify(danger)}`);

	// View template details: the published name, the count and Copy link in the footer.
	await evaluate(
		`[...document.querySelectorAll('.menu[role="menu"] button[role="menuitem"]')][0].click()`,
	);
	await until(`Boolean(document.querySelector('.template-dialog'))`, "the details dialog");
	const count = String(await evaluate(`document.querySelector('.share-count')?.textContent`));
	console.log(`details count: ${count}`);
	if (count !== "2 memories in the shared copy") fail(`the details count says: ${count}`);
	const footer = String(
		await evaluate(
			`[...document.querySelectorAll('.template-dialog .modal-actions button')].map((b) => b.textContent.trim()).join('|')`,
		),
	);
	if (footer !== "Close|Copy link") fail(`the details footer says: ${footer}`);
	await pressEscape();
	await until(`!document.querySelector('.template-dialog')`, "the details dialog to close");

	// Delete template: a confirmation, Cancel focused first, Esc cancels, and NOTHING is deleted by either.
	await evaluate(openShare);
	await until(
		`document.querySelectorAll('.menu[role="menu"] button[role="menuitem"]').length > 0`,
		"the menu",
	);
	await evaluate(
		`[...document.querySelectorAll('.menu[role="menu"] button[role="menuitem"]')][2].click()`,
	);
	await until(
		`Boolean(document.querySelector('[aria-labelledby="share-delete-title"]'))`,
		"the delete dialog",
	);
	const focused = String(await evaluate(`document.activeElement?.textContent?.trim()`));
	console.log(`delete dialog, focus on: ${focused}`);
	if (focused !== "Cancel") fail(`the focus starts on ${focused}`);
	await pressEscape();
	await until(`!document.querySelector('[aria-labelledby="share-delete-title"]')`, "Esc to cancel");
	let state = (await (
		await fetch(`${web.url}/api/bots/scout/share`, { headers: { Cookie: cookie } })
	).json()) as ShareState;
	if (!state.published) fail("Cancel/Esc deleted the link");

	// The confirmed press: Delete template, then the toast, then the menu is back to one item.
	await evaluate(openShare);
	await until(
		`document.querySelectorAll('.menu[role="menu"] button[role="menuitem"]').length > 0`,
		"the menu",
	);
	await evaluate(
		`[...document.querySelectorAll('.menu[role="menu"] button[role="menuitem"]')][2].click()`,
	);
	await until(
		`Boolean(document.querySelector('[aria-labelledby="share-delete-title"]'))`,
		"the delete dialog",
	);
	await evaluate(
		`[...document.querySelectorAll('[aria-labelledby="share-delete-title"] .modal-actions button')].find((b) => b.textContent.trim() === 'Delete template').click()`,
	);
	const toast = String(
		await until(
			`[...document.querySelectorAll('.alert')].map((el) => el.textContent).find((text) => text.includes('Template deleted')) ?? ''`,
			"the deleted toast",
		),
	);
	console.log(`toast: ${toast}`);
	state = (await (
		await fetch(`${web.url}/api/bots/scout/share`, { headers: { Cookie: cookie } })
	).json()) as ShareState;
	if (state.published) fail("the link is still published after Delete template");

	// After Delete, the menu is back to one item ("Create a copy"). Publish again, then test "Update template".
	await evaluate(openShare);
	await until(
		`document.querySelectorAll('.menu[role="menu"] button[role="menuitem"]').length > 0`,
		"the menu",
	);
	rows = String(await evaluate(menuRows));
	if (rows !== "Create a copyShare a template link") fail(`after a delete the menu says: ${rows}`);
	await evaluate(
		`[...document.querySelectorAll('.menu[role="menu"] button[role="menuitem"]')][0].click()`,
	);
	await until(
		`Boolean(document.querySelector('.template-dialog'))`,
		"the staging dialog after delete",
	);
	await evaluate(
		`[...document.querySelectorAll('.template-dialog .modal-actions button')].find((b) => b.textContent.trim() === 'Publish').click()`,
	);
	await until(
		`[...document.querySelectorAll('.template-dialog .modal-actions button')].some((b) => b.textContent.trim() === 'Copy link')`,
		"the dialog to turn Published again",
	);
	await pressEscape();
	await until(`!document.querySelector('.template-dialog')`, "the published dialog to close");

	// Update template: re-stages directly and opens the dialog with "Update link" (not Publish).
	state = (await (
		await fetch(`${web.url}/api/bots/scout/share`, { headers: { Cookie: cookie } })
	).json()) as ShareState;
	const before = state.published?.linkId;
	console.log(`before Update link: linkId ${before}`);
	await evaluate(openShare);
	await until(
		`document.querySelectorAll('.menu[role="menu"] button[role="menuitem"]').length > 0`,
		"the menu",
	);
	await evaluate(
		`[...document.querySelectorAll('.menu[role="menu"] button[role="menuitem"]')][1].click()`,
	);
	await until(`Boolean(document.querySelector('.template-dialog'))`, "the update staging dialog");
	const updateLink = String(
		await until(
			`[...document.querySelectorAll('.template-dialog .modal-actions button')].map((b) => b.textContent.trim()).find((text) => text === 'Update link') ?? ''`,
			"the Update link button",
		),
	);
	console.log(`dialog action: ${updateLink}`);
	const anyPublish = await evaluate(
		`[...document.querySelectorAll('.template-dialog .modal-actions button')].some((b) => b.textContent.trim() === 'Publish')`,
	);
	if (anyPublish === true) fail("the update dialog still offers Publish while a link is live");

	// Update link: PUT …/share, keeping the same linkId (D4).
	await evaluate(
		`[...document.querySelectorAll('.template-dialog .modal-actions button')].find((b) => b.textContent.trim() === 'Update link').click()`,
	);
	await until(
		`[...document.querySelectorAll('.template-dialog .modal-actions button')].some((b) => b.textContent.trim() === 'Copy link')`,
		"the dialog to turn Published after Update link",
	);
	state = (await (
		await fetch(`${web.url}/api/bots/scout/share`, { headers: { Cookie: cookie } })
	).json()) as ShareState;
	console.log(
		`after Update link: linkId ${state.published?.linkId}, updatedAt ${state.published?.updatedAt}`,
	);
	if (state.published?.linkId !== before) fail("Update link made a new link id");

	await page("Page.captureScreenshot").then(async (shot) => {
		const { writeFileSync } = await import("node:fs");
		writeFileSync("/tmp/share-menu.png", Buffer.from(shot.data as string, "base64"));
	});

	console.log("OK: the header Share menu works in headless Chrome");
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
	await sleep(300);
	rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	rmSync(dataDir, { recursive: true, force: true });
	process.exit(0);
}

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
