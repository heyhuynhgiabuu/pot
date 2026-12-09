// A headless Chrome check of the sidebar's living blobs (docs/design.md §11), run by hand: the real Sidebar and app.css,
// bundled with fixture bots (no server) and opened from file://. Moves the mouse over blob avatars and reads what the browser
// computed: the eyes' translate follows the pointer's direction and resets on leave, the blink runs on hover, only a working
// blob runs its working turn (avatar-work-turn), a room's stack and the glyph/initial avatars stay clean, and under prefers-reduced-motion nothing in the
// sidebar animates and the eyes ignore the pointer. Screenshots (32px row, 56px tile, rail) go to /tmp/pibot-gaze/.
// Not part of `npm test`; prints what it saw and exits non-zero on the first failed expectation.
//
//   node scripts/avatar-gaze-browser.ts
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { buildUiCss } from "./build-ui.ts";
import { spawnChrome, waitForChromePort } from "./chrome.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(path.join(os.tmpdir(), "pibot-gaze-page-"));
const profile = mkdtempSync(path.join(os.tmpdir(), "pibot-gaze-profile-"));
const shots = "/tmp/pibot-gaze";
mkdirSync(shots, { recursive: true });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let chrome: ChildProcess | undefined;

function cleanup(): void {
	chrome?.kill("SIGKILL");
	rmSync(work, { recursive: true, force: true });
	try {
		rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	} catch {}
}
function fail(what: string): never {
	console.error(`FAIL: ${what}`);
	cleanup();
	process.exit(1);
}
function expect(ok: boolean, what: string): void {
	if (!ok) fail(what);
	console.log(`ok   ${what}`);
}

const entry = `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { Chat } from "${root}/web/src/Chat.tsx";
import { Sidebar } from "${root}/web/src/Sidebar.tsx";
import { AvatarsContext, PrimaryContext } from "${root}/web/src/icons.tsx";
const noop = () => {};
const bot = (slug, name, extra = {}) => ({ slug, name, role: "", busy: false, failed: false, lastActivityAt: 1000, preview: "", hosts: [], hostsSource: "bot", sandboxed: true, primary: slug === "pi", ...extra });
const BOTS = [bot("pi", "Pi"), bot("scout", "Scout", { busy: true, position: 0 }), bot("ada", "Ada", { position: 1 }), bot("kai", "Kai", { position: 2, busy: true }), bot("zed", "Zed", { pinned: true, pinnedAt: 1, busy: true }), bot("amy", "Amy", { pinned: true, pinnedAt: 2 })];
const ROOMS = [{ id: "r1", title: "Duo", members: [{ slug: "scout", name: "Scout" }, { slug: "ada", name: "Ada" }], readOnly: false, busy: true, lastActivityAt: 2000, preview: "", createdAt: 1 }];
const blobs = new Map([["pi", { shape: "circle", color: 0 }], ["scout", { shape: "heart", color: 7 }], ["zed", { shape: "gear", color: 3 }], ["amy", { shape: "heart", color: 2 }], ["ada", { shape: "heart", color: 5 }]]);
const rail = location.hash === "#rail";
const headerMode = location.hash === "#header";
const rootEl = document.getElementById("root");
if (headerMode) rootEl.style.width = "760px";
const handle = { chat: { entries: [], live: { busy: false, tools: [] }, cursor: 0, needsRefetch: false, loaded: true }, status: "live", error: undefined, loadingOlder: false, loadOlder: async () => {}, refresh: async () => {}, react: async () => {} };
const view = headerMode
	? createElement(Chat, { bot: bot("pi", "Pi", { role: "Main assistant" }), bots: BOTS, handle, onUnauthorized: noop, onOpenSites: noop })
	: createElement(Sidebar, { bots: BOTS, rooms: ROOMS, selected: "pi", rail, width: rail ? 64 : 272, busyOf: (b) => b.busy, seen: {}, now: 5000, onSelect: noop, onNewBot: noop, onConnectApps: noop, onLogout: noop });
createRoot(rootEl).render(createElement(PrimaryContext.Provider, { value: "pi" }, createElement(AvatarsContext.Provider, { value: blobs }, view)));
`;

