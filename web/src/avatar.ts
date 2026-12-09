// Avatars (docs/design.md §11): a role glyph — else the initial of the name — on one of 8 fixed colours picked by a
// hash of the slug. The colours themselves are the `--av-0…7` tokens in app.css (white on them ≥ 4.5:1, enforced by
// test/web/design.test.ts); the glyph shapes live in glyphs.tsx. A bot created through the New bot dialog instead
// carries a stored avatar — a blob shape and a colour of the 12-colour palette below (docs/design.md §11, §12).

export const AVATAR_COLOURS = 8;
export type AvatarSize = 20 | 24 | 32 | 40 | 56 | 64;

/** Stable 0…7 for a slug (FNV-1a; no stored colour yet). */
export function avatarIndex(slug: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < slug.length; i++) {
		hash ^= slug.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash % AVATAR_COLOURS;
}

/** The 8 derived colours, as `--av-0…7` in app.css (a test keeps them equal): what a bot without a stored avatar wears. */
export const DERIVED_HEX = [
	"#a6471f",
	"#6b7a1c",
	"#1f7a5a",
	"#1f6f8f",
	"#3f5fa8",
	"#7a4fb0",
	"#a83e78",
	"#8a5a12",
] as const;

export const GLYPH_IDS = [
	"iris",
	"daedalus",
	"kalliope",
	"themis",
	"argus",
	"odysseus",
	"mnemo",
	"kairos",
	"spark",
] as const;
export type GlyphId = (typeof GLYPH_IDS)[number];

/** Step 1: the template names (case-insensitive, exact). Athena and Pi Bot (the primary bot; also its old name "Pi") share the "spark". */
const NAME_GLYPHS: Record<string, GlyphId> = {
	iris: "iris",
	daedalus: "daedalus",
	kalliope: "kalliope",
	themis: "themis",
	argus: "argus",
	odysseus: "odysseus",
	mnemo: "mnemo",
	kairos: "kairos",
	athena: "spark",
	pi: "spark",
	"pi bot": "spark",
};

const L = "\\p{L}*"; // any ending of an English stem ("review" → reviews, reviewer)
/**
 * Step 2: role-text keywords, whole words only (Vietnamese included). The first rule of this list that matches wins —
 * "writes and fixes code" is a coder, not a writer — and the general words below only count when none matched.
 */
const ROLE_KEYWORDS: readonly (readonly [GlyphId, readonly string[]])[] = [
	["iris", ["web", `search${L}`, `research${L}`, "tìm", "tìm kiếm"]],
	["daedalus", ["cod(?:e|er|ers|ing)", `programm${L}`, "developers?", "lập trình"]],
	["argus", [`watch${L}`, `monitor${L}`, "theo dõi", "giám sát", "canh"]],
	["themis", [`review${L}`, "read(?:s|ing)?", "đọc", "góp ý", "thẩm"]],
	["odysseus", [`scout${L}`, "plan(?:s|ner|ners|ning)?", "nghiên cứu", "kế hoạch"]],
	["mnemo", [`remember${L}`, "memory", "memories", "nhớ", "ghi nhớ"]],
	["kairos", [`schedul${L}`, "lịch(?! sự)", "kịch"]],
	["kalliope", ["writ(?:e|es|er|ers|ing)", "viết"]],
];
const GENERAL_KEYWORDS = ["general", "primary", "assistant", "trợ lý", "chính(?! xác)"];

