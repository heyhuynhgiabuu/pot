// A real-Chrome check of the Connect apps dialog (docs/connectors-design.md slice 5a), run by hand: a REAL pi-bot web
// server, and the standalone MCP server under scripts/ as a child process over real HTTP on 127.0.0.1 behind a bearer
// token. Nothing stands in for the wire or for the UI: Chrome drives the served app.
//
// What it does, in order, and what it prints (every line is one `ok`/`FAIL`; the count at the end is the number of them):
//   1. the sidebar's "Connect apps" pill opens the dialog: the app catalog is listed (one row per preset, each with Connect), the summary says "0 connected";
//   2. "Add a custom connector" → name, address, a sign-in token → Add: the address is refused as an IP literal, the tick
//      and its warning appear, ticking it and adding again creates the row as "Needs credential";
//   3. Connect → the detail view (the focus lands on its heading): the app, its Accounts (Default account), the key form
//      (a password field, EMPTY: the value is never prefilled), the tools ("Add its key above …"), Remove behind a confirm;
//   4. the key is typed and saved → "Stored.", the field empty again (the secret is not in the page and not in the DOM),
//      the state turns "Connected" and the tools are listed, Reads and Writes;
//   5. "N connected ›" → "Manage plugins and skills" → Installed, with the green state; back returns to the LIST (the
//      app was opened from the list), and the search box switches to the search view and Clear returns;
//   6. Remove this app… → the confirm takes the focus on Cancel, Esc closes only the confirm, Cancel puts the focus back
//      on the button that asked; the second Remove empties the list (the focus lands on Close) and the server agrees;
//   7. 1280px and 375px: screenshots, no horizontal scroll on the dialog or the page, and the touch controls are 44px
//      tall at 375px.
// Cleanup is unconditional: Chrome and the MCP server are spawned inside the try and killed in the outer `finally` (SIGTERM,
// then SIGKILL when a timeout passes), SIGINT/SIGTERM do the same, and every CDP call has its own timeout — a hang fails
// the run instead of hanging it. Exits non-zero on the first failure.
//
//   node scripts/connect-apps-browser.ts
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { setBotConnectors } from "../src/core/bots.ts";
import { CONNECTOR_PRESETS } from "../src/shared/connector-presets.ts";
import { startWebServer } from "../src/web/app.ts";
import { Auth, loadOwnerKey } from "../src/web/auth.ts";
import { SessionStore } from "../src/web/session-store.ts";
import { openFauxBot } from "../test/helpers/faux-bot.ts";
import { buildUi } from "./build-ui.ts";
import { spawnChrome, waitForChromePort } from "./chrome.ts";

const repo = path.resolve(import.meta.dirname, "..");
/** The bearer token of the local MCP server: known to the test and the vault, and to nothing on screen. */
const TOKEN = "browser-check-token-4d21-NEVER-ON-SCREEN";
const shots = "/tmp/pibot-connect";
const pillShots = "/tmp/pibot-pill";
const fanShots = "/tmp/pibot-fan";
const infoShots = "/tmp/pibot-info";
const mcardShots = "/tmp/pibot-mcard";
const toolsShots = "/tmp/pibot-tools";
const levelShots = "/tmp/pibot-levels";
/** No single CDP call may wait longer than this: a wedged browser fails the run instead of hanging it. */
const CDP_TIMEOUT_MS = 20_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const dirs: string[] = [];
/** Every child this run started, killed in the outer `finally` whatever happened. */
const children: { name: string; child: ReturnType<typeof spawn> }[] = [];
let failed = false;
let leaving = false;
let checksPassed = 0;
let checksTotal = 0;

function expect(ok: boolean, what: string): void {
	checksTotal += 1;
	if (ok) checksPassed += 1;
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (!ok) failed = true;
}

/** Wait for a child to exit, or say it did not in time. */
async function exited(child: ReturnType<typeof spawn>, ms: number): Promise<boolean> {
	if (child.exitCode !== null || child.signalCode !== null) return true;
	return await new Promise<boolean>((resolve) => {
		const timer = setTimeout(() => resolve(false), ms);
		child.once("exit", () => {
			clearTimeout(timer);
			resolve(true);
		});
	});
}

/**
 * Stop a child: SIGTERM, a moment for it to go, then SIGKILL. `exitCode === null` is the only case where waiting for
 * `exit` makes sense — a child that already went would never emit it again, and awaiting it is how a cleanup hangs.
 */
async function kill(name: string, child: ReturnType<typeof spawn> | undefined): Promise<void> {
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	child.kill("SIGTERM");
	if (await exited(child, 3000)) {
		console.log(`     ${name} stopped`);
		return;
	}
	console.log(`     ${name} did not stop in time: SIGKILL`);
	child.kill("SIGKILL");
	if (!(await exited(child, 3000))) console.log(`     ${name} still not gone (giving up on it)`);
}

/** Everything this run made, in one place: the processes first (they hold the directories), then the directories. */
async function cleanup(): Promise<void> {
	for (const { name, child } of children.reverse()) await kill(name, child);
	for (const dir of dirs) {
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		} catch {}
	}
}

/**
 * A signal in the middle of the run: stop everything and leave. Without this the children outlive the check whenever it
 * is interrupted, and the next run finds a temp directory in use.
 */
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, () => {
		if (leaving) return;
		leaving = true;
		console.log(`\n${signal}: stopping the check`);
		void cleanup().then(() => process.exit(130));
	});
}

type CdpReply = {
	data?: string;
	result?: { value?: unknown; data?: string };
	exceptionDetails?: unknown;
	targetId?: string;
	sessionId?: string;
	identifier?: string;
};

/** Wait for the MCP server's URL file (it writes it once listening) and return the endpoint. */
async function waitForUrl(file: string, server: ReturnType<typeof spawn>): Promise<string> {
	for (let attempt = 0; attempt < 600; attempt += 1) {
		if (existsSync(file)) {
			const text = readFileSync(file, "utf8").trim();
			if (text !== "") return text;
		}
		if (server.exitCode !== null) throw new Error(`the MCP server exited with ${server.exitCode}`);
		await sleep(25);
	}
	throw new Error("the MCP server never reported its URL");
}

