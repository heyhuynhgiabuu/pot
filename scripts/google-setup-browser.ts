// A real-Chrome check of the Google setup page inside Connect apps (docs/google-design.md §3 D2/D5/D6, §4 "What the owner
// does once", §5, M10 Google slice C), run by hand like scripts/connect-apps-browser.ts: a REAL pi-bot web server on
// 127.0.0.1, and Chrome driving the served app. Screenshots go to /tmp/pibot-google-setup.
//
// One fixture, and why: the guide only opens once the address pre-check passes, and that check passes only on an https
// address under a public name (D5). A local run has neither (pi-bot serves https behind the owner's proxy or Tailscale,
// src/web/app.ts), so the two Google routes are answered by CDP in this pass — `GET`/`PUT /api/connectors/google-client`
// and `POST …/google-client/check` — exactly as scripts/connect-apps-tools-browser.ts answers `/api/bots` for its no-bot
// pass. Everything else (the dialog, the styles, the app list, the four app pages) is the real server's.
//
// What it does, in order, and what it prints (every line is one `ok`/`FAIL`):
//   1. the sidebar's pill opens the dialog, and its "Google setup" row opens the page;
//   2. a Google app's page with no client saved says "Set up Google first" instead of Connect, and its button opens the
//      setup page — Todoist's page is untouched;
//   3. the guide: Google's own quick-setup page (a new tab, `rel="noopener noreferrer"`), the AI-agent tick, the four
//      sign-in addresses with a Copy button each (a message in the live region, the address still selectable), the secret
//      warning, the file drop, the two fields, Test connection, Remove behind a confirm — and no invented console link;
//   4. the two fields are saved: the request carries the two values and nothing else, the page says "Saved" with the last
//      4 characters, the secret is gone from the DOM, and no console error was logged;
//   5. Test connection reads the check's steps (a tick and a fix per step), then "Google is set up";
//   6. Gmail's page now shows when it last worked, and Sheets' page suggests Drive;
//   7. 1280px and 375px, light and dark: screenshots, no sideways scroll, 44px controls at 375px.
// Cleanup is unconditional (Chrome, the web server, the harness, the temp directories), and every CDP call has its own
// timeout, so a wedged browser fails the run instead of hanging it. Exits non-zero on the first failure.
//
//   node scripts/google-setup-browser.ts
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startWebServer } from "../src/web/app.ts";
import { Auth, loadOwnerKey } from "../src/web/auth.ts";
import { SessionStore } from "../src/web/session-store.ts";
import { openFauxBot } from "../test/helpers/faux-bot.ts";
import { buildUi } from "./build-ui.ts";
import { spawnChrome, waitForChromePort } from "./chrome.ts";

const shots = "/tmp/pibot-google-setup";
const CDP_TIMEOUT_MS = 20_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** The secret the form is typed with: it must never reach the DOM, a screenshot or a log. */
const SECRET = "CANARY-browser-secret-9f3a";
const CLIENT_ID = "1234-browser.apps.googleusercontent.com";
const GOOGLE_APP_IDS = ["gmail", "google-calendar", "google-drive", "google-sheets"] as const;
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
	// Chrome may still be flushing its profile after it exits (CI saw ENOTEMPTY), so retry like connect-apps-browser.ts.
	for (const dir of dirs) {
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		} catch {}
	}
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
	process.on(sig, () => {
		void cleanup().finally(() => process.exit(1));
	});
}

type CdpReply = {
	data?: string;
	result?: { value?: unknown };
	exceptionDetails?: unknown;
	targetId?: string;
	sessionId?: string;
};

/** One step of the stood-in check: the three kinds `src/core/google-setup.ts` answers with. */
type Step = {
	id: "address" | "client" | "app";
	title: string;
	ok: boolean;
	fix?: string;
	app?: string;
	workedAt?: number | null;
};

