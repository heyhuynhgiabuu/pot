// A real-Chrome check of the per-tool level menus on the Connect apps server detail and bot Settings (in the dialog
// and `#/settings/bots/:slug`), run by hand like scripts/connect-apps-browser.ts: a REAL pi-bot web server, the
// standalone MCP server under scripts/ as a child process over real HTTP behind a bearer token, and Chrome driving the
// served app. Nothing stands in for the wire or for the UI; the only fixture is the no-bot pass, where CDP answers
// `GET /api/bots` with an empty list (an install with no bot is otherwise not reachable: pi-bot always makes a primary bot).
//
// What it does, in order, and what it prints (every line is one `ok`/`FAIL`):
//   1. setup through the API (the forms are the other script's): the docs server, its key, and docs ON for Pi with all
//      four tools enabled;
//   2. the sidebar's pill with Pi's chat open → Manage → the app page: Tool permissions shows collapsed "Reads 3" and
//      "Writes 1" disclosures (`aria-expanded="false"`) with group level menus ("Always allow", "Needs approval"), no tool
//      rows until expanded, and the single hint line;
//   3. it opens: one row per tool with a quiet level menu (`OptionMenu`), no On/Off switches; two tools are set to
//      "Blocked" (`off`), Reads becomes "Mixed" and Writes "Blocked", and the server has the same list;
//   4. it persists: the dialog is closed and reopened, the page is reloaded, and the group/tool levels persist;
//   5. Settings agrees: the bot's Settings page keeps the server On/Off switch with words and shows the same per-tool
//      levels — and a change made THERE shows on the app page;
//   6. 1568px and 375px, light and dark: no sideways scroll, 44px controls at 375px, the dark tokens really applied;
//   7. a refused save (the MCP server is gone, so a read tool cannot be verified): the reason is shown, the menu stays;
//   8. no bot open (`GET /api/bots` answers `[]`): the read-only list and "Open a bot to choose its tools.", no menus;
//   9. another account of the same app (work, same key): its page lists the tools read-only and says Pi uses the Default
//      account — no level menus, because a save edits the bot's one connector for the app, whatever account is on screen;
//  10. a missing key saved in the dialog: Pi was switched on to Docs without a key; after Save the level menus are there at
//      once (no reopening), not the sentence about a key the bot just got;
//  11. a tool level changed while App's record is behind the server (Notes added through the API a moment before, as a
//      chat card's enable does; the bot poll is held, and Notes' page shows App's record lacks it before the click): the
//      save is built over the server's record, so Notes stays;
//  12. a group chat open (Pi's chat closed underneath): Connect apps has no bot, so an app page shows the read-only list;
//      back in Pi's chat, the level menus are Pi's again.
// Cleanup is unconditional (Chrome, the MCP server, the web server, the harness, the temp directories).
//
//   node scripts/connect-apps-tools-browser.ts
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startWebServer } from "../src/web/app.ts";
import { Auth, loadOwnerKey } from "../src/web/auth.ts";
import { SessionStore } from "../src/web/session-store.ts";
import { openRoomsBot } from "../test/helpers/rooms-bot.ts";
import { buildUi } from "./build-ui.ts";
import { spawnChrome, waitForChromePort } from "./chrome.ts";

const repo = path.resolve(import.meta.dirname, "..");
/** The bearer token of the local MCP server: known to the test and the vault, and to nothing on screen. */
const TOKEN = "browser-check-token-7c3a-NEVER-ON-SCREEN";
const shots = "/tmp/pibot-connect-tools";
const CDP_TIMEOUT_MS = 20_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const dirs: string[] = [];
const children: { name: string; child: ChildProcess }[] = [];
let failed = false;

function expect(ok: boolean, what: string): void {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (!ok) failed = true;
}

async function exited(child: ChildProcess, ms: number): Promise<boolean> {
	if (child.exitCode !== null || child.signalCode !== null) return true;
	return await new Promise<boolean>((resolve) => {
		const timer = setTimeout(() => resolve(false), ms);
		child.once("exit", () => {
			clearTimeout(timer);
			resolve(true);
		});
	});
}

async function kill(name: string, child: ChildProcess | undefined): Promise<void> {
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	child.kill("SIGTERM");
	if (await exited(child, 3000)) {
		console.log(`     ${name} stopped`);
		return;
	}
	child.kill("SIGKILL");
	console.log(`${(await exited(child, 3000)) ? "     " : "FAIL "} ${name} killed`);
}

async function cleanup(): Promise<void> {
	for (const { name, child } of children.reverse()) await kill(name, child);
	// Chrome may still be flushing its profile after it exits (CI saw ENOTEMPTY), so retry like google-setup-browser.ts.
	for (const dir of dirs) {
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		} catch {}
	}
}