async function main(): Promise<void> {
	const uiDir = mkdtempSync(path.join(os.tmpdir(), "pibot-connect-ui-"));
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-connect-data-"));
	const profile = mkdtempSync(path.join(os.tmpdir(), "pibot-connect-profile-"));
	const runDir = mkdtempSync(path.join(os.tmpdir(), "pibot-connect-run-"));
	dirs.push(uiDir, dataDir, profile, runDir);
	mkdirSync(shots, { recursive: true });
	mkdirSync(pillShots, { recursive: true });
	mkdirSync(fanShots, { recursive: true });
	mkdirSync(infoShots, { recursive: true });
	mkdirSync(mcardShots, { recursive: true });
	mkdirSync(toolsShots, { recursive: true });
	mkdirSync(levelShots, { recursive: true });
	await buildUi(uiDir);

	// Everything that starts a process or opens a port is inside this try: a failure at any point below still ends in the
	// same `finally`, which is what makes the cleanup unconditional.
	let bot: Awaited<ReturnType<typeof openFauxBot>> | undefined;
	let web: Awaited<ReturnType<typeof startWebServer>> | undefined;
	let mcpErr = "";
	try {
		const urlFile = path.join(runDir, "mcp.url");
		const mcp = spawn(
			process.execPath,
			[
				path.join(repo, "scripts", "connectors-mcp-server.ts"),
				"--port",
				"0",
				"--token",
				TOKEN,
				"--notes",
				path.join(runDir, "notes"),
				"--url-file",
				urlFile,
			],
			{ cwd: repo, stdio: ["ignore", "pipe", "pipe"] },
		);
		children.push({ name: "the MCP server", child: mcp });
		mcp.stderr?.setEncoding("utf8");
		mcp.stderr?.on("data", (chunk: string) => {
			mcpErr += chunk;
		});
		const mcpUrl = await waitForUrl(urlFile, mcp);

		bot = await openFauxBot(dataDir, {
			connectors: {
				fetch: async (input, init) => {
					const url = String(input);
					if (
						url.startsWith("https://ai.todoist.net/") ||
						url.startsWith("https://mcp.notion.com/") ||
						url.startsWith("https://mcp.linear.app/")
					)
						return fetch(mcpUrl, init);
					return fetch(input, init);
				},
			},
		});
		web = await startWebServer({
			bot,
			auth: new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir)),
			host: "127.0.0.1",
			port: 0,
			uiDir,
			log: () => {},
		});
		const chrome = spawnChrome(profile);
		children.push({ name: "Chrome", child: chrome });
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
		const waiting = new Map<number, (value: CdpReply) => void>();
		socket.addEventListener("message", (event: MessageEvent) => {
			const message = JSON.parse(String(event.data)) as {
				id?: number;
				result?: CdpReply;
				error?: unknown;
			};
			if (message.id !== undefined)
				waiting.get(message.id)?.(message.result ?? { exceptionDetails: message.error });
		});
		/**
		 * One CDP call, with its own timeout: a wedged browser (a renderer stuck on a page that never loads, a socket that
		 * answered nothing) fails the run with the method's name instead of leaving it hanging for ever.
		 */
		const send = (method: string, params?: unknown, sessionId?: string): Promise<CdpReply> => {
			const id = ++next;
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					waiting.delete(id);
					reject(new Error(`CDP ${method} did not answer in ${CDP_TIMEOUT_MS}ms`));
				}, CDP_TIMEOUT_MS);
				waiting.set(id, (value) => {
					clearTimeout(timer);
					resolve(value);
				});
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

		/** The window's size and mobile viewport (375px triggers `@media (hover: none), (max-width: 767px)` via width;
		 * avoid `Emulation.setTouchEmulationEnabled(false)`, which resets `--blink-settings` hover/pointer on headless Linux). */
		const resize = async (width: number, height: number, touch: boolean): Promise<void> => {
			await page("Emulation.setDeviceMetricsOverride", {
				width,
				height,
				deviceScaleFactor: width < 768 ? 3 : 2,
				mobile: touch,
			});
		};

		/** Load the app afresh and wait until `selector` is on screen. */
		const open = async (selector: string, hash = ""): Promise<void> => {
			if (web === undefined) throw new Error("the web server is not running");
			if (String(await evaluate("location.href")).startsWith(web.url)) {
				await evaluate(`history.replaceState(null, "", ${JSON.stringify(`/${hash}`)})`);
				await page("Page.reload", { ignoreCache: true });
			} else {
				await page("Page.navigate", { url: `${web.url}/${hash}` });
			}
			for (let i = 0; i < 150; i++) {
				await sleep(100);
				if (await evaluate(`document.querySelector(${JSON.stringify(selector)}) !== null`)) {
					await sleep(350); // the dialog's opening animation scales it: measure it at rest
					return;
				}
			}
			throw new Error(`${selector} never appeared`);
		};
		const until = async (expression: string, what: string, timeoutMs = 20_000): Promise<void> => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				if (await evaluate(expression)) return;
				await sleep(100);
			}
			const seen = await evaluate(
				"document.querySelector('.connect-apps')?.innerText?.slice(0, 800) ?? 'no dialog'",
			);
			throw new Error(`timed out waiting for ${what}; the dialog says: ${String(seen)}`);
		};
		const text = (selector: string): Promise<string> =>
			evaluate(
				`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.innerText : ""; })()`,
			) as Promise<string>;
		const click = async (selector: string): Promise<void> => {
			await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
			await sleep(150);
		};
		/** Click the button whose text is `label`, within `within` (a CSS selector). */
		const clickText = async (within: string, label: string): Promise<void> => {
			const ok = await evaluate(
				`(() => { const wanted = ${JSON.stringify(label)}; const el = [...document.querySelectorAll(${JSON.stringify(`${within} button`)})].find((b) => b.textContent.trim() === wanted); if (!el) return false; el.click(); return true; })()`,
			);
			if (!ok)
				throw new Error(
					`no "${label}" button in ${within}: ${String(await evaluate(`[...document.querySelectorAll('${within} button')].map((b) => b.textContent.trim()).join('|')`))}`,
				);
			await sleep(150);
		};
		/** Type into a field the way a person does: the value, then the input event React listens for. */
		const fill = async (selector: string, value: string): Promise<void> => {
			const found = (await evaluate(
				`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; setter.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event("input", { bubbles: true })); el.focus(); return true; })()`,
			)) as boolean;
			if (!found)
				throw new Error(
					`no ${selector} to type into; the dialog says: ${String(await text(".connect-apps"))}`,
				);
			await sleep(120);
		};
		/**
		 * What has the focus, as the shortest thing that names it: its id when it has one, else its tag and classes —
		 * enough for an `expect` to say which control the app moved the focus to.
		 */
		const active = (): Promise<string> =>
			evaluate(
				`(() => { const el = document.activeElement; if (!el) return "none"; if (el.id) return "#" + el.id; return el.tagName.toLowerCase() + (el.className ? "." + String(el.className).trim().split(/\\s+/).join(".") : ""); })()`,
			) as Promise<string>;
		const noSideScroll = async (what: string): Promise<void> => {
			const seen = (await evaluate(
				`(() => { const d = document.documentElement; const dialog = document.querySelector(".connect-apps"); return { ok: d.scrollWidth <= window.innerWidth + 1, width: d.scrollWidth, view: window.innerWidth, dialog: dialog ? dialog.scrollWidth <= dialog.clientWidth + 1 : true }; })()`,
			)) as { ok: boolean; width: number; view: number; dialog: boolean };
			expect(seen.ok, `${what}: the page does not scroll sideways (${seen.width} <= ${seen.view})`);
			expect(seen.dialog, `${what}: the dialog does not scroll sideways`);
		};
		const summaryMatchesConnectedRows = async (what: string): Promise<void> => {
			const seen = (await evaluate(
				`(() => {
					const rows = [...document.querySelectorAll(".connect-rows .connect-row .connect-state")];
					const connectedRows = rows.filter((el) => el.textContent?.trim() === "Connected").length;
					const summary = document.querySelector(".connect-apps .connected-count")?.textContent?.trim() ?? "";
					return { connectedRows, summary };
				})()`,
			)) as { connectedRows: number; summary: string };
			expect(
				seen.summary === `${seen.connectedRows} connected`,
				`${what}: summary "${seen.summary}" equals ${seen.connectedRows} row(s) reading Connected`,
			);
		};
		const screenshot = async (name: string, dir = shots): Promise<void> => {
			const shot = await page("Page.captureScreenshot", { format: "png" });
			const data = shot.data;
			if (typeof data !== "string" || data === "") throw new Error("no screenshot data");
			writeFileSync(path.join(dir, name), Buffer.from(data, "base64"));
			console.log(`     screenshot ${path.join(dir, name)}`);
		};
		const isTransparentBg = (bg: string): boolean =>
			bg === "rgba(0, 0, 0, 0)" || bg === "transparent";
		const rowBg = (selector: string): Promise<string> =>
			evaluate(
				`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? getComputedStyle(el).backgroundColor : ""; })()`,
			) as Promise<string>;
		const hover = async (selector: string): Promise<void> => {
			const box = (await evaluate(
				`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
			)) as { x: number; y: number } | null;
			if (!box) throw new Error(`no element to hover: ${selector}`);
			await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
			await sleep(180);
		};
		const unhover = async (): Promise<void> => {
			await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
			await sleep(180);
		};
		const setTheme = async (theme: "light" | "dark" | undefined): Promise<void> => {
			await evaluate(
				theme === undefined
					? `delete document.documentElement.dataset.theme`
					: `document.documentElement.dataset.theme = ${JSON.stringify(theme)}`,
			);
			await sleep(100);
		};
		const moveMouse = async (x: number, y: number): Promise<void> => {
			await page("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
		};
		const pillFanSnapshot = async () =>
			(await evaluate(
				`(() => {
					const pill = document.querySelector(".connect-pill");
					if (!pill) return null;
					const rect = pill.getBoundingClientRect();
					const words = pill.querySelector(":scope > span:first-child");
					const icons = [...pill.querySelectorAll(".icon-stack .connector-icon")];
					return {
						width: rect.width,
						height: rect.height,
						left: rect.left,
						right: rect.right,
						scrollW: pill.scrollWidth,
						clientW: pill.clientWidth,
						wordsUncut: Boolean(words && words.scrollWidth <= words.clientWidth && words.textContent === "Connect apps"),
						wordsRight: words ? words.getBoundingClientRect().right : 0,
						iconTransforms: icons.map((el) => getComputedStyle(el).transform),
						iconRects: icons.map((el) => {
							const r = el.getBoundingClientRect();
							return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
						}),
					};
				})()`,
			)) as {
				width: number;
				height: number;
				left: number;
				right: number;
				scrollW: number;
				clientW: number;
				wordsUncut: boolean;
				wordsRight: number;
				iconTransforms: string[];
				iconRects: { left: number; right: number; top: number; bottom: number }[];
			} | null;
		const assertStickySearchAndClose = async (what: string): Promise<void> => {
			const seen = (await evaluate(
				`(() => {
					const dialog = document.querySelector(".connect-apps");
					const search = document.querySelector("#connect-search");
					const close = document.querySelector(".connect-head button.ghost.icon-btn:last-of-type");
					if (!dialog || !search || !close) return { ok: false, reason: "missing element" };
					dialog.scrollTop = dialog.scrollHeight;
					const dRect = dialog.getBoundingClientRect();
					const sRect = search.getBoundingClientRect();
					const cRect = close.getBoundingClientRect();
					const sHit = document.elementFromPoint(sRect.left + sRect.width / 2, sRect.top + sRect.height / 2);
					const cHit = document.elementFromPoint(cRect.left + cRect.width / 2, cRect.top + cRect.height / 2);
					return {
						ok: true,
						scrolled: dialog.scrollTop > 0,
						searchInTop: sRect.top >= dRect.top - 1 && sRect.bottom <= dRect.top + 110,
						closeInTop: cRect.top >= dRect.top - 1 && cRect.bottom <= dRect.top + 110,
						searchClickable: sHit === search || search.contains(sHit) || sHit?.closest?.(".connect-search-field") !== null,
						closeClickable: cHit === close || close.contains(cHit),
						scrollTop: dialog.scrollTop,
					};
				})()`,
			)) as {
				ok: boolean;
				scrolled?: boolean;
				searchInTop?: boolean;
				closeInTop?: boolean;
				searchClickable?: boolean;
				closeClickable?: boolean;
				scrollTop?: number;
			};
			expect(seen.ok && seen.scrolled === true, `${what}: list scrolled (${seen.scrollTop}px)`);
			expect(
				seen.searchInTop === true && seen.searchClickable === true,
				`${what}: search field stays pinned in top bar and clickable`,
			);
			expect(
				seen.closeInTop === true && seen.closeClickable === true,
				`${what}: Close button stays pinned in top bar and clickable`,
			);
		};

		const verifyTodoistInformation = async (
			connectedState: boolean,
			tag: string,
		): Promise<void> => {
			await click(".connect-row[data-app-id='todoist'] button");
			await until(
				`document.querySelector('[aria-labelledby="app-info-todoist"]') !== null`,
				`Todoist Information card (${tag})`,
			);
			if (connectedState) {
				await until(
					`document.querySelectorAll('[aria-labelledby="app-info-todoist"] .info-row').length === 5`,
					`Todoist live tools row (${tag})`,
				);
			}
			const middleSelector = connectedState
				? '[aria-labelledby="app-tool-permissions-todoist"]'
				: '[aria-labelledby="app-tools-todoist"]';
			const info = (await evaluate(
				`(() => {
					const card = document.querySelector('[aria-labelledby="app-info-todoist"]');
					const accounts = document.querySelector('[aria-labelledby="app-accounts-todoist"]');
					const tools = document.querySelector(${JSON.stringify(middleSelector)});
					const dialog = document.querySelector(".connect-apps");
					if (!card || !dialog) return null;
					const rows = [...card.querySelectorAll(".info-row")].map((row) => [
						row.querySelector("dt")?.textContent?.trim() ?? "",
						row.querySelector("dd")?.textContent?.trim() ?? "",
					]);
					const link = card.querySelector("a");
					const allCards = [...dialog.querySelectorAll("section.connect-card")];
					return {
						rows,
						isBottomCard: allCards.at(-1) === card,
						afterTools: Boolean(tools && accounts && (accounts.compareDocumentPosition(tools) & Node.DOCUMENT_POSITION_FOLLOWING) && (tools.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING)),
						linkText: link?.textContent?.trim() ?? "",
						linkHref: link?.getAttribute("href") ?? "",
						linkTarget: link?.getAttribute("target") ?? "",
						linkRel: link?.getAttribute("rel") ?? "",
						stateText: dialog.querySelector(".app-head .connect-state")?.textContent?.trim() ?? "",
						hasForbidden: /Availability|Capabilities|ai\\.todoist\\.net/.test(card.innerHTML),
					};
				})()`,
			)) as {
				rows: [string, string][];
				isBottomCard: boolean;
				afterTools: boolean;
				linkText: string;
				linkHref: string;
				linkTarget: string;
				linkRel: string;
				stateText: string;
				hasForbidden: boolean;
			} | null;
			expect(info !== null, `${tag}: Information card rendered`);
			if (info) {
				expect(
					info.isBottomCard && info.afterTools,
					`${tag}: Information is at the bottom after Accounts and tools`,
				);
				const expectedRows = connectedState
					? [
							["Developer", "Doist"],
							["Category", "Productivity"],
							["Website", "todoist.com"],
							["Access", "Can change data"],
							["Tools", "4 write"],
						]
					: [
							["Developer", "Doist"],
							["Category", "Productivity"],
							["Website", "todoist.com"],
							["Access", "Can change data"],
						];
				expect(
					JSON.stringify(info.rows) === JSON.stringify(expectedRows),
					`${tag}: Information rows match expected (${JSON.stringify(info.rows)})`,
				);
				expect(
					info.linkText === "todoist.com" &&
						info.linkHref === "https://todoist.com" &&
						info.linkTarget === "_blank" &&
						info.linkRel === "noopener noreferrer",
					`${tag}: Website link has bare host and safe external attributes`,
				);
				expect(
					connectedState ? info.stateText === "Connected" : info.stateText === "Not connected",
					`${tag}: app state reads ${connectedState ? "Connected" : "Not connected"}`,
				);
				expect(!info.hasForbidden, `${tag}: no Availability, Capabilities, or MCP URL`);
			}
			// Scroll Information card into view and capture 1280 and 375 in light and dark themes.
			await evaluate(
				`document.querySelector('[aria-labelledby="app-info-todoist"]')?.scrollIntoView({ block: "end" })`,
			);
			await sleep(100);
			await setTheme("light");
			await noSideScroll(`1280px ${tag} light`);
			await screenshot(`1280-${tag}-light.png`, infoShots);
			await setTheme("dark");
			await noSideScroll(`1280px ${tag} dark`);
			await screenshot(`1280-${tag}-dark.png`, infoShots);

			await resize(375, 812, true);
			await evaluate(
				`document.querySelector('[aria-labelledby="app-info-todoist"]')?.scrollIntoView({ block: "end" })`,
			);
			await sleep(100);
			await setTheme("light");
			await noSideScroll(`375px ${tag} light`);
			await screenshot(`375-${tag}-light.png`, infoShots);
			await setTheme("dark");
			await noSideScroll(`375px ${tag} dark`);
			await screenshot(`375-${tag}-dark.png`, infoShots);

			await setTheme(undefined);
			await resize(1280, 900, false);
			await click(".back-arrow");
			await until(
				`document.querySelector(".connect-rows.presets") !== null`,
				`back to list after ${tag}`,
			);
		};

		await resize(1280, 900, false);
		// Sign in through the one-time link, then load the app.
		if (web === undefined) throw new Error("the web server is not running");
		await page("Page.navigate", { url: web.signinUrl() });
		await sleep(800);
		await open(".composer textarea");

		// ── 1. the pill opens the dialog on an empty list ──
		await click(".connect-pill");
		await until(`document.querySelector(".connect-apps") !== null`, "the Connect apps dialog");
		// The app catalog (docs/app-catalog-design.md PR A): one row per preset, "Not connected", each with a Connect button (it opens the app's page);
		// "No apps yet" is not said over it.
		await until(
			`document.querySelectorAll(".connect-rows.presets .connect-row").length === ${CONNECTOR_PRESETS.length}`,
			"the app catalog on an empty list",
		);
		expect(
			(await evaluate(
				`[...document.querySelectorAll(".connect-rows.presets .connect-state")].every((el) => el.textContent?.trim() === "Not connected")`,
			)) === true,
			"each catalog app carries sr-only Not connected for assistive tech",
		);
		expect(
			(await evaluate(
				`[...document.querySelectorAll(".connect-rows.presets .connect-state")].every((el) => { const r = el.getBoundingClientRect(); return r.width <= 1 && r.height <= 1; })`,
			)) === true,
			"and plain Not connected is visually hidden",
		);
		expect(
			(await evaluate(
				`document.querySelectorAll(".connect-rows.presets .connect-row-origin").length === 0`,
			)) === true,
			"catalog rows have no description subline",
		);
		expect(
			(await evaluate(`document.querySelectorAll(".connect-rows.presets button").length`)) ===
				CONNECTOR_PRESETS.length,
			"and each has one button, Connect",
		);
		console.log(
			`     the dialog says: ${JSON.stringify((await text(".connect-apps")).slice(0, 200))}`,
		);
		expect(
			(await text(".connect-apps .connected-count")) === "0 connected",
			"the summary says 0 connected",
		);
		await summaryMatchesConnectedRows("empty list");
		expect(
			(await evaluate(`document.activeElement?.className === "ghost icon-btn"`)) === true,
			"the focus starts on the dialog's Close (a control of this dialog, inside it)",
		);
		await noSideScroll("1280px, the empty list");
		await screenshot("1280-list-empty.png");

		// ── 1b. Todoist app page (not connected): Information card at bottom, 1280 + 375, light + dark ──
		await verifyTodoistInformation(false, "todoist-not-connected");

		// ── 2. add the local MCP server through the form ──
		await clickText(".connect-apps", "Add your own app");
		await until(`document.querySelector("#add-connector-name") !== null`, "the add form");
		expect((await active()) === "#add-connector-name", "the add form focuses its first field");
		await fill("#add-connector-name", "docs");
		await fill("#add-connector-url", mcpUrl);
		await screenshot("1280-add-form.png");
		await clickText(".add-connector", "Add");
		// The server refuses an IP literal unless the owner accepts it: the tick appears, with its warning.
		await until(
			`document.querySelector(".add-connector .alert") !== null`,
			"the IP-literal refusal",
		);
		const refusal = await text(".add-connector .alert");
		console.log(`     the refusal: ${JSON.stringify(refusal.slice(0, 160))}`);
		expect(
			/IP address/.test(refusal),
			"a loopback address is refused, in words a person can act on",
		);
		expect(
			(await evaluate(
				`document.querySelector(".connect-private input[type=checkbox]") !== null`,
			)) === true,
			"the private-address tick appears only after that refusal",
		);
		expect(
			(await text(".connect-private")).includes("Only for an address you own"),
			"and it carries the warning about what it accepts",
		);
		await screenshot("1280-add-private-tick.png");
		await click(".connect-private input[type=checkbox]");
		await clickText(".add-connector", "Add");
		await until(
			`document.querySelector(".connect-rows:not(.presets) .connect-row") !== null`,
			"the new row in the list",
		);
		await until(
			`document.querySelector(".connect-rows:not(.presets) .connect-row .connect-state")?.textContent === "Needs a key"`,
			"the row to settle on Needs a key",
		);
		console.log(
			`     the row: ${JSON.stringify(await text(".connect-rows:not(.presets) .connect-row"))}`,
		);

		// ── 3. Connect: the detail view (focus on its heading), with an EMPTY password field ──
		await clickText(".connect-rows:not(.presets)", "Connect");
		await until(`document.querySelector(".connect-app-name") !== null`, "the detail view");
		expect(
			(await active()) === "h3.connect-app-name",
			"entering the detail moves the focus to the app's name",
		);
		const field = "#credential-field-docs-default";
		const fieldKind = (await evaluate(
			`(() => { const el = document.querySelector(${JSON.stringify(field)}); return { type: el.type, value: el.value }; })()`,
		)) as { type: string; value: string };
		expect(fieldKind.type === "password", "the key field is a password field");
		expect(fieldKind.value === "", "and it starts empty: nothing is ever prefilled into it");
		expect(
			(await text(".connect-apps")).includes("never shown to bots"),
			"the form says the key stays on this computer and is never shown to bots",
		);
		expect(
			(await text(".connect-apps")).includes("Add its key above to see the tools it offers."),
			"the tools wait for the key",
		);
		expect(
			(await evaluate(`document.querySelector(".account-row.active")?.textContent`)) ===
				"Default account",
			"the Accounts block shows the default account, as current",
		);
		expect(
			(await evaluate(
				`JSON.stringify([...document.querySelectorAll('[aria-labelledby="server-info-docs"] .info-row')].map((r) => [r.querySelector("dt")?.textContent?.trim(), r.querySelector("dd")?.textContent?.trim()])) === '[["Source","Added by you"]]'`,
			)) === true,
			"custom server detail shows Information Source: Added by you before connecting",
		);
		await noSideScroll("1280px, the detail view");
		await screenshot("1280-detail-needs-credential.png");

		// ── 4. save the key: Stored, the field empty, the tools listed ──
		await fill(field, TOKEN);
		expect(
			(await evaluate(
				`(() => { const el = document.querySelector(${JSON.stringify(field)}); return el.type === "password" && el.value === ${JSON.stringify(TOKEN)}; })()`,
			)) === true,
			"what was typed is in the field (as dots: a password field)",
		);
		await clickText(".connect-card", "Save");
		await until(`document.querySelector(".connect-stored") !== null`, "the Stored line");
		await until(`document.querySelector(".tool-list") !== null`, "the tools of the server");
		const afterSave = (await evaluate(
			`(() => { const el = document.querySelector(${JSON.stringify(field)}); return { value: el?.value ?? "gone", html: document.querySelector(".connect-apps").outerHTML, stored: document.querySelector(".connect-stored")?.textContent ?? "" }; })()`,
		)) as { value: string; html: string; stored: string };
		expect(afterSave.value === "", "after Save the field is empty again");
		expect(
			!afterSave.html.includes(TOKEN),
			"the secret is nowhere in the dialog's DOM (no attribute, no text, no value)",
		);
		console.log(`     stored: ${JSON.stringify(afterSave.stored)}`);
		expect(
			(await evaluate(
				`document.querySelector(".connect-app-name") !== null && document.querySelectorAll(".connect-state.connected").length > 0`,
			)) === true,
			"the app's state turns Connected",
		);
		const groups = (await evaluate(
			`[...document.querySelectorAll(".tool-group h5")].map((h) => h.textContent).join("|")`,
		)) as string;
		console.log(`     the tool groups: ${groups}`);
		expect(/^Reads · \d+\|Writes · \d+$/.test(groups), "the tools are grouped Reads, then Writes");
		expect(
			(await evaluate(
				`[...document.querySelectorAll(".tool-name")].map((el) => el.textContent).join("|")`,
			)) === "List documents|Read a document|Search the documents|Append a note",
			"the server's own tool titles, as text",
		);
		expect(
			(await evaluate(
				`document.querySelectorAll(".tool-list a, .tool-list img, .tool-text a").length === 0`,
			)) === true,
			"a server's description is text: no link, no image",
		);
		expect(
			(await evaluate(
				`JSON.stringify([...document.querySelectorAll('[aria-labelledby="server-info-docs"] .info-row')].map((r) => [r.querySelector("dt")?.textContent?.trim(), r.querySelector("dd")?.textContent?.trim()])) === '[["Source","Added by you"],["Tools","3 read · 1 write"]]'`,
			)) === true,
			"custom server detail shows Source and Tools count after connecting",
		);
		await noSideScroll("1280px, connected");
		await screenshot("1280-detail-connected.png");

		// ── 5. the summary button → Manage, and the focus rules of a screen change (review M4) ──
		await click(".back-arrow");
		await until(`document.querySelector(".connect-rows") !== null`, "the list again");
		await until(
			`document.querySelector(".connected-count")?.textContent === "1 connected"`,
			"the summary to say 1 connected",
		);
		await summaryMatchesConnectedRows("one custom server connected");
		expect(
			(await evaluate(
				`document.querySelectorAll(".connect-apps .icon-stack .connector-icon").length`,
			)) === 1,
			"the summary shows the connected app's icon",
		);
		await screenshot("1280-list-connected.png");
		await click(".connected-summary");
		await until(`document.querySelector("#connect-installed") !== null`, "the Manage view");
		expect(
			(await text(".connect-apps")).includes("Manage plugins and skills"),
			"Manage says what it manages",
		);
		expect(
			(await text(".connect-rows.manage")).includes("Added by you"),
			"the Installed row says Added by you",
		);
		expect(
			(await evaluate(
				`document.querySelectorAll(".connect-rows.manage .connect-state.connected").length`,
			)) === 1 &&
				(await evaluate(
					`(() => { const s = document.querySelector(".connect-rows.manage .connect-state.connected"); if (!s) return false; const r = s.getBoundingClientRect(); return !s.classList.contains("sr-only") && r.width > 1 && r.height > 1; })()`,
				)) === true,
			"and carries the visible green Connected (not sr-only)",
		);
		expect(
			(await evaluate(`document.querySelectorAll(".connect-rows.manage .ghost").length`)) === 0,
			"Manage rows have no .ghost button",
		);
		expect(
			!(await text(".connect-apps")).includes("Private skills"),
			"no Private skills section (there are no skills yet)",
		);
		// The focus moved to the screen's own heading, which a screen reader reads where it landed.
		expect(
			(await active()) === "#connect-manage-title",
			"entering Manage moves the focus to its heading",
		);
		await screenshot("1280-manage.png");
		// A detail opened from Manage goes back to Manage, not to the list.
		await click(".connect-rows.manage .connect-row button");
		await until(`document.querySelector(".connect-app-name") !== null`, "the detail from Manage");
		await click(".back-arrow");
		await until(`document.querySelector("#connect-installed") !== null`, "Manage again");
		expect(
			(await active()) === "#connect-manage-title" || (await active()).includes("connect-row"),
			"back from that detail returns to Manage, with its heading or its row focused",
		);
		await click(".back-arrow");
		await until(`document.querySelector(".connect-rows") !== null`, "the list again");

		// ── 5b. the search box is a screen of its own (Grok Bot's), and Clear comes back ──
		await fill("#connect-search", "doc");
		await until(`document.querySelector("#connect-results") !== null`, "the search view");
		expect(
			(await active()) === "#connect-search",
			"the field in the header keeps the focus while the results appear",
		);
		expect(
			(await evaluate(`document.querySelectorAll(".connect-rows.results .connect-row").length`)) ===
				1,
			"the search view lists the one app that matches",
		);
		expect((await text(".connect-apps")).includes("Results"), "and says what the list is");
		await screenshot("1280-search.png");
		await fill("#connect-search", "zzz");
		await until(
			`document.querySelector(".connect-apps")?.innerText?.includes("No app matches") === true`,
			"the honest empty state of the search",
		);
		expect(
			(await text(".connect-apps")).includes("Only the apps you added are searched."),
			"which says what is (and is not) searched",
		);
		await clickText(".connect-head", "Clear");
		await until(
			`document.querySelector("#connect-results") === null`,
			"the list again after Clear",
		);
		expect(
			(await evaluate(`document.querySelector("#connect-search")?.value === ""`)) === true,
			"Clear empties the box",
		);
		expect((await active()) === "#connect-search", "and puts the focus back in it");
		expect(
			(await evaluate(
				`getComputedStyle(document.querySelector("#connect-search")).outlineStyle === "none"`,
			)) === true,
			"the focused search box shows no ring",
		);

		// Hand-added-only reload: close dialog with only docs connected, reload page without opening dialog,
		// and assert the pill still shows the globe icon.
		await click(".connect-head button.ghost.icon-btn:last-of-type");
		await until(
			`document.querySelector(".connect-apps") === null`,
			"close before hand-added reload",
		);
		await until(
			`document.querySelectorAll(".connect-pill .icon-stack .connector-icon").length === 1`,
			"pill shows docs globe before reload",
		);
		await open(".composer textarea");
		await until(
			`document.querySelectorAll(".connect-pill .icon-stack .connector-icon").length === 1 && document.querySelectorAll(".connect-pill .icon-stack svg.icon").length === 1`,
			"after reload without opening dialog, hand-added-only pill still shows 1 globe icon",
		);
		expect(
			(await evaluate(
				`document.querySelectorAll(".connect-pill .icon-stack .connector-icon").length === 1 && document.querySelectorAll(".connect-pill .icon-stack svg.icon").length === 1`,
			)) === true,
			"hand-added-only reload: pill shows 1 globe icon without opening dialog",
		);
		await click(".connect-pill");
		await until(`document.querySelector(".connect-apps") !== null`, "reopen dialog for 5b2");

		// ── 5b2. a connected preset counts alongside custom servers and puts its own logo in the stack ──
		await bot.connectors.vault.writeOAuth("app-notion", "default", {
			clientInformation: { client_id: "browser-check-client" },
			tokens: { access_token: TOKEN, token_type: "Bearer" },
			tokensExpireAt: Date.now() + 3_600_000,
			discovery: { authorizationServerUrl: "https://mcp.notion.com" },
			scope: "default",
			redirectUri: "https://example.com/api/connectors/oauth/callback/notion",
		});
		await click(".connect-head button.ghost.icon-btn:last-of-type");
		await until(`document.querySelector(".connect-apps") === null`, "the dialog to close");
		await click(".connect-pill");
		await until(
			`document.querySelector(".connect-row[data-app-id='notion'] .connect-state")?.textContent === "Connected" && document.querySelector(".connect-rows:not(.presets) .connect-row .connect-state")?.textContent === "Connected"`,
			"Notion preset and docs custom server both Connected",
		);
		await summaryMatchesConnectedRows("mixed connected preset and custom server");
		expect(
			(await evaluate(
				`document.querySelectorAll(".connect-apps .icon-stack .connector-icon").length === 2 && document.querySelectorAll(".connect-apps .icon-stack .app-logo").length === 1 && document.querySelectorAll(".connect-apps .icon-stack svg.icon").length === 1`,
			)) === true,
			"the stack shows both Notion's own logo and the custom server's globe",
		);
		const connectedRowsCount = (await evaluate(
			`[...document.querySelectorAll(".connect-rows .connect-row .connect-state")].filter((el) => el.textContent?.trim() === "Connected").length`,
		)) as number;

		// Manage lists Notion, clicking it opens Notion's page, and Back returns to Manage.
		await click(".connected-summary");
		await until(`document.querySelector("#connect-installed") !== null`, "Manage with Notion");
		expect(
			(await evaluate(
				`document.querySelector(".connect-rows.manage .connect-row[data-app-id='notion']") !== null && document.querySelectorAll('.connect-rows.manage[aria-labelledby="connect-installed"] .connect-row').length === 2`,
			)) === true,
			"Manage lists both Notion and the hand-added server",
		);
		expect(
			(await evaluate(
				`document.querySelectorAll(".connect-rows.manage .connect-row[data-app-id='notion'] .connect-row-origin").length === 0`,
			)) === true,
			"Manage catalog row has no description subline",
		);
		await screenshot("1280-manage-notion.png", pillShots);
		// Clicking near the right edge of the card (outside the app name) opens Notion's page.
		const rightEdgeClick = (await evaluate(
			`(() => {
				const row = document.querySelector(".connect-rows.manage .connect-row[data-app-id='notion']");
				const name = row?.querySelector(".connect-row-name");
				if (!row || !name) return null;
				const r = row.getBoundingClientRect();
				const nr = name.getBoundingClientRect();
				const x = r.right - 16;
				const y = r.top + r.height / 2;
				const hit = document.elementFromPoint(x, y);
				const btn = row.querySelector("button.connect-row-card");
				return {
					x,
					y,
					outsideName: x > nr.right + 4,
					hitsCardBtn: hit === btn,
					cursor: hit ? getComputedStyle(hit).cursor : "",
				};
			})()`,
		)) as {
			x: number;
			y: number;
			outsideName: boolean;
			hitsCardBtn: boolean;
			cursor: string;
		} | null;
		expect(
			Boolean(rightEdgeClick?.outsideName) &&
				rightEdgeClick?.hitsCardBtn === true &&
				rightEdgeClick.cursor === "pointer",
			`clicking right edge of Manage card hits stretched button with cursor: pointer (outsideName=${rightEdgeClick?.outsideName}, hitsCardBtn=${rightEdgeClick?.hitsCardBtn}, cursor=${rightEdgeClick?.cursor})`,
		);
		if (!rightEdgeClick) throw new Error("missing Notion card for right-edge click");
		await page("Input.dispatchMouseEvent", {
			type: "mouseMoved",
			x: rightEdgeClick.x,
			y: rightEdgeClick.y,
		});
		await page("Input.dispatchMouseEvent", {
			type: "mousePressed",
			x: rightEdgeClick.x,
			y: rightEdgeClick.y,
			button: "left",
			clickCount: 1,
		});
		await page("Input.dispatchMouseEvent", {
			type: "mouseReleased",
			x: rightEdgeClick.x,
			y: rightEdgeClick.y,
			button: "left",
			clickCount: 1,
		});
		await until(
			`document.querySelector(".app-head-action")?.textContent?.trim() === "Disconnect"`,
			"Notion's page opened from clicking card right edge in Manage",
		);
		await click(".back-arrow");
		await until(
			`document.querySelector("#connect-installed") !== null && document.querySelector(".connect-rows.manage .connect-row[data-app-id='notion']") !== null`,
			"Back from Notion's page returns to Manage",
		);
		await sleep(80);
		expect(
			(await evaluate(
				`document.activeElement === document.querySelector(".connect-rows.manage .connect-row[data-app-id='notion'] button")`,
			)) === true,
			"Back from Notion's page returns focus to Notion's card button in Manage",
		);
		await click(".back-arrow");
		await until(`document.querySelector(".connect-rows.presets") !== null`, "back to list");

		// Scroll list to bottom at 1280x600: seed extra custom servers so the list overflows,
		// then verify search field + Close stay pinned and clickable (light + dark).
		await evaluate(`(async () => {
			for (let i = 1; i <= 6; i++) {
				await fetch("/api/connectors/servers", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ name: "extra-" + i, url: "https://extra-" + i + ".example.com/mcp", kind: "bearer" }),
				});
			}
		})()`);
		await click(".connect-head button.ghost.icon-btn:last-of-type");
		await until(`document.querySelector(".connect-apps") === null`, "close before scroll check");
		await resize(1280, 600, false);
		await click(".connect-pill");
		await until(
			`document.querySelectorAll(".connect-rows:not(.presets) .connect-row").length === 7`,
			"seeded extra rows for scroll check",
		);
		await sleep(150);
		await setTheme("light");
		await assertStickySearchAndClose("1280x600 scrolled");
		await screenshot("1280-scrolled-light.png", pillShots);
		await setTheme("dark");
		await assertStickySearchAndClose("1280x600 scrolled dark");
		await screenshot("1280-scrolled-dark.png", pillShots);
		// Shift+Tab up through rows from the bottom at 1280x600: focused button must not sit behind sticky .connect-head.
		await setTheme("light");
		await evaluate(`document.querySelector(".connect-add button")?.focus()`);
		await sleep(80);
		let shiftSteps = 0;
		let allAboveBar = true;
		for (let i = 0; i < 14; i++) {
			await page("Input.dispatchKeyEvent", {
				type: "keyDown",
				key: "Tab",
				code: "Tab",
				windowsVirtualKeyCode: 9,
				nativeVirtualKeyCode: 9,
				modifiers: 8,
			});
			await page("Input.dispatchKeyEvent", {
				type: "keyUp",
				key: "Tab",
				code: "Tab",
				windowsVirtualKeyCode: 9,
				nativeVirtualKeyCode: 9,
				modifiers: 8,
			});
			await sleep(60);
			const focusCheck = (await evaluate(
				`(() => {
					const el = document.activeElement;
					const bar = document.querySelector(".connect-head");
					if (!el || !bar) return { inRows: false };
					if (!el.closest(".connect-rows")) return { inRows: false };
					const r = el.getBoundingClientRect();
					const b = bar.getBoundingClientRect();
					return { inRows: true, ok: r.top >= b.bottom - 1, top: r.top, barBottom: b.bottom };
				})()`,
			)) as { inRows: boolean; ok?: boolean; top?: number; barBottom?: number };
			if (!focusCheck.inRows) break;
			shiftSteps += 1;
			if (!focusCheck.ok) {
				allAboveBar = false;
				console.log(
					`     Shift+Tab hidden: top=${focusCheck.top} < barBottom=${focusCheck.barBottom}`,
				);
			}
		}
		expect(
			shiftSteps >= 5 && allAboveBar,
			`1280x600 Shift+Tab through ${shiftSteps} row buttons keeps every focused button below sticky bar`,
		);
		await screenshot("1280-scrolled-shift-tab.png", pillShots);

		// At 375x667: connected & not-connected rows are single-line, aligned, and sticky bar stays pinned on scroll.
		await resize(375, 667, true);
		await sleep(150);
		await setTheme("light");
		await evaluate(`document.querySelector(".connect-apps").scrollTop = 0`);
		await sleep(100);
		for (const [label, appId] of [
			["connected row (Notion)", "notion"],
			["not-connected row (Linear)", "linear"],
		] as const) {
			const rowMetrics = (await evaluate(
				`(() => {
					const row = document.querySelector(${JSON.stringify(`.connect-row[data-app-id='${appId}']`)});
					const name = row?.querySelector(".connect-row-name");
					const btn = row?.querySelector("button");
					if (!row || !name || !btn) return null;
					const r = row.getBoundingClientRect();
					const n = name.getBoundingClientRect();
					const b = btn.getBoundingClientRect();
					return {
						height: r.height,
						alignDiff: Math.abs((n.top + n.height / 2) - (b.top + b.height / 2)),
					};
				})()`,
			)) as { height: number; alignDiff: number } | null;
			expect(
				rowMetrics !== null && rowMetrics.height <= 72 && rowMetrics.alignDiff <= 4,
				`375x667 ${label} is single-line (${rowMetrics?.height}px tall, vertical diff ${rowMetrics?.alignDiff}px)`,
			);
		}
		await screenshot("375-list-light.png", pillShots);
		await setTheme("dark");
		await screenshot("375-list-dark.png", pillShots);
		await setTheme("light");
		await assertStickySearchAndClose("375x667 scrolled light");
		await screenshot("375-scrolled-light.png", pillShots);
		await setTheme("dark");
		await assertStickySearchAndClose("375x667 scrolled dark");
		await screenshot("375-scrolled-dark.png", pillShots);

		// Clean up extra scroll-check servers before pill & 5c checks.
		await evaluate(`(async () => {
			for (let i = 1; i <= 6; i++) {
				await fetch("/api/connectors/servers/extra-" + i, { method: "DELETE", headers: { "Content-Type": "application/json" } });
			}
		})()`);

		// Close dialog at 1280x900 and assert sidebar pill's icon count equals min(3, connectedRows) in light & dark,
		// and verify single-line fit even at SIDEBAR_MIN (220px) with 3 icons.
		await resize(1280, 900, false);
		await setTheme("light");
		await click(".connect-head button.ghost.icon-btn:last-of-type");
		await until(`document.querySelector(".connect-apps") === null`, "the dialog to close");
		const pillSeen = (await evaluate(
			`(() => {
				const pill = document.querySelector(".connect-pill");
				const icons = pill?.querySelectorAll(".icon-stack .connector-icon").length ?? 0;
				const text = pill?.textContent?.trim() ?? "";
				const rect = pill?.getBoundingClientRect();
				return { icons, text, height: rect?.height ?? 0 };
			})()`,
		)) as { icons: number; text: string; height: number };
		expect(
			pillSeen.icons === Math.min(3, connectedRowsCount),
			`sidebar pill icon count (${pillSeen.icons}) equals min(3, ${connectedRowsCount})`,
		);
		expect(pillSeen.text === "Connect apps", `pill accessible text stays "Connect apps"`);
		expect(pillSeen.height <= 40, `pill stays on one line (${pillSeen.height}px tall)`);
		// Reopen and close immediately: previously lifted server:docs globe stays on pill (Major 1).
		await click(".connect-pill");
		await click(".connect-head button.ghost.icon-btn:last-of-type");
		await until(`document.querySelector(".connect-apps") === null`, "closed immediately on reopen");
		expect(
			(await evaluate(
				`document.querySelectorAll(".connect-pill .icon-stack .connector-icon").length`,
			)) === 2,
			"reopening and closing immediately preserves known custom server globe on pill",
		);
		// Seed Todoist alongside Notion + docs -> 3 connected icons; assert 220px min sidebar fits cleanly (Minor 3).
		await bot.connectors.vault.writeOAuth("app-todoist", "default", {
			clientInformation: { client_id: "browser-check-todoist" },
			tokens: { access_token: TOKEN, token_type: "Bearer" },
			tokensExpireAt: Date.now() + 3_600_000,
			discovery: { authorizationServerUrl: "https://todoist.com" },
			scope: "data:read_write",
			redirectUri: "https://example.com/api/connectors/oauth/callback/todoist",
		});
		await click(".connect-pill");
		await until(
			`document.querySelector(".connect-row[data-app-id='todoist'] .connect-state")?.textContent === "Connected"`,
			"Todoist Connected for 3-icon 220px pill check",
		);
		await verifyTodoistInformation(true, "todoist-connected");
		await click(".connect-head button.ghost.icon-btn:last-of-type");
		await until(`document.querySelector(".connect-apps") === null`, "close after 3-icon load");
		await evaluate(`document.querySelector(".app").style.setProperty("--sidebar-width", "220px")`);
		await sleep(100);
		const minWidthFits = (await evaluate(
			`(() => {
				const pill = document.querySelector(".connect-pill");
				const icons = pill?.querySelectorAll(".icon-stack .connector-icon").length ?? 0;
				const words = pill?.querySelector(":scope > span:first-child");
				const fits = pill && words ? pill.scrollWidth <= pill.clientWidth + 1 && words.scrollWidth <= words.clientWidth && words.textContent === "Connect apps" && pill.getBoundingClientRect().height <= 40 : false;
				return { icons, fits, scrollW: pill?.scrollWidth, clientW: pill?.clientWidth, h: pill?.getBoundingClientRect().height };
			})()`,
		)) as { icons: number; fits: boolean; scrollW?: number; clientW?: number; h?: number };
		expect(
			minWidthFits.icons === 3 && minWidthFits.fits,
			`220px min sidebar pill with 3 icons fits on one line with "Connect apps" uncut (${minWidthFits.scrollW} <= ${minWidthFits.clientW}, ${minWidthFits.h}px tall)`,
		);
		await screenshot("220-pill-3-light.png", pillShots);
		await screenshot("220-before-light.png", fanShots);
		// Hover the 3-icon pill at 220px sidebar width and verify transform fan + unchanged pill box + no clipping.
		const before220 = await pillFanSnapshot();
		expect(
			before220 !== null &&
				before220.iconTransforms.length === 3 &&
				before220.iconTransforms.every((t) => t === "none"),
			"220px pill with 3 icons starts un-transformed before hover",
		);
		if (before220) {
			const before220Icon = before220.iconRects[0];
			expect(before220Icon !== undefined, "220px pill has icon rect before hover");
			if (before220Icon) {
				await moveMouse((before220.left + before220.right) / 2, before220Icon.top + 10);
			}
			await sleep(300);
			const after220 = await pillFanSnapshot();
			expect(
				after220 !== null &&
					after220.iconTransforms.length === 3 &&
					after220.iconTransforms.every((t) => t !== "none"),
				`220px pill icons animate with non-none transforms on hover (${after220?.iconTransforms.join(" | ")})`,
			);
			expect(
				after220 !== null &&
					Math.abs(after220.width - before220.width) < 0.01 &&
					Math.abs(after220.height - before220.height) < 0.01 &&
					after220.wordsUncut &&
					after220.scrollW <= after220.clientW + 1,
				`220px pill dimensions unchanged on hover (${after220?.width}x${after220?.height}) and words uncut`,
			);
			const [after220First, , after220Third] = after220?.iconRects ?? [];
			expect(
				after220 !== null &&
					after220First !== undefined &&
					after220Third !== undefined &&
					after220Third.right + 2 <= after220.right &&
					after220First.left >= after220.wordsRight,
				`220px fanned icons stay clear of pill clip edge and text (${after220Third?.right} <= ${after220?.right})`,
			);
			await screenshot("220-after-light.png", fanShots);
			await setTheme("dark");
			await screenshot("220-after-dark.png", fanShots);
			await moveMouse(0, 0);
			await sleep(300);
			await screenshot("220-before-dark.png", fanShots);
		}
		await screenshot("220-pill-3-dark.png", pillShots);
		await evaluate(`document.querySelector(".app").style.setProperty("--sidebar-width", "272px")`);
		await setTheme("light");
		await sleep(100);
		await screenshot("1280-pill-light.png", pillShots);
		await screenshot("1280-before-light.png", fanShots);
		// Hover the 3-icon pill at 1280px (272px sidebar) and check transforms + reduced-motion override.
		const before1280 = await pillFanSnapshot();
		expect(
			before1280 !== null &&
				before1280.iconTransforms.length === 3 &&
				before1280.iconTransforms.every((t) => t === "none"),
			"1280px pill with 3 icons starts un-transformed before hover",
		);
		if (before1280) {
			const before1280Icon = before1280.iconRects[0];
			expect(before1280Icon !== undefined, "1280px pill has icon rect before hover");
			if (before1280Icon) {
				await moveMouse((before1280.left + before1280.right) / 2, before1280Icon.top + 10);
			}
			await sleep(300);
			const after1280 = await pillFanSnapshot();
			expect(
				after1280 !== null &&
					after1280.iconTransforms.length === 3 &&
					after1280.iconTransforms.every((t) => t !== "none"),
				`1280px pill icons animate with non-none transforms on hover (${after1280?.iconTransforms.join(" | ")})`,
			);
			expect(
				after1280 !== null &&
					Math.abs(after1280.width - before1280.width) < 0.01 &&
					Math.abs(after1280.height - before1280.height) < 0.01 &&
					after1280.wordsUncut &&
					after1280.scrollW <= after1280.clientW + 1,
				`1280px pill dimensions unchanged on hover (${after1280?.width}x${after1280?.height}) and words uncut`,
			);
			await screenshot("1280-after-light.png", fanShots);
			await setTheme("dark");
			await screenshot("1280-after-dark.png", fanShots);
			await moveMouse(0, 0);
			await sleep(300);
			await screenshot("1280-before-dark.png", fanShots);

			// With emulated prefers-reduced-motion: reduce, hovering keeps every icon transform at 'none'.
			await setTheme("light");
			await page("Emulation.setEmulatedMedia", {
				features: [{ name: "prefers-reduced-motion", value: "reduce" }],
			});
			if (before1280Icon) {
				await moveMouse((before1280.left + before1280.right) / 2, before1280Icon.top + 10);
			}
			await sleep(300);
			const reducedHover = await pillFanSnapshot();
			expect(
				reducedHover !== null &&
					reducedHover.iconTransforms.length === 3 &&
					reducedHover.iconTransforms.every((t) => t === "none"),
				`emulated prefers-reduced-motion: reduce keeps pill icon transforms at 'none' (${reducedHover?.iconTransforms.join(" | ")})`,
			);
			await moveMouse(0, 0);
			await page("Emulation.setEmulatedMedia", { features: [] });
			await sleep(150);
		}
		await setTheme("dark");
		await screenshot("1280-pill-dark.png", pillShots);
		await setTheme(undefined);

		// ── 5b3. Manage two-column grid on desktop (1280x600), 1-column fallback in narrow dialog and at 375px ──
		await resize(1280, 600, false);
		await click(".connect-pill");
		await until(
			`document.querySelector(".connected-summary") !== null`,
			"list before Manage two-column check",
		);
		await sleep(150);
		const listRestBg = await rowBg(".connect-rows.presets .connect-row");
		expect(
			isTransparentBg(listRestBg),
			`1280x600 main list row background is transparent at rest (${listRestBg})`,
		);
		await hover(".connect-rows.presets .connect-row");
		const listHoverBg = await rowBg(".connect-rows.presets .connect-row");
		expect(
			listHoverBg !== "" && !isTransparentBg(listHoverBg),
			`1280x600 main list row background appears on hover (${listHoverBg})`,
		);
		await unhover();

		// Hovering the list row's .ghost button also hovers its row: in dark mode the button must stay lighter than the row's tint.
		// A canvas paints the row colour, then the button colour over it, so a see-through colour is composited.
		await setTheme("dark");
		await hover(".connect-rows.presets .connect-row .connect-row-end .ghost");
		const listButtonOnRow = (await evaluate(`(() => {
			const row = document.querySelector(".connect-rows.presets .connect-row");
			const button = row?.querySelector(".connect-row-end .ghost");
			if (!row || !button) return null;
			const ctx = document.createElement("canvas").getContext("2d");
			const paint = (colours) => {
				ctx.clearRect(0, 0, 1, 1);
				for (const colour of colours) { ctx.fillStyle = colour; ctx.fillRect(0, 0, 1, 1); }
				const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
				const lin = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
				return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
			};
			const dialog = getComputedStyle(document.querySelector(".connect-apps")).backgroundColor;
			const rowColour = getComputedStyle(row).backgroundColor;
			const rowLum = paint([dialog, rowColour]);
			const buttonLum = paint([dialog, rowColour, getComputedStyle(button).backgroundColor]);
			const [hi, lo] = rowLum > buttonLum ? [rowLum, buttonLum] : [buttonLum, rowLum];
			return { ratio: (hi + 0.05) / (lo + 0.05), lighter: buttonLum > rowLum };
		})()`)) as { ratio: number; lighter: boolean } | null;
		expect(
			listButtonOnRow?.lighter === true && listButtonOnRow.ratio >= 1.2,
			`1280x600 dark: the hovered list button stays lighter than the hovered row (${listButtonOnRow?.ratio.toFixed(2)}:1)`,
		);
		await unhover();
		await setTheme(undefined);

		await click(".connected-summary");
		await until(
			`document.querySelectorAll('.connect-rows.manage[aria-labelledby="connect-installed"] .connect-row').length === 3`,
			"Manage with 3 installed apps",
		);
		await sleep(150);
		const headingOutline = (await evaluate(
			`(() => { const el = document.querySelector("#connect-manage-title"); return { active: document.activeElement === el, outlineStyle: el ? getComputedStyle(el).outlineStyle : "" }; })()`,
		)) as { active: boolean; outlineStyle: string };
		expect(
			headingOutline.active && headingOutline.outlineStyle === "none",
			`Manage focused heading draws no outline (active=${headingOutline.active}, outlineStyle=${headingOutline.outlineStyle})`,
		);
		const manageRestBg = await rowBg(".connect-rows.manage .connect-row");
		expect(
			isTransparentBg(manageRestBg),
			`1280x600 Manage card background is transparent at rest (${manageRestBg})`,
		);
		const desktopManage = (await evaluate(
			`(() => {
				const cards = [...document.querySelectorAll('.connect-rows.manage[aria-labelledby="connect-installed"] .connect-row')];
				return cards.map((el) => {
					const r = el.getBoundingClientRect();
					const btns = [...el.querySelectorAll("button")];
					const btn = btns[0];
					const br = btn?.getBoundingClientRect();
					const state = el.querySelector(".connect-state");
					const sr = state?.getBoundingClientRect();
					return {
						top: r.top,
						bottom: r.bottom,
						left: r.left,
						width: r.width,
						overflow: el.scrollWidth > el.clientWidth + 1,
						oneCardBtn: btns.length === 1 && btn?.classList.contains("connect-row-card") === true,
						noGhostBtn: el.querySelectorAll(".ghost").length === 0,
						stateVisible: Boolean(state && !state.classList.contains("sr-only") && sr && sr.width > 1 && sr.height > 1 && sr.height <= 24),
						btnNoWrap: btn ? (br?.height ?? 99) <= 40 : false,
					};
				});
			})()`,
		)) as Array<{
			top: number;
			bottom: number;
			left: number;
			width: number;
			overflow: boolean;
			oneCardBtn: boolean;
			noGhostBtn: boolean;
			stateVisible: boolean;
			btnNoWrap: boolean;
		}>;
		const [dm0, dm1, dm2] = desktopManage;
		expect(
			desktopManage.length === 3 &&
				dm0 !== undefined &&
				dm1 !== undefined &&
				Math.abs(dm0.top - dm1.top) <= 1 &&
				dm1.left > dm0.left + 100,
			`1280x600 Manage first two cards share top (${dm0?.top} ≈ ${dm1?.top}) and differ in left (${dm0?.left} vs ${dm1?.left})`,
		);
		expect(
			desktopManage.length === 3 &&
				dm0 !== undefined &&
				dm2 !== undefined &&
				dm2.top > dm0.bottom &&
				Math.abs(dm2.left - dm0.left) <= 1 &&
				Math.abs(dm2.width - dm0.width) <= 2,
			`1280x600 Manage odd 3rd card starts row 2 at col 1 without stretching (${dm2?.width}px ≈ ${dm0?.width}px)`,
		);
		expect(
			desktopManage.every(
				(c) => !c.overflow && c.oneCardBtn && c.noGhostBtn && c.stateVisible && c.btnNoWrap,
			),
			"1280x600 Manage cards do not overflow, have 1 card button, no .ghost button, and visible non-wrapping state",
		);
		await noSideScroll("1280x600, Manage two columns");
		await setTheme("light");
		await screenshot("1280-manage-light.png", mcardShots);
		await setTheme("dark");
		await screenshot("1280-manage-dark.png", mcardShots);

		await hover(".connect-rows.manage .connect-row");
		const manageHoverBg = await rowBg(".connect-rows.manage .connect-row");
		expect(
			manageHoverBg !== "" && !isTransparentBg(manageHoverBg),
			`1280x600 Manage card background appears on hover (${manageHoverBg})`,
		);
		await setTheme("light");
		await screenshot("1280-manage-hover-light.png", mcardShots);
		await setTheme("dark");
		await screenshot("1280-manage-hover-dark.png", mcardShots);
		await unhover();

		// Tab reaches each Manage card once, draws the focus ring on ::after (not the name), and Enter opens it.
		await evaluate(`document.querySelector("#connect-manage-title")?.focus()`);
		await sleep(80);
		const tabbedIndices: number[] = [];
		for (let i = 0; i < 4; i++) {
			await page("Input.dispatchKeyEvent", {
				type: "keyDown",
				key: "Tab",
				code: "Tab",
				windowsVirtualKeyCode: 9,
				nativeVirtualKeyCode: 9,
			});
			await page("Input.dispatchKeyEvent", {
				type: "keyUp",
				key: "Tab",
				code: "Tab",
				windowsVirtualKeyCode: 9,
				nativeVirtualKeyCode: 9,
			});
			await sleep(80);
			const idx = (await evaluate(
				`[...document.querySelectorAll(".connect-rows.manage .connect-row button.connect-row-card")].indexOf(document.activeElement)`,
			)) as number;
			if (idx >= 0) tabbedIndices.push(idx);
		}
		expect(
			JSON.stringify(tabbedIndices) === "[0,1,2]",
			`Tab reaches each of the 3 Manage cards exactly once (${JSON.stringify(tabbedIndices)})`,
		);
		// Shift+Tab once back onto the 3rd card (or Tab from heading to 1st card) to inspect ::after focus-visible ring and press Enter.
		await evaluate(`document.querySelector("#connect-manage-title")?.focus()`);
		await sleep(60);
		await page("Input.dispatchKeyEvent", {
			type: "keyDown",
			key: "Tab",
			code: "Tab",
			windowsVirtualKeyCode: 9,
			nativeVirtualKeyCode: 9,
		});
		await page("Input.dispatchKeyEvent", {
			type: "keyUp",
			key: "Tab",
			code: "Tab",
			windowsVirtualKeyCode: 9,
			nativeVirtualKeyCode: 9,
		});
		await sleep(180);
		const manageFocusWithinBg = await rowBg(".connect-rows.manage .connect-row");
		expect(
			manageFocusWithinBg !== "" && !isTransparentBg(manageFocusWithinBg),
			`1280x600 Manage card background appears on :focus-within (${manageFocusWithinBg})`,
		);
		const focusRingCheck = (await evaluate(
			`(() => {
				const btn = document.activeElement;
				if (!(btn instanceof HTMLElement)) return null;
				const btnStyle = getComputedStyle(btn);
				const afterStyle = getComputedStyle(btn, "::after");
				return {
					isCardBtn: btn.classList.contains("connect-row-card"),
					btnOutline: btnStyle.outlineStyle,
					afterOutline: afterStyle.outlineStyle,
					afterWidth: afterStyle.outlineWidth,
					afterPos: afterStyle.position,
					appId: btn.closest(".connect-row")?.getAttribute("data-app-id") ?? "",
				};
			})()`,
		)) as {
			isCardBtn: boolean;
			btnOutline: string;
			afterOutline: string;
			afterWidth: string;
			afterPos: string;
			appId: string;
		} | null;
		expect(
			Boolean(focusRingCheck?.isCardBtn) &&
				focusRingCheck?.btnOutline === "none" &&
				focusRingCheck.afterOutline === "solid" &&
				focusRingCheck.afterPos === "absolute",
			`1280x600 Manage card keyboard focus draws outline on ::after, not button text (${JSON.stringify(focusRingCheck)})`,
		);
		await setTheme("light");
		await screenshot("1280-manage-focus-light.png", mcardShots);
		await setTheme("dark");
		await screenshot("1280-manage-focus-dark.png", mcardShots);

		// Enter opens the focused card's page, and Back returns focus to that card button.
		await page("Input.dispatchKeyEvent", {
			type: "keyDown",
			key: "Enter",
			code: "Enter",
			text: "\r",
			unmodifiedText: "\r",
			windowsVirtualKeyCode: 13,
			nativeVirtualKeyCode: 13,
		});
		await page("Input.dispatchKeyEvent", {
			type: "keyUp",
			key: "Enter",
			code: "Enter",
			windowsVirtualKeyCode: 13,
			nativeVirtualKeyCode: 13,
		});
		await until(
			`document.querySelector(".app-head .connect-app-name") !== null`,
			"Enter on focused Manage card opens app page",
		);
		await click(".back-arrow");
		await until(
			`document.querySelectorAll('.connect-rows.manage[aria-labelledby="connect-installed"] .connect-row').length === 3`,
			"Back returns to Manage",
		);
		await sleep(80);
		expect(
			(await evaluate(
				`document.activeElement === document.querySelector(".connect-rows.manage .connect-row[data-app-id='" + ${JSON.stringify(focusRingCheck?.appId ?? "")} + "'] button.connect-row-card")`,
			)) === true,
			"focus returns to the Manage card button after Back",
		);

		// The same for a hand-added server's card: its page is the server detail, not an app page.
		await click(`.connect-rows.manage .connect-row[data-server="docs"] button.connect-row-card`);
		await until(
			`document.querySelector(".connect-rows.manage") === null`,
			"the Docs card opens its page",
		);
		await click(".back-arrow");
		await until(
			`document.querySelectorAll('.connect-rows.manage[aria-labelledby="connect-installed"] .connect-row').length === 3`,
			"Back from Docs returns to Manage",
		);
		await sleep(80);
		expect(
			(await evaluate(
				`document.activeElement === document.querySelector(".connect-rows.manage .connect-row[data-server='docs'] button.connect-row-card")`,
			)) === true,
			"focus returns to the hand-added Docs card after Back",
		);
		await evaluate(`document.querySelector("#connect-manage-title")?.focus()`);
		await sleep(180);

		await resize(850, 600, false);
		await sleep(150);
		const narrowManage = (await evaluate(
			`[...document.querySelectorAll('.connect-rows.manage[aria-labelledby="connect-installed"] .connect-row')].map((el) => {
				const r = el.getBoundingClientRect();
				return { left: r.left, top: r.top, bottom: r.bottom, overflow: el.scrollWidth > el.clientWidth + 1 };
			})`,
		)) as Array<{ left: number; top: number; bottom: number; overflow: boolean }>;
		const [nm0, nm1] = narrowManage;
		expect(
			narrowManage.length === 3 &&
				nm0 !== undefined &&
				nm1 !== undefined &&
				narrowManage.every((c) => Math.abs(c.left - nm0.left) <= 1 && !c.overflow) &&
				nm1.top > nm0.bottom,
			"850x600 narrow dialog falls back to 1 column without horizontal overflow",
		);

		await resize(375, 667, true);
		await sleep(150);
		const phoneManageRestBg = await rowBg(".connect-rows.manage .connect-row");
		expect(
			isTransparentBg(phoneManageRestBg),
			`375x667 Manage card background is transparent at rest (${phoneManageRestBg})`,
		);
		const phoneManage = (await evaluate(
			`[...document.querySelectorAll('.connect-rows.manage[aria-labelledby="connect-installed"] .connect-row')].map((el) => {
				const r = el.getBoundingClientRect();
				return { left: r.left, top: r.top, bottom: r.bottom, overflow: el.scrollWidth > el.clientWidth + 1 };
			})`,
		)) as Array<{ left: number; top: number; bottom: number; overflow: boolean }>;
		const [pm0, pm1, pm2] = phoneManage;
		expect(
			phoneManage.length === 3 &&
				pm0 !== undefined &&
				pm1 !== undefined &&
				pm2 !== undefined &&
				phoneManage.every((c) => Math.abs(c.left - pm0.left) <= 1 && !c.overflow) &&
				pm1.top > pm0.bottom &&
				pm2.top > pm1.bottom,
			"375x667 Manage cards all share the same left and do not overflow horizontally",
		);
		await noSideScroll("375x667, Manage one column");
		await setTheme("light");
		await screenshot("375-manage-light.png", mcardShots);
		await setTheme("dark");
		await screenshot("375-manage-dark.png", mcardShots);

		await evaluate(`document.querySelector("#connect-manage-title")?.focus()`);
		await sleep(60);
		await page("Input.dispatchKeyEvent", {
			type: "keyDown",
			key: "Tab",
			code: "Tab",
			windowsVirtualKeyCode: 9,
			nativeVirtualKeyCode: 9,
		});
		await page("Input.dispatchKeyEvent", {
			type: "keyUp",
			key: "Tab",
			code: "Tab",
			windowsVirtualKeyCode: 9,
			nativeVirtualKeyCode: 9,
		});
		await sleep(180);
		await setTheme("light");
		await screenshot("375-manage-focus-light.png", mcardShots);
		await setTheme("dark");
		await screenshot("375-manage-focus-dark.png", mcardShots);

		await setTheme(undefined);
		await resize(1280, 900, false);
		await click(".connect-head button.ghost.icon-btn:last-of-type");
		await until(
			`document.querySelector(".connect-apps") === null`,
			"close after Manage 2-col check",
		);

		await evaluate(
			`fetch("/api/connectors/oauth/accounts/todoist/default", { method: "DELETE", headers: { "Content-Type": "application/json" } })`,
		);
		// Reload with Notion + docs connected (Todoist disconnected): without opening dialog, pill still shows 2 icons (Notion + globe).
		await click(".connect-pill");
		await until(
			`document.querySelector(".connect-row[data-app-id='todoist'] .connect-state")?.textContent === "Not connected"`,
			"Todoist disconnected before mixed reload check",
		);
		await click(".connect-head button.ghost.icon-btn:last-of-type");
		await until(`document.querySelector(".connect-apps") === null`, "close before mixed reload");
		await open(".composer textarea");
		await until(
			`document.querySelectorAll(".connect-pill .icon-stack .connector-icon").length === 2`,
			"after reload without opening dialog, pill still shows Notion + globe",
		);
		expect(
			(await evaluate(
				`document.querySelectorAll(".connect-pill .icon-stack .connector-icon").length === 2 && document.querySelectorAll(".connect-pill .icon-stack .app-logo").length === 1 && document.querySelectorAll(".connect-pill .icon-stack svg.icon").length === 1`,
			)) === true,
			`mixed reload without opening dialog: pill icon count (2 = min(3, ${connectedRowsCount})) shows Notion + globe`,
		);
		await click(".connect-pill");
		await until(`document.querySelector(".connect-apps") !== null`, "reopen dialog for 5c");

		// ── 5c. per-bot tool toggles in bot settings (slice 5b, 1280px and 375px) ──
		await click(".connect-head button.ghost.icon-btn:last-of-type");
		await until(`document.querySelector(".connect-apps") === null`, "the dialog to close");
		await evaluate(`location.hash = "#/settings/bots/pi"`);
		await until(
			`document.querySelector(".bot-connector[data-server='docs']") !== null`,
			"docs in bot settings",
		);
		expect(
			(await evaluate(
				`document.querySelector(".bot-connector[data-server='docs'] button[role='switch']")?.getAttribute("aria-checked")`,
			)) === "false",
			"docs starts off for Pi",
		);
		await click(".bot-connector[data-server='docs'] button[role='switch']");
		await until(
			`document.querySelector(".bot-connector[data-server='docs'] .bot-connector-status.ready")?.textContent === "Ready"`,
			"per-bot status Ready after turning docs on",
		);
		await until(
			`document.querySelectorAll(".bot-connector[data-server='docs'] .bot-tool-row").length === 4 && document.querySelector(".bot-connector[data-server='docs'] button[role='switch']")?.getAttribute("aria-busy") === "false"`,
			"the 4 tool rows under Reads and Writes",
		);
		// Set Read a document to Blocked via its level menu, then reload to prove PATCH persisted it.
		await evaluate(
			`(() => { const row = [...document.querySelectorAll('.bot-connector[data-server="docs"] .bot-tool-row')].find((r) => r.textContent?.includes("Read a document")); row?.querySelector(".perm-mode-btn")?.click(); })()`,
		);
		await until(
			`document.querySelector('.bot-connector[data-server="docs"] [role="menu"]') !== null`,
			"Read a document level menu open in bot settings",
		);
		await clickText('.bot-connector[data-server="docs"] [role="menu"]', "Blocked");
		await until(
			`(() => { const row = [...document.querySelectorAll('.bot-connector[data-server="docs"] .bot-tool-row')].find((r) => r.textContent?.includes("Read a document")); return row?.querySelector(".perm-mode-btn")?.textContent?.trim() === "Blocked"; })()`,
			"Read a document set to Blocked",
		);
		await noSideScroll("1280px, bot settings connectors");
		await screenshot("1280-bot-connectors.png");

		await open("#connectors", "#/settings/bots/pi");
		await until(
			`document.querySelector('.bot-connector[data-server="docs"] .bot-tool-row .perm-mode-btn') !== null`,
			"bot settings after reload",
		);
		expect(
			(await evaluate(
				`(() => { const row = [...document.querySelectorAll('.bot-connector[data-server="docs"] .bot-tool-row')].find((r) => r.textContent?.includes("Read a document")); return row?.querySelector(".perm-mode-btn")?.textContent?.trim(); })()`,
			)) === "Blocked",
			"tool level persisted across reload in bot settings",
		);

		// Same bot settings page at 375px: no horizontal scroll and 44px touch targets.
		await resize(375, 812, true);
		await until(
			`document.querySelector('.bot-connector[data-server="docs"] .bot-tool-row') !== null`,
			"bot settings connectors at 375px",
		);
		await noSideScroll("375px, bot settings connectors");
		for (const [label, selector] of [
			[
				"the server switch",
				'.bot-connector[data-server="docs"] button[aria-label^="Use Docs with "]',
			],
			["a tool level menu", '.bot-connector[data-server="docs"] .bot-tool-row .perm-mode-btn'],
		] as const) {
			const height = (await evaluate(
				`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.getBoundingClientRect().height : -1; })()`,
			)) as number;
			expect(Math.round(height) >= 44, `${label} is ${height}px tall at 375px (44px or more)`);
		}
		await screenshot("375-bot-connectors.png");

		// Also at 375px: a server whose tools call fails (502) shows .bot-connector-error and a 44px "Try again" button.
		await evaluate(`(async () => {
			await fetch("/api/connectors/servers", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "down", url: "http://127.0.0.1:1/mcp", kind: "bearer", allowPrivate: true }) });
			await fetch("/api/connectors/credentials/down/default", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ secret: "dummy" }) });
		})()`);
		await open("#connectors", "#/settings/bots/pi");
		await until(
			`document.querySelector('.bot-connector[data-server="down"] .bot-connector-error button') !== null`,
			"Try again button for unreachable server at 375px",
		);
		const tryAgainHeight = (await evaluate(
			`document.querySelector('.bot-connector[data-server="down"] .bot-connector-error button').getBoundingClientRect().height`,
		)) as number;
		expect(
			Math.round(tryAgainHeight) >= 44,
			`Try again button is ${tryAgainHeight}px tall at 375px (44px or more)`,
		);
		expect(
			(await evaluate(
				`document.querySelector('.bot-connector[data-server="down"] button[role="switch"]')?.getAttribute("aria-checked")`,
			)) === "false",
			"unreachable server switch stays off",
		);
		const delStatus = (await evaluate(
			`fetch("/api/connectors/servers/down", { method: "DELETE", headers: { "Content-Type": "application/json" } }).then((r) => r.status)`,
		)) as number;
		expect(delStatus === 200, `deleted dummy unreachable server (${delStatus})`);

		// Turn docs back off for Pi so step 6 can remove the server, then test Todoist tool permissions (slice 2).
		await click('.bot-connector[data-server="docs"] button[aria-label^="Use Docs with "]');
		await until(
			`document.querySelector('.bot-connector[data-server="docs"] button[aria-label^="Use Docs with "]')?.getAttribute("aria-checked") === "false"`,
			"docs turned back off for Pi",
		);
		await resize(1280, 900, false);
		await evaluate(`location.hash = ""`);
		await until(`document.querySelector("#settings-dialog") === null`, "settings to close");

		// ── 5d. 3-level tool permission menus on Todoist & Linear (criteria 1–4, 1280 dark + 375 light) ──
		const dispatchKey = async (
			key: string,
			code: string,
			windowsVirtualKeyCode: number,
			text?: string,
		): Promise<void> => {
			await page("Input.dispatchKeyEvent", {
				type: "keyDown",
				key,
				code,
				windowsVirtualKeyCode,
				...(text !== undefined ? { text, unmodifiedText: text } : {}),
			});
			await page("Input.dispatchKeyEvent", {
				type: "keyUp",
				key,
				code,
				windowsVirtualKeyCode,
			});
			await sleep(120);
		};
		const piConnector = async (
			serverName: string,
		): Promise<{ tools: Record<string, string> } | undefined> =>
			(await evaluate(
				`fetch("/api/bots").then((r) => r.json()).then((j) => j.bots.find((b) => b.slug === "pi").connectors.find((c) => c.server === ${JSON.stringify(serverName)}))`,
			)) as { tools: Record<string, string> } | undefined;

		await bot.connectors.vault.writeOAuth("app-todoist", "default", {
			clientInformation: { client_id: "browser-check-todoist" },
			tokens: { access_token: TOKEN, token_type: "Bearer" },
			tokensExpireAt: Date.now() + 3_600_000,
			discovery: { authorizationServerUrl: "https://todoist.com" },
			scope: "data:read_write",
			redirectUri: "https://example.com/api/connectors/oauth/callback/todoist",
		});
		await bot.connectors.vault.writeOAuth("app-linear", "default", {
			clientInformation: { client_id: "browser-check-linear" },
			tokens: { access_token: TOKEN, token_type: "Bearer" },
			tokensExpireAt: Date.now() + 3_600_000,
			discovery: { authorizationServerUrl: "https://linear.app" },
			scope: "read",
			redirectUri: "https://example.com/api/connectors/oauth/callback/linear",
		});
		// Seed a stored `write` on Linear's `read_doc` (and `read` on the others) to verify read-only preservation (criterion 2).
		await setBotConnectors(bot, "pi", [
			{
				server: "app-linear",
				account: "default",
				tools: { list_docs: "read", read_doc: "write", search_docs: "read", append_note: "read" },
			},
		]);
		await open(".composer textarea");

		await click(".connect-pill");
		await until(
			`document.querySelector(".connect-row[data-app-id='linear'] .connect-state")?.textContent === "Connected"`,
			"Linear Connected for criterion 2",
		);
		await click(".connect-row[data-app-id='linear'] button");
		await until(
			`document.querySelector('[aria-labelledby="app-tool-permissions-linear"] .tool-disclosure') !== null`,
			"Linear Tool permissions card with live tools",
		);
		expect(
			(await evaluate(
				`document.querySelectorAll('[aria-labelledby="app-tool-permissions-linear"] .tool-group').length === 1 && document.querySelector('[aria-labelledby="app-tool-permissions-linear"] .tool-disclosure')?.textContent?.trim() === "Reads 4"`,
			)) === true,
			"Linear renders only Reads 4 (no Writes group)",
		);
		expect(
			(await evaluate(
				`document.querySelector('[aria-labelledby="app-tool-permissions-linear"] .tool-group-head .perm-mode-btn')?.textContent?.trim()`,
			)) === "Mixed",
			"Linear Reads 4 group menu shows Mixed when stored write coexists with read",
		);
		await click('[aria-labelledby="app-tool-permissions-linear"] .tool-disclosure');
		await until(
			`document.querySelectorAll('[aria-labelledby="app-tool-permissions-linear"] .tool-list .bot-tool-row').length === 4`,
			"Linear Reads 4 expanded",
		);
		const linearRows = (await evaluate(
			`(() => { const rows = [...document.querySelectorAll('[aria-labelledby="app-tool-permissions-linear"] .tool-list .bot-tool-row')]; const listRow = rows.find((r) => r.textContent?.includes("List documents")); const readRow = rows.find((r) => r.textContent?.includes("Read a document")); return { list: listRow?.querySelector(".perm-mode-btn")?.textContent?.trim(), read: readRow?.querySelector(".perm-mode-btn")?.textContent?.trim() }; })()`,
		)) as { list?: string; read?: string };
		expect(linearRows.list === "Always allow", "Linear List documents shows Always allow");
		expect(
			linearRows.read === "Needs approval",
			"Linear Read a document with stored write shows Needs approval",
		);
		// Open List documents (no stored write): only Always allow & Blocked offered.
		await evaluate(
			`[...document.querySelectorAll('[aria-labelledby="app-tool-permissions-linear"] .tool-list .bot-tool-row')].find((r) => r.textContent?.includes("List documents"))?.querySelector(".perm-mode-btn")?.click()`,
		);
		await until(
			`document.querySelector('[aria-labelledby="app-tool-permissions-linear"] [role="menu"]') !== null`,
			"Linear List documents menu opened",
		);
		const linearListOptions = (await evaluate(
			`[...document.querySelectorAll('[aria-labelledby="app-tool-permissions-linear"] [role="menuitemradio"]')].map((el) => el.textContent?.trim())`,
		)) as string[];
		expect(
			JSON.stringify(linearListOptions) === JSON.stringify(["Always allow", "Blocked"]),
			`Linear tool with no stored write offers only Always allow & Blocked (${JSON.stringify(linearListOptions)})`,
		);
		await dispatchKey("Escape", "Escape", 27);
		await until(
			`document.querySelector('[aria-labelledby="app-tool-permissions-linear"] [role="menu"]') === null`,
			"Linear menu closed on Esc",
		);
		expect(
			(await evaluate(`document.querySelector(".connect-apps") !== null`)) === true,
			"Esc closed only the menu on Linear, dialog stayed open",
		);

		// Go back to list and open Todoist (saving Todoist must succeed PATCH 200 even with Linear stored write).
		await click(".back-arrow");
		await until(
			`document.querySelector(".connect-row[data-app-id='todoist'] .connect-state")?.textContent === "Connected"`,
			"back on Connect apps list with Todoist Connected",
		);
		await click(".connect-row[data-app-id='todoist'] button");
		await until(
			`document.querySelector('[aria-labelledby="app-tool-permissions-todoist"] .tool-disclosure') !== null`,
			"Todoist Tool permissions card with live tools",
		);
		expect(
			(await evaluate(
				`document.querySelector('[aria-labelledby="app-tool-permissions-todoist"] button[aria-label^="Use with "]')?.getAttribute("aria-checked")`,
			)) === "false",
			"Todoist starts off for Pi",
		);
		expect(
			(await evaluate(
				`document.querySelector('[aria-labelledby="app-tool-permissions-todoist"] .tool-disclosure')?.textContent?.trim()`,
			)) === "Writes 4",
			"Writes starts collapsed as Writes 4",
		);
		expect(
			(await evaluate(
				`document.querySelector('[aria-labelledby="app-tool-permissions-todoist"] .tool-group-head .perm-mode-btn')?.hasAttribute("disabled")`,
			)) === true,
			"Writes group level menu is disabled while app is off for Pi",
		);
		await click('[aria-labelledby="app-tool-permissions-todoist"] button[aria-label^="Use with "]');
		await until(
			`document.querySelector('[aria-labelledby="app-tool-permissions-todoist"] button[aria-label^="Use with "]')?.getAttribute("aria-checked") === "true" && !document.querySelector('[aria-labelledby="app-tool-permissions-todoist"] .tool-group-head .perm-mode-btn')?.hasAttribute("disabled")`,
			"Todoist turned on for Pi (PATCH 200 alongside Linear stored write) and Writes group menu enabled",
		);
		expect(
			(await piConnector("app-linear"))?.tools?.read_doc === "write",
			"Linear stored write survived Todoist save",
		);
		await click('[aria-labelledby="app-tool-permissions-todoist"] .tool-disclosure');
		await until(
			`document.querySelectorAll('[aria-labelledby="app-tool-permissions-todoist"] .tool-list .bot-tool-row').length === 4`,
			"Writes expanded with 4 write tools",
		);
		expect(
			(await evaluate(
				`document.querySelector('[aria-labelledby="app-tool-permissions-todoist"] .tool-level-hint')?.textContent?.trim()`,
			)) ===
				"Always allow runs without asking. Needs approval asks you each time. Blocked hides the tool from the bot. Auto-review runs it only when one of your Allow without asking rules matches and safety checks pass; otherwise it asks.",
			"Todoist shows the one hint line under the list",
		);

		// Tool row renders plain tool name and full description (ToolPermissions.tsx shows full descriptions directly).
		expect(
			(await evaluate(
				`(() => { const row = [...document.querySelectorAll('[aria-labelledby="app-tool-permissions-todoist"] .tool-list .bot-tool-row')].find((r) => r.textContent?.includes("Append a note")); const name = row?.querySelector(".tool-name"); const text = row?.querySelector(".tool-text"); return Boolean(name?.textContent?.includes("Append a note")) && Boolean(text?.textContent?.trim()) && !text?.classList.contains("clamped"); })()`,
			)) === true,
			"tool row shows plain name and full description",
		);

		// Criterion 1: Todoist write tool Always allow -> `allow`, persists after reload; Needs approval -> `write`; Blocked -> `off`.
		const openTodoistToolMenu = async (toolTitle: string): Promise<void> => {
			await evaluate(
				`[...document.querySelectorAll('[aria-labelledby="app-tool-permissions-todoist"] .tool-list .bot-tool-row')].find((r) => r.textContent?.includes(${JSON.stringify(toolTitle)}))?.querySelector(".perm-mode-btn")?.click()`,
			);
			await until(
				`document.querySelector('[aria-labelledby="app-tool-permissions-todoist"] [role="menu"]') !== null`,
				`${toolTitle} menu opened`,
			);
		};
		await openTodoistToolMenu("Append a note");
		await clickText(
			'[aria-labelledby="app-tool-permissions-todoist"] [role="menu"]',
			"Always allow",
		);
		await until(
			`(() => { const row = [...document.querySelectorAll('[aria-labelledby="app-tool-permissions-todoist"] .tool-list .bot-tool-row')].find((r) => r.textContent?.includes("Append a note")); return row?.querySelector(".perm-mode-btn")?.textContent?.trim() === "Always allow" && document.querySelector('[aria-labelledby="app-tool-permissions-todoist"] .tool-group-head .perm-mode-btn')?.textContent?.trim() === "Mixed"; })()`,
			"Append a note set to Always allow and Writes 4 group shows Mixed",
		);
		expect(
			(await piConnector("app-todoist"))?.tools?.append_note === "allow",
			"Todoist write tool Always allow stored as 'allow' on server",
		);

		// Reload and verify Always allow persisted.
		await open(".composer textarea");
		await click(".connect-pill");
		await until(
			`document.querySelector(".connect-row[data-app-id='todoist'] .connect-state")?.textContent === "Connected"`,
			"Todoist Connected after reload",
		);
		await click(".connect-row[data-app-id='todoist'] button");
		await until(
			`document.querySelector('[aria-labelledby="app-tool-permissions-todoist"] .tool-group-head .perm-mode-btn')?.textContent?.trim() === "Mixed"`,
			"Writes 4 Mixed persisted across reload",
		);
		await click('[aria-labelledby="app-tool-permissions-todoist"] .tool-disclosure');
		await until(
			`(() => { const row = [...document.querySelectorAll('[aria-labelledby="app-tool-permissions-todoist"] .tool-list .bot-tool-row')].find((r) => r.textContent?.includes("Append a note")); return row?.querySelector(".perm-mode-btn")?.textContent?.trim() === "Always allow"; })()`,
			"Append a note Always allow persisted across reload",
		);

		// Same tool -> Needs approval stores `write`; Blocked stores `off`.
		await openTodoistToolMenu("Append a note");
		await clickText(
			'[aria-labelledby="app-tool-permissions-todoist"] [role="menu"]',
			"Needs approval",
		);
		await until(
			`(() => { const row = [...document.querySelectorAll('[aria-labelledby="app-tool-permissions-todoist"] .tool-list .bot-tool-row')].find((r) => r.textContent?.includes("Append a note")); return row?.querySelector(".perm-mode-btn")?.textContent?.trim() === "Needs approval"; })()`,
			"Append a note set to Needs approval",
		);
		expect(
			(await piConnector("app-todoist"))?.tools?.append_note === "write",
			"Todoist write tool Needs approval stored as 'write'",
		);
		await openTodoistToolMenu("Append a note");
		await clickText('[aria-labelledby="app-tool-permissions-todoist"] [role="menu"]', "Blocked");
		await until(
			`(() => { const row = [...document.querySelectorAll('[aria-labelledby="app-tool-permissions-todoist"] .tool-list .bot-tool-row')].find((r) => r.textContent?.includes("Append a note")); return row?.querySelector(".perm-mode-btn")?.textContent?.trim() === "Blocked" && document.querySelector('[aria-labelledby="app-tool-permissions-todoist"] .tool-group-head .perm-mode-btn')?.textContent?.trim() === "Blocked"; })()`,
			"Append a note set to Blocked and Writes 4 group shows Blocked",
		);
		expect(
			(await piConnector("app-todoist"))?.tools?.append_note === "off",
			"Todoist write tool Blocked stored as 'off'",
		);

		// Criterion 3: Group menu sets all tools in group; shows Mixed when they differ.
		await openTodoistToolMenu("Append a note");
		await clickText(
			'[aria-labelledby="app-tool-permissions-todoist"] [role="menu"]',
			"Always allow",
		);
		await until(
			`document.querySelector('[aria-labelledby="app-tool-permissions-todoist"] .tool-group-head .perm-mode-btn')?.textContent?.trim() === "Mixed"`,
			"Writes 4 shows Mixed when tools differ",
		);
		await click('[aria-labelledby="app-tool-permissions-todoist"] .tool-group-head .perm-mode-btn');
		await until(
			`document.querySelector('[aria-labelledby="app-tool-permissions-todoist"] [role="menu"]') !== null`,
			"Writes 4 group menu opened",
		);
		await clickText(
			'[aria-labelledby="app-tool-permissions-todoist"] [role="menu"]',
			"Needs approval",
		);
		await until(
			`document.querySelector('[aria-labelledby="app-tool-permissions-todoist"] .tool-group-head .perm-mode-btn')?.textContent?.trim() === "Needs approval" && [...document.querySelectorAll('[aria-labelledby="app-tool-permissions-todoist"] .tool-list .perm-mode-btn')].every((b) => b.textContent?.trim() === "Needs approval")`,
			"group menu set every tool in Writes 4 to Needs approval",
		);
		expect(
			(await piConnector("app-todoist"))?.tools?.append_note === "write" &&
				(await piConnector("app-todoist"))?.tools?.list_docs === "write",
			"group menu stored 'write' for all tools in Writes 4",
		);

		// Criterion 4 + Screenshots: pointer open has NO focus ring on options; keyboard open DOES; Esc closes only menu.
		await evaluate(
			`document.querySelector('[aria-labelledby="app-tool-permissions-todoist"]')?.scrollIntoView({ block: "center" })`,
		);
		await sleep(100);
		await setTheme("dark");
		// Pointer click on Append a note menu button using real mouse dispatch:
		const appendBtnBox = (await evaluate(
			`(() => { const row = [...document.querySelectorAll('[aria-labelledby="app-tool-permissions-todoist"] .tool-list .bot-tool-row')].find((r) => r.textContent?.includes("Append a note")); const r = row?.querySelector(".perm-mode-btn")?.getBoundingClientRect(); return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })()`,
		)) as { x: number; y: number };
		await page("Input.dispatchMouseEvent", {
			type: "mousePressed",
			x: appendBtnBox.x,
			y: appendBtnBox.y,
			button: "left",
			clickCount: 1,
		});
		await page("Input.dispatchMouseEvent", {
			type: "mouseReleased",
			x: appendBtnBox.x,
			y: appendBtnBox.y,
			button: "left",
			clickCount: 1,
		});
		await until(
			`document.querySelector('[aria-labelledby="app-tool-permissions-todoist"] [role="menu"]') !== null`,
			"pointer-opened menu",
		);
		expect(
			(await evaluate(
				`[...document.querySelectorAll('[role="menuitemradio"]')].some((el) => el.matches(":focus-visible"))`,
			)) === false,
			"pointer open draws no :focus-visible ring on menu options",
		);
		await noSideScroll("1280px, Todoist Tool permissions dark menu open");
		await screenshot("1280-tools-dark.png", toolsShots);
		await screenshot("1280-dark-menu-open.png", levelShots);

		// Esc closes ONLY the menu and restores focus to the button.
		await dispatchKey("Escape", "Escape", 27);
		await until(`document.querySelector('[role="menu"]') === null`, "Esc closes menu");
		expect(
			(await evaluate(`document.querySelector(".connect-apps") !== null`)) === true,
			"Esc closed only the menu (dialog still open)",
		);
		expect(
			(await evaluate(
				`document.activeElement?.closest(".bot-tool-row")?.textContent?.includes("Append a note") === true`,
			)) === true,
			"Esc returned focus to Append a note's menu button",
		);

		// Keyboard open via ArrowDown -> focuses checked option with :focus-visible; ArrowDown/Home/End/Enter select Blocked.
		await dispatchKey("ArrowDown", "ArrowDown", 40);
		await until(`document.querySelector('[role="menu"]') !== null`, "keyboard-opened menu");
		expect(
			(await evaluate(
				`document.activeElement?.getAttribute("role") === "menuitemradio" && document.activeElement?.matches(":focus-visible")`,
			)) === true,
			"keyboard open focuses menuitemradio with :focus-visible ring",
		);
		await dispatchKey("End", "End", 35);
		expect(
			(await evaluate(`document.activeElement?.textContent?.trim()`)) === "Blocked",
			"End focuses Blocked option",
		);
		await dispatchKey("Enter", "Enter", 13, "\r");
		await until(
			`document.querySelector('[role="menu"]') === null && [...document.querySelectorAll('[aria-labelledby="app-tool-permissions-todoist"] .tool-list .bot-tool-row')].find((r) => r.textContent?.includes("Append a note"))?.querySelector(".perm-mode-btn")?.textContent?.trim() === "Blocked"`,
			"Enter selected Blocked and closed menu",
		);

		// 375px light screenshot in /tmp/pibot-levels (plus 1280 light / 375 dark in /tmp/pibot-tools).
		await setTheme("light");
		await noSideScroll("1280px, Todoist Tool permissions light");
		await screenshot("1280-tools-light.png", toolsShots);

		await resize(375, 812, true);
		await evaluate(
			`document.querySelector('[aria-labelledby="app-tool-permissions-todoist"]')?.scrollIntoView({ block: "center" })`,
		);
		await sleep(100);
		await setTheme("light");
		await noSideScroll("375px, Todoist Tool permissions light");
		await screenshot("375-tools-light.png", toolsShots);
		await screenshot("375-light.png", levelShots);
		await setTheme("dark");
		await noSideScroll("375px, Todoist Tool permissions dark");
		await screenshot("375-tools-dark.png", toolsShots);
		await setTheme(undefined);
		await resize(1280, 900, false);

		// Turn app off for Pi and verify menus become disabled.
		await click('[aria-labelledby="app-tool-permissions-todoist"] button[aria-label^="Use with "]');
		await until(
			`document.querySelector('[aria-labelledby="app-tool-permissions-todoist"] button[aria-label^="Use with "]')?.getAttribute("aria-checked") === "false" && document.querySelector('[aria-labelledby="app-tool-permissions-todoist"] .tool-group-head .perm-mode-btn')?.hasAttribute("disabled") && document.querySelector('[aria-labelledby="app-tool-permissions-todoist"] .tool-list .perm-mode-btn')?.hasAttribute("disabled")`,
			"turning app off for Pi disables group and tool level menus",
		);
		// Disconnect Todoist and Linear before step 6 so only Notion + docs remain as before.
		await click(".app-head-action");
		await until(`document.querySelector(".confirm") !== null`, "Todoist disconnect confirm");
		await clickText(".confirm", "Disconnect");
		await until(
			`document.querySelector(".app-head-action")?.textContent?.trim() === "Connect"`,
			"Todoist disconnected",
		);
		await click(".back-arrow");
		await until(
			`document.querySelector(".connect-row[data-app-id='linear'] button") !== null`,
			"Connect apps list to disconnect Linear",
		);
		await click(".connect-row[data-app-id='linear'] button");
		await until(
			`document.querySelector(".app-head-action")?.textContent?.trim() === "Disconnect"`,
			"Linear page for cleanup",
		);
		await click(".app-head-action");
		await until(`document.querySelector(".confirm") !== null`, "Linear disconnect confirm");
		await clickText(".confirm", "Disconnect");
		await until(
			`document.querySelector(".app-head-action")?.textContent?.trim() === "Connect"`,
			"Linear disconnected",
		);
		await setBotConnectors(bot, "pi", []);
		await click(".back-arrow");
		await until(
			`document.querySelector(".connect-rows:not(.presets) .connect-row") !== null`,
			"Connect apps list again",
		);

		// ── 6. remove: a confirm that takes the focus, Esc that closes only it, then the list is empty ──
		await clickText(".connect-rows:not(.presets)", "Manage");
		await until(`document.querySelector(".connect-app-name") !== null`, "the detail view");
		expect(
			(await active()) === "h3.connect-app-name",
			"the detail moves the focus to the app's name",
		);
		await clickText(".connect-card", "Remove this app…");
		await until(`document.querySelector(".confirm") !== null`, "the removal confirm");
		expect(
			(await text(".confirm")).includes("Its key is forgotten"),
			"the confirm says what is lost",
		);
		expect(
			(await active()) === "button.ghost",
			"the confirm's focus starts on Cancel, the safe choice",
		);
		await screenshot("1280-remove-confirm.png");
		// Esc closes the confirm and NOT the dialog: it is the confirm that is on top.
		await evaluate(
			`document.querySelector(".confirm").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
		);
		await sleep(150);
		await until(`document.querySelector(".confirm") === null`, "the confirm to close on Esc");
		expect(
			(await evaluate(
				`document.querySelector(".connect-apps")?.open === true && document.querySelector(".connect-app-name") !== null`,
			)) === true,
			"and the dialog with the app is still open",
		);
		expect(
			(await active()) === "button.danger-ghost",
			"the focus is back on the button that asked",
		);
		await clickText(".connect-card", "Remove this app…");
		await until(`document.querySelector(".confirm") !== null`, "the removal confirm again");
		await clickText(".confirm", "Cancel");
		expect(
			(await evaluate(`document.querySelector(".connect-app-name") !== null`)) === true,
			"Cancel leaves the app alone",
		);
		expect(
			(await active()) === "button.danger-ghost",
			"and Cancel returns the focus to the button that opened the confirm",
		);
		await clickText(".connect-card", "Remove this app…");
		await until(`document.querySelector(".confirm") !== null`, "the removal confirm once more");
		await clickText(".confirm", "Remove");
		await until(
			`document.querySelectorAll(".connect-rows.presets .connect-row").length === ${CONNECTOR_PRESETS.length} && document.querySelector(".connect-rows:not(.presets) .connect-row") === null`,
			"the list after custom server removal",
		);
		expect(
			(await evaluate(
				`document.activeElement === document.querySelector(".connect-apps .connect-row button")`,
			)) === true,
			"after removal the focus is on the first remaining row's button (the removed row has gone)",
		);
		// Notion is still signed in with no custom server left: summary reads 1 connected with Notion's logo only.
		await summaryMatchesConnectedRows("connected preset with no custom server");
		expect(
			(await evaluate(
				`document.querySelectorAll(".connect-apps .icon-stack .connector-icon").length === 1 && document.querySelectorAll(".connect-apps .icon-stack .app-logo").length === 1 && document.querySelectorAll(".connect-apps .icon-stack svg.icon").length === 0`,
			)) === true,
			"with only Notion connected, the stack shows Notion's own logo and no globe",
		);
		// Disconnect Notion through its app page and return to the empty list.
		await click(".connect-row[data-app-id='notion'] button");
		await until(`document.querySelector(".app-head-action") !== null`, "Notion's app page");
		await click(".app-head-action");
		await until(`document.querySelector(".confirm") !== null`, "Notion's disconnect confirm");
		await clickText(".confirm", "Disconnect");
		await until(
			`document.querySelector(".app-head-action")?.textContent?.trim() === "Connect"`,
			"Notion disconnected",
		);
		await click(".back-arrow");
		await until(
			`document.querySelector(".connect-row[data-app-id='notion'] .connect-state")?.textContent === "Not connected"`,
			"back to the list with Notion Not connected",
		);
		await summaryMatchesConnectedRows("after disconnecting Notion");
		expect(
			(await evaluate(`document.querySelector(".icon-stack") === null`)) === true,
			"the icon stack is gone once 0 apps are connected",
		);
		// The server agrees: nothing is left in the owner's list or in the vault.
		const listed = (await evaluate(
			`fetch("/api/connectors/servers").then((r) => r.json()).then((j) => JSON.stringify(j))`,
		)) as string;
		expect(listed.includes('"servers":[]'), `the server's list is empty (${listed.slice(0, 120)})`);
		expect(!listed.includes(TOKEN), "and its answer carries no secret");
		const vault = readFileSync(path.join(dataDir, "state", "vault.json"), "utf8");
		expect(!vault.includes(TOKEN), "the vault holds nothing of the removed server");

		// ── 7. the same dialog at 375px ──
		await resize(375, 812, true);
		await open(".composer textarea");
		await click(".nav-toggle");
		await sleep(300);
		await click(".connect-pill");
		await until(`document.querySelector(".connect-apps") !== null`, "the dialog at 375px");
		await until(
			`document.querySelectorAll(".connect-rows.presets .connect-row").length === ${CONNECTOR_PRESETS.length} && document.querySelector(".connect-rows:not(.presets) .connect-row") === null`,
			"the empty list at 375px",
		);
		await sleep(350); // the dialog's opening animation scales it: measure it at rest
		await noSideScroll("375px, the empty list");
		const dialogWidth = (await evaluate(
			`(() => { const r = document.querySelector(".connect-apps").getBoundingClientRect(); return { left: r.left, right: r.right, view: window.innerWidth }; })()`,
		)) as { left: number; right: number; view: number };
		expect(
			dialogWidth.left >= -1 && dialogWidth.right <= dialogWidth.view + 1,
			`the dialog fits the window (${Math.round(dialogWidth.left)}…${Math.round(dialogWidth.right)} of ${dialogWidth.view})`,
		);
		// A finger's controls: the add button, the search field and the summary are 44px tall or more.
		for (const [label, selector] of [
			["the search field", "#connect-search"],
			["the connected summary", ".connected-summary"],
			["Add your own app", ".connect-add button"],
		] as const) {
			const height = (await evaluate(
				`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.getBoundingClientRect().height : -1; })()`,
			)) as number;
			// Rounded: a 44px box measures 43.9985px in a 3× window, and it is still a 44px box.
			console.log(`     ${label}: ${height}px tall`);
			expect(Math.round(height) >= 44, `${label} is ${height}px tall at 375px (44px or more)`);
		}
		await screenshot("375-list-empty.png");
		// The add form at 375px, with the private-address tick in sight: still no sideways scroll.
		await clickText(".connect-apps", "Add your own app");
		await until(`document.querySelector("#add-connector-name") !== null`, "the add form at 375px");
		await fill("#add-connector-name", "docs");
		await fill("#add-connector-url", mcpUrl);
		await clickText(".add-connector", "Add");
		await until(`document.querySelector(".connect-private") !== null`, "the tick at 375px");
		await noSideScroll("375px, the add form");
		await screenshot("375-add-form.png");
		await clickText(".add-connector", "Cancel");
		await until(`document.querySelector("#add-connector-name") === null`, "the add form to close");

		// Nothing of the token was printed by the server either.
		expect(!mcpErr.includes(TOKEN), "the MCP server never printed its token");
		socket.close();
		console.log(`screenshots in ${shots}`);
	} finally {
		// The opposite order of the start: the web server, then the harness it writes to. Both are already idempotent.
		await web?.close().catch(() => {});
		await bot?.close().catch(() => {});
	}
}