const now = Date.now();
/** The check before anything is saved: the address is fine (it is the stand-in's premise), the client is not. */
const NO_CLIENT: Step[] = [
	{ id: "address", title: "Your address", ok: true },
	{
		id: "client",
		title: "Your Google client",
		ok: false,
		fix: "Set up Google first: add your client ID and secret.",
	},
	...GOOGLE_APP_IDS.map((id) => ({
		id: "app" as const,
		title:
			id === "google-calendar"
				? "Calendar"
				: id === "google-drive"
					? "Drive"
					: id === "google-sheets"
						? "Sheets"
						: "Gmail",
		ok: false,
		app: `app-${id}`,
		fix: "Sign in to this app in Connect apps.",
	})),
];
/** The check after the client is saved: Gmail has worked, Sheets has not (one tick and one fix on screen). */
const WITH_CLIENT: Step[] = [
	{ id: "address", title: "Your address", ok: true },
	{ id: "client", title: "Your Google client", ok: true },
	...NO_CLIENT.filter((step) => step.id === "app").map((step) =>
		step.app === "app-gmail" ? { ...step, ok: true, fix: undefined, workedAt: now - 30_000 } : step,
	),
];

async function main(): Promise<void> {
	const uiDir = mkdtempSync(path.join(os.tmpdir(), "pibot-google-ui-"));
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-google-data-"));
	const profile = mkdtempSync(path.join(os.tmpdir(), "pibot-google-profile-"));
	dirs.push(uiDir, dataDir, profile);
	mkdirSync(shots, { recursive: true });
	await buildUi(uiDir);

	let bot: Awaited<ReturnType<typeof openFauxBot>> | undefined;
	let web: Awaited<ReturnType<typeof startWebServer>> | undefined;
	try {
		bot = await openFauxBot(dataDir);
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
		/** CDP events: `Fetch.requestPaused` (the Google routes' stand-in) and the page's console errors. */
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

		const consoleErrors: string[] = [];
		const fulfill = (
			requestId: string,
			status: number,
			body: unknown,
			target: string,
		): Promise<CdpReply> =>
			send(
				"Fetch.fulfillRequest",
				{
					requestId,
					responseCode: status,
					responseHeaders: [{ name: "content-type", value: "application/json" }],
					body: Buffer.from(JSON.stringify(body)).toString("base64"),
				},
				target,
			);
		/** The routes this pass answers (the header says why): the client, and the one check. */
		let checkSteps: Step[] = NO_CLIENT;
		/** Every body the form actually sent, so the check can read what left the page. */
		const saves: string[] = [];
		let saved = false;
		let googleRequests = 0;
		let failNextPut = false;
		onEvent = (method, params, target) => {
			if (method === "Runtime.consoleAPICalled") {
				const kind = String(params.type ?? "");
				if (kind !== "error") return;
				const args = (params.args ?? []) as { value?: unknown; description?: string }[];
				consoleErrors.push(args.map((one) => String(one.value ?? one.description ?? "")).join(" "));
				return;
			}
			if (method !== "Fetch.requestPaused") return;
			const requestId = String(params.requestId);
			const request = params.request as
				| { url?: string; method?: string; postData?: string }
				| undefined;
			const url = String(request?.url ?? "");
			const pathname = (() => {
				try {
					return new URL(url).pathname;
				} catch {
					return url;
				}
			})();
			if (pathname === "/api/connectors/google-client" && request?.method === "GET") {
				googleRequests += 1;
				const answer = saved
					? { state: "present", clientId: CLIENT_ID, secretLast4: "9f3a" }
					: { state: "missing" };
				void fulfill(requestId, 200, answer, target);
				return;
			}
			if (pathname === "/api/connectors/google-client" && request?.method === "DELETE") {
				googleRequests += 1;
				saved = false;
				checkSteps = NO_CLIENT;
				void fulfill(
					requestId,
					200,
					{ state: "missing", disconnected: [...GOOGLE_APP_IDS] },
					target,
				);
				return;
			}
			if (pathname === "/api/connectors/google-client" && request?.method === "PUT") {
				googleRequests += 1;
				if (failNextPut) {
					failNextPut = false;
					void fulfill(requestId, 400, { error: "Client ID or secret was refused." }, target);
					return;
				}
				saves.push(String(request.postData ?? ""));
				saved = true;
				checkSteps = WITH_CLIENT;
				void fulfill(
					requestId,
					200,
					{ state: "present", clientId: CLIENT_ID, secretLast4: "9f3a", disconnected: [] },
					target,
				);
				return;
			}
			if (pathname === "/api/connectors/google-client/check") {
				googleRequests += 1;
				void fulfill(
					requestId,
					200,
					{ ok: checkSteps.every((one) => one.ok), steps: checkSteps },
					target,
				);
				return;
			}
			void send("Fetch.continueRequest", { requestId }, target);
		};
		await page("Fetch.enable", { patterns: [{ urlPattern: "*/api/connectors/google-client*" }] });
		await page("Runtime.enable");

		const resize = async (width: number, height: number, touch: boolean): Promise<void> => {
			await page("Emulation.setDeviceMetricsOverride", {
				width,
				height,
				deviceScaleFactor: width < 768 ? 3 : 2,
				mobile: touch,
			});
		};
		/** The page's colour scheme: "light", "dark", or undefined for the system's own. */
		const setTheme = async (value: "light" | "dark" | undefined): Promise<void> => {
			await page("Emulation.setEmulatedMedia", {
				features: value === undefined ? [] : [{ name: "prefers-color-scheme", value }],
			});
			await sleep(150);
		};
		const open = async (selector: string): Promise<void> => {
			if (web === undefined) throw new Error("the web server is not running");
			if (!String(await evaluate("location.href")).startsWith(web.url))
				await page("Page.navigate", { url: `${web.url}/` });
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
				"document.querySelector('.connect-apps')?.innerText?.slice(0, 1200) ?? 'no dialog'",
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
			const clicked = await evaluate(
				`(() => { const wanted = ${JSON.stringify(label)}; const el = [...document.querySelectorAll(${JSON.stringify(`${within} button`)})].find((b) => b.textContent.trim() === wanted); if (!el) return false; el.click(); return true; })()`,
			);
			if (!clicked)
				throw new Error(
					`no "${label}" button in ${within}: ${String(await evaluate(`[...document.querySelectorAll('${within} button')].map((b) => b.textContent.trim()).join('|')`))}`,
				);
			await sleep(200);
		};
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
		const height = async (selector: string): Promise<number> =>
			(await evaluate(
				`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.getBoundingClientRect().height : -1; })()`,
			)) as number;

		await resize(1280, 900, false);
		if (web === undefined) throw new Error("the web server is not running");
		await page("Page.navigate", { url: web.signinUrl() });
		await sleep(800);
		await open(".composer textarea");

		// ── 1. the pill, and the Google setup row ──
		await click(".connect-pill");
		await until(`document.querySelector(".connect-apps") !== null`, "the Connect apps dialog");
		await until(
			`document.querySelector('.google-entry .connect-row button[aria-label="Open Google setup"]') !== null`,
			"the Google setup row",
		);
		expect(
			(await text(".google-entry")).includes("One Google client for the four Google apps"),
			'the row says what it is for: "One Google client for the four Google apps"',
		);
		expect(googleRequests === 0, `no Google requests while opening the list (${googleRequests})`);

		// ── 2. a Google app's page with no client: Set up Google first ──
		await click(".connect-row[data-app-id='todoist'] button");
		await until(`document.querySelector(".app-head") !== null`, "Todoist's page");
		expect(
			(await text(".app-head")).includes("Connect"),
			"Todoist's page still offers Connect (the Google client is not Todoist's)",
		);
		expect(googleRequests === 0, `no Google requests on Todoist's page (${googleRequests})`);
		await click(".back-arrow");
		await until(`document.querySelector(".connect-rows.presets") !== null`, "back to the list");
		await click(".connect-row[data-app-id='gmail'] button");
		await until(`document.querySelector(".app-head") !== null`, "Gmail's page");
		await until(
			`document.querySelector(".app-head")?.innerText?.includes("Set up Google first") === true`,
			"Gmail's Set up Google first line",
		);
		expect(
			googleRequests > 0,
			`Google requests fire once on a Google app page (${googleRequests})`,
		);
		const gmailHead = await text(".app-head");
		console.log(`     Gmail's page says: ${JSON.stringify(gmailHead.slice(0, 200))}`);
		expect(
			gmailHead.includes("Set up Google first: add your client ID and secret."),
			"Gmail's page says Set up Google first, in pi-bot's own sentence (D2, §5)",
		);
		expect(
			(await evaluate(
				`[...document.querySelectorAll(".app-head button")].some((b) => b.textContent.trim() === "Set up Google first")`,
			)) === true,
			"and its one button is Set up Google first, not Connect",
		);
		const gmailState = await text(".app-head .connect-state");
		await screenshot("1280-gmail-setup-first.png");
		await clickText(".app-head", "Set up Google first");
		await until(
			`document.querySelector("#google-open-title") !== null`,
			"the setup page from the app page",
		);
		await click(".back-arrow");
		await until(`document.querySelector(".app-head") !== null`, "back to Gmail");
		await click(".back-arrow");
		await until(`document.querySelector(".connect-rows.presets") !== null`, "back to the list");
		const gmailRow = ".connect-row[data-app-id='gmail']";
		const rowState = await text(`${gmailRow} .connect-state`);
		if (rowState !== gmailState)
			throw new Error(
				`Gmail row says ${JSON.stringify(rowState)}; its page says ${JSON.stringify(gmailState)}`,
			);
		await screenshot("1280-gmail-row-setup-first.png");
		await click(`${gmailRow} button`);
		await until(`document.querySelector(".app-head") !== null`, "Gmail reopens from its row");
		await clickText(".app-head", "Set up Google first");
		await until(
			`document.querySelector("#google-open-title") !== null`,
			"the setup page from the reopened app page",
		);

		// ── 3. the guide ──
		expect(
			(await text(".google-address")).includes("This address looks right for Google."),
			"the address line says This address looks right for Google.",
		);
		const link = (await evaluate(
			`(() => { const a = document.querySelector("a.google-open"); if (!a) return null; return { href: a.getAttribute("href"), target: a.getAttribute("target"), rel: a.getAttribute("rel") }; })()`,
		)) as { href: string; target: string; rel: string } | null;
		expect(
			link?.href ===
				"https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true" &&
				link.target === "_blank" &&
				link.rel === "noopener noreferrer",
			`Open Google setup points at Google's own page, in a new tab (${JSON.stringify(link)})`,
		);
		expect(
			(await text(".connect-apps")).includes("Use this client for an AI-powered agent"),
			"and the guide asks the owner to check the AI-agent tick (§4 step 2)",
		);
		const addresses = (await evaluate(
			`[...document.querySelectorAll(".google-redirect")].map((row) => ({ app: row.querySelector(".google-redirect-app")?.textContent, code: row.querySelector(".google-redirect-address")?.textContent, copy: row.querySelector("button")?.getAttribute("aria-label") }))`,
		)) as { app: string; code: string; copy: string }[];
		const origin = String(await evaluate("location.origin"));
		expect(addresses.length === 4, `four sign-in addresses are listed (${addresses.length})`);
		expect(
			GOOGLE_APP_IDS.every((id) =>
				addresses.some((one) => one.code === `${origin}/api/connectors/oauth/callback/${id}`),
			),
			`each app's address is this origin and its own callback path (${addresses.map((one) => one.code).join(", ")})`,
		);
		expect(
			addresses.every((one) => one.copy === `Copy the sign-in address for ${one.app}`),
			"and every Copy button names its app",
		);
		// A browser without clipboard access (or one whose document is not focused) says so instead of failing silently; the
		// address itself stays selectable either way.
		await click(".google-redirect button");
		await until(
			`document.querySelector(".google-copy-said")?.textContent?.trim() !== ""`,
			"the copy message",
		);
		const said = (await text(".google-copy-said")).trim();
		console.log(`     Copy said: ${JSON.stringify(said)}`);
		expect(
			said === "Copied" || said === "Select it and copy it.",
			`Copy answers in one of pi-bot's two sentences (${JSON.stringify(said)})`,
		);
		expect(
			(await evaluate(
				`(() => { const el = document.querySelector(".google-redirect-address"); return el ? getComputedStyle(el).userSelect : ""; })()`,
			)) === "all",
			"the address itself stays selectable (the fallback is the text, not a dead button)",
		);
		expect(
			(await text(".connect-apps")).includes("Cover the secret before you take a screenshot"),
			"the secret warning is on the page (with the shown-once note)",
		);
		expect(
			(await evaluate(
				`(() => { const el = document.querySelector("#google-client-secret"); return el ? { type: el.type, value: el.value, autoComplete: el.getAttribute("autocomplete") ?? el.getAttribute("autoComplete") } : null; })()`,
			)) !== null,
			"the client secret is a password field",
		);
		const secretField = (await evaluate(
			`(() => { const el = document.querySelector("#google-client-secret"); return { type: el.type, value: el.value }; })()`,
		)) as { type: string; value: string };
		expect(
			secretField.type === "password" && secretField.value === "",
			`it is a password field and starts empty (type=${secretField.type}, value=${JSON.stringify(secretField.value)})`,
		);
		const googleLinks = (await evaluate(
			`[...document.querySelectorAll("a[href]")].map((a) => a.href).filter((href) => href.includes("google"))`,
		)) as string[];
		expect(
			googleLinks.length === 1 &&
				String(googleLinks[0]).includes("console.cloud.google.com/auth/overview/personal"),
			`Google's quick-setup page is the only Google link (no invented console URL: ${googleLinks.length})`,
		);
		expect(
			!(await text(".connect-apps")).includes("enableapi"),
			"and no flows/enableapi link is made up (§4, §8)",
		);
		expect(
			(await evaluate(
				`document.querySelector(".google-remove button")?.hasAttribute("disabled") === true`,
			)) === true,
			"Remove Google setup is disabled while no client is saved",
		);
		await setTheme("light");
		await noSideScroll("1280px, the setup page");
		await screenshot("1280-setup-light.png");
		await setTheme("dark");
		await screenshot("1280-setup-dark.png");
		await setTheme(undefined);

		// ── 4. the two fields: a refused save empties the secret, then a good save succeeds ──
		failNextPut = true;
		await fill("#google-client-id", CLIENT_ID);
		await fill("#google-client-secret", SECRET);
		await clickText(".google-fields", "Save");
		await until(
			`document.querySelector(".alert")?.textContent?.includes("Client ID or secret was refused.") === true`,
			"the refused-save alert",
		);
		expect(
			(await evaluate(
				`(() => { const el = document.querySelector("#google-client-secret"); return el ? el.value : null; })()`,
			)) === "",
			"the secret field stays empty after a refused save",
		);
		expect(
			(await evaluate(
				`(() => { const el = document.querySelector("#google-client-id"); return el ? el.value : null; })()`,
			)) === CLIENT_ID,
			"the client ID stays filled so the user can fix it",
		);
		expect(
			(await evaluate(`document.documentElement.outerHTML.includes(${JSON.stringify(SECRET)})`)) ===
				false,
			"and the refused save never puts the secret back in the DOM",
		);
		await fill("#google-client-secret", SECRET);
		await clickText(".google-fields", "Save");
		await until(
			`document.querySelector(".connect-stored")?.textContent?.includes("secret ends 9f3a") === true`,
			"the Saved line",
		);
		expect(
			(await text(".connect-stored")).trim() ===
				`Saved · client ID ${CLIENT_ID} · secret ends 9f3a`,
			`the page says Saved with the id and the last 4 characters (${JSON.stringify((await text(".connect-stored")).trim())})`,
		);
		const sent = saves.at(-1) ?? "";
		console.log(`     the save sent: ${JSON.stringify(sent)}`);
		expect(
			sent === JSON.stringify({ clientId: CLIENT_ID, clientSecret: SECRET }),
			"the request carried exactly the two values, and nothing else",
		);
		expect(
			(await evaluate(
				`(() => { const el = document.querySelector("#google-client-secret"); return el.value === ""; })()`,
			)) === true,
			"the secret field is empty again after the save",
		);
		expect(
			(await evaluate(`document.documentElement.outerHTML.includes(${JSON.stringify(SECRET)})`)) ===
				false,
			"and the secret is nowhere in the page (not in a value, not in a comment, not in the HTML)",
		);
		await setTheme("light");
		await screenshot("1280-setup-saved-light.png");
		await setTheme("dark");
		await screenshot("1280-setup-saved-dark.png");
		await setTheme(undefined);

		// ── 5. Test connection reads the check's steps ──
		await clickText('[aria-labelledby="google-test-title"]', "Test connection");
		await until(
			`document.querySelectorAll(".google-check .google-check-step").length === 6`,
			"the check's six steps",
		);
		expect(
			(await evaluate(
				`document.querySelector(".google-check-step.ok .google-check-title")?.textContent === "Your address"`,
			)) === true,
			"the address step is ticked",
		);
		expect(
			(await evaluate(
				`[...document.querySelectorAll(".google-check-step.needs-fix")].map((el) => el.querySelector(".google-check-title")?.textContent).join("|")`,
			)) === "Calendar|Drive|Sheets",
			"the apps that have not worked are the steps to fix, in the check's own order",
		);
		expect(
			(await evaluate(
				`[...document.querySelectorAll(".google-check-step.ok")].map((el) => el.querySelector(".google-check-title")?.textContent).join("|")`,
			)) === "Your address|Your Google client|Gmail",
			"the address, the client and Gmail are ticked",
		);
		expect(
			(await text(".connect-apps")).includes("Fix the lines above, then test again."),
			"the closing line sends the owner back to the lines above",
		);

		// ── 6. Gmail's last worked, and Sheets' hint ──
		// Back from the setup page returns to the page it was opened from (the dialog's stack, as everywhere in it): Gmail's.
		await click(".back-arrow");
		await until(`document.querySelector(".app-head") !== null`, "Gmail's page again");
		const worked = await text(".app-head");
		console.log(`     Gmail's page now says: ${JSON.stringify(worked.slice(0, 200))}`);
		expect(
			worked.includes("Last worked just now."),
			"Gmail's page shows when it last worked, from the check (§5)",
		);
		expect(
			!(await evaluate(
				`[...document.querySelectorAll(".app-head button")].some((b) => b.textContent.trim() === "Set up Google first")`,
			)) === true,
			"and no Set up Google first once the client is saved",
		);
		await screenshot("1280-gmail-last-worked.png");
		await click(".back-arrow");
		await until(`document.querySelector(".connect-rows.presets") !== null`, "the list once more");
		await click(".connect-row[data-app-id='google-sheets'] button");
		await until(`document.querySelector(".app-head") !== null`, "Sheets' page");
		expect(
			(await text(".connect-apps")).includes(
				"Google Sheets needs a spreadsheet's address. Connect Google Drive too",
			),
			"Sheets' page suggests Drive (§9)",
		);
		await click(".back-arrow");
		await until(
			`document.querySelector(".connect-rows.presets") !== null`,
			"the list before Remove",
		);

		// ── 6b. Remove Google setup: the confirm pattern, then the four apps' grants are gone ──
		await click(".google-entry button");
		await until(`document.querySelector("#google-remove-title") !== null`, "the setup page again");
		expect(
			(await evaluate(
				`document.querySelector(".google-remove button")?.hasAttribute("disabled") === false`,
			)) === true,
			"Remove Google setup is offered once a client is saved",
		);
		await clickText(".google-remove", "Remove Google setup…");
		await until(`document.querySelector(".confirm") !== null`, "the Remove confirm");
		expect(
			(await text(".confirm")).includes(
				"Gmail, Google Calendar, Google Drive and Google Sheets are disconnected",
			),
			"the question names the four apps the one client signs in (D3)",
		);
		expect(
			(await evaluate(
				`document.activeElement === document.querySelector(".confirm button.ghost")`,
			)) === true,
			"the confirm's focus starts on Cancel, the safe choice",
		);
		// Esc closes the confirm and NOT the whole dialog, restoring focus to Remove Google setup…
		await evaluate(
			`document.querySelector(".confirm").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
		);
		await sleep(150);
		await until(`document.querySelector(".confirm") === null`, "the confirm to close on Esc");
		expect(
			(await evaluate(`document.querySelector("#google-remove-title") !== null`)) === true,
			"and the setup page is still there",
		);
		expect(
			(await evaluate(
				`document.activeElement === document.querySelector(".google-remove button")`,
			)) === true,
			"Esc restores focus to the Remove button",
		);
		await clickText(".google-remove", "Remove Google setup…");
		await until(`document.querySelector(".confirm") !== null`, "the Remove confirm again");
		await clickText(".confirm", "Cancel");
		await until(`document.querySelector(".confirm") === null`, "Cancel to close the confirm");
		expect(
			(await evaluate(`document.querySelector(".confirm") === null`)) === true,
			"Cancel leaves the client alone",
		);
		expect(
			(await evaluate(
				`document.activeElement === document.querySelector(".google-remove button")`,
			)) === true,
			"Cancel restores focus to the Remove button",
		);
		await clickText(".google-remove", "Remove Google setup…");
		await until(`document.querySelector(".confirm") !== null`, "the Remove confirm once more");
		await clickText(".confirm", "Remove");
		await until(
			`document.querySelector(".google-remove .connect-stored")?.textContent?.includes("Google setup removed") === true`,
			"what the removal disconnected",
		);
		expect(
			(await text(".google-remove .connect-stored")).includes(
				"Gmail, Google Calendar, Google Drive and Google Sheets are disconnected",
			),
			"the live region says the four apps are disconnected",
		);
		expect(
			(await evaluate(
				`document.activeElement === document.querySelector("h3.connect-app-name")`,
			)) === true,
			"after Remove disables the button, focus moves to the page heading",
		);
		await click(".back-arrow");
		await until(
			`document.querySelector(".connect-rows.presets") !== null`,
			"the list for the phone pass",
		);

		// ── 7. 375px, light and dark ──
		await resize(375, 812, true);
		await sleep(200);
		await click(".connect-pill").catch(() => {});
		if ((await evaluate(`document.querySelector(".google-entry") !== null`)) === false) {
			// The sheet closed with the resize: open it again (the pill is behind the nav toggle on a phone).
			if ((await evaluate(`document.querySelector(".connect-apps") !== null`)) === false) {
				await click(".nav-toggle");
				await sleep(300);
				await click(".connect-pill");
			}
			await until(`document.querySelector(".google-entry") !== null`, "the list at 375px");
		}
		await click(".google-entry button");
		await until(`document.querySelector("#google-open-title") !== null`, "the setup page at 375px");
		await sleep(200);
		for (const [label, selector] of [
			["Open Google setup", "a.google-open"],
			["Choose the file", ".google-drop button"],
			["Test connection", '[aria-labelledby="google-test-title"] button'],
			["a Copy button", ".google-redirect button"],
		] as const) {
			const measured = await height(selector);
			console.log(`     ${label}: ${measured}px tall`);
			expect(Math.round(measured) >= 44, `${label} is ${measured}px tall at 375px (44px or more)`);
		}
		await setTheme("light");
		await noSideScroll("375px, the setup page");
		await screenshot("375-setup-light.png");
		await setTheme("dark");
		await noSideScroll("375px, the setup page dark");
		await screenshot("375-setup-dark.png");
		await setTheme(undefined);

		// Headless Chrome cannot dismiss the OS picker, so deliver its bubbling cancel event to the actual file input.
		await evaluate(
			`(() => {
				document.querySelector(".google-drop button").focus();
				document.querySelector("#google-client-file").dispatchEvent(new Event("cancel", { bubbles: true }));
			})()`,
		);
		await sleep(150);
		if (
			(await evaluate(
				`document.activeElement === document.querySelector("dialog.connect-apps[open] .google-drop button")`,
			)) !== true
		)
			throw new Error("Cancelling the file picker closed Google setup or moved focus.");
		expect(true, "cancelling the file picker keeps Google setup open and Choose the file focused");
		const escapeKey = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 };
		await page("Input.dispatchKeyEvent", { type: "rawKeyDown", ...escapeKey });
		await page("Input.dispatchKeyEvent", { type: "keyUp", ...escapeKey });
		await until(
			`document.querySelector("dialog.connect-apps") === null`,
			"Esc to close Connect apps itself",
		);

		// The secret never reached a console line either.
		expect(
			consoleErrors.every((line) => !line.includes(SECRET)),
			`no console error mentions the secret (${consoleErrors.length} error(s) logged)`,
		);
		socket.close();
	} finally {
		await web?.close().catch(() => {});
		await bot?.close().catch(() => {});
		await cleanup();
	}
}

try {
	await main();
} catch (error) {
	failed = true;
	console.log(`FAIL ${error instanceof Error ? error.message : String(error)}`);
} finally {
	console.log(failed ? "some checks failed" : "all checks passed");
}
process.exit(failed ? 1 : 0);
