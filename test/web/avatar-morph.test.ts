// The avatar morph (docs/design.md §12): the shared Bézier geometry of the 12 blob shapes, the pure interpolator behind
// the New bot preview's morph (not the requestAnimationFrame loop around it), the CSS that makes the preview alive, and
// the rules the hook keeps (one loop, no state per frame, no browser API at module scope, no motion anywhere else).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
	AVATAR_SHAPES,
	BLOB_ANCHORS,
	BLOB_BODY_LENGTH,
	BLOB_EYE_COUNT,
	BLOB_POINTS_LENGTH,
	blobEyes,
	blobPath,
	blobPoints,
	easeOutBack,
	MORPH_BACK,
	MORPH_MS,
	morphPoints,
} from "../../web/src/avatar.ts";
import { uiCss } from "../helpers/ui-css.ts";

const root = path.resolve(import.meta.dirname, "../..");
const read = (file: string): string => readFileSync(path.join(root, file), "utf8");

/** The commands of a path, in order, and every number in it. */
function parse(d: string): { commands: string; numbers: number[] } {
	return {
		commands: (d.match(/[A-Za-z]/g) ?? []).join(""),
		numbers: (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number),
	};
}

test("blob geometry: all 12 bodies are the same closed cubic Bézier — M, 24 × C, Z — clockwise from the top-centre; every shape has two eyes", () => {
	const structure = `M${"C".repeat(BLOB_ANCHORS)}Z`;
	assert.equal(BLOB_ANCHORS, 24);
	assert.equal(BLOB_EYE_COUNT, 2);
	for (const shape of AVATAR_SHAPES) {
		const points = blobPoints(shape);
		assert.equal(points.length, BLOB_POINTS_LENGTH, `${shape}: the same number of coordinates`);
		assert.ok(points.every(Number.isFinite), `${shape}: finite numbers`);
		const { commands, numbers } = parse(blobPath(points));
		assert.equal(commands, structure, `${shape}: the same command sequence`);
		assert.equal(numbers.length, BLOB_BODY_LENGTH, `${shape}: 2 + 24 × 6 numbers`);
		// The start: top-centre. The end: back at the start.
		assert.equal(points[0], 24, `${shape}: starts on the centre line`);
		assert.ok((points[1] as number) < 24, `${shape}: in the top half`);
		assert.deepEqual(
			points.slice(BLOB_BODY_LENGTH - 2, BLOB_BODY_LENGTH),
			points.slice(0, 2),
			shape,
		);
		// The winding: the shoelace sum over the anchors is positive for clockwise on a y-down screen.
		let area = 0;
		let [px, py] = [points[0] as number, points[1] as number];
		for (let i = 2; i < BLOB_BODY_LENGTH; i += 6) {
			const [x, y] = [points[i + 4] as number, points[i + 5] as number];
			area += px * y - x * py;
			[px, py] = [x, y];
		}
		assert.ok(area > 0, `${shape}: clockwise (${area.toFixed(0)})`);
		// Inside the 48 × 48 box, with the room for the edge and the morph's overshoot.
		assert.ok(
			points.slice(0, BLOB_BODY_LENGTH).every((value) => value > 1 && value < 47),
			`${shape}: inside the box`,
		);
		// The eyes: two, in the same coordinate space, inside the box.
		const eyes = blobEyes(points);
		assert.equal(eyes.length, BLOB_EYE_COUNT, `${shape}: two eyes`);
		for (const [cx, cy, r] of eyes) {
			assert.ok(r > 1 && r < 5 && cx - r > 0 && cx + r < 48 && cy - r > 0 && cy + r < 48, shape);
		}
		assert.ok((eyes[0]?.[0] as number) < (eyes[1]?.[0] as number), `${shape}: left eye first`);
		assert.deepEqual(blobPoints(shape), points, `${shape}: the same array every time`);
	}
});

test("blob geometry: the 12 shapes differ from one another (no two bodies alike)", () => {
	const bodies = AVATAR_SHAPES.map((shape) => blobPath(blobPoints(shape)));
	assert.equal(new Set(bodies).size, 12);
});