type CdpResult = {
	result?: { value?: unknown };
	exceptionDetails?: unknown;
	data?: string;
	targetId?: string;
	sessionId?: string;
};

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

async function main(): Promise<void> {
	await build({
		stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "gaze-page.ts" },
		outfile: path.join(work, "page.js"),
		bundle: true,
		target: "es2022",
		format: "esm",
		platform: "browser",
		jsx: "automatic",
		tsconfig: path.join(root, "web", "tsconfig.json"),
		define: { "process.env.NODE_ENV": '"production"' },
		logLevel: "warning",
	});
	await buildUiCss(path.join(work, "app.css"));
	writeFileSync(
		path.join(work, "index.html"),
		`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="app.css"></head><body><div id="root" style="width:272px;height:100vh"></div><script type="module" src="page.js"></script></body></html>`,
	);

	chrome = spawnChrome(profile, ["--allow-file-access-from-files"]);
	const port = await waitForChromePort(profile, chrome);
	const version = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as {
		webSocketDebuggerUrl: string;
	};
	const cdp = new Cdp(version.webSocketDebuggerUrl);
	await cdp.open();
	const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
	const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
	const session = String(sessionId);
	const page = (method: string, params?: unknown) => cdp.send(method, params, session);
	await page("Page.enable");
	await page("Emulation.setDeviceMetricsOverride", {
		width: 900,
		height: 760,
		deviceScaleFactor: 2,
		mobile: false,
	});

	const evaluate = async (expression: string): Promise<unknown> => {
		const result = await page("Runtime.evaluate", {
			expression,
			awaitPromise: true,
			returnByValue: true,
		});
		if (result.exceptionDetails)
			fail(`evaluate ${expression}: ${JSON.stringify(result.exceptionDetails)}`);
		return result.result?.value;
	};
	const open = async (hash: string): Promise<void> => {
		await page("Page.navigate", { url: "about:blank" });
		await page("Page.navigate", { url: `file://${path.join(work, "index.html")}${hash}` });
		for (let i = 0; i < 100; i++) {
			await sleep(100);
			if (await evaluate(`document.querySelector('.avatar') !== null`)) break;
		}
		await sleep(300);
	};
	const move = (x: number, y: number) =>
		page("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
	const centre = async (selector: string): Promise<{ x: number; y: number; w: number }> => {
		const box = (await evaluate(
			`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width }; })()`,
		)) as { x: number; y: number; w: number } | null;
		if (!box) fail(`no ${selector}`);
		return box;
	};
	const eyeVars = (selector: string) =>
		evaluate(
			`(() => { const a = document.querySelector(${JSON.stringify(selector)}); const e = a.querySelector('.blob-eye'); const b = a.querySelector('.blob'); return { x: a.style.getPropertyValue('--eye-x'), y: a.style.getPropertyValue('--eye-y'), translate: getComputedStyle(e).translate, bx: a.style.getPropertyValue('--blob-x'), by: a.style.getPropertyValue('--blob-y'), btranslate: getComputedStyle(b).translate }; })()`,
		) as Promise<{
			x: string;
			y: string;
			translate: string;
			bx: string;
			by: string;
			btranslate: string;
		}>;
	const animations = (selector: string, within: "eyes" | "body" | "all") =>
		evaluate(
			`(() => { const a = document.querySelector(${JSON.stringify(selector)}); const nodes = ${within === "eyes" ? "[...a.querySelectorAll('.blob-eye')]" : within === "body" ? "[a.querySelector('.blob')]" : "[a, ...a.querySelectorAll('*')]"}; return nodes.flatMap((n) => n.getAnimations().map((x) => x.animationName ?? x.transitionProperty)); })()`,
		) as Promise<string[]>;
	const num = (value: string): number => Number.parseFloat(value);

	// One surface at a time: where the avatars are (selectors by order in the fixture).
	const surfaces = (hash: string) =>
		hash === "#rail"
			? {
					idle: ".rail-bot > .blob-avatar:not(.working)",
					busy: ".rail-bot > .blob-avatar.working",
					size: 32,
				}
			: {
					idle: ".pi-dock .dock-slot > .blob-avatar:not(.working)",
					busy: ".pi-dock .dock-slot > .blob-avatar.working",
					size: 40,
				};

	for (const hash of ["", "#rail"]) {
		const label = hash === "" ? "sidebar" : "rail";
		await open(hash);
		const { idle, busy, size } = surfaces(hash);
		// Idle blob: no working turn before any hover.
		expect(
			(await animations(idle, "body")).length === 0,
			`${label}: an idle blob does not animate at rest`,
		);
		expect(
			(await animations(busy, "body")).includes("avatar-work-turn"),
			`${label}: a working blob runs its working turn at rest (no hover)`,
		);
		expect((await animations(idle, "eyes")).length === 0, `${label}: no blink without a hover`);

		// Hover the idle blob and glance in four directions: the eyes' translate follows the pointer.
		const c = await centre(idle);
		await move(c.x - 100, c.y - 100); // enter the surface from outside the avatar
		await move(c.x + 1, c.y);
		await sleep(40);
		const blink = await animations(idle, "eyes");
		expect(
			blink.filter((name) => name === "avatar-blink").length === 2,
			`${label}: both eyes run the one-shot blink on hover (${blink.join(",")})`,
		);
		const reach = c.w / 2 - 1;
		const probes: [string, number, number][] = [
			["right", reach, 0],
			["left", -reach, 0],
			["down", 0, reach],
			["up", 0, -reach],
		];
		for (const [name, dx, dy] of probes) {
			await move(c.x + dx, c.y + dy);
			await sleep(300);
			const seen = await eyeVars(idle);
			const [tx, ty] = seen.translate.split(" ").map(num);
			const ok =
				name === "right"
					? num(seen.x) > 0 && Math.abs(num(seen.y)) < 0.01 && (tx as number) > 0
					: name === "left"
						? num(seen.x) < 0 && Math.abs(num(seen.y)) < 0.01 && (tx as number) < 0
						: name === "down"
							? num(seen.y) > 0 && Math.abs(num(seen.x)) < 0.01 && (ty as number) > 0
							: num(seen.y) < 0 && Math.abs(num(seen.x)) < 0.01 && (ty as number) < 0;
			expect(
				ok,
				`${label}: pointer ${name} → --eye-x=${seen.x} --eye-y=${seen.y}, computed translate ${seen.translate}`,
			);
			const travel = Math.hypot(num(seen.x), num(seen.y)) * (size / 48);
			expect(
				travel <= size * 0.04 + 0.01,
				`${label}: travel ${travel.toFixed(2)}px ≤ ${(size * 0.04).toFixed(2)}px (4 % of ${size})`,
			);
			// The body follows the gaze at BODY_FOLLOW (0.45) of the distance, same direction (user 2026-11-19).
			const bx = num(seen.bx);
			const by = num(seen.by);
			const bodyTravel = Math.hypot(bx, by) * (size / 48);
			const sameDirection =
				(seen.x === "0px" && seen.y === "0px") ||
				(bx !== 0 || by !== 0) === (seen.x !== "0px" || seen.y !== "0px");
			const rightWay = Math.abs(num(seen.x)) < 0.01 || Math.sign(bx) === Math.sign(num(seen.x));
			const rightWayY = Math.abs(num(seen.y)) < 0.01 || Math.sign(by) === Math.sign(num(seen.y));
			expect(
				sameDirection && rightWay && rightWayY && bodyTravel <= travel * 0.45 + 0.02,
				`${label}: the body leans ${bx}/${by} (screen ${bodyTravel.toFixed(2)}px) toward the pointer, ≤ 45 % of the eyes`,
			);
		}
		await move(c.x + reach, c.y - 3);
		await sleep(250);
		await page("Page.captureScreenshot", {
			format: "png",
			clip: {
				...((await evaluate(
					`(() => { const r = document.querySelector('.sidebar').getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: Math.min(r.height, 520), scale: 1 }; })()`,
				)) as object),
			},
		}).then((shot) => {
			writeFileSync(
				path.join(shots, `${label}-hover-${size}px.png`),
				Buffer.from(String(shot.data), "base64"),
			);
		});
		// Leave: back to 0, eased.
		await move(c.x + 300, c.y);
		await sleep(300);
		const gone = await eyeVars(idle);
		expect(
			num(gone.x) === 0 && num(gone.y) === 0 && gone.translate === "0px",
			`${label}: on leave the vars are 0 and the eyes are back (${gone.x} ${gone.y} / ${gone.translate})`,
		);
		expect(
			(await animations(idle, "eyes")).length === 0,
			`${label}: the blink is gone after leave (it plays again on the next hover)`,
		);
		await move(c.x, c.y);
		await sleep(40);
		expect(
			(await animations(idle, "eyes")).includes("avatar-blink"),
			`${label}: re-entering restarts the blink`,
		);

		// The glyph/initial avatar (Kai) and the room's stack: nothing animates but their tilt/ping, and no eye var is set.
		if (hash === "") {
			const kai = ".row .avatar.working:not(.blob-avatar)";
			expect(
				(await animations(kai, "all")).every((name) => name === "ping"),
				`${label}: a busy initial avatar animates only its ping dot`,
			);
			const stack = ".room-row .stack";
			const sc = await centre(`${stack} .stack-item:last-child .avatar`);
			await move(sc.x, sc.y);
			await sleep(300);
			const names = await animations(stack, "all");
			const stackAnimations = (await evaluate(
				`[...document.querySelectorAll('.room-row .stack *')].flatMap((n) => n.getAnimations().map((a) => a.animationName ?? a.transitionProperty))`,
			)) as string[];
			expect(
				names.every((n) => n === "ping") &&
					stackAnimations.every((n) => n === "ping" || n === "transform"),
				`${label}: a room stack has no blink, glance or breathing (${[...new Set(stackAnimations)].join(",") || "none"})`,
			);
			expect(
				(await evaluate(
					`document.querySelector('.room-row .avatar').style.getPropertyValue('--eye-x')`,
				)) === "",
				`${label}: a room's avatar never gets --eye-x`,
			);
			const main = '.pi-dock .dock-main .dock-slot > .blob-avatar[data-shape="pi-walker"]';
			const mc = await centre(main);
			await move(mc.x - 100, mc.y);
			await move(mc.x + 14, mc.y);
			await sleep(300);
			expect(
				num((await eyeVars(main)).x) > 0,
				`${label}: the main bot's Playful π Walker avatar glances too`,
			);
			// A row (32px) screenshot.
			const rc = await centre(".rows[data-drop=list] .row > .blob-avatar:not(.working)");
			await move(rc.x - 60, rc.y);
			await move(rc.x + 14, rc.y - 6);
			await sleep(300);
			const row = (await evaluate(
				`(() => { const r = document.querySelector('.rows[data-drop=list] .row').getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height, scale: 1 }; })()`,
			)) as object;
			const shot = await page("Page.captureScreenshot", { format: "png", clip: row });
			writeFileSync(
				path.join(shots, "row-hover-32px.png"),
				Buffer.from(String(shot.data), "base64"),
			);
			const tilt = (await evaluate(
				`getComputedStyle(document.querySelector('.rows[data-drop=list] .row > .blob-avatar:not(.working)')).transform`,
			)) as string;
			expect(tilt !== "none", `${label}: a hovered row tilts its avatar (${tilt})`);
		}
	}

	// Reduced motion: nothing in the sidebar animates, the eyes ignore the pointer, the tilt is off.
	await page("Emulation.setEmulatedMedia", {
		features: [{ name: "prefers-reduced-motion", value: "reduce" }],
	});
	for (const hash of ["", "#rail"]) {
		const label = `${hash === "" ? "sidebar" : "rail"} (reduced motion)`;
		await open(hash);
		const { idle, busy } = surfaces(hash);
		const c = await centre(idle);
		await move(c.x - 100, c.y);
		await move(c.x + 8, c.y - 4);
		await sleep(400);
		const all = (await evaluate(
			`[...document.querySelectorAll('.sidebar *, .sidebar *::before, .sidebar *::after')].flatMap((n) => n.getAnimations().map((a) => a.animationName ?? a.transitionProperty))`,
		)) as string[];
		expect(
			all.length === 0,
			`${label}: getAnimations() is empty on the whole sidebar (${all.join(",") || "none"})`,
		);
		const seen = await eyeVars(idle);
		expect(
			seen.translate === "none" || seen.translate === "0px",
			`${label}: the eyes take no offset (translate ${seen.translate})`,
		);
		expect(
			(await animations(busy, "body")).length === 0,
			`${label}: a working blob does not animate`,
		);
		const tilt = (await evaluate(
			`getComputedStyle(document.querySelector(${JSON.stringify(idle)})).transform`,
		)) as string;
		expect(tilt === "none", `${label}: no tilt (${tilt})`);
	}
	// Header Peeking Notch watchGaze + hover blink/tilt/chevron + reduced-motion switch-off.
	await page("Emulation.setEmulatedMedia", {
		features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
	});
	await open("#header");
	const headAvatar = ".chat-head .bot-pill > .blob-avatar";
	const hc = await centre(headAvatar);
	await move(hc.x - 120, hc.y);
	await move(hc.x + (hc.w / 2 - 1), hc.y);
	await sleep(300);
	const hVars = await eyeVars(headAvatar);
	expect(num(hVars.x) > 0, `header: pointer right → --eye-x=${hVars.x}`);
	const hTilt = (await evaluate(
		`getComputedStyle(document.querySelector(${JSON.stringify(headAvatar)})).transform`,
	)) as string;
	expect(hTilt !== "none", `header: hovered peeking avatar tilts (${hTilt})`);
	const hChev = (await evaluate(
		`getComputedStyle(document.querySelector('.chat-head .pill-chevron')).opacity`,
	)) as string;
	expect(hChev === "1", `header: hovered pill reveals chevron (opacity=${hChev})`);
	await move(hc.x, hc.y + 200);
	await sleep(300);
	const hGone = await eyeVars(headAvatar);
	expect(
		num(hGone.x) === 0 && num(hGone.y) === 0,
		`header: on leave vars reset to 0 (${hGone.x} ${hGone.y})`,
	);

	await page("Emulation.setEmulatedMedia", {
		features: [{ name: "prefers-reduced-motion", value: "reduce" }],
	});
	await open("#header");
	const hrc = await centre(headAvatar);
	await move(hrc.x - 100, hrc.y);
	await move(hrc.x + 8, hrc.y - 4);
	await sleep(400);
	const hrVars = await eyeVars(headAvatar);
	expect(
		hrVars.translate === "none" || hrVars.translate === "0px",
		`header (reduced motion): eyes ignore pointer (${hrVars.translate})`,
	);
	const hrTilt = (await evaluate(
		`getComputedStyle(document.querySelector(${JSON.stringify(headAvatar)})).transform`,
	)) as string;
	expect(hrTilt === "none", `header (reduced motion): no tilt (${hrTilt})`);

	cdp.close();
	console.log(`screenshots in ${shots}`);
	cleanup();
}

try {
	await main();
} catch (error) {
	console.error(error);
	cleanup();
	process.exit(1);
}