try {
	await main();
} catch (error) {
	console.error(`FAIL ${error instanceof Error ? error.message : String(error)}`);
	failed = true;
} finally {
	// Chrome AND the MCP server, whichever of them was started, plus every temp directory: one place, and always.
	await cleanup();
}
// A leftover screenshot directory from an older run must not be read as this run's: say which files are new.
const produced = existsSync(shots)
	? readdirSync(shots).filter((file) => file.endsWith(".png"))
	: [];
const producedFan = existsSync(fanShots)
	? readdirSync(fanShots).filter((file) => file.endsWith(".png"))
	: [];
const producedInfo = existsSync(infoShots)
	? readdirSync(infoShots).filter((file) => file.endsWith(".png"))
	: [];
const producedMcard = existsSync(mcardShots)
	? readdirSync(mcardShots).filter((file) => file.endsWith(".png"))
	: [];
const producedTools = existsSync(toolsShots)
	? readdirSync(toolsShots).filter((file) => file.endsWith(".png"))
	: [];
console.log(
	produced.length > 0 ? `screenshots: ${produced.join(", ")}` : "no screenshot was written",
);
console.log(
	producedFan.length > 0
		? `fan screenshots (${fanShots}): ${producedFan.join(", ")}`
		: "no fan screenshot was written",
);
console.log(
	producedInfo.length > 0
		? `info screenshots (${infoShots}): ${producedInfo.join(", ")}`
		: "no info screenshot was written",
);
console.log(
	producedMcard.length > 0
		? `mcard screenshots (${mcardShots}): ${producedMcard.join(", ")}`
		: "no mcard screenshot was written",
);
console.log(
	producedTools.length > 0
		? `tools screenshots (${toolsShots}): ${producedTools.join(", ")}`
		: "no tools screenshot was written",
);
console.log(`${checksPassed}/${checksTotal} checks passed`);
process.exit(failed ? 1 : 0);