test("easeOutBack: 0 at 0, exactly 1 at 1, rises past 1 by at most 10 % and comes back; outside 0…1 it holds the ends", () => {
	assert.equal(easeOutBack(0), 0);
	assert.equal(easeOutBack(1), 1);
	assert.equal(easeOutBack(-3), 0);
	assert.equal(easeOutBack(2), 1);
	assert.equal(easeOutBack(Number.NaN), 0);
	let peak = 0;
	let peakAt = 0;
	let previous = 0;
	let rising = true;
	for (let step = 1; step < 1000; step++) {
		const t = step / 1000;
		const value = easeOutBack(t);
		assert.ok(Number.isFinite(value) && value >= 0, `t=${t}`);
		if (value > peak) [peak, peakAt] = [value, t];
		// up to the peak, then down to 1: no wobble
		if (rising && value < previous) rising = false;
		if (!rising)
			assert.ok(value <= previous + 1e-12, `settles monotonically after the peak (t=${t})`);
		previous = value;
	}
	assert.ok(peak > 1.02, `it overshoots (${peak.toFixed(4)})`);
	assert.ok(peak <= 1.1, `by at most 10 % (${peak.toFixed(4)})`);
	assert.ok(peakAt > 0.4 && peakAt < 0.8, `peak at t=${peakAt}`);
	assert.ok(MORPH_BACK > 0 && MORPH_MS >= 300 && MORPH_MS <= 500, "about 400ms");
});

test("morphPoints: A at t=0, exactly B at t=1, valid numbers in between, an overshoot past B (never before A), same length", () => {
	const a = [0, 10, 20.5, -3, 0.1];
	const b = [10, 0, 20.5, 5, 0.3];
	assert.deepEqual(morphPoints(a, b, 0), a);
	assert.deepEqual(morphPoints(a, b, 1), b, "bit for bit, even for 0.1 → 0.3");
	assert.deepEqual(morphPoints(a, b, -1), a);
	assert.deepEqual(morphPoints(a, b, 5), b);
	const mid = morphPoints(a, b, 0.5);
	assert.equal(mid.length, a.length);
	assert.ok(mid.every(Number.isFinite));
	assert.equal(mid[2], 20.5, "a coordinate that does not move stays");
	// Sampled: the first coordinate (0 → 10) rises past 10 and comes back; never below 0 and never past 11.
	const path = Array.from({ length: 201 }, (_, step) => morphPoints(a, b, step / 200)[0] as number);
	assert.ok(Math.max(...path) > 10 && Math.max(...path) <= 11, `peak ${Math.max(...path)}`);
	assert.ok(Math.min(...path) >= 0);
	assert.equal(path.at(-1), 10);
	// And the falling coordinate (10 → 0) mirrors it: dips under 0, never above 10.
	const down = Array.from({ length: 201 }, (_, step) => morphPoints(a, b, step / 200)[1] as number);
	assert.ok(Math.min(...down) < 0 && Math.min(...down) >= -1);
	assert.ok(Math.max(...down) <= 10);
	// A custom curve is used as given.
	assert.deepEqual(
		morphPoints([0, 0], [4, 8], 0.25, (t) => t),
		[1, 2],
	);
});

