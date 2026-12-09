// A headless Chrome check of the chat avatar's states (avatar.ts `avatarState`, app.css `.blob-avatar[data-state]`), run by
// hand: the real Avatar and app.css, bundled with a fixture blob (no server) and opened from file://. Renders one blob
// per state (retrying in the 24px live status row, the rest at 32px) plus two typing rows (a disc avatar
// and a blob, both thinking, each with the word). Reads what the browser computed: each state has a distinct pose;
// thinking pulses its ::after dot (`avatar-dot`) and all three dots — the two eyes and the ::after — wear the eye colour.
// The typing word stays visible beside either avatar, including under prefers-reduced-motion: reduce. Screenshots (2×) go to
// /tmp/pibot-avatar-state/. Not part of `npm test`; prints what it saw and exits non-zero on the first failed expectation.
//
//   node scripts/avatar-state-browser.ts
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { AVATAR_PALETTE, AVATAR_SHAPES, BLOB_EYES } from "../web/src/avatar.ts";
import { buildUiCss } from "./build-ui.ts";
import { spawnChrome, waitForChromePort } from "./chrome.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(path.join(os.tmpdir(), "pibot-state-page-"));
const profile = mkdtempSync(path.join(os.tmpdir(), "pibot-state-profile-"));
const shots = "/tmp/pibot-avatar-state";
mkdirSync(shots, { recursive: true });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const STATES = [
	"idle",
	"thinking",
	"tool",
	"streaming",
	"retrying",
	"done",
	"approval",
	"error",
] as const;
type State = (typeof STATES)[number];
let chrome: ChildProcess | undefined;

/** A hex colour as the `rgb(r, g, b)` the browser computes for it. */
const rgb = (hex: string): string =>
	`rgb(${[1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)).join(", ")})`;
/** The fixture blob's palette colour (8). */
const BODY = rgb(AVATAR_PALETTE[8]?.hex ?? "#000000");
/** The thinking dots' colour: the eyes' own. */
const DOT = rgb(BLOB_EYES);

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
import { avatarState } from "${root}/web/src/avatar.ts";
import { Avatar, AvatarsContext } from "${root}/web/src/icons.tsx";
import { TurnView } from "${root}/web/src/Timeline.tsx";
const STATES = ${JSON.stringify(STATES)};
const SHAPES = ${JSON.stringify(AVATAR_SHAPES)};
const LIVE_STATES = ["thinking", "tool", "streaming", "approval", "retrying"];
const retryTurn = { type: "turn", key: "retry", items: [], steps: [], open: true, retrying: true, waitingApproval: false, summary: "" };
const view = createElement(
	"div",
	{ style: { display: "flex", flexDirection: "column", gap: "24px", padding: "16px" } },
	STATES.map((state) =>
		createElement(
			"div",
			{ className: "cell", key: state },
			state === "retrying"
				? createElement(TurnView, {
					turn: retryTurn,
					latest: true,
					expanded: false,
					onToggle: () => {},
					statusAvatar: { slug: "pi", name: "Pi", state: avatarState({ busy: retryTurn.open, retrying: retryTurn.retrying }) },
				})
				: createElement(Avatar, { slug: "pi", name: "Pi", size: 32, avatar: { shape: "blob", color: 8 }, state }),
		),
	),
	createElement(
		"div",
		{ className: "shape-matrix", key: "shape-matrix" },
		SHAPES.map((shape) =>
			createElement(
				"div",
				{ className: "shape-row", "data-shape": shape, key: shape },
				LIVE_STATES.map((state) =>
					createElement(
						"div",
						{ className: "status-row", key: shape + "-" + state },
						createElement(Avatar, {
							slug: "pi",
							name: "Pi",
							size: 24,
							badge: false,
							avatar: { shape, color: 0 },
							state,
						}),
						createElement("span", { className: "live-status-label shimmer" }, state),
					),
				),
			),
		),
	),
	createElement(
		"div",
		{ className: "typing-disc", key: "word-disc" },
		createElement(Avatar, { slug: "scout", name: "Scout", size: 20, state: "thinking" }),
		createElement("span", { className: "text-shimmer" }, "Typing…"),
	),
	createElement(
		"div",
		{ className: "typing-blob", key: "word-blob" },
		createElement(Avatar, { slug: "pi", name: "Pi", size: 20, avatar: { shape: "blob", color: 8 }, state: "thinking" }),
		createElement("span", { className: "text-shimmer" }, "Working…"),
	),
	// The sidebar of a bot with an open turn (Sidebar.tsx Row): busy drives both the green dot (status="working")
	// and data-state="thinking"; an idle bot passes no state at all (the attribute is absent — normal again).
	createElement(
		"div",
		{ className: "side", key: "side" },
		createElement(
			"button",
			{ className: "row side-working", key: "row-working" },
			createElement(Avatar, { slug: "pi", name: "Pi", size: 32, avatar: { shape: "blob", color: 8 }, status: "working", state: "thinking" }),
		),
		createElement(
			"button",
			{ className: "row side-idle", key: "row-idle" },
			createElement(Avatar, { slug: "scout", name: "Scout", size: 32, avatar: { shape: "blob", color: 3 } }),
		),
	),
);
createRoot(document.getElementById("root")).render(
	createElement(AvatarsContext.Provider, { value: new Map([["pi", { shape: "blob", color: 8 }]]) }, view)
);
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