const keywordRegex = (words: readonly string[]) =>
	new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.join("|")})(?![\\p{L}\\p{N}])`, "u");
const ROLE_RULES = ROLE_KEYWORDS.map(([id, words]) => [id, keywordRegex(words)] as const);
const GENERAL_RULE = keywordRegex(GENERAL_KEYWORDS);

/** Only the start of a role is read: it is free text (a prompt), possibly huge. */
const ROLE_SCAN_MAX = 600;

/**
 * The glyph of an avatar, or undefined (= show the initial). Three steps: (1) the name — the slug when the name is
 * empty — is exactly a template name; (2) else the role text has a role keyword (English or Vietnamese, whole words;
 * the first matching rule wins, the general "assistant/primary" words only when none did); (3) else nothing: a custom
 * name keeps its initial, because a wrong icon is worse than a letter. Colour is unrelated (slug hash).
 */
export function avatarGlyph(slug: string, name: string, role: string): GlyphId | undefined {
	const label = (
		typeof name === "string" && name.trim() ? name : typeof slug === "string" ? slug : ""
	)
		.normalize("NFC")
		.trim()
		.toLowerCase();
	if (Object.hasOwn(NAME_GLYPHS, label)) return NAME_GLYPHS[label];
	if (typeof role !== "string") return undefined;
	const text = role.slice(0, ROLE_SCAN_MAX).normalize("NFC").toLowerCase().replace(/\s+/g, " ");
	for (const [id, rule] of ROLE_RULES) if (rule.test(text)) return id;
	return GENERAL_RULE.test(text) ? "spark" : undefined;
}

/** First letter of the name (first character of the slug when the name is empty), uppercase. */
export function avatarInitial(name: string, slug: string): string {
	const first = Array.from(name.trim() || slug.trim())[0];
	return first ? first.toUpperCase() : "?";
}

/** The name to show: the bot's name, else its slug with a capital (a bot created through the CLI may have none). */
export function displayName(bot: { name: string; slug: string }): string {
	const name = bot.name.trim();
	if (name) return name;
	return bot.slug.charAt(0).toUpperCase() + bot.slug.slice(1);
}

/** The blob shapes of the New bot dialog, in its order, with their names for screen readers. A copy of `AVATAR_SHAPES` in src/core/bots.ts (a test keeps them equal). */
export const AVATAR_SHAPES = [
	"circle",
	"blob",
	"diamond",
	"clover",
	"cloud",
	"heart",
	"flower",
	"egg",
	"jellyfish",
	"burst",
	"gear",
	"fluffy",
] as const;
export type AvatarShape = (typeof AVATAR_SHAPES)[number];

export const SHAPE_NAMES: Record<AvatarShape, string> = {
	circle: "Round",
	blob: "Square blob",
	diamond: "Diamond",
	clover: "Clover",
	cloud: "Cloud",
	heart: "Heart",
	flower: "Flower",
	egg: "Egg",
	jellyfish: "Jellyfish",
	burst: "Starburst",
	gear: "Gear",
	fluffy: "Fluffy",
};

/** The eyes of every blob: near-black, so they read on every palette colour (≥ 4.5:1, test-checked). */
export const BLOB_EYES = "#1c1a17";

/** Playful π Walker silhouette (Pot UI v5 §2): the primary bot's 48×48 SVG body, two eyes, and thinking-dots y. */
export const PI_WALKER_PATH =
	"M 5.5,15.2 C 5.5,9.0 11.5,6.8 24,6.8 C 36.5,6.8 42.5,8.5 42.5,14.5 C 42.5,19.2 39.2,21.4 34.8,21.8 L 34.8,33.5 C 34.8,35.8 36.2,36.8 38.4,36.5 C 40.5,36.2 41.8,37.8 41.2,39.8 C 40.4,42.2 37.2,43.2 33.4,42.8 C 28.6,42.2 26.0,39.0 26.0,33.8 L 26.0,22.8 C 24.6,22.9 23.4,22.9 22.0,22.8 L 22.0,35.5 C 22.0,39.8 19.2,42.8 15.6,42.8 C 12.2,42.8 10.6,40.4 11.4,37.2 C 12.2,34.0 12.6,29.5 12.6,22.2 C 8.5,21.6 5.5,19.4 5.5,15.2 Z";
export const PI_WALKER_EYES: readonly [
	readonly [number, number, number],
	readonly [number, number, number],
] = [
	[18.2, 15.0, 3.0],
	[30.2, 15.0, 3.0],
];
export const PI_WALKER_DOT_Y = 15.0;

// ───────── blob geometry and the morph (docs/design.md §12) ─────────
// Every blob body is a closed cubic Bézier on the 48×48 box with the SAME structure: `M x,y` then BLOB_ANCHORS `C` segments
// (clockwise, the first anchor at the top-centre) then `Z`; each shape also has BLOB_EYE_COUNT eyes `[cx, cy, r]`. One
// shape is one flat array of numbers (`blobPoints`: the 2 + 6 × 24 coordinates of the body, then 3 per eye), so a morph is
// a lerp between two arrays of the same length. The outlines were authored as 24 anchors on each silhouette (rays from the
// centre, arcs of the circles a shape is made of); the handles are derived (a Catmull-Rom tangent, HANDLE of the
// neighbours' chord) except at `corners` (no handle: a cusp, a spike, a tip) and `loose` anchors (a longer handle: flat tooth tops, round scallops).

export const BLOB_ANCHORS = 24;
export const BLOB_EYE_COUNT = 2;
/** Coordinates of a body (the start point, then 3 points per segment) and of a whole blob (body, then `[cx, cy, r]` per eye). */
export const BLOB_BODY_LENGTH = 2 + BLOB_ANCHORS * 6;
export const BLOB_POINTS_LENGTH = BLOB_BODY_LENGTH + BLOB_EYE_COUNT * 3;
/** A smooth anchor's handle: this share of the chord between its neighbours (Catmull-Rom's 1/6). */
const HANDLE = 1 / 6;

/** How long a morph takes, and the easeOutBack constant: the curve peaks at 1.0705 (7 % past the end) around t = 0.61, then settles. */
export const MORPH_MS = 400;
export const MORPH_BACK = 1.4;

type Eye = readonly [cx: number, cy: number, r: number];
type BlobData = {
	/** BLOB_ANCHORS points, x then y. */
	anchors: readonly number[];
	/** Anchors without a handle. */
	corners?: readonly number[];
	/** `[scale, anchors]`: those anchors' handles are `scale` times longer. */
	loose?: readonly [number, readonly number[]];
	eyes: readonly [Eye, Eye];
};

const BLOB_DATA: Record<AvatarShape, BlobData> = {
	circle: {
		anchors: [
			24, 3, 29.4, 3.7, 34.5, 5.8, 38.8, 9.2, 42.2, 13.5, 44.3, 18.6, 45, 24, 44.3, 29.4, 42.2,
			34.5, 38.8, 38.8, 34.5, 42.2, 29.4, 44.3, 24, 45, 18.6, 44.3, 13.5, 42.2, 9.2, 38.8, 5.8,
			34.5, 3.7, 29.4, 3, 24, 3.7, 18.6, 5.8, 13.5, 9.2, 9.2, 13.5, 5.8, 18.6, 3.7,
		],
		eyes: [
			[17.0, 22.0, 3.4],
			[31.0, 22.0, 3.4],
		],
	},
	blob: {
		anchors: [
			24, 3.5, 29.5, 3.5, 35.7, 3.8, 41.1, 6.9, 44.2, 12.3, 44.5, 18.5, 44.5, 24, 44.5, 29.5, 44.2,
			35.7, 41.1, 41.1, 35.7, 44.2, 29.5, 44.5, 24, 44.5, 18.5, 44.5, 12.3, 44.2, 6.9, 41.1, 3.8,
			35.7, 3.5, 29.5, 3.5, 24, 3.5, 18.5, 3.8, 12.3, 6.9, 6.9, 12.3, 3.8, 18.5, 3.5,
		],
		eyes: [
			[17.5, 22.0, 3.4],
			[30.5, 22.0, 3.4],
		],
	},
	diamond: {
		anchors: [
			24, 4.5, 28.6, 6.9, 32, 10.2, 34.9, 13.1, 37.8, 16, 41.1, 19.4, 43.5, 24, 41.1, 28.6, 37.8,
			32, 34.9, 34.9, 32, 37.8, 28.6, 41.1, 24, 43.5, 19.4, 41.1, 16, 37.8, 13.1, 34.9, 10.2, 32,
			6.9, 28.6, 4.5, 24, 6.9, 19.4, 10.2, 16, 13.1, 13.1, 16, 10.2, 19.4, 6.9,
		],
		eyes: [
			[18.5, 23.0, 3.1],
			[29.5, 23.0, 3.1],
		],
	},
	clover: {
		anchors: [
			24, 2, 29.5, 3.5, 33.5, 7.5, 35, 13, 40.5, 14.5, 44.5, 18.5, 46, 24, 44.5, 29.5, 40.5, 33.5,
			35, 35, 33.5, 40.5, 29.5, 44.5, 24, 46, 18.5, 44.5, 14.5, 40.5, 13, 35, 7.5, 33.5, 3.5, 29.5,
			2, 24, 3.5, 18.5, 7.5, 14.5, 13, 13, 14.5, 7.5, 18.5, 3.5,
		],
		corners: [3, 9, 15, 21],
		eyes: [
			[19.0, 23.0, 3.1],
			[29.0, 23.0, 3.1],
		],
	},
	cloud: {
		anchors: [
			24, 4.5, 29.6, 5.8, 34, 9.5, 36.3, 14.8, 36, 20.5, 40.9, 21.6, 44.6, 25, 46, 29.7, 44.8, 34.6,
			41.3, 38.2, 36.5, 39.5, 30.3, 39.5, 24, 39.5, 17.8, 39.5, 11.5, 39.5, 6.7, 38.2, 3.2, 34.6, 2,
			29.7, 3.4, 25, 7.1, 21.6, 12, 20.5, 11.7, 14.8, 14, 9.5, 18.4, 5.8,
		],
		eyes: [
			[18.5, 28.5, 3.6],
			[30.5, 28.5, 3.6],
		],
	},
	heart: {
		anchors: [
			24, 14.1, 26.1, 9.1, 31.8, 5.2, 38.4, 6.2, 42.9, 10.8, 43.9, 16.9, 41.5, 22.8, 36.9, 27.9,
			31.9, 32.5, 27.8, 36.6, 25.2, 40, 24.2, 42.2, 24, 43, 23.8, 42.2, 22.8, 40, 20.2, 36.6, 16.1,
			32.5, 11.1, 27.9, 6.5, 22.8, 4.1, 16.9, 5.1, 10.8, 9.6, 6.2, 16.2, 5.2, 21.9, 9.1,
		],
		corners: [0, 12],
		loose: [0.4, [1, 11, 13, 23]],
		eyes: [
			[18.0, 19.5, 3.1],
			[30.0, 19.5, 3.1],
		],
	},
	flower: {
		anchors: [
			24, 2, 29.3, 4.2, 30.9, 12, 38.5, 9.5, 43.1, 13, 43.8, 18.7, 37.9, 24, 43.8, 29.3, 43.1, 35,
			38.5, 38.5, 30.9, 36, 29.3, 43.8, 24, 46, 18.7, 43.8, 17.1, 36, 9.5, 38.5, 4.9, 35, 4.2, 29.3,
			10.1, 24, 4.2, 18.7, 4.9, 13, 9.5, 9.5, 17.1, 12, 18.7, 4.2,
		],
		corners: [2, 6, 10, 14, 18, 22],
		eyes: [
			[19.5, 23.0, 3.0],
			[28.5, 23.0, 3.0],
		],
	},
	egg: {
		anchors: [
			24, 3, 27.7, 3.7, 31.2, 5.8, 34.6, 9.2, 37.6, 13.5, 40, 18.6, 41.5, 24, 41.8, 29.4, 40.7,
			34.5, 38.1, 38.8, 34.3, 42.2, 29.4, 44.3, 24, 45, 18.6, 44.3, 13.7, 42.2, 9.9, 38.8, 7.3,
			34.5, 6.2, 29.4, 6.5, 24, 8, 18.6, 10.4, 13.5, 13.4, 9.2, 16.8, 5.8, 20.3, 3.7,
		],
		eyes: [
			[18.5, 28.0, 3.4],
			[29.5, 28.0, 3.4],
		],
	},
	jellyfish: {
		anchors: [
			24, 3, 28.9, 3.6, 33.5, 5.5, 37.4, 8.6, 40.5, 12.5, 42.4, 17.1, 43, 22, 43, 30, 43, 37, 38.3,
			43, 33.5, 37, 28.8, 43, 24, 37, 19.3, 43, 14.5, 37, 9.8, 43, 5, 37, 5, 30, 5, 22, 5.6, 17.1,
			7.5, 12.5, 10.6, 8.6, 14.5, 5.5, 19.1, 3.6,
		],
		corners: [8, 10, 12, 14, 16],
		loose: [2.6, [8, 10, 12, 14]],
		eyes: [
			[18.0, 24.0, 3.2],
			[30.0, 24.0, 3.2],
		],
	},
	burst: {
		anchors: [
			24, 2, 27.6, 10.5, 35, 4.9, 33.9, 14.1, 43.1, 13, 37.5, 20.4, 46, 24, 37.5, 27.6, 43.1, 35,
			33.9, 33.9, 35, 43.1, 27.6, 37.5, 24, 46, 20.4, 37.5, 13, 43.1, 14.1, 33.9, 4.9, 35, 10.5,
			27.6, 2, 24, 10.5, 20.4, 4.9, 13, 14.1, 14.1, 13, 4.9, 20.4, 10.5,
		],
		corners: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23],
		eyes: [
			[19.0, 23.0, 3.1],
			[29.0, 23.0, 3.1],
		],
	},

	gear: {
		anchors: [
			24, 2, 29.7, 7.5, 32.5, 9.3, 35.5, 10.8, 43.1, 13, 41.2, 20.7, 41, 24, 41.2, 27.3, 43.1, 35,
			35.5, 37.2, 32.5, 38.7, 29.7, 40.5, 24, 46, 18.3, 40.5, 15.5, 38.7, 12.5, 37.2, 4.9, 35, 6.8,
			27.3, 7, 24, 6.8, 20.7, 4.9, 13, 12.5, 10.8, 15.5, 9.3, 18.3, 7.5,
		],
		corners: [1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23],
		loose: [3.4, [0, 4, 8, 12, 16, 20]],
		eyes: [
			[18.5, 23.0, 3.2],
			[29.5, 23.0, 3.2],
		],
	},
	fluffy: {
		anchors: [
			24, 2.7, 28.9, 5.7, 34.7, 5.6, 37.4, 10.6, 42.4, 13.3, 42.3, 19.1, 45.3, 24, 42.3, 28.9, 42.4,
			34.6, 37.4, 37.4, 34.7, 42.4, 28.9, 42.3, 24, 45.3, 19.1, 42.3, 13.3, 42.4, 10.6, 37.4, 5.6,
			34.7, 5.7, 28.9, 2.7, 24, 5.7, 19.1, 5.6, 13.3, 10.6, 10.6, 13.3, 5.6, 19.1, 5.7,
		],
		corners: [1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23],
		loose: [3, [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22]],
		eyes: [
			[18.0, 23.0, 3.2],
			[30.0, 23.0, 3.2],
		],
	},
};

const roundTo = (value: number): number => Math.round(value * 100) / 100;

function controlPoints(data: BlobData): number[] {
	const { anchors, corners = [], loose } = data;
	const at = (index: number, axis: 0 | 1): number =>
		anchors[((index + BLOB_ANCHORS) % BLOB_ANCHORS) * 2 + axis] as number;
	/** The handle of anchor `index`, as an offset: 0 at a corner, else the neighbours' chord scaled. */
	const handle = (index: number, axis: 0 | 1): number => {
		const i = (index + BLOB_ANCHORS) % BLOB_ANCHORS;
		if (corners.includes(i)) return 0;
		const scale = loose?.[1].includes(i) ? loose[0] : 1;
		return (at(i + 1, axis) - at(i - 1, axis)) * HANDLE * scale;
	};
	const points = [at(0, 0), at(0, 1)];
	for (let i = 0; i < BLOB_ANCHORS; i++) {
		points.push(
			at(i, 0) + handle(i, 0),
			at(i, 1) + handle(i, 1),
			at(i + 1, 0) - handle(i + 1, 0),
			at(i + 1, 1) - handle(i + 1, 1),
			at(i + 1, 0),
			at(i + 1, 1),
		);
	}
	for (const eye of data.eyes) points.push(...eye);
	return points.map(roundTo);
}

const POINTS = new Map<AvatarShape, readonly number[]>();
/** The final coordinates of a shape (body, then eyes); one array per shape, the same one every time. */
export function blobPoints(shape: AvatarShape): readonly number[] {
	let points = POINTS.get(shape);
	if (!points) {
		points = controlPoints(BLOB_DATA[shape]);
		POINTS.set(shape, points);
	}
	return points;
}

/** The body of `points` as an SVG path: `M x,y C … Z` (BLOB_ANCHORS segments). */
export function blobPath(points: readonly number[]): string {
	let d = `M${roundTo(points[0] as number)},${roundTo(points[1] as number)}`;
	for (let i = 2; i < BLOB_BODY_LENGTH; i += 6) {
		const p = (k: number) => roundTo(points[i + k] as number);
		d += `C${p(0)},${p(1)} ${p(2)},${p(3)} ${p(4)},${p(5)}`;
	}
	return `${d}Z`;
}

/** The eyes of `points`, rounded as they are drawn. */
export function blobEyes(points: readonly number[]): Eye[] {
	const eyes: Eye[] = [];
	for (let i = 0; i < BLOB_EYE_COUNT; i++) {
		const at = BLOB_BODY_LENGTH + i * 3;
		eyes.push([
			roundTo(points[at] as number),
			roundTo(points[at + 1] as number),
			roundTo(points[at + 2] as number),
		]);
	}
	return eyes;
}

/** easeOutBack: 0 at 0, exactly 1 at 1, and past 1 in between (the squish); outside 0…1 it holds the ends. */
export function easeOutBack(t: number, back = MORPH_BACK): number {
	if (!(t > 0)) return 0;
	if (t >= 1) return 1;
	const u = t - 1;
	return 1 + (back + 1) * u * u * u + back * u * u;
}

/** `from` → `to` at time `t` (0…1) through `ease`: every coordinate, body and eyes, moves the same share. `t` ≤ 0 is `from`, `t` ≥ 1 is exactly `to`. */
export function morphPoints(
	from: readonly number[],
	to: readonly number[],
	t: number,
	ease: (t: number) => number = easeOutBack,
): number[] {
	const share = ease(t);
	return to.map((end, i) => (from[i] ?? end) * (1 - share) + end * share);
}

/** The 12 colours a stored avatar can have (index = `avatar.color`), in the dialog's two rows of six. */
export const AVATAR_PALETTE = [
	{ name: "White", hex: "#f4f2ee" },
	{ name: "Brown", hex: "#b88458" },
	{ name: "Red", hex: "#e8665e" },
	{ name: "Orange", hex: "#f2903f" },
	{ name: "Amber", hex: "#f3b83c" },
	{ name: "Green", hex: "#52bb86" },
	{ name: "Teal", hex: "#3fb8b3" },
	{ name: "Blue", hex: "#5b95ea" },
	{ name: "Purple", hex: "#a183e3" },
	{ name: "Pink", hex: "#ef88b6" },
	{ name: "Grey", hex: "#a8a5a0" },
	{ name: "Lime", hex: "#aacb45" },
] as const;

/** A stored avatar: what the server keeps in the bot's record (`BotAvatar` in src/core/bots.ts). */
export type StoredAvatar = { shape: AvatarShape; color: number };

/** `value` (from the server) as a stored avatar, or undefined: unknown shape, colour out of range, or nothing → derive as before. */
export function storedAvatar(value: unknown): StoredAvatar | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { shape, color } = value as { shape?: unknown; color?: unknown };
	if (typeof shape !== "string" || !(AVATAR_SHAPES as readonly string[]).includes(shape))
		return undefined;
	if (typeof color !== "number" || !Number.isInteger(color)) return undefined;
	if (color < 0 || color >= AVATAR_PALETTE.length) return undefined;
	return { shape: shape as AvatarShape, color };
}

/** Where a bot's uploaded picture is served (same origin: the page's CSP is `img-src 'self' data:`); `version` busts the cache when it changes. */
export function avatarImageUrl(slug: string, version: string): string {
	return `/api/bots/${encodeURIComponent(slug)}/avatar?v=${encodeURIComponent(version)}`;
}

/** The primary bot's look until the user picks one: a white circle (Grok Bot's default). */
export const PRIMARY_AVATAR: StoredAvatar = { shape: "circle", color: 0 };

/**
 * The look the app gives a bot: its stored avatar, else — only for the bot that holds the primary role — the white circle.
 * Any other bot without one (a legacy `pi` that gave the role away included) gets undefined: the look derived from its address.
 */
export function shownAvatar(bot: { primary: boolean; avatar?: unknown }): StoredAvatar | undefined {
	return storedAvatar(bot.avatar) ?? (bot.primary ? PRIMARY_AVATAR : undefined);
}

/** Colours the default pick skips: white (the primary bot's, `PRIMARY_AVATAR`) and green (its colour before). */
const DEFAULT_SKIP = [0, 5];
const DEFAULT_COLOURS = AVATAR_PALETTE.map((_colour, index) => index).filter(
	(index) => !DEFAULT_SKIP.includes(index),
);

/** What New bot starts with: the first shape, and a palette colour taken round-robin by how many bots exist (never the main bot's). */
export function defaultAvatar(botCount: number): StoredAvatar {
	const at = Math.max(0, botCount) % DEFAULT_COLOURS.length;
	return { shape: "circle", color: DEFAULT_COLOURS[at] as number };
}

const channels = (hex: string): number[] =>
	[1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));

/**
 * Where the avatar editor starts for a bot on its derived look (a glyph or an initial on a dark disc, which has no shape of
 * its own): a circle in the palette colour nearest to that disc's colour, so the first pick keeps the bot's hue.
 */
export function derivedAvatar(slug: string): StoredAvatar {
	const disc = channels(DERIVED_HEX[avatarIndex(slug)] as string);
	let best = 0;
	let bestDistance = Number.POSITIVE_INFINITY;
	AVATAR_PALETTE.forEach((colour, index) => {
		const distance = channels(colour.hex).reduce(
			(sum, value, at) => sum + (value - (disc[at] as number)) ** 2,
			0,
		);
		if (distance < bestDistance) {
			best = index;
			bestDistance = distance;
		}
	});
	return { shape: "circle", color: best };
}

/**
 * The class that tints the 1:1 chat's user bubble in the bot's own colour (docs/design.md §6): `accent-p<n>` for a stored
 * avatar's palette colour, else `accent-d<n>` for the derived disc's colour (`--av-<n>`, by slug). The colours are tokens in app.css.
 */
export function accentClass(slug: string, stored?: StoredAvatar): string {
	return stored ? `accent-p${stored.color}` : `accent-d${avatarIndex(slug)}`;
}

/** A role title is at most this many characters (a longer first clause is cut and ends with "…"). */
export const ROLE_TITLE_MAX = 28;

/** A role written as a prompt ("You are Pi, …", "You're …"): the starter text, not a title. */
const PROMPT_ROLE = /^you(?:\s+are|['\u2019]re)(?![\p{L}\p{N}])/iu;

/**
 * The short title shown after the bot's name in the header pill and the composer ("Thư ký cá nhân"), or undefined.
 * Only a role the person wrote as a title has one: a role that starts "You are …" (the starter role, any prompt) has none.
 * Otherwise: the first line, cut at the first `.` `,` `;` `—` (an em dash), then at {@link ROLE_TITLE_MAX} characters
 * (cut → "…"), trailing punctuation and spaces trimmed.
 */
export function roleTitle(role: string): string | undefined {
	if (typeof role !== "string") return undefined;
	const text = role.normalize("NFC").trim();
	if (!text || PROMPT_ROLE.test(text)) return undefined;
	const line = text.split(/\r?\n/, 1)[0] ?? "";
	const clause = (line.split(/[.,;\u2014]/, 1)[0] ?? "").trim();
	const letters = Array.from(clause);
	const cut = letters.length > ROLE_TITLE_MAX;
	const title = (cut ? letters.slice(0, ROLE_TITLE_MAX).join("") : clause)
		.replace(/[\s:!?\-\u2013\u2014]+$/u, "")
		.trim();
	if (!title) return undefined;
	return cut ? `${title}…` : title;
}

// ── The chat avatar's state (Chat.tsx and Timeline.tsx set `data-state`; app.css acts each one out) ──

/** What the bot's avatar shows: rest, the run's phases, a retry, a finished beat, a decision wanted, a failure. */
export type AvatarState =
	| "idle"
	| "thinking"
	| "tool"
	| "streaming"
	| "retrying"
	| "done"
	| "approval"
	| "error";

export type AvatarFacts = {
	/** The turn ended with a failure (not a mere abort). */
	failed?: boolean;
	/** An approval card of this chat is still waiting. */
	approval?: boolean;
	/** The brief beat after a run finished well (~1 s, the caller times it). */
	done?: boolean;
	/** The run is open (a request is being answered). */
	busy?: boolean;
	/** The model has streamed some text already. */
	partial?: boolean;
	/** A tool step is running. */
	toolRunning?: boolean;
	/** The stream is retrying after a transient failure. */
	retrying?: boolean;
};

/**
 * The avatar's state from what the chat already knows — no new server event. Priority: a failure reads first, then a
 * retry, a wanted decision, the finished beat, and only then the run's own phases; a running tool outranks streaming
 * and thinking even before the first token, matching `workingPhrase` in turns.ts.
 */
export function avatarState(facts: AvatarFacts): AvatarState {
	if (facts.failed) return "error";
	if (facts.retrying) return "retrying";
	if (facts.approval) return "approval";
	if (facts.done) return "done";
	if (!facts.busy) return "idle";
	if (facts.toolRunning) return "tool";
	return facts.partial ? "streaming" : "thinking";
}

/**
 * Whether the chat's "done" beat plays after a turn update (Chat.tsx times the ~1 s): a turn that just closed well
 * starts it, a turn that closed with a failure — any reason, an abort included — never does, and a newly opened turn
 * clears a beat that was still playing. Call it only on an open↔closed transition: without one it answers false.
 */
export function doneBeatNext(facts: {
	/** A turn was open before this update. */
	wasOpen: boolean;
	/** A turn is open now. */
	open: boolean;
	/** The closing turn's failure, whatever its reason. */
	failure?: { reason: string };
}): boolean {
	if (facts.open) return false;
	return facts.wasOpen && facts.failure === undefined;
}

// ── The sidebar blobs' gaze (avatar-gaze.ts is the DOM half) ──

/** The blob's viewBox is 48 wide: a CSS px on an eye is 1/48 of the svg, not a screen px. */
const VIEWBOX = 48;
/** The most an eye travels, as a fraction of the avatar's width: ~1.3px at 32px, ~2.2px at 56px. */
export const EYE_TRAVEL = 0.04;

/**
 * Where the eyes go for a pointer at (`dx`, `dy`) from the avatar's centre, on an avatar `size` px wide: the direction of the
 * pointer, the distance growing from 0 at the centre to the full travel (`size` × EYE_TRAVEL screen px) at the edge and beyond,
 * so the offset is clamped. Returned in the svg's own units (what a CSS px means on an eye), ready for `--eye-x` / `--eye-y`.
 */
export function eyeOffset(dx: number, dy: number, size: number): { x: number; y: number } {
	const distance = Math.hypot(dx, dy);
	if (distance === 0 || size <= 0) return { x: 0, y: 0 };
	const travel = size * EYE_TRAVEL * Math.min(1, distance / (size / 2));
	const scale = (travel / distance) * (VIEWBOX / size);
	return { x: dx * scale, y: dy * scale };
}

/** How much of the eye's offset the body follows (the body leans after the eyes, but less — user 2026-11-19). */
export const BODY_FOLLOW = 0.45;

/** The body's share of the gaze: the same direction as the eyes, a fraction of the distance, in svg units. */
export function bodyOffset(eye: { x: number; y: number }): { x: number; y: number } {
	return { x: eye.x * BODY_FOLLOW, y: eye.y * BODY_FOLLOW };
}