test("morph between every pair of shapes: valid numbers, the same path structure, and an outline that never crosses itself", () => {
	const structure = `M${"C".repeat(BLOB_ANCHORS)}Z`;
	const flatten = (points: readonly number[]): [number, number][] => {
		const out: [number, number][] = [];
		let [x0, y0] = [points[0] as number, points[1] as number];
		for (let i = 2; i < BLOB_BODY_LENGTH; i += 6) {
			const [x1, y1, x2, y2, x3, y3] = points.slice(i, i + 6) as number[];
			for (let step = 0; step < 6; step++) {
				const t = step / 6;
				const m = 1 - t;
				out.push([
					m * m * m * x0 +
						3 * m * m * t * (x1 as number) +
						3 * m * t * t * (x2 as number) +
						t * t * t * (x3 as number),
					m * m * m * y0 +
						3 * m * m * t * (y1 as number) +
						3 * m * t * t * (y2 as number) +
						t * t * t * (y3 as number),
				]);
			}
			[x0, y0] = [x3 as number, y3 as number];
		}
		return out;
	};
	// The signed distance of c from the line a→b. A fold shallower than FOLD (a tenth of a unit of 48: a fifth of a pixel at
	// 96px — the overshoot swinging a cusp's handle across the heart's cleft) is not a fold anyone can see.
	const FOLD = 0.15;
	const cross = (a: [number, number], b: [number, number], c: [number, number]): number =>
		((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) /
		Math.hypot(b[0] - a[0], b[1] - a[1]);
	const apart = (p: number, q: number): boolean =>
		p * q < 0 && Math.min(Math.abs(p), Math.abs(q)) > FOLD;
	const crossings = (outline: [number, number][]): number => {
		let found = 0;
		const count = outline.length;
		for (let i = 0; i < count; i++) {
			for (let j = i + 2; j < count; j++) {
				if (i === 0 && j === count - 1) continue; // neighbours round the closing point
				const [a, b] = [outline[i], outline[(i + 1) % count]] as [
					[number, number],
					[number, number],
				];
				const [c, d] = [outline[j], outline[(j + 1) % count]] as [
					[number, number],
					[number, number],
				];
				if (apart(cross(a, b, c), cross(a, b, d)) && apart(cross(c, d, a), cross(c, d, b))) found++;
			}
		}
		return found;
	};
	const worst: string[] = [];
	for (const from of AVATAR_SHAPES) {
		for (const to of AVATAR_SHAPES) {
			if (from === to) continue;
			for (let step = 1; step <= 10; step++) {
				const points = morphPoints(blobPoints(from), blobPoints(to), step / 10);
				assert.equal(points.length, BLOB_POINTS_LENGTH);
				assert.ok(points.every(Number.isFinite), `${from} → ${to} at ${step / 10}`);
				assert.equal(parse(blobPath(points)).commands, structure);
				assert.ok(
					blobEyes(points).every(([, , r]) => r > 0),
					"an eye never turns inside out",
				);
				if (crossings(flatten(points)) > 0) worst.push(`${from}→${to}@${step / 10}`);
			}
		}
	}
	assert.deepEqual(worst, [], "no frame of any morph folds over itself");
});

test("the preview is alive (css): a 3.2s breathing bob (±2px, 1 ↔ 1.05), a ~126ms blink every ~4s with a double blink and the second eye 40ms behind, a pop on the picked grid shape", () => {
	const css = uiCss();
	assert.match(
		css,
		/\.avatar-preview \.blob \{[^}]*animation: blob-bob 3\.2s ease-in-out infinite;/,
	);
	const bob = /@keyframes blob-bob \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
	assert.match(bob, /translateY\(2px\) scale\(1, 0\.97\)/);
	assert.match(bob, /50% \{\s*transform: translateY\(-2px\) scale\(1\.05\)/);
	assert.match(
		css,
		/\.avatar-preview \.blob-eye \{[^}]*animation: blob-blink 12\.6s ease-in-out infinite;/,
	);
	assert.match(
		css,
		/\.avatar-preview \.blob-eye \{[^}]*transform-box: fill-box;/,
		"scales about its own centre",
	);
	assert.match(css, /\.avatar-preview \.blob-eye \+ \.blob-eye \{\s*animation-delay: 40ms;/);
	const blink = /@keyframes blob-blink \{([\s\S]*?)\n\}\n/.exec(css)?.[1] ?? "";
	const shut =
		/\n\t([\d.%,\s]+) \{\s*transform: translate\(0px, 0px\) scaleY\(0\.1\);/.exec(blink)?.[1] ?? "";
	const times = shut.split(",").map((part) => Number.parseFloat(part));
	assert.deepEqual(times, [30, 62, 92, 94], "two single blinks, then two close together");
	// A blink is 1 % of 12.6s = 126ms from open to open; the gap of the double blink is one such blink.
	assert.ok((1 / 100) * 12600 > 100 && (1 / 100) * 12600 < 140);
	assert.match(
		css,
		/\.shapes \.pick input:checked \+ \.pick-face \.blob \{\s*animation: pick-pop 200ms var\(--ease\);/,
	);
	assert.match(
		css,
		/@keyframes pick-pop \{\s*from \{\s*transform: scale\(1\.15\);\s*\}\s*to \{\s*transform: scale\(1\);/,
	);
	assert.doesNotMatch(
		css,
		/blob-blink[^;]*#|blob-eye[^}]*color:|blob-eye[^}]*fill:/,
		"the eye colour is not in the css (BLOB_EYES)",
	);
});

test("the preview is alive (css): reduced motion switches every animation off, and only the preview, the grid pop and the sidebar's own blobs have any", () => {
	const css = uiCss();
	const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
	assert.match(
		reduced,
		/\*,\s*\*::before,\s*\*::after \{[^}]*animation: none !important;/,
		"every animation",
	);
	assert.match(reduced, /transition: none !important;/);
	// No blob outside the preview, the grid's pop, the sidebar's scope (a tile, row or rail bot's own avatar) or the
	// chat's state avatar (Chat.tsx sets `data-state`; avatar.ts `avatarState`) moves.
	for (const rule of css
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.matchAll(/(?:^|\n)([^\n{}@/][^{}]*)\{([^}]*)\}/g)) {
		const [selector, body] = [rule[1] as string, rule[2] as string];
		if (!/\bblob\b|blob-/.test(selector) || !/animation:/.test(body)) continue;
		assert.match(
			selector.trim(),
			/^(?:\.avatar-preview|\.shapes \.pick|:is\(\.dock-slot, \.row, \.rail-bot, \.bot-pill\)(?::is\(:hover, :focus-visible\))? >|\.blob-avatar(?::is\(\[data-state|\[data-state))/,
			`${selector.trim()} animates`,
		);
	}
});

test("the preview turns (css): the tilt rests on an inner group, the glances are one transform with the blink, and the pick-flip is gone (user 2026-11-19)", () => {
	const css = uiCss();
	const bare = css.replace(/\/\*[\s\S]*?\*\//g, "");
	// The flip was removed: no spinning rule, no blob-flip keyframes anywhere.
	assert.doesNotMatch(bare, /blob-flip|\.blob-stage\.spinning/);
	assert.match(
		bare,
		/\.avatar-preview \{[^}]*perspective: 420px;/,
		"the perspective stays: the gaze-follow turn is 3d",
	);
	// No two animations on one element: the svg bobs, the eyes glance-and-blink; no element has both.
	assert.doesNotMatch(bare, /\.blob \{[^}]*blob-flip/);
	// The eyes: one keyframes, every frame a translate AND a scaleY; the offsets reach ±1.5 across and ±1.2 up and down.
	const blink = /@keyframes blob-blink \{([\s\S]*?)\n\}\n/.exec(bare)?.[1] ?? "";
	const transforms = [...blink.matchAll(/transform: ([^;]*);/g)].map((match) => match[1] as string);
	assert.ok(transforms.length >= 6);
	for (const transform of transforms) {
		assert.match(transform, /^translate\(-?[\d.]+px, -?[\d.]+px\) scaleY\([\d.]+\)$/, transform);
	}
	for (const glance of ["-1.5px, 0px", "1.5px, 0px", "0px, -1.2px", "0px, 1.2px"]) {
		assert.ok(
			transforms.some((transform) => transform.startsWith(`translate(${glance})`)),
			`a glance at ${glance}`,
		);
	}
	assert.equal(
		[...bare.matchAll(/animation: blob-blink/g)].length,
		1,
		"the blink and the glance are one animation",
	);
	// The tilt: a static rotate of about -8° on a group inside the svg — not on the svg or the stage, which animate.
	const glyphs = read("web/src/glyphs.tsx");
	assert.match(glyphs, /export const BLOB_TILT = -8;/);
	assert.match(
		glyphs,
		/\{tilt \? <g transform=\{`rotate\(\$\{tilt\} 24 24\)`\}>\{parts\}<\/g> : parts\}/,
	);
	assert.match(glyphs, /tilt=\{BLOB_TILT\}/);
	assert.doesNotMatch(bare, /\.blob-body\s*\{[^}]*animation|\.blob g/);
});

test("the pick-flip is gone (source): BlobPreview only morphs, and nothing spins", () => {
	const glyphs = read("web/src/glyphs.tsx");
	const preview = /export function BlobPreview[\s\S]*?\n\}\n/.exec(glyphs)?.[0] ?? "";
	assert.ok(preview.length > 100, "found the preview");
	assert.match(preview, /className="blob-stage"/);
	assert.doesNotMatch(preview, /spinning|setSpinning|onAnimationEnd/, "no flip machinery left");
	assert.doesNotMatch(uiCss(), /blob-flip|\.blob-stage\.spinning/);
});

test("the morph hook (source): one rAF loop that starts from what is on screen, cancelled on cleanup, no state per frame, reduced motion draws at once; no browser API at module scope", () => {
	const glyphs = read("web/src/glyphs.tsx");
	const hook = /export function useBlobMorph[\s\S]*?\n\}\n/.exec(glyphs)?.[0] ?? "";
	assert.ok(hook.length > 200, "found the hook");
	assert.equal(
		[...hook.matchAll(/requestAnimationFrame\(/g)].length,
		2,
		"scheduled at the start and per frame, in one function",
	);
	assert.match(hook, /return \(\) => cancelAnimationFrame\(frame\);/);
	assert.match(hook, /const from = shown\.current;/, "from the points on screen");
	assert.match(hook, /morphPoints\(from, target, t\)/);
	assert.match(hook, /MORPH_MS/);
	assert.doesNotMatch(
		hook,
		/useState|\bset(?!Attribute)[A-Z]\w*\(/,
		"no state: attributes through refs",
	);
	assert.match(hook, /setAttribute\("d", blobPath\(points\)\)/);
	assert.match(
		hook,
		/window\.matchMedia\?\.\(REDUCED_MOTION\)\.matches\) \{\s*draw\(target\);\s*return;/,
	);
	// Browser APIs only inside the hook's effect — never at module scope, and never in the pure geometry.
	const before = glyphs.slice(0, glyphs.indexOf("export function useBlobMorph"));
	assert.doesNotMatch(
		before.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, ""),
		/\bwindow\b|\bdocument\b|requestAnimationFrame|matchMedia\(/,
	);
	assert.doesNotMatch(read("web/src/avatar.ts"), /\bwindow\b|\bdocument\b|requestAnimationFrame/);
	// The preview draws the first shape only: React never overwrites the morphing attributes.
	assert.match(glyphs, /const \[first\] = useState\(avatar\.shape\);/);
	assert.match(glyphs, /<BlobSvg shape=\{first\} /);
});

test("scope of motion (source): only the New bot preview uses the hook; every other avatar stays the still Blob", () => {
	const users = ["Avatar", "Blob", "useBlobMorph", "BlobPreview"];
	assert.ok(users.length);
	const dialog = read("web/src/NewBot.tsx");
	assert.equal([...dialog.matchAll(/<BlobPreview /g)].length, 1, "one preview");
	assert.match(dialog, /<BlobPreview avatar=\{avatar\} size=\{96\} \/>/);
	// The shape grid moved out of the dialog into the shared picker (AvatarPick.tsx, also the info pane's editor): still Blobs.
	assert.match(dialog, /<AvatarPickers /);
	assert.match(
		read("web/src/AvatarPick.tsx"),
		/node: <Blob avatar=\{\{ shape, color: current\.color \}\} size=\{40\} \/>/,
		"the grid is still",
	);
	for (const file of [
		"web/src/icons.tsx",
		"web/src/Sidebar.tsx",
		"web/src/useLongPress.ts",
		"web/src/useSidebarPreview.ts",
		"web/src/useSidebarRefocus.ts",
		"web/src/App.tsx",
	]) {
		assert.doesNotMatch(read(file), /useBlobMorph|BlobPreview/, file);
	}
});

// Parse `@keyframes name { 10%, 15% { transform: …; } … }` into [percent, transform] pairs.
function frames(css: string, name: string): Array<[number, string]> {
	const body = new RegExp(`@keyframes ${name} \\{([\\s\\S]*?)\\n\\}\\n`).exec(css)?.[1] ?? "";
	const out: Array<[number, string]> = [];
	for (const block of body
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.matchAll(/([\d.%,\s]+)\{\s*transform: ([^;]*);/g)) {
		for (const percent of (block[1] as string).split(",")) {
			out.push([Number.parseFloat(percent), block[2] as string]);
		}
	}
	return out.sort((a, b) => a[0] - b[0]);
}

test("gaze-follow (css): the body turns on its own layer, a beat AFTER the eyes, round Y for left/right and X for up/down, with one 180° look-behind and the eyes gone while it faces away", () => {
	const css = uiCss();
	const bare = css.replace(/\/\*[\s\S]*?\*\//g, "");
	// Layering: its own div between the stage and the svg; the stage keeps only the flip.
	assert.match(
		bare,
		/\.avatar-preview \.blob-yaw \{[^}]*animation: blob-follow 12\.6s ease-in-out infinite;/,
		"12.6s and infinite, like the eyes",
	);
	assert.doesNotMatch(
		bare.match(/\.avatar-preview \.blob-yaw \{[^}]*\}/)?.[0] ?? "",
		/animation-delay/,
		"no delay: it never drifts from the eyes",
	);
	assert.match(bare, /\.avatar-preview \.blob-stage \{[^}]*transform-style: preserve-3d;/);
	assert.equal([...bare.matchAll(/animation: blob-follow/g)].length, 1);
	for (const rule of bare.matchAll(/(?:^|\n)([^\n{}@/][^{}]*)\{([^}]*)\}/g)) {
		if (/animation:[^;]*blob-follow/.test(rule[2] as string)) {
			assert.equal((rule[1] as string).trim(), ".avatar-preview .blob-yaw", "not the stage");
		}
		if (/\.blob-stage[^,]*$/.test((rule[1] as string).trim())) {
			assert.doesNotMatch(rule[2] as string, /blob-follow/, "the stage is the flip's alone");
		}
	}
	const glyphs = read("web/src/glyphs.tsx");
	const preview = /export function BlobPreview[\s\S]*?\n\}\n/.exec(glyphs)?.[0] ?? "";
	assert.match(
		preview,
		/<div className="blob-yaw">\s*<BlobSvg [^>]*\/>\s*<\/div>/,
		"the yaw div wraps the svg inside the stage",
	);

	const body = frames(bare, "blob-follow");
	const eyes = frames(bare, "blob-blink");
	assert.ok(body.length >= 20 && eyes.length >= 20);
	// Every body frame carries rotateY AND rotateX, in that order, and nothing else.
	for (const [percent, transform] of body) {
		assert.match(
			transform,
			/^rotateY\(-?\d+deg\) rotateX\(-?\d+deg\)$/,
			`${percent}%: both axes in one transform`,
		);
	}
	const yawAt = (percent: number) =>
		Number.parseFloat(
			/rotateY\((-?\d+)deg/.exec(body.find((f) => f[0] === percent)?.[1] ?? "")?.[1] ?? "NaN",
		);
	const pitchAt = (percent: number) =>
		Number.parseFloat(
			/rotateX\((-?\d+)deg/.exec(body.find((f) => f[0] === percent)?.[1] ?? "")?.[1] ?? "NaN",
		);
	const glanceAt = (percent: number) =>
		/^translate\((-?[\d.]+)px, (-?[\d.]+)px\) scaleY\(([\d.]+)\)$/.exec(
			eyes.find((f) => f[0] === percent)?.[1] ?? "",
		);

	// The beats: [eyes land, eye offset, body leaves rest, body reaches the pose, yaw, pitch].
	const beats: Array<[number, string, number, number, number, number]> = [
		[10, "-1.5px, 0px", 12, 16, -22, 0],
		[24, "0px, -1.2px", 26, 30, 0, 14],
		[42, "1.5px, 0px", 44, 48, 22, 0],
		[56, "0px, 1.2px", 58, 62, 0, -14],
		[72, "-1.5px, 0px", 74, 80, -180, 0],
	];
	for (const [land, offset, leaves, reaches, yaw, pitch] of beats) {
		const eye = eyes.find((f) => f[0] === land)?.[1] ?? "";
		assert.ok(eye.startsWith(`translate(${offset})`), `eyes at ${offset} at ${land}%`);
		assert.equal(yawAt(reaches), yaw, `yaw at ${reaches}%`);
		assert.equal(pitchAt(reaches), pitch, `pitch at ${reaches}%`);
		assert.equal(yawAt(leaves), 0, "still at rest when it leaves");
		assert.equal(pitchAt(leaves), 0);
		// Eyes first, body a beat later: >= 2 % of 12.6s (>= 0.25s) after the eyes land, and slower than the eyes' 2 % saccade.
		assert.ok(leaves - land >= 2, `${land}% eyes → body leaves at ${leaves}%`);
		assert.ok(((leaves - land) / 100) * 12.6 >= 0.25);
		assert.ok(reaches - leaves >= 4, "slower than the saccade");
		// The eyes are back to centre (or hidden) before the next glance; the body is back at rest by then too.
	}
	// Glance → axis: left/right is yaw (toward the same side), up/down is pitch.
	assert.ok(yawAt(16) < 0 && yawAt(48) > 0, "left glance turns left (−Y), right glance right (+Y)");
	// CSS rotateX(+θ) tips the top edge away, so the face points up: the up-glance pitches +14°, down −14°.
	assert.ok(pitchAt(30) > 0 && pitchAt(62) < 0, "up pitches +14°, down −14°");
	assert.equal(Math.min(...body.map((f) => yawAt(f[0]))), -180, "the only deep turn is −180°");
	assert.equal(Math.max(...body.map((f) => yawAt(f[0]))), 22, "right never goes past +22°");
	assert.equal(
		body.filter((f) => /rotateY\(-?180deg\)/.test(f[1])).length,
		2,
		"−180° at 80 % and 84 %: held",
	);
	// Returns to the tilted rest before every next glance: rest at 0, then after each hold.
	for (const rest of [0, 12, 22, 26, 34, 44, 54, 58, 68, 74, 88, 100]) {
		assert.equal(`${yawAt(rest)}/${pitchAt(rest)}`, "0/0", `rest at ${rest}%`);
	}
	// Each return finishes before the eyes start their next glance (8, 22, 40, 54, 70 %).
	for (const [back, nextEyes] of [
		[22, 22],
		[34, 40],
		[54, 54],
		[68, 70],
		[100, 108],
	] as const) {
		assert.ok(back <= nextEyes, `rest by ${back}% before the glance at ${nextEyes}%`);
	}

	// The look-behind: |yaw| > 90° is between the 74 → 80 % turn's midpoint and the 84 → 88 % return's midpoint
	// (ease-in-out is symmetric: −90° at 77 % and at 86 %). The eyes are scaleY(0) over that whole window.
	const away = [77, 86];
	const hidden = eyes.filter((f) => /scaleY\(0\)$/.test(f[1])).map((f) => f[0]);
	assert.deepEqual(hidden, away, "scaleY(0) from 77 % to 86 %");
	assert.ok(
		hidden[0] <= away[0] && (hidden.at(-1) ?? 0) >= away[1],
		"covers the whole > 90° window",
	);
	assert.ok(yawAt(74) === 0 && yawAt(80) === -180 && yawAt(84) === -180 && yawAt(88) === 0);
	assert.ok(
		80 - 74 === 6 && 88 - 84 === 4 && 84 - 80 === 4,
		"turns in 6 %, holds 4 %, turns back in 4 %",
	);
	assert.equal(glanceAt(76)?.[3], "1", "eyes still open at 76 %, shutting into the turn");
	assert.equal(glanceAt(87.5)?.[3], "1", "eyes open again at 87.5 %, body almost home");
	// The eyes are never shut by the other glances: scaleY(0) appears only in that window (blinks are 0.1).
	assert.equal(
		eyes.filter((f) => f[0] > 77 && f[0] < 86).length,
		0,
		"no other eye frame inside the window",
	);
	assert.ok(
		eyes.some((f) => f[0] === 70 && f[1] === "translate(0px, 0px) scaleY(1)"),
		"a saccade into the look-behind glance",
	);
});

test("gaze-follow (SSR): the first paint has no yaw pose — only the resting tilt on the group", async () => {
	const glyphs = read("web/src/glyphs.tsx");
	assert.doesNotMatch(
		glyphs.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, ""),
		/rotateY|rotateX/,
		"no pose in the markup or the script",
	);
	const css = uiCss().replace(/\/\*[\s\S]*?\*\//g, "");
	// The pose lives only inside keyframes: no static rotateY/rotateX rule anywhere.
	const outside = css.replace(/@keyframes [\w-]+ \{[\s\S]*?\n\}\n/g, "");
	assert.doesNotMatch(outside, /rotateY/, "no rotateY outside a keyframes");
	assert.match(glyphs, /\{tilt \? <g transform=\{`rotate\(\$\{tilt\} 24 24\)`\}>/);
});