type StateNames = {
	blob: string;
	body: string;
	eyes: string[];
	before: string;
};

async function main(): Promise<void> {
	await build({
		stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "state-page.ts" },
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
		`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="app.css"></head><body><div id="root"></div><script type="module" src="page.js"></script></body></html>`,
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
		width: 200,
		height: 640,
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
	const open = async (): Promise<void> => {
		await page("Page.navigate", { url: "about:blank" });
		await page("Page.navigate", { url: `file://${path.join(work, "index.html")}` });
		for (let i = 0; i < 100; i++) {
			await sleep(100);
			if (await evaluate(`document.querySelector('.blob-avatar[data-state]') !== null`)) break;
		}
		await sleep(300);
	};
	const names = async (state: State): Promise<StateNames> => {
		const seen = (await evaluate(
			`(() => { const span = document.querySelector('.blob-avatar[data-state="${state}"]'); if (!span) return null; const at = (el, pseudo) => getComputedStyle(el, pseudo ?? null).animationName; return { span: at(span), blob: at(span.querySelector('.blob')), body: at(span.querySelector('.blob-body')), eyes: [...span.querySelectorAll('.blob-eye')].map((eye) => at(eye)), before: at(span, '::after') }; })()`,
		)) as StateNames | null;
		if (!seen?.blob || !seen.body) fail(`no .blob-avatar[data-state="${state}"] in the page`);
		return seen;
	};
	const shot = async (state: State): Promise<void> => {
		const box = (await evaluate(
			`(() => { const r = document.querySelector('.blob-avatar[data-state="${state}"]').getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; })()`,
		)) as { x: number; y: number; width: number; height: number };
		const pad = 8;
		const png = await page("Page.captureScreenshot", {
			format: "png",
			clip: {
				x: box.x - pad,
				y: box.y - pad,
				width: box.width + pad * 2,
				height: box.height + pad * 2,
				scale: 2,
			},
		});
		writeFileSync(path.join(shots, `${state}.png`), Buffer.from(String(png.data), "base64"));
	};
	const list = (names: StateNames): string[] =>
		[names.blob, names.body, ...names.eyes, names.before].filter((name) => name !== "none");
	/** The computed colour of the three thinking dots: the span's ::after and both eyes. */
	const dots = async (): Promise<{ before: string; eyes: string[] }> =>
		(await evaluate(
			`(() => { const span = document.querySelector('.blob-avatar[data-state="thinking"]'); return { before: getComputedStyle(span, '::after').backgroundColor, eyes: [...span.querySelectorAll('.blob-eye')].map((eye) => getComputedStyle(eye).fill) }; })()`,
		)) as { before: string; eyes: string[] };
	/** Whether the shimmer word of a row (`.typing-disc` / `.typing-blob`) is actually on screen. */
	const wordVisible = async (row: string): Promise<boolean> =>
		(await evaluate(
			`(() => { const el = document.querySelector('${row} .text-shimmer'); if (!el) return false; return getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0; })()`,
		)) === true;
	/** The painted box of a chat state's body path (it moves with the working turn — this is what must not shrink). */
	const bodyBox = async (state: State): Promise<{ w: number; h: number }> =>
		(await evaluate(
			`(() => { const r = document.querySelector('.blob-avatar[data-state="${state}"] .blob-body').getBoundingClientRect(); return { w: r.width, h: r.height }; })()`,
		)) as { w: number; h: number };
	/** The static eye styling of a state (rotate/scale — the properties that ride beside the eyes' animation). */
	const eyeStatics = async (state: State): Promise<string[]> =>
		(await evaluate(
			`(() => [...document.querySelectorAll('.blob-avatar[data-state="${state}"] .blob-eye')].map((eye) => { const s = getComputedStyle(eye); return s.rotate + '/' + s.scale; }))()`,
		)) as string[];
	/** What the sidebar fixture shows: the working bot's state and animations, the idle bot's lack of a state. */
	const sidebar = async (): Promise<{
		workingState: string | null;
		workingBlob: string;
		workingEyes: string[];
		idleHasState: boolean;
		idleBlob: string;
	}> =>
		(await evaluate(
			`(() => { const working = document.querySelector('.row.side-working .blob-avatar'); const idle = document.querySelector('.row.side-idle .blob-avatar'); return { workingState: working ? working.getAttribute('data-state') : null, workingBlob: working ? getComputedStyle(working.querySelector('.blob')).animationName : '', workingEyes: working ? [...working.querySelectorAll('.blob-eye')].map((eye) => getComputedStyle(eye).animationName) : [], idleHasState: idle ? idle.hasAttribute('data-state') : false, idleBlob: idle ? getComputedStyle(idle.querySelector('.blob')).animationName : '' }; })()`,
		)) as {
			workingState: string | null;
			workingBlob: string;
			workingEyes: string[];
			idleHasState: boolean;
			idleBlob: string;
		};
	const shotRow = async (row: string, name: string): Promise<void> => {
		const box = (await evaluate(
			`(() => { const r = document.querySelector('${row}').getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; })()`,
		)) as { x: number; y: number; width: number; height: number };
		const png = await page("Page.captureScreenshot", {
			format: "png",
			captureBeyondViewport: true,
			clip: { x: box.x, y: box.y, width: box.width, height: box.height, scale: 2 },
		});
		writeFileSync(path.join(shots, `${name}.png`), Buffer.from(String(png.data), "base64"));
	};

	// Normal motion: read the four animation-names per state and keep the page's screenshot fresh.
	const seen = new Map<State, StateNames>();
	await open();
	const retryWidth = await evaluate(
		`document.querySelector('.status-row .blob-avatar[data-state="retrying"]')?.offsetWidth`,
	);
	expect(retryWidth === 24, `retrying: the live status row uses a 24px avatar (${retryWidth}px)`);
	for (const state of STATES) {
		const at = await names(state);
		seen.set(state, at);
		if (state === "retrying")
			expect(at.blob === "avatar-retry", `retrying: the live row runs avatar-retry (${at.blob})`);
		if (state === "thinking")
			expect(
				at.before.split(", ").includes("avatar-dot"),
				`thinking: the ::after dot pulses avatar-dot (${at.before || "none"})`,
			);
		if (state === "thinking") {
			const painted = await dots();
			const channels = (BODY.match(/\d+/g) ?? []).map(Number);
			expect(
				channels.reduce((sum, value) => sum + value, 0) > 255,
				`thinking: the body colour is not dark (${BODY})`,
			);
			// The dots sit on the visible body, so they wear the eye colour, never the body colour.
			expect(
				painted.before === DOT,
				`thinking: the ::after dot wears the eye colour (${painted.before})`,
			);
			expect(
				painted.eyes.every((fill) => fill === DOT),
				`thinking: both eye dots wear the eye colour (${painted.eyes.join(" / ")})`,
			);
		}
		expect(
			list(at).length > 0,
			`${state}: something moves (${at.blob}, ${at.body}, ${at.eyes.join(" / ")}, ::after ${at.before})`,
		);
		await shot(state);
		if (state === "streaming")
			writeFileSync(
				path.join(shots, "chat-streaming.png"),
				readFileSync(path.join(shots, "streaming.png")),
			);
	}
	// (a) Every pair of states reads differently. Include the static eye styling as well as the animation names.
	const signature = async (state: State): Promise<string> =>
		`${[...new Set(list(seen.get(state) as StateNames))].sort().join(",")}|${(await eyeStatics(state)).join(",")}`;
	const sigs = new Map<State, string>();
	for (const state of STATES) sigs.set(state, await signature(state));
	for (let i = 0; i < STATES.length; i++) {
		for (let j = i + 1; j < STATES.length; j++) {
			const a = sigs.get(STATES[i] as State) as string;
			const b = sigs.get(STATES[j] as State) as string;
			expect(a !== b, `${STATES[i]} vs ${STATES[j]}: different looks (${a} vs ${b})`);
		}
	}

	// (a2) The thinking body's painted box keeps at least 80 % of the idle body's
	// area (measured mid-animation, worst turn included).
	const idleBox = await bodyBox("idle");
	const thinkingBox = await bodyBox("thinking");
	const share = (thinkingBox.w * thinkingBox.h) / (idleBox.w * idleBox.h);
	expect(share >= 0.8, `thinking: body bbox keeps ≥ 80 % of idle (${Math.round(share * 100)} %)`);

	// (a3) Streaming moves (explicitly): its chat avatar's body animation is on.
	expect(
		(seen.get("streaming") as StateNames).blob !== "none",
		`streaming: the chat avatar animates (${(seen.get("streaming") as StateNames).blob})`,
	);

	// (b) The typing word: the dots sit ON TOP of the visible body now, so the word stays beside every avatar —
	// a blob's working turn included. Under reduced motion it stays too (checked below).
	expect(await wordVisible(".typing-disc"), "typing row (disc avatar): the word is visible");
	expect(await wordVisible(".typing-blob"), "typing row (thinking blob): the word is visible");
	// (b1) The shimmer sweeps: the word's background-position differs between two samples 400 ms apart.
	const bgPos = async (): Promise<string> =>
		String(
			await evaluate(
				`getComputedStyle(document.querySelector('.typing-blob .text-shimmer')).backgroundPosition`,
			),
		);
	const pos1 = await bgPos();
	await sleep(400);
	const pos2 = await bgPos();
	expect(pos1 !== pos2, `typing word: the shimmer sweeps (${pos1} → ${pos2})`);
	await shotRow(".typing-blob", "typing-shimmer");
	await shotRow(".typing-disc", "typing-word-disc");
	await shotRow(".typing-blob", "chat-streaming-word");

	// (b2) The sidebar of a working bot (Row/Tile/RailBot): busy drives the green dot AND data-state — the avatar
	// plays the working turn with the three dots on the visible body; an idle bot loses the attribute again.
	const side = await sidebar();
	expect(
		side.workingState === "thinking",
		`sidebar working: data-state is thinking (${side.workingState})`,
	);
	expect(
		side.workingBlob !== "none" && side.workingEyes.every((name) => name !== "none"),
		`sidebar working: body and eyes animate (${side.workingBlob}, ${side.workingEyes.join(" / ")})`,
	);
	expect(!side.idleHasState, `sidebar idle: no data-state (${side.idleHasState})`);
	expect(side.idleBlob === "none", `sidebar idle: the body rests (${side.idleBlob})`);
	await shotRow(".row.side-working", "sidebar-working");
	await shotRow(".row.side-idle", "sidebar-idle");

	// (b3) All 12 shapes across all 5 live states at 24px: every shape animates each live state and keeps its dots
	// and eyes strictly inside the silhouette (tested via SVGGeometryElement.isPointInFill across the horizontal travel).
	const matrix = (await evaluate(
		`(() => {
			const shapes = ${JSON.stringify(AVATAR_SHAPES)};
			const live = ["thinking", "tool", "streaming", "approval", "retrying"];
			const problems = [];
			for (const shape of shapes) {
				for (const state of live) {
					const span = document.querySelector('.shape-matrix .blob-avatar[data-shape="' + shape + '"][data-state="' + state + '"]');
					if (!span) { problems.push(shape + ':' + state + ':missing'); continue; }
					if (span.offsetWidth !== 24) problems.push(shape + ':' + state + ':width=' + span.offsetWidth);
					const blobAnim = getComputedStyle(span.querySelector('.blob')).animationName;
					if (!blobAnim || blobAnim === 'none') problems.push(shape + ':' + state + ':no-blob-anim');
					if (state === 'thinking') {
						const afterAnim = getComputedStyle(span, '::after').animationName;
						if (!afterAnim.includes('avatar-dot')) problems.push(shape + ':thinking:no-after-dot');
						const path = span.querySelector('.blob-body');
						const dotY = Number.parseFloat(getComputedStyle(span).getPropertyValue('--dot-y')) || 24;
						// Check all 3 dots (x = 18, 24, 30, r = 2.8) at centre and max +/-2.5 travel.
						for (const cx of [18, 24, 30]) {
							for (const dx of [-2.5, 0, 2.5]) {
								for (const ox of [-2.6, 0, 2.6]) {
									if (!path.isPointInFill(new DOMPoint(cx + dx + ox, dotY))) {
										problems.push(shape + ':thinking:dot-out@(' + (cx + dx + ox).toFixed(1) + ',' + dotY + ')');
									}
								}
							}
						}
					} else if (state === 'tool') {
						const path = span.querySelector('.blob-body');
						for (const eye of span.querySelectorAll('.blob-eye')) {
							const cx = Number.parseFloat(eye.getAttribute('cx'));
							const cy = Number.parseFloat(eye.getAttribute('cy'));
							for (const dx of [-2.5, 0, 2.5]) {
								if (!path.isPointInFill(new DOMPoint(cx + dx, cy))) {
									problems.push(shape + ':tool:eye-out@(' + (cx + dx).toFixed(1) + ',' + cy + ')');
								}
							}
						}
					}
				}
			}
			return problems;
		})()`,
	)) as string[];
	expect(
		matrix.length === 0,
		`all 12 shapes x 5 live states at 24px (${matrix.join("; ") || "all clean"})`,
	);
	await shotRow(".shape-matrix", "all-12-shapes-live");

	// (c) Reduced motion: every one of those is "none" — the avatar simply rests, word still visible (the static
	// indicator), and the sidebar keeps its data-state but holds still.
	await page("Emulation.setEmulatedMedia", {
		features: [{ name: "prefers-reduced-motion", value: "reduce" }],
	});
	await open();
	for (const state of STATES) {
		const at = await names(state);
		expect(
			at.blob === "none" &&
				at.body === "none" &&
				at.eyes.every((eye) => eye === "none") &&
				at.before === "none",
			`${state} (reduced motion): all "none" (${at.blob}, ${at.body}, ${at.eyes.join(" / ")}, ::after ${at.before})`,
		);
	}
	const shimmerStill = String(
		await evaluate(
			`(() => { const s = getComputedStyle(document.querySelector('.typing-blob .text-shimmer')); return s.animationName + '|' + s.color; })()`,
		),
	);
	expect(
		shimmerStill.startsWith("none|") && !shimmerStill.endsWith("rgba(0, 0, 0, 0)"),
		`typing word (reduced motion): no animation, readable colour (${shimmerStill})`,
	);
	const sideStill = await sidebar();
	expect(
		sideStill.workingState === "thinking" &&
			sideStill.workingBlob === "none" &&
			sideStill.workingEyes.every((name) => name === "none"),
		`sidebar working (reduced motion): state stays, nothing moves (${sideStill.workingState}, ${sideStill.workingBlob}, ${sideStill.workingEyes.join(" / ")})`,
	);
	expect(
		await wordVisible(".typing-blob"),
		"typing row (thinking blob, reduced motion): the word is visible",
	);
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