async function waitForUrl(file: string, server: ChildProcess): Promise<string> {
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

type CdpReply = {
	data?: string;
	result?: { value?: unknown };
	exceptionDetails?: unknown;
	targetId?: string;
	sessionId?: string;
};

async function main(): Promise<void> {
	const uiDir = mkdtempSync(path.join(os.tmpdir(), "pibot-tools-ui-"));
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-tools-data-"));
	const profile = mkdtempSync(path.join(os.tmpdir(), "pibot-tools-profile-"));
	const runDir = mkdtempSync(path.join(os.tmpdir(), "pibot-tools-run-"));
	dirs.push(uiDir, dataDir, profile, runDir);
	mkdirSync(shots, { recursive: true });
	await buildUi(uiDir);

	let bot: Awaited<ReturnType<typeof openRoomsBot>> | undefined;
	let web: Awaited<ReturnType<typeof startWebServer>> | undefined;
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
		const mcpUrl = await waitForUrl(urlFile, mcp);

		// The rooms harness (test/helpers/rooms-bot.ts): the faux provider AND the group chats src/server.ts installs, so
		// step 12 can open a real one; nothing else here sends a message.
		bot = await openRoomsBot(dataDir, {
			connectors: {
				fetch: async (input, init) => {
					const url = String(input);
					if (url.startsWith("https://ai.todoist.net/")) return fetch(mcpUrl, init);
					return fetch(input, init);
				},
			},
		});
		web = await startWebServer({
			bot,
			rooms: bot.rooms,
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
		/** CDP events (only `Fetch.requestPaused` is used) go here; replies go back to the call that asked. */
		let onEvent:
			| ((method: string, params: Record<string, unknown>, sessionId: string) => void)
			| undefined;
		socket.addEventListener("message", (event: MessageEvent) => {
			const message = JSON.parse(String(event.data)) as {
				id?: number;
				method?: string;
				params?: Record<string, unknown>;
				sessionId?: string;
				result?: CdpReply;
				error?: unknown;
			};
			if (message.id !== undefined)
				waiting.get(message.id)?.(message.result ?? { exceptionDetails: message.error });
			else if (message.method !== undefined)
				onEvent?.(message.method, message.params ?? {}, message.sessionId ?? "");
		});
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

		const resize = async (width: number, height: number, touch: boolean): Promise<void> => {
			await page("Emulation.setDeviceMetricsOverride", {
				width,
				height,
				deviceScaleFactor: width < 768 ? 3 : 2,
				mobile: touch,
			});
			await page("Emulation.setTouchEmulationEnabled", { enabled: touch, maxTouchPoints: 5 });
		};
		/** The page's colour scheme: "light" or "dark" through the media query the app's tokens follow. */
		const scheme = async (value: "light" | "dark"): Promise<void> => {
			await page("Emulation.setEmulatedMedia", {
				features: [{ name: "prefers-color-scheme", value }],
			});
			await sleep(150);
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
		/** Type into a field the way a person does (connect-apps-browser.ts's): the value, then the input event React listens for. */
		const fill = async (selector: string, value: string): Promise<void> => {
			const found = (await evaluate(
				`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; setter.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event("input", { bubbles: true })); el.focus(); return true; })()`,
			)) as boolean;
			if (!found) throw new Error(`no ${selector} to type into`);
			await sleep(120);
		};
		const noSideScroll = async (what: string): Promise<void> => {
			const seen = (await evaluate(
				`(() => { const d = document.documentElement; const dialog = document.querySelector(".connect-apps"); return { ok: d.scrollWidth <= window.innerWidth + 1, width: d.scrollWidth, view: window.innerWidth, dialog: dialog ? dialog.scrollWidth <= dialog.clientWidth + 1 : true }; })()`,
			)) as { ok: boolean; width: number; view: number; dialog: boolean };
			expect(seen.ok, `${what}: the page does not scroll sideways (${seen.width} <= ${seen.view})`);
			expect(seen.dialog, `${what}: the dialog does not scroll sideways`);
		};
		const screenshot = async (name: string): Promise<void> => {
			const shot = await page("Page.captureScreenshot", { format: "png" });
			const data = shot.data;
			if (typeof data !== "string" || data === "") throw new Error("no screenshot data");
			writeFileSync(path.join(shots, name), Buffer.from(data, "base64"));
			console.log(`     screenshot ${path.join(shots, name)}`);
		};
		/** Bring the first element `selector` matches into the middle of the view (the phone sheet scrolls: a screenshot should show it). */
		const show = async (selector: string): Promise<void> => {
			await evaluate(
				`document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: "center" })`,
			);
			await sleep(250);
		};
		/** The height of the first element `selector` matches (-1 when there is none). */
		const height = async (selector: string): Promise<number> =>
			(await evaluate(
				`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.getBoundingClientRect().height : -1; })()`,
			)) as number;
		const api = async (method: string, url: string, body?: unknown): Promise<unknown> =>
			evaluate(
				`fetch(${JSON.stringify(url)}, ${JSON.stringify({ method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) })}).then((r) => r.json())`,
			);
		/** The tools of Pi's docs connector as the server has them. */
		const piDocsTools = async (): Promise<Record<string, string>> =>
			(await evaluate(
				`fetch("/api/bots").then((r) => r.json()).then((j) => j.bots.find((b) => b.slug === "pi").connectors.find((c) => c.server === "docs").tools)`,
			)) as Record<string, string>;
		/** The servers Pi's connectors name, and Pi's docs tools, as the server has them now. */
		const piConnectors = async (): Promise<{ servers: string[]; docs: Record<string, string> }> =>
			(await evaluate(
				`fetch("/api/bots").then((r) => r.json()).then((j) => { const c = j.bots.find((b) => b.slug === "pi").connectors; return { servers: c.map((x) => x.server), docs: c.find((x) => x.server === "docs").tools }; })`,
			)) as { servers: string[]; docs: Record<string, string> };
		const ROW = ".tool-disclosure";
		const HINT_LINE =
			"Always allow runs without asking. Needs approval asks you each time. Blocked hides the tool from the bot. Auto-review runs it only when one of your Allow without asking rules matches and safety checks pass; otherwise it asks.";
		/** The bot's name as the server has it; read in step 1. */
		let botName = "";
		const groupToggle = (group: "read" | "write"): string => `#tools-docs-${group}-toggle`;
		const groupMenuBtn = (group: "read" | "write"): string =>
			`#tools-docs-${group}-toggle + .perm-mode-wrap .perm-mode-btn`;
		const groupLevel = async (group: "read" | "write"): Promise<string> =>
			(await evaluate(
				`document.querySelector(${JSON.stringify(groupMenuBtn(group))})?.textContent?.trim() ?? ""`,
			)) as string;
		const toolLevel = async (tool: string, within = ".connect-apps"): Promise<string | null> =>
			(await evaluate(
				`(() => { const row = [...document.querySelectorAll(${JSON.stringify(`${within} .bot-tool-row`)})].find((r) => r.querySelector(".tool-name")?.textContent?.trim() === ${JSON.stringify(tool)}); return row?.querySelector(".perm-mode-btn")?.textContent?.trim() ?? null; })()`,
			)) as string | null;
		const openToolMenu = async (tool: string, within = ".connect-apps"): Promise<void> => {
			const ok = await evaluate(
				`(() => { const row = [...document.querySelectorAll(${JSON.stringify(`${within} .bot-tool-row`)})].find((r) => r.querySelector(".tool-name")?.textContent?.trim() === ${JSON.stringify(tool)}); const btn = row?.querySelector(".perm-mode-btn"); if (!btn) return false; btn.click(); return true; })()`,
			);
			if (!ok) throw new Error(`no tool menu button for ${tool} in ${within}`);
			await until(
				`document.querySelector(${JSON.stringify(`${within} [role="menu"]`)}) !== null`,
				`${tool} level menu opened`,
			);
		};
		const setToolLevel = async (
			tool: string,
			level: "Always allow" | "Auto-review" | "Needs approval" | "Blocked",
			within = ".connect-apps",
		): Promise<void> => {
			await openToolMenu(tool, within);
			await clickText(`${within} [role="menu"]`, level);
		};
		/** The app page of docs, from the sidebar's pill (Pi's chat open behind it) through Manage. */
		const toDocsPage = async (): Promise<void> => {
			await click(".connect-pill");
			await until(
				`document.querySelector(".connect-rows:not(.presets) .connect-row") !== null`,
				"the list",
			);
			await clickText(".connect-rows:not(.presets)", "Manage");
			await until(`document.querySelector(".connect-app-name") !== null`, "the app page");
		};
		const closeDialog = async (): Promise<void> => {
			await click(".connect-head button.ghost.icon-btn:last-of-type");
			await until(`document.querySelector(".connect-apps") === null`, "the dialog to close");
		};
		const expand = async (): Promise<void> => {
			for (const group of ["read", "write"] as const) {
				const expanded = await evaluate(
					`document.querySelector(${JSON.stringify(groupToggle(group))})?.getAttribute("aria-expanded")`,
				);
				if (expanded !== "true") {
					await click(groupToggle(group));
					await until(
						`document.querySelector(${JSON.stringify(groupToggle(group))})?.getAttribute("aria-expanded") === "true"`,
						`${group} group to open`,
					);
				}
			}
		};

		await resize(1568, 1000, false);
		// Headless Chrome's own preference is dark: say "light" for the light passes, so dark is a real change below.
		await scheme("light");
		if (web === undefined) throw new Error("the web server is not running");
		await page("Page.navigate", { url: web.signinUrl() });
		await sleep(800);

		// ── 1. setup through the API: the docs server, its key, docs ON for Pi with every tool enabled ──
		await open(".composer textarea");
		botName = (await evaluate(
			`fetch("/api/bots").then((r) => r.json()).then((j) => j.bots.find((b) => b.slug === "pi").name)`,
		)) as string;
		await api("POST", "/api/connectors/servers", {
			name: "docs",
			url: mcpUrl,
			kind: "bearer",
			allowPrivate: true,
		});
		await api("PUT", "/api/connectors/credentials/docs/default", { secret: TOKEN });
		await api("PATCH", "/api/bots/pi", {
			connectors: [
				{
					server: "docs",
					tools: { list_docs: "read", read_doc: "read", search_docs: "read", append_note: "write" },
				},
			],
		});
		expect(
			Object.keys(await piDocsTools()).length === 4,
			"setup: docs is on for Pi with four tools (through the API)",
		);
		await open(".composer textarea");

		// ── 2. the app page from the sidebar (Pi's chat open): collapsed Reads 3 / Writes 1 with group menus ──
		await toDocsPage();
		await until(`document.querySelector(".tool-disclosure") !== null`, "the Tools card's rows");
		expect(
			(await evaluate(
				`[...document.querySelectorAll(".connect-apps .tool-disclosure")].map((b) => b.textContent?.trim()).join("|")`,
			)) === "Reads 3|Writes 1",
			"collapsed groups read Reads 3|Writes 1",
		);
		expect(
			(await groupLevel("read")) === "Always allow" &&
				(await groupLevel("write")) === "Needs approval",
			`group menus show Always allow and Needs approval (${await groupLevel("read")}, ${await groupLevel("write")})`,
		);
		expect(
			(await evaluate(
				`[...document.querySelectorAll(".connect-apps .tool-disclosure")].every((b) => b.tagName === "BUTTON" && b.getAttribute("aria-expanded") === "false")`,
			)) === true,
			'the group disclosures are real buttons with aria-expanded="false"',
		);
		expect(
			(await evaluate(
				`[...document.querySelectorAll(".connect-apps .tool-disclosure")].every((b) => b.getAttribute("aria-controls") === null && !b.hasAttribute("aria-controls"))`,
			)) === true,
			"collapsed group disclosures carry no aria-controls (nothing to point at yet)",
		);
		expect(
			(await text(".connect-card .card-title .card-count")) === `for ${botName}`,
			`the card says which bot the menus are for (for ${botName})`,
		);
		expect(
			(await evaluate(
				`document.querySelectorAll('.connect-apps .bot-tool-row').length === 0 && document.querySelectorAll('.connect-apps [role="switch"]').length === 0`,
			)) === true,
			"collapsed: no tool rows and no switches on the page",
		);
		expect(
			!(await text(".connect-apps")).includes("Open a bot to choose its tools."),
			"and not the line about opening a bot (a bot IS open)",
		);
		expect((await text(".connect-apps")).includes(HINT_LINE), "the single hint line is shown");
		await noSideScroll("1568px light, the app page, collapsed");
		await screenshot("1568-light-collapsed.png");

		// ── 3. it opens: one row per tool with quiet level menus; setting two to Blocked updates group to Mixed ──
		await expand();
		expect(
			(await evaluate(
				`document.querySelector("#tools-docs-read-toggle")?.getAttribute("aria-controls") === "tools-docs-read-list" && document.getElementById("tools-docs-read-list") !== null && document.querySelector("#tools-docs-write-toggle")?.getAttribute("aria-controls") === "tools-docs-write-list" && document.getElementById("tools-docs-write-list") !== null`,
			)) === true,
			"the open disclosures' aria-controls name the lists (references that exist)",
		);
		expect(
			(await evaluate(`document.querySelectorAll('.connect-apps .bot-tool-row').length`)) === 4,
			"one row per tool (4)",
		);
		const labels = (await evaluate(
			`[...document.querySelectorAll('.connect-apps .bot-tool-row')].map((r) => r.querySelector(".tool-name")?.textContent?.trim() + "=" + r.querySelector(".perm-mode-btn")?.textContent?.trim()).join(" | ")`,
		)) as string;
		console.log(`     the menus: ${labels}`);
		expect(
			(await evaluate(
				`[...document.querySelectorAll('.connect-apps .perm-mode-btn')].every((b) => b.classList.contains("quiet") && b.getAttribute("aria-haspopup") === "menu")`,
			)) === true,
			"every group and tool menu button is a quiet borderless menu button",
		);
		expect(
			labels ===
				"List documents=Always allow | Read a document=Always allow | Search the documents=Always allow | Append a note=Needs approval",
			"each tool row shows its short name and current level",
		);
		expect((await text(".connect-apps")).includes(HINT_LINE), "the hint line stays under the list");
		await noSideScroll("1568px light, the app page, open");
		await screenshot("1568-light-open.png");
		await setToolLevel("Search the documents", "Blocked");
		await until(
			`(() => { const row = [...document.querySelectorAll('.connect-apps .bot-tool-row')].find((r) => r.querySelector(".tool-name")?.textContent?.trim() === "Search the documents"); const btn = row?.querySelector(".perm-mode-btn"); return btn?.textContent?.trim() === "Blocked" && btn?.getAttribute("aria-busy") === "false"; })()`,
			"Search the documents set to Blocked and saved",
		);
		await setToolLevel("Append a note", "Blocked");
		await until(
			`(() => { const row = [...document.querySelectorAll('.connect-apps .bot-tool-row')].find((r) => r.querySelector(".tool-name")?.textContent?.trim() === "Append a note"); const btn = row?.querySelector(".perm-mode-btn"); return btn?.textContent?.trim() === "Blocked" && btn?.getAttribute("aria-busy") === "false"; })()`,
			"Append a note set to Blocked and saved",
		);
		expect(
			(await groupLevel("read")) === "Mixed" && (await groupLevel("write")) === "Blocked",
			`Reads group shows Mixed and Writes shows Blocked (${await groupLevel("read")}, ${await groupLevel("write")})`,
		);
		expect(
			(await evaluate(`document.querySelector('.connect-apps .alert') === null`)) === true,
			"no refusal was shown (both saves went through)",
		);
		const stored = await piDocsTools();
		expect(
			stored.search_docs === "off" && stored.append_note === "off" && stored.list_docs === "read",
			`the server has the same list (${JSON.stringify(stored)})`,
		);
		await screenshot("1568-light-toggled.png");

		// ── 4. it persists: closed and reopened, then the page reloaded ──
		await closeDialog();
		await toDocsPage();
		await until(
			`document.querySelector(".tool-disclosure") !== null`,
			"the Tools card's rows again",
		);
		expect(
			(await groupLevel("read")) === "Mixed" && (await groupLevel("write")) === "Blocked",
			"reopened: Reads shows Mixed and Writes shows Blocked",
		);
		await open(".composer textarea");
		await toDocsPage();
		await until(
			`document.querySelector(".tool-disclosure") !== null`,
			"the Tools card's rows after a reload",
		);
		expect(
			(await groupLevel("read")) === "Mixed" && (await groupLevel("write")) === "Blocked",
			"after a reload: Reads shows Mixed and Writes shows Blocked",
		);
		await expand();
		expect(
			(await toolLevel("Search the documents")) === "Blocked" &&
				(await toolLevel("Append a note")) === "Blocked" &&
				(await toolLevel("List documents")) === "Always allow",
			"the tool levels persisted across the reload",
		);

		// ── 5. Settings agrees — both ways ──
		await closeDialog();
		await evaluate(`location.hash = "#/settings/bots/pi"`);
		await until(
			`document.querySelectorAll(".bot-connector[data-server='docs'] .bot-tool-row").length === 4`,
			"docs' tools in Pi's Settings",
		);
		const settingsServerSwitch = `.bot-connector[data-server='docs'] button[role="switch"][aria-label^="Use Docs with "]`;
		expect(
			(await evaluate(
				`document.querySelector(${JSON.stringify(settingsServerSwitch)})?.textContent.trim()`,
			)) === "On",
			"Settings keeps the server master switch with words (On/Off)",
		);
		const settingsScope = `.bot-connector[data-server='docs']`;
		expect(
			(await toolLevel("Search the documents", settingsScope)) === "Blocked" &&
				(await toolLevel("Append a note", settingsScope)) === "Blocked" &&
				(await toolLevel("List documents", settingsScope)) === "Always allow",
			"the Settings page shows the same tool levels",
		);
		expect(
			(await evaluate(
				`document.querySelector("#bot-tools-docs-read-toggle + .perm-mode-wrap .perm-mode-btn")?.textContent?.trim()`,
			)) === "Mixed",
			"the Settings page shows Reads as Mixed",
		);
		await screenshot("1568-light-settings.png");
		// And the other way: a change made in Settings shows on the app page.
		await setToolLevel("List documents", "Blocked", settingsScope);
		await until(
			`(() => { const row = [...document.querySelectorAll('.bot-connector[data-server="docs"] .bot-tool-row')].find((r) => r.querySelector(".tool-name")?.textContent?.trim() === "List documents"); return row?.querySelector(".perm-mode-btn")?.textContent?.trim() === "Blocked"; })()`,
			"List documents set to Blocked in Settings",
		);
		await evaluate(`location.hash = ""`);
		await until(`document.querySelector("#settings-dialog") === null`, "settings to close");
		await toDocsPage();
		await until(
			`document.querySelector(".tool-disclosure") !== null`,
			"the Tools card's rows once more",
		);
		await expand();
		expect(
			(await toolLevel("List documents")) === "Blocked" &&
				(await toolLevel("Read a document")) === "Always allow" &&
				(await groupLevel("read")) === "Mixed",
			"a change made in Settings shows on the app page (List documents Blocked, Reads Mixed)",
		);
		await closeDialog();

		// ── 6. 1568px and 375px, light and dark ──
		const surface = async (): Promise<{
			scheme: string;
			background: string;
			ink: string;
			menuColor: string;
		}> =>
			(await evaluate(
				`(() => { const d = document.querySelector(".connect-apps"); const s = getComputedStyle(d); const b = document.querySelector(".connect-apps .perm-mode-btn"); return { scheme: getComputedStyle(document.documentElement).colorScheme, background: s.backgroundColor, ink: s.color, menuColor: b ? getComputedStyle(b).color : "" }; })()`,
			)) as { scheme: string; background: string; ink: string; menuColor: string };
		await toDocsPage();
		await expand();
		const lightDesktop = await surface();
		console.log(`     1568 light: ${JSON.stringify(lightDesktop)}`);
		await screenshot("1568-light-open-after-settings.png");
		await scheme("dark");
		const darkDesktop = await surface();
		console.log(`     1568 dark: ${JSON.stringify(darkDesktop)}`);
		expect(
			lightDesktop.scheme.includes("light") && darkDesktop.scheme.includes("dark"),
			"the page follows the colour scheme (light, then dark)",
		);
		expect(
			lightDesktop.background !== darkDesktop.background &&
				lightDesktop.ink !== darkDesktop.ink &&
				lightDesktop.menuColor !== darkDesktop.menuColor,
			"dark really applies the dark tokens to the dialog and level menu buttons",
		);
		await screenshot("1568-dark-open.png");
		await noSideScroll("1568px dark, the app page, open");
		await scheme("light");

		await closeDialog();
		await resize(375, 812, true);
		await open(".composer textarea");
		await click(".nav-toggle");
		await sleep(300);
		await click(".connect-pill");
		await until(
			`document.querySelector(".connect-rows:not(.presets) .connect-row") !== null`,
			"the list at 375px",
		);
		await clickText(".connect-rows:not(.presets)", "Manage");
		await until(
			`document.querySelector(".tool-disclosure") !== null`,
			"the Tools card's rows at 375px",
		);
		expect(
			(await groupLevel("read")) === "Mixed" && (await groupLevel("write")) === "Blocked",
			"375px: Reads shows Mixed and Writes shows Blocked",
		);
		const rowBox = (await evaluate(
			`(() => { const b = document.querySelector(".tool-disclosure"); const r = b.getBoundingClientRect(); const d = document.querySelector(".connect-apps").getBoundingClientRect(); return { left: r.left, right: r.right, dialogRight: d.right, view: window.innerWidth, clipped: b.scrollWidth > b.clientWidth + 1, text: b.textContent.trim() }; })()`,
		)) as { left: number; right: number; dialogRight: number; view: number; clipped: boolean };
		console.log(`     375px the row: ${JSON.stringify(rowBox)}`);
		expect(
			rowBox.left >= -1 &&
				rowBox.right <= rowBox.dialogRight + 1 &&
				rowBox.dialogRight <= rowBox.view + 1,
			`375px: the group disclosure fits the dialog (${Math.round(rowBox.left)}…${Math.round(rowBox.right)} of ${Math.round(rowBox.dialogRight)})`,
		);
		expect(!rowBox.clipped, "375px: the group disclosure text is not clipped");
		const rowHeight = await height(ROW);
		expect(
			Math.round(rowHeight) >= 44,
			`375px: the disclosure is ${rowHeight}px tall (44px or more)`,
		);
		const groupMenuHeight = await height(groupMenuBtn("read"));
		expect(
			Math.round(groupMenuHeight) >= 44,
			`375px: a group level menu is ${groupMenuHeight}px tall (44px or more)`,
		);
		expect(
			(await text(".connect-card .card-title .card-count")) === `for ${botName}`,
			`375px: the card still says for ${botName}`,
		);
		await noSideScroll("375px light, the app page, collapsed");
		await show(ROW);
		await screenshot("375-light-collapsed.png");
		await expand();
		const toolMenuHeight = await height(".connect-apps .bot-tool-row .perm-mode-btn");
		expect(
			Math.round(toolMenuHeight) >= 44,
			`375px: a tool level menu is ${toolMenuHeight}px tall (44px or more)`,
		);
		const fits = (await evaluate(
			`(() => { const rows = [...document.querySelectorAll(".connect-apps .bot-tool-row")]; return rows.every((r) => { const box = r.getBoundingClientRect(); const d = document.querySelector(".connect-apps").getBoundingClientRect(); return box.right <= d.right + 1 && r.scrollWidth <= r.clientWidth + 1; }); })()`,
		)) as boolean;
		expect(fits, "375px: every tool row fits the dialog (the menu button is not pushed out)");
		await noSideScroll("375px light, the app page, open");
		await show(ROW);
		await screenshot("375-light-open.png");
		await scheme("dark");
		const darkPhone = await surface();
		expect(
			darkPhone.background !== lightDesktop.background &&
				darkPhone.menuColor !== lightDesktop.menuColor,
			"375px dark: the dark tokens are applied",
		);
		await screenshot("375-dark-open.png");
		await scheme("light");
		await closeDialog();

		// ── 7. a refused save: the reason is shown and the menu reverts ──
		await resize(1568, 1000, false);
		// The server's own refusal of a read tool it cannot verify (connectors-api.ts prepareBotConnectors), answered for the
		// one PATCH: the real client code parses it, the dialog shows the sentence, and nothing changed locally.
		const REFUSED =
			'Cannot verify that docs\'s tool "list_docs" is read-only because its tools could not be listed. Connect the app and try again, or use "allow" for Always allow, "write" for Ask, or "off" for Never.';
		const fulfill = (
			requestId: string,
			status: number,
			body: string,
			session: string,
		): Promise<CdpReply> =>
			send(
				"Fetch.fulfillRequest",
				{
					requestId,
					responseCode: status,
					responseHeaders: [{ name: "content-type", value: "application/json" }],
					body: Buffer.from(body).toString("base64"),
				},
				session,
			);
		/** What CDP answers instead of the server: the first PATCH (step 7), or the bots list (step 8), or nothing. */
		let standIn: "first-patch" | "no-bots" = "first-patch";
		let refused = 0;
		onEvent = (method, params, session) => {
			if (method !== "Fetch.requestPaused") return;
			const requestId = String(params.requestId);
			const request = params.request as { url?: string; method?: string } | undefined;
			const url = String(request?.url ?? "");
			if (
				standIn === "first-patch" &&
				request?.method === "PATCH" &&
				url.endsWith("/api/bots/pi")
			) {
				refused += 1;
				if (refused === 1) {
					void fulfill(requestId, 409, JSON.stringify({ error: REFUSED }), session);
					return;
				}
			}
			if (standIn === "no-bots" && url.endsWith("/api/bots")) {
				void fulfill(requestId, 200, '{"bots":[]}', session);
				return;
			}
			void send("Fetch.continueRequest", { requestId }, session);
		};
		await page("Fetch.enable", { patterns: [{ urlPattern: "*/api/bots*" }] });
		await toDocsPage();
		await expand();
		expect(
			(await toolLevel("List documents")) === "Blocked",
			"the refused-save pass starts with List documents Blocked",
		);
		await setToolLevel("List documents", "Always allow");
		await until(
			`document.querySelector('.connect-apps .alert[role="alert"]') !== null && (() => { const row = [...document.querySelectorAll('.connect-apps .bot-tool-row')].find((r) => r.querySelector(".tool-name")?.textContent?.trim() === "List documents"); return row?.querySelector(".perm-mode-btn")?.getAttribute("aria-busy") === "false"; })()`,
			"the refusal",
		);
		const refusal = await text(".connect-apps .alert");
		console.log(`     the refusal: ${JSON.stringify(refusal.slice(0, 160))}`);
		expect(refusal.includes(REFUSED), "the server's sentence is shown, whole");
		expect(
			(await toolLevel("List documents")) === "Blocked",
			"the menu stays where the server has it (Blocked): nothing changed locally",
		);
		expect((await groupLevel("read")) === "Mixed", "and the group level did not move");
		await screenshot("1568-light-refused.png");
		// The next save goes through again (the stand-in was for the one PATCH): the menu moves to Always allow, the alert goes.
		await setToolLevel("List documents", "Always allow");
		await until(
			`(() => { const row = [...document.querySelectorAll('.connect-apps .bot-tool-row')].find((r) => r.querySelector(".tool-name")?.textContent?.trim() === "List documents"); const btn = row?.querySelector(".perm-mode-btn"); return btn?.textContent?.trim() === "Always allow" && btn?.getAttribute("aria-busy") === "false"; })()`,
			"List documents set to Always allow after the refusal",
		);
		expect(
			(await evaluate(`document.querySelector('.connect-apps .alert') === null`)) === true,
			"the refusal is gone on the next save",
		);
		await closeDialog();

		// ── 8. no bot open: the read-only list and the line ──
		standIn = "no-bots";
		await open(".main-empty");
		expect(
			(await text(".main-empty")).includes("Pick a bot to start."),
			"with no bot, the main area says to pick one",
		);
		await toDocsPage();
		await until(`document.querySelector(".tool-group") !== null`, "the read-only tools");
		expect(
			(await evaluate(
				`document.querySelector(".tool-disclosure") === null && document.querySelectorAll('.connect-apps .perm-mode-btn').length === 0`,
			)) === true,
			"no bot: no disclosure row and no level menu",
		);
		expect(
			(await text(".connect-apps")).includes("Open a bot to choose its tools."),
			"no bot: the line says to open a bot",
		);
		expect(
			(await evaluate(
				`[...document.querySelectorAll('.connect-apps .tool-group h5')].map((h) => h.textContent).join("|")`,
			)) === "Reads · 3|Writes · 1",
			"no bot: the tools are still listed, read-only",
		);
		await screenshot("1568-light-no-bot.png");
		await closeDialog();
		await resize(375, 812, true);
		await open(".main-empty");
		await click(".nav-toggle");
		await sleep(300);
		await click(".connect-pill");
		await until(
			`document.querySelector(".connect-rows:not(.presets) .connect-row") !== null`,
			"the list at 375px, no bot",
		);
		await clickText(".connect-rows:not(.presets)", "Manage");
		await until(`document.querySelector(".tool-group") !== null`, "the read-only tools at 375px");
		expect(
			(await text(".connect-apps")).includes("Open a bot to choose its tools.") &&
				(await evaluate(`document.querySelectorAll('.connect-apps .perm-mode-btn').length`)) === 0,
			"375px, no bot: the read-only list and the line, no level menu",
		);
		await noSideScroll("375px light, the app page, no bot");
		await show("#tools-docs");
		await screenshot("375-light-no-bot.png");
		await page("Fetch.disable");

		// ── 9. another account of the same app: read-only, and the sentence names the account Pi uses ──
		await resize(1568, 1000, false);
		await open(".composer textarea");
		await api("PUT", "/api/connectors/credentials/docs/work", { secret: TOKEN });
		await toDocsPage();
		await until(
			`document.querySelector(".tool-disclosure") !== null`,
			"the Tools card's rows on the Default account",
		);
		const beforeOther = { read: await groupLevel("read"), write: await groupLevel("write") };
		expect(
			beforeOther.read === "Mixed" && beforeOther.write === "Blocked",
			`the Default account's page has Pi's level menus (${JSON.stringify(beforeOther)})`,
		);
		await clickText(".connect-card", "Add another account");
		await fill("#another-account-docs", "work");
		await clickText(".add-field", "Add");
		await until(
			`document.querySelector(".account-row.active")?.textContent === "work" && (document.querySelector(".tool-group") !== null || document.querySelector(".tool-disclosure") !== null)`,
			"the work account's page, with its tools",
		);
		expect(
			(await evaluate(
				`[...document.querySelectorAll('.connect-apps .account-row')].map((b) => b.textContent).join("|")`,
			)) === "Default account|work",
			"the Accounts block lists the Default account and work, work as current",
		);
		const otherPage = await text(".connect-apps");
		expect(
			otherPage.includes(
				`${botName} uses Docs with the Default account. Choose that account above to change its tools.`,
			),
			`another account: the sentence says which account ${botName} uses (${JSON.stringify(otherPage.slice(otherPage.indexOf("Tools"), otherPage.indexOf("Tools") + 160))})`,
		);
		expect(
			(await evaluate(
				`document.querySelector(".tool-disclosure") === null && document.querySelectorAll('.connect-apps .perm-mode-btn').length === 0`,
			)) === true,
			"another account: no disclosure row and no level menu (a save would edit the bot's Default account)",
		);
		expect(
			(await evaluate(
				`[...document.querySelectorAll('.connect-apps .tool-group h5')].map((h) => h.textContent).join("|")`,
			)) === "Reads · 3|Writes · 1",
			"another account: the tools are listed, read-only",
		);
		await show("#accounts-docs");
		await screenshot("1568-light-other-account.png");
		// Back on the Default account: Pi's level menus.
		await clickText(".account-list", "Default account");
		await until(
			`document.querySelector(".tool-disclosure") !== null`,
			"the Default account's level menus again",
		);
		expect(
			(await groupLevel("read")) === beforeOther.read &&
				(await groupLevel("write")) === beforeOther.write,
			`back on the Default account: ${JSON.stringify(beforeOther)}`,
		);
		await closeDialog();

		// ── 10. a missing key saved in the dialog: the level menus follow at once ──
		// Pi is on Docs with no key (what Settings allows: a bot is switched on before its credential exists); here its tool
		// choices stay, only the key goes. The empty JSON body is the router's rule for every write (`requireJson`).
		await api("DELETE", "/api/connectors/credentials/docs/work", {});
		await api("DELETE", "/api/connectors/credentials/docs/default", {});
		await open(".composer textarea");
		await click(".connect-pill");
		await until(
			`document.querySelector(".connect-rows:not(.presets) .connect-row .connect-state")?.textContent === "Needs a key"`,
			"the docs row to settle on Needs a key",
		);
		await clickText(".connect-rows:not(.presets)", "Connect");
		await until(
			`document.querySelector("#credential-field-docs-default") !== null && (document.querySelector(".connect-apps")?.innerText ?? "").includes("Add its key above to see the tools it offers.")`,
			"the Docs page waiting for its key",
		);
		expect(
			(await evaluate(`document.querySelector(".tool-disclosure") === null`)) === true,
			"without a key: no level menus yet",
		);
		await fill("#credential-field-docs-default", TOKEN);
		await clickText(".connect-card", "Save");
		await until(
			`document.querySelector(".connect-stored") !== null && document.querySelector(".connect-state.connected") !== null`,
			"the key saved and the app answering with its tools",
		);
		expect(
			(await evaluate(`document.querySelector(".tool-disclosure") !== null`)) === true,
			"the key saved in this dialog: the level menus are there at once, no reopening",
		);
		expect(
			(await groupLevel("read")) === beforeOther.read &&
				(await groupLevel("write")) === beforeOther.write,
			`the key saved in this dialog: group levels match (${JSON.stringify(beforeOther)})`,
		);
		expect(
			!(await text(".connect-apps")).includes("Add its key above to choose individual tools."),
			"and not the sentence about a key the bot just got",
		);
		await expand();
		expect(
			(await evaluate(`document.querySelectorAll('.connect-apps .bot-tool-row').length`)) === 4,
			"the key saved: one row per tool (4), with their level menus",
		);
		await screenshot("1568-light-key-saved.png");

		// ── 11. a tool level changed while App's record is behind the server: Notes stays ──
		// Notes is added to Pi through the API a moment before (what a chat card's enable does behind the page). App's bot
		// poll is HELD for this step: with the tab "hidden" the poll skips itself (App.tsx), so App's record stays the
		// pre-PATCH one whatever the 4 s timer does, and the precondition is OBSERVED before the click: Notes' page says Pi
		// doesn't use it yet — that sentence is App's record (the dialog's menus read it), which still lacks Notes. The
		// old save PATCHed a list built from that record and dropped Notes.
		await api("POST", "/api/connectors/servers", {
			name: "notes",
			url: mcpUrl,
			kind: "bearer",
			allowPrivate: true,
		});
		await api("PUT", "/api/connectors/credentials/notes/default", { secret: TOKEN });
		// Notes must be in the dialog's list, which is read on open: close and reopen it (Pi's chat is still open).
		await closeDialog();
		await evaluate(
			`Object.defineProperty(document, "hidden", { configurable: true, get: () => true })`,
		);
		await api("PATCH", "/api/bots/pi", {
			connectors: [
				{ server: "docs", tools: await piDocsTools() },
				{ server: "notes", tools: {} },
			],
		});
		expect(
			(await piConnectors()).servers.join("|") === "docs|notes",
			"setup: the server has Docs and Notes for Pi",
		);
		/** Open the page of the server row named `name` from the list (the rows are not in a fixed order for a click). */
		const openServer = async (name: string): Promise<void> => {
			await click(".connect-pill");
			await until(
				`document.querySelector(".connect-rows:not(.presets) .connect-row") !== null`,
				"the list",
			);
			const opened = await evaluate(
				`(() => { const row = [...document.querySelectorAll('.connect-rows:not(.presets) .connect-row')].find((r) => r.querySelector('.connect-row-name')?.textContent === ${JSON.stringify(name)}); const button = row?.querySelector('button'); if (!button) return false; button.click(); return true; })()`,
			);
			if (!opened) throw new Error(`no row named ${name} in the list`);
			await until(
				`document.querySelector(".connect-app-name")?.textContent === ${JSON.stringify(name)}`,
				`the ${name} page`,
			);
		};
		await openServer("Notes");
		await until(`document.querySelector(".tool-group") !== null`, "Notes' tools, read-only");
		const precondition = await text(".connect-apps");
		expect(
			precondition.includes(`${botName} doesn't use Notes yet.`),
			`precondition: App's bot list still lacks Notes as the dialog shows it (${JSON.stringify(precondition.slice(precondition.indexOf("Tools"), precondition.indexOf("Tools") + 120))})`,
		);
		await screenshot("1568-light-stale-record-precondition.png");
		// Back to Docs: the level menu is changed while App's record is still the pre-PATCH one (the poll is held).
		await click(".connect-head button.back-arrow");
		await until(
			`document.querySelector(".connect-rows:not(.presets) .connect-row") !== null`,
			"the list again",
		);
		const docsRow = await evaluate(
			`(() => { const row = [...document.querySelectorAll('.connect-rows:not(.presets) .connect-row')].find((r) => r.querySelector('.connect-row-name')?.textContent === "Docs"); const button = row?.querySelector('button'); if (!button) return false; button.click(); return true; })()`,
		);
		if (!docsRow) throw new Error("no Docs row in the list");
		await until(
			`document.querySelector(".tool-disclosure") !== null`,
			"the Tools card's rows on Docs",
		);
		expect(
			(await text(".connect-card .card-title .card-count")) === `for ${botName}`,
			"Docs' page has Pi's level menus (its record still has Docs)",
		);
		await expand();
		await setToolLevel("Read a document", "Blocked");
		await until(
			`(() => { const row = [...document.querySelectorAll('.connect-apps .bot-tool-row')].find((r) => r.querySelector(".tool-name")?.textContent?.trim() === "Read a document"); const btn = row?.querySelector(".perm-mode-btn"); return btn?.textContent?.trim() === "Blocked" && btn?.getAttribute("aria-busy") === "false"; })()`,
			"Read a document set to Blocked and saved",
		);
		const afterStale = await piConnectors();
		expect(
			afterStale.servers.includes("notes") && afterStale.docs.read_doc === "off",
			`the save was built over the server's record: Notes stays, and the one tool is off (${afterStale.servers.join("|")}, read_doc=${afterStale.docs.read_doc})`,
		);
		expect(
			(await evaluate(`document.querySelector('.connect-apps .alert') === null`)) === true,
			"and no refusal was shown",
		);
		// The poll is let go again (the own property goes; the prototype's `hidden` is back), and the dialog closes.
		await evaluate(`delete document.hidden`);
		await closeDialog();

		// ── 12. a group chat: Connect apps has no bot, so an app page shows the read-only list ──
		const scout = (await api("POST", "/api/bots", { name: "Scout" })) as { bot: { slug: string } };
		await api("POST", "/api/rooms", { members: ["pi", scout.bot.slug], title: "Trip" });
		await open(".composer textarea");
		await until(`document.querySelector(".room-row") !== null`, "the group chat in the sidebar");
		await click(".room-row");
		await until(
			`document.querySelector(".room-row.selected") !== null && document.querySelector(".composer textarea") !== null`,
			"the group chat open (Pi's chat closed underneath: Pi stays the selected bot for the way back)",
		);
		await toDocsPage();
		await until(
			`document.querySelector(".tool-group") !== null || document.querySelector(".tool-disclosure") !== null`,
			"docs' tools over the group chat",
		);
		const overRoom = await text(".connect-apps");
		expect(
			overRoom.includes("Open a bot to choose its tools.") &&
				(await evaluate(
					`document.querySelector(".tool-disclosure") === null && document.querySelectorAll('.connect-apps .perm-mode-btn').length === 0`,
				)) === true,
			"a group chat: the read-only list and the line about opening a bot — no level menu for the bot whose chat is closed",
		);
		expect(!overRoom.includes(`for ${botName}`), "and nothing on the page names the previous bot");
		await screenshot("1568-light-room.png");
		await closeDialog();
		// Back in Pi's chat: its level menus again.
		await evaluate(
			`[...document.querySelectorAll('.pi-dock button.dock-slot, button.row:not(.room-row)')].find((b) => b.textContent.includes(${JSON.stringify(botName)}))?.click()`,
		);
		await until(
			`document.querySelector(".room-row.selected") === null && document.querySelector(".dock-slot.selected") !== null && document.querySelector(".composer textarea") !== null`,
			"Pi's chat again",
		);
		await toDocsPage();
		await until(
			`document.querySelector(".tool-disclosure") !== null`,
			"Pi's level menus in Pi's chat",
		);
		expect(
			(await text(".connect-card .card-title .card-count")) === `for ${botName}`,
			"back in Pi's chat: the level menus are Pi's again",
		);
		await closeDialog();

		// ── 13. Todoist write tool set to Auto-review -> reload -> still Auto-review, bot record stores "review" ──
		const reviewShots = "/tmp/pibot-review";
		mkdirSync(reviewShots, { recursive: true });
		await bot.connectors.vault.writeOAuth("app-todoist", "default", {
			clientInformation: { client_id: "browser-check-todoist" },
			tokens: { access_token: TOKEN, token_type: "Bearer" },
			tokensExpireAt: Date.now() + 3_600_000,
			discovery: { authorizationServerUrl: "https://todoist.com" },
			scope: "data:read_write",
			redirectUri: "https://example.com/api/connectors/oauth/callback/todoist",
		});
		const openTodoistPage = async (): Promise<void> => {
			await click(".connect-pill");
			await until(
				`document.querySelector(".connect-row[data-app-id='todoist'] .connect-state")?.textContent === "Connected"`,
				"Todoist Connected in list",
			);
			await click(".connect-row[data-app-id='todoist'] button");
			await until(
				`document.querySelector('[aria-labelledby="app-tool-permissions-todoist"]') !== null`,
				"Todoist Tool permissions card",
			);
		};
		await resize(1280, 800, false);
		await open(".composer textarea");
		await openTodoistPage();
		await click('[aria-labelledby="app-tool-permissions-todoist"] button[role="switch"]');
		await until(
			`document.querySelector("#app-tools-todoist-write-toggle") !== null`,
			"Todoist Writes group after enabling",
		);
		await click("#app-tools-todoist-write-toggle");
		await until(
			`document.querySelector("#app-tools-todoist-write-list") !== null`,
			"Todoist Writes list expanded",
		);
		await scheme("dark");
		await openToolMenu("Append a note", '[aria-labelledby="app-tool-permissions-todoist"]');
		const todoistMenuOptions = (await evaluate(
			`[...document.querySelectorAll('[aria-labelledby="app-tool-permissions-todoist"] [role="menu"] [role="menuitemradio"]')].map((b) => b.textContent?.trim())`,
		)) as string[];
		expect(
			JSON.stringify(todoistMenuOptions) ===
				JSON.stringify(["Always allow", "Auto-review", "Needs approval", "Blocked"]),
			`Todoist write tool offers 4 options in order (${JSON.stringify(todoistMenuOptions)})`,
		);
		await show('[aria-labelledby="app-tool-permissions-todoist"] [role="menu"]');
		const darkShot = await page("Page.captureScreenshot", { format: "png" });
		if (typeof darkShot.data !== "string" || darkShot.data === "")
			throw new Error("no dark screenshot data");
		writeFileSync(
			path.join(reviewShots, "1280-dark-menu.png"),
			Buffer.from(darkShot.data, "base64"),
		);
		console.log(`     screenshot ${path.join(reviewShots, "1280-dark-menu.png")}`);

		// Mobile 375px light menu screenshot
		await closeDialog();
		await resize(375, 812, true);
		await scheme("light");
		await open(".composer textarea");
		await click(".nav-toggle");
		await sleep(300);
		await openTodoistPage();
		await click("#app-tools-todoist-write-toggle");
		await until(
			`document.querySelector("#app-tools-todoist-write-list") !== null`,
			"Todoist Writes list expanded at 375px",
		);
		await openToolMenu("Append a note", '[aria-labelledby="app-tool-permissions-todoist"]');
		await show('[aria-labelledby="app-tool-permissions-todoist"] [role="menu"]');
		await noSideScroll("375px light, Todoist Auto-review menu open");
		const lightShot = await page("Page.captureScreenshot", { format: "png" });
		if (typeof lightShot.data !== "string" || lightShot.data === "")
			throw new Error("no light screenshot data");
		writeFileSync(
			path.join(reviewShots, "375-light-menu.png"),
			Buffer.from(lightShot.data, "base64"),
		);
		console.log(`     screenshot ${path.join(reviewShots, "375-light-menu.png")}`);

		await clickText(
			'[aria-labelledby="app-tool-permissions-todoist"] [role="menu"]',
			"Auto-review",
		);
		await until(
			`(() => { const row = [...document.querySelectorAll('[aria-labelledby="app-tool-permissions-todoist"] .bot-tool-row')].find((r) => r.querySelector(".tool-name")?.textContent?.trim() === "Append a note"); const btn = row?.querySelector(".perm-mode-btn"); return btn?.textContent?.trim() === "Auto-review" && btn?.getAttribute("aria-busy") === "false"; })()`,
			"Todoist Append a note set to Auto-review",
		);
		expect(
			(await evaluate(
				`document.querySelector("#app-tools-todoist-write-toggle + .perm-mode-wrap .perm-mode-btn")?.textContent?.trim()`,
			)) === "Mixed",
			"Todoist Writes group shows Mixed when Append a note is Auto-review",
		);
		const storedTodoist = (await evaluate(
			`fetch("/api/bots").then((r) => r.json()).then((j) => j.bots.find((b) => b.slug === "pi").connectors.find((c) => c.server === "app-todoist").tools)`,
		)) as Record<string, string>;
		expect(
			storedTodoist.append_note === "review",
			`Todoist bot record stores "review" (${JSON.stringify(storedTodoist)})`,
		);

		// Reload page and confirm Auto-review persists in UI and on server.
		await closeDialog();
		await resize(1280, 800, false);
		await open(".composer textarea");
		await openTodoistPage();
		await click("#app-tools-todoist-write-toggle");
		await until(
			`document.querySelector("#app-tools-todoist-write-list") !== null`,
			"Todoist Writes list expanded after reload",
		);
		expect(
			(await toolLevel("Append a note", '[aria-labelledby="app-tool-permissions-todoist"]')) ===
				"Auto-review",
			"Todoist Append a note still displays Auto-review after reload",
		);
		socket.close();
		console.log(`screenshots in ${shots}`);
	} finally {
		await web?.close().catch(() => {});
		await bot?.close().catch(() => {});
	}
}

process.on("SIGINT", () => {
	void cleanup().then(() => process.exit(1));
});
process.on("SIGTERM", () => {
	void cleanup().then(() => process.exit(1));
});

try {
	await main();
} catch (error) {
	console.error(`FAIL ${error instanceof Error ? error.message : String(error)}`);
	failed = true;
} finally {
	await cleanup();
}
process.exit(failed ? 1 : 0);
