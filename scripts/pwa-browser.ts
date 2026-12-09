// A real-Chrome check of the installable PWA (M7a, docs/m7-design.md), run by hand: builds the UI into a temp dir, serves it
// with a faux-provider bot over a FRESH temp data dir (never the live one), then asks Chrome over CDP: the manifest parses
// without errors, there are zero installability errors, the service worker activates, its cache holds only the offline page,
// and a navigation while the server is down shows the offline fallback. Always cleaned up in `finally`.
// Not part of `npm test`; exits non-zero on the first failed expectation.
//
//   node scripts/pwa-browser.ts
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
	const uiDir = mkdtempSync(path.join(os.tmpdir(), "pibot-pwa-ui-"));
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-pwa-data-"));
	const profile = mkdtempSync(path.join(os.tmpdir(), "pibot-pwa-profile-"));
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
	let serverUp = true;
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

		// Sign in (the one-time link), then load the app.
		await page("Page.navigate", { url: web.signinUrl() });
		await sleep(800);
		await page("Page.navigate", { url: `${web.url}/` });
		await sleep(1500);

		const manifest = (await page("Page.getAppManifest")) as {
			url?: string;
			errors?: { message: string }[];
			data?: string;
		};
		expect(
			(manifest.errors ?? []).length === 0,
			`manifest parses, no errors ${JSON.stringify(manifest.errors ?? [])}`,
		);
		const parsed = JSON.parse(manifest.data ?? "{}") as {
			name?: string;
			display?: string;
			icons?: unknown[];
		};
		expect(
			parsed.name === "Pot" && parsed.display === "standalone" && (parsed.icons?.length ?? 0) === 3,
			"manifest name/display/icons read by Chrome",
		);

		const state = await evaluate(
			`navigator.serviceWorker.ready.then(r => new Promise(res => { const w = r.active; const done = () => res(w.state); if (w.state === 'activated') done(); else w.addEventListener('statechange', () => w.state === 'activated' && done()); }))`,
		);
		expect(state === "activated", `service worker activated (${String(state)})`);
		await sleep(500);
		const caches = (await evaluate(
			`caches.keys().then(async keys => Promise.all(keys.map(async k => [k, (await (await caches.open(k)).keys()).map(r => new URL(r.url).pathname)])))`,
		)) as [string, string[]][];
		expect(
			caches.length === 1 && caches[0]?.[1].length === 1 && caches[0][1][0] === "/offline.html",
			`cache holds only the offline page ${JSON.stringify(caches)}`,
		);
		// Touch the API through the page, then re-check: still nothing from /api.
		await evaluate(`fetch('/api/bots').then(r => r.status)`);
		const after = (await evaluate(
			`caches.keys().then(async keys => Promise.all(keys.map(async k => (await (await caches.open(k)).keys()).length)))`,
		)) as number[];
		expect(after.length === 1 && after[0] === 1, "an /api fetch added nothing to any cache");

		const installability = (await page("Page.getInstallabilityErrors")) as {
			installabilityErrors?: unknown[];
		};
		expect(
			(installability.installabilityErrors ?? []).length === 0,
			`installability errors: ${JSON.stringify(installability.installabilityErrors)}`,
		);

		// Offline: the server goes away (a real network failure), then a navigation.
		await web.close();
		serverUp = false;
		await page("Page.navigate", { url: `${web.url}/` });
		await sleep(1500);
		const text = String(await evaluate(`document.body.innerText`));
		expect(
			/You are offline/.test(text),
			`offline navigation shows the fallback (${JSON.stringify(text.slice(0, 60))})`,
		);
		const net = await evaluate(`fetch('/api/bots').then(() => 'served', () => 'failed')`);
		expect(net === "failed", "/api is never answered from a cache while offline");
		socket.close();
		if (serverUp) await web.close();
	} finally {
		if (serverUp) await web.close().catch(() => {});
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
