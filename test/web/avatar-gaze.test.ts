// The sidebar's living blobs (docs/design.md §11): the gaze maths, the CSS that gives the eyes a glance and a blink and a
// working bot's blob its breathing, the `working` class in the server render, and the reduced-motion switch-off.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { BODY_FOLLOW, bodyOffset, EYE_TRAVEL, eyeOffset } from "../../web/src/avatar.ts";
import { uiCss } from "../helpers/ui-css.ts";

const root = path.resolve(import.meta.dirname, "../..");
const css = uiCss();
const bare = css.replace(/\/\*[\s\S]*?\*\//g, "");
const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
const SCOPE = String.raw`:is\(\.dock-slot, \.row, \.rail-bot, \.bot-pill\)`;

test("gaze maths: the direction of the pointer, at most 4 % of the width of screen travel, in the svg's 48-unit px", () => {
	assert.equal(EYE_TRAVEL, 0.04);
	// 32px: 1.28 screen px = 1.92 svg units; 56px: 2.24 screen px = 1.92 svg units (the viewBox is 48 at any size).
	for (const size of [32, 56]) {
		const far = eyeOffset(size * 3, 0, size);
		assert.ok(
			Math.abs(far.x - 1.92) < 1e-9,
			`${size}: full travel to the right, clamped (${far.x})`,
		);
		assert.equal(far.y, 0);
		assert.ok(
			Math.abs((far.x * size) / 48 - size * EYE_TRAVEL) < 1e-9,
			"screen travel = 4 % of the width",
		);
	}
	// The four directions (screen y grows downwards).
	const right = eyeOffset(50, 0, 32);
	const left = eyeOffset(-50, 0, 32);
	const down = eyeOffset(0, 50, 32);
	const up = eyeOffset(0, -50, 32);
	assert.ok(right.x > 0 && left.x < 0 && down.y > 0 && up.y < 0);
	assert.ok(Math.abs(right.y) < 1e-9 && Math.abs(up.x) < 1e-9);
	// A diagonal keeps the angle and never exceeds the travel.
	const diagonal = eyeOffset(100, -100, 32);
	assert.ok(Math.abs(diagonal.x + diagonal.y) < 1e-9, "45 degrees up and right");
	assert.ok(
		Math.hypot(diagonal.x, diagonal.y) <= 1.92 + 1e-9,
		"clamped, not x and y each at full travel",
	);
	// Nearer the centre: proportionally less; at the centre: none.
	assert.deepEqual(eyeOffset(0, 0, 32), { x: 0, y: 0 });
	const near = eyeOffset(4, 0, 32);
	assert.ok(near.x > 0 && near.x < 1.92 / 2);
	assert.deepEqual(eyeOffset(5, 5, 0), { x: 0, y: 0 });
});

test("bodyOffset: the body follows the eyes at BODY_FOLLOW of the distance, same direction (user 2026-11-19)", () => {
	const eye = eyeOffset(30, -40, 56);
	const body = bodyOffset(eye);
	assert.ok(Math.abs(Math.hypot(body.x, body.y) - Math.hypot(eye.x, eye.y) * BODY_FOLLOW) < 1e-9);
	if (eye.x !== 0) assert.equal(Math.sign(body.x), Math.sign(eye.x));
	if (eye.y !== 0) assert.equal(Math.sign(body.y), Math.sign(eye.y));
	assert.deepEqual(bodyOffset({ x: 0, y: 0 }), { x: 0, y: 0 });
});

test("gaze (source): one delegated passive capture pointermove, rAF-throttled, no listener per avatar, skipped while dragging", () => {
	const source = readFileSync(path.join(root, "web/src/avatar-gaze.ts"), "utf8");
	assert.match(
		source,
		/addEventListener\("pointermove", onMove, \{ capture: true, passive: true \}\)/,
	);
	assert.match(source, /removeEventListener\("pointermove", onMove, \{ capture: true \}\)/);
	assert.match(source, /requestAnimationFrame\(update\)/);
	assert.match(source, /cancelAnimationFrame\(frame\)/);
	assert.match(source, /\.sidebar\.dragging/);
	assert.equal(
		source.match(/addEventListener/g)?.length,
		2,
		"pointermove and pointerleave, both on the root",
	);
	const sidebar = readFileSync(path.join(root, "web/src/Sidebar.tsx"), "utf8");
	assert.match(sidebar, /watchGaze\(scroller\.current\)/);
	const chat = readFileSync(path.join(root, "web/src/Chat.tsx"), "utf8");
	assert.match(chat, /watchGaze\(header\.current\)/);
});

test("eyes (css): the glance is `translate` from --eye-x/--eye-y, eased 150ms; the blink is a one-shot 126ms `scale`, the second eye 40ms later", () => {
	assert.match(
		bare,
		new RegExp(
			`${SCOPE} > \\.blob-avatar \\.blob-eye \\{[^}]*transform-box: fill-box;[^}]*translate: var\\(--eye-x, 0px\\) var\\(--eye-y, 0px\\);[^}]*transition: translate 150ms var\\(--ease\\);`,
		),
	);
	assert.match(
		bare,
		new RegExp(
			`${SCOPE}:is\\(:hover, :focus-visible\\) > \\.blob-avatar \\.blob-eye \\{\\s*animation: avatar-blink 126ms ease-in-out 150ms 1;`,
		),
		"once per hover or focus entry, 150ms after it begins",
	);
	assert.match(bare, /\.blob-eye\s+\+ \.blob-eye \{\s*animation-delay: 190ms;/, "150 + 40");
	assert.match(
		bare,
		new RegExp(
			`${SCOPE} > .blob-avatar .blob \\{[^}]*translate: var\\(--blob-x, 0px\\) var\\(--blob-y, 0px\\);[^}]*transition: translate 250ms var\\(--ease\\);`,
		),
		"the body follows the gaze, a beat later and shorter",
	);
	const keyframes = /@keyframes avatar-blink \{([\s\S]*?)\n\}/.exec(bare)?.[1] ?? "";
	assert.match(keyframes, /scale: 1 0\.1;/);
	assert.doesNotMatch(keyframes, /transform|translate/, "the blink touches only `scale`");
});

test("breathing (css): the svg of a working blob scales 1 0.97 ↔ 1.03 from the bottom centre on the ping's 1.8s clock; scale only", () => {
	assert.match(
		bare,
		new RegExp(
			`${SCOPE} > \\.avatar\\.working:not\\(\\[data-state\\]\\) > \\.blob \\{[^}]*transform-origin: 50% 100%;[^}]*animation: avatar-breathe 1\\.8s ease-in-out infinite;`,
		),
	);
	const keyframes = /@keyframes avatar-breathe \{([\s\S]*?)\n\}/.exec(bare)?.[1] ?? "";
	assert.match(keyframes, /scale: 1 0\.97;/);
	assert.match(keyframes, /scale: 1\.03;/);
	assert.doesNotMatch(keyframes, /transform|translate/);
	assert.match(bare, /animation: ping 1\.8s var\(--ease\) infinite;/, "the status ping's clock");
	// No selector of these animations can reach a room's stack (its avatars are `.stack-item` children) or the preview.
	for (const rule of bare.matchAll(
		/(?:^|\n)([^\n{}@][^{}]*)\{([^}]*avatar-(?:blink|breathe)[^}]*)\}/g,
	)) {
		for (const part of (rule[1] as string).split(/,\s*(?=:is\(\.dock-slot)/)) {
			assert.doesNotMatch(part, /stack|\.avatar-preview/, part.trim());
			assert.match(part, new RegExp(`^\\s*${SCOPE}`), part.trim());
		}
	}
});

test("reduced motion: the global switch stops animations and transitions, and the sidebar's eyes, breathing and tilt are held at rest", () => {
	assert.match(reduced, /\*,\s*\*::before,\s*\*::after \{[^}]*animation: none !important;/);
	assert.match(reduced, /transition: none !important;/);
	assert.match(
		reduced,
		new RegExp(`${SCOPE} > \\.blob-avatar \\.blob-eye \\{\\s*translate: none;\\s*scale: none;`),
	);
	assert.match(reduced, new RegExp(`${SCOPE} > \\.avatar\\.working > \\.blob \\{\\s*scale: none;`));
	assert.match(reduced, /\.row:hover \.avatar,\s*\.row:focus-visible \.avatar/);
	assert.match(reduced, /transform: none;/);
});

const entry = `
import { renderToString } from "react-dom/server";
import { createElement } from "react";
import { Sidebar } from "./web/src/Sidebar.tsx";
import { AvatarsContext, PrimaryContext } from "./web/src/icons.tsx";
const noop = () => {};
const bot = (slug, name, extra = {}) => ({ slug, name, role: "", busy: false, failed: false, lastActivityAt: 1000, preview: "", hosts: [], hostsSource: "bot", sandboxed: true, primary: slug === "pi", ...extra });
const BOTS = [bot("pi", "Pi"), bot("scout", "Scout", { busy: true, position: 0 }), bot("ada", "Ada", { position: 1 }), bot("zed", "Zed", { pinned: true, pinnedAt: 1, busy: true }), bot("amy", "Amy", { pinned: true, pinnedAt: 2 }), bot("kai", "Kai", { position: 2, busy: true })];
const ROOMS = [{ id: "r1", title: "Duo", members: [{ slug: "scout", name: "Scout" }, { slug: "ada", name: "Ada" }], readOnly: false, busy: true, lastActivityAt: 2000, preview: "", createdAt: 1 }];
const blobs = new Map([["pi", { shape: "circle", color: 0 }], ["scout", { shape: "heart", color: 7 }], ["zed", { shape: "gear", color: 3 }], ["amy", { shape: "heart", color: 2 }], ["ada", { shape: "heart", color: 5 }]]);
export function render(rail) {
	const view = createElement(Sidebar, { bots: BOTS, rooms: ROOMS, selected: "pi", rail, width: 272, busyOf: (b) => b.busy, seen: {}, now: 5000, onSelect: noop, onNewBot: noop, onConnectApps: noop, onLogout: noop });
	return renderToString(createElement(PrimaryContext.Provider, { value: "pi" }, createElement(AvatarsContext.Provider, { value: blobs }, view)));
}
`;

test("working (SSR): a busy bot's avatar carries `working` in a row, a dock slot and the rail — blob or not; an idle one never; a room's stack-item gets the class but sits outside every animation scope", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-gaze-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "gaze-entry.ts" },
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		const ssr = createRequire(import.meta.url)(outfile) as { render(rail: boolean): string };
		const full = ssr.render(false).replaceAll("<!-- -->", "");
		const rail = ssr.render(true).replaceAll("<!-- -->", "");
		const spans = (html: string): string[] =>
			[...html.matchAll(/<span class="avatar [^"]*"/g)].map((m) => m[0]);
		for (const html of [full, rail]) {
			// Busy blob: Scout (row / rail), Zed (tile / rail). Busy glyph-less initial: Kai. Idle blobs: Ada, Amy, Pi.
			assert.match(html, /<span class="avatar s\d+ blob-avatar working"/);
			assert.match(
				html,
				/<span class="avatar s\d+ av-\d working"/,
				"a busy initial avatar has `working` but no blob",
			);
			assert.doesNotMatch(html, /blob-avatar working av-|av-\d blob-avatar/);
		}
		assert.match(
			full,
			/<button[^>]*class="dock-slot"[^>]*><span class="avatar s32 blob-avatar working"[^>]*><svg class="blob"/,
			"Zed's dock slot",
		);
		assert.match(
			full,
			/<button[^>]*class="row"[^>]*><span class="avatar s32 blob-avatar working"[^>]*><svg class="blob"/,
			"Scout's row",
		);
		assert.match(
			rail,
			/<button[^>]*class="rail-bot"[^>]*><span class="avatar s32 blob-avatar working"/,
			"Scout in the rail",
		);
		// Idle blobs never have it (the `--blob-dot` property sits between class and aria-hidden).
		assert.match(
			full,
			/<span class="avatar s32 blob-avatar"[^>]*aria-hidden="true"><svg class="blob"/,
		);
		for (const html of [full, rail])
			for (const span of spans(html)) assert.doesNotMatch(span, /blob-avatar working av-/);
		// The main bot's Playful π Walker avatar sits directly inside the dock slot (no .avatar-wrap).
		assert.match(
			full,
			/<button[^>]*class="dock-slot selected"[^>]*><span class="avatar s40 blob-avatar" data-shape="pi-walker" data-primary="true"/,
		);
		// A room's stack: the busy status lands on a stack-item's avatar, which is never a direct child of row/tile/rail-bot.
		assert.match(full, /<span class="stack-item"><span class="avatar s\d+ blob-avatar working"/);
		assert.match(
			full,
			/class="row room-row"[^>]*><span class="group-badge s20" aria-hidden="true"><span class="stack s20"/,
			"the room's avatars are inside `.group-badge` + `.stack`, not direct children of the row",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
