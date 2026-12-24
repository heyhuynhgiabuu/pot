// The Library rows (docs/info-pane-plan.md, slices 7b and 8): the thumbnail or glyph, the display name, the hover-only age and
// "…" button (server-rendered through esbuild, like library-tab.test.ts), the Pinned | All filter and its groups, the float
// card's words, the pin toggle (optimistic, reverted on a refusal, reconciled by the poll) and the api wrapper against a fake
// `fetch`.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { api } from "../../web/src/api.ts";
import {
	filePreviewable,
	fullDate,
	groupLibrary,
	kindWord,
	LIBRARY_FILTER_KEY,
	LIBRARY_HOVER_MS,
	type LibraryFile,
	type LibraryList,
	loadLibraryFilter,
	parseLibrary,
	parseLibraryFilter,
	pinItem,
	placeFloatCard,
	saveLibraryFilter,
	settlePending,
	shownLibrary,
	withPins,
} from "../../web/src/library.ts";
import { createLibraryPins, type PinsState } from "../../web/src/library-pins.ts";
import { uiCss } from "../helpers/ui-css.ts";

const root = path.resolve(import.meta.dirname, "../..");
const source = (name: string): string => readFileSync(path.join(root, "web", "src", name), "utf8");
const css = uiCss();

const NOW = Date.parse("2026-11-18T12:00:00.000Z");

const file = (extra: Partial<LibraryFile> & { path: string }): LibraryFile => ({
	size: 1,
	mtime: NOW,
	...extra,
});

// ───────────────────────────── pure helpers ─────────────────────────────

test("groupLibrary: the pinned block and the rest, each keeping the order it came in (the groups carry the order)", () => {
	const files = [
		file({ path: "new.txt" }),
		file({ path: "pinned-old.png", pinned: true }),
		file({ path: "mid.txt" }),
		file({ path: "pinned-new.png", pinned: true }),
	];
	const groups = groupLibrary(files);
	assert.deepEqual(
		groups.pinned.map((one) => one.path),
		["pinned-old.png", "pinned-new.png"],
	);
	assert.deepEqual(
		groups.rest.map((one) => one.path),
		["new.txt", "mid.txt"],
		"the rest keeps the server's newest-first order",
	);
	assert.deepEqual(
		files.map((one) => one.path),
		["new.txt", "pinned-old.png", "mid.txt", "pinned-new.png"],
		"the input is not reordered in place",
	);
	assert.deepEqual(groupLibrary([]), { pinned: [], rest: [] });
});

test("library filter: only 'pinned' filters, everything else is All; one key per browser; a blocked store never throws", () => {
	assert.equal(parseLibraryFilter("pinned"), "pinned");
	for (const raw of ["all", "", "Pinned", "true", null, undefined])
		assert.equal(parseLibraryFilter(raw), "all", String(raw));
	const data = new Map<string, string>();
	const store = {
		getItem: (key: string) => data.get(key) ?? null,
		setItem: (key: string, value: string) => void data.set(key, value),
	};
	assert.equal(loadLibraryFilter(store), "all", "All until the pills say otherwise");
	saveLibraryFilter("pinned", store);
	assert.equal(data.get(LIBRARY_FILTER_KEY), "pinned");
	assert.equal(data.size, 1, "one key, the same for every bot");
	assert.equal(loadLibraryFilter(store), "pinned", "a new read of the same store = after a reload");
	saveLibraryFilter("all", store);
	assert.equal(loadLibraryFilter(store), "all");
	const blocked = {
		getItem: () => {
			throw new Error("blocked");
		},
		setItem: () => {
			throw new Error("blocked");
		},
	};
	assert.equal(loadLibraryFilter(blocked), "all");
	assert.doesNotThrow(() => saveLibraryFilter("pinned", blocked));
	assert.equal(loadLibraryFilter(undefined), "all", "no storage at all (the server render)");
});

test("kindWord and filePreviewable: the preview is only the sniffed-inline pictures — svg says File and previews nothing", () => {
	assert.equal(kindWord("a/shot.PNG"), "Image");
	assert.equal(filePreviewable("a/shot.PNG"), true);
	for (const ext of ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico"])
		assert.equal(filePreviewable(`x.${ext}`), true, ext);
	assert.equal(kindWord("logo.svg"), "File");
	assert.equal(filePreviewable("logo.svg"), false);
	assert.equal(kindWord("notes.md"), "Text");
	assert.equal(filePreviewable("notes.md"), false);
	assert.equal(kindWord("report.pdf"), "PDF");
	assert.equal(kindWord("data.bin"), "File");
	assert.equal(kindWord("Makefile"), "File");
	assert.equal(fullDate(Number.NaN), "");
	assert.match(
		fullDate(Date.parse("2026-09-29T11:16:00.000Z")),
		/^[A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M$/,
	);
});

test("parseLibrary: the list's `pinned: true` is kept; any other value is no pin (the shape stays unchanged)", () => {
	assert.deepEqual(
		parseLibrary({
			files: [
				{ path: "a.txt", size: 1, mtime: 1, pinned: true },
				{ path: "b.txt", size: 1, mtime: 1, pinned: false },
				{ path: "c.txt", size: 1, mtime: 1, pinned: "yes" },
				{ path: "d.txt", size: 1, mtime: 1 },
			],
		}),
		{
			files: [
				{ path: "a.txt", size: 1, mtime: 1, pinned: true },
				{ path: "b.txt", size: 1, mtime: 1 },
				{ path: "c.txt", size: 1, mtime: 1 },
				{ path: "d.txt", size: 1, mtime: 1 },
			],
			truncated: false,
		},
	);
});

test("pinItem: the menu's one item says Unpin for a pinned file, Pin for any other", () => {
	assert.deepEqual(pinItem(true), { action: "unpin", label: "Unpin" });
	assert.deepEqual(pinItem(false), { action: "pin", label: "Pin" });
});

test("shownLibrary / withPins / settlePending: the pending mark is laid over the confirmed list; the reply becomes the truth", () => {
	const confirmed: LibraryList = {
		files: [file({ path: "a.txt" }), file({ path: "b.png", pinned: true })],
		truncated: false,
	};
	assert.deepEqual(
		shownLibrary(confirmed, []),
		confirmed,
		"no toggle in flight: the list as it came",
	);
	assert.equal(shownLibrary(undefined, [{ path: "a.txt", pinned: true }]), undefined);
	const optimistic = shownLibrary(confirmed, [
		{ path: "a.txt", pinned: true },
		{ path: "b.png", pinned: false },
	]);
	assert.deepEqual(
		optimistic?.files.map((one) => [one.path, one.pinned === true]),
		[
			["a.txt", true],
			["b.png", false],
		],
	);
	assert.deepEqual(confirmed.files[0], file({ path: "a.txt" }), "the confirmed list is untouched");

	const fromReply = withPins(confirmed, ["a.txt"]);
	assert.deepEqual(
		fromReply.files.map((one) => [one.path, one.pinned === true]),
		[
			["a.txt", true],
			["b.png", false],
		],
		"the reply is the bot's whole pin list",
	);
	assert.equal("pinned" in (fromReply.files[1] ?? {}), false, "an unpinned file carries no key");

	// The poll reconciles: a toggle the newest list already agrees with is settled; one whose file is gone is moot.
	// a.txt already carries the pin: settled. b.png does not carry the wanted pin: still in doubt. gone.txt is absent: moot.
	assert.deepEqual(
		settlePending(
			[
				{ path: "a.txt", pinned: true },
				{ path: "b.png", pinned: true },
				{ path: "gone.txt", pinned: true },
			],
			{ files: [file({ path: "a.txt", pinned: true }), file({ path: "b.png" })] },
		),
		[{ path: "b.png", pinned: true }],
	);
});

test("placeFloatCard: under the row, pulled back inside the pane's bottom and right edges", () => {
	const pane = { top: 100, bottom: 600, left: 700, right: 1030 };
	// Room below: the card sits under the row.
	assert.deepEqual(
		placeFloatCard({ top: 200, bottom: 240, left: 700 }, pane, { width: 220, height: 200 }),
		{
			top: 246,
			left: 706,
		},
	);
	// Near the bottom: it is pulled up so its own height still fits.
	assert.deepEqual(
		placeFloatCard({ top: 560, bottom: 580, left: 700 }, pane, { width: 220, height: 200 }),
		{
			top: 394,
			left: 706,
		},
	);
	// A right edge that would spill: the card's right side stops at the pane's.
	assert.deepEqual(
		placeFloatCard({ top: 200, bottom: 240, left: 990 }, pane, { width: 220, height: 200 }).left,
		pane.right - 220 - 6,
	);
});

// ───────────────────────────── the pin toggle ─────────────────────────────

/** A hand-driven `PUT /api/bots/:slug/pins`: every toggle waits for the test to settle it. */
function pinsRig(initial?: LibraryList) {
	const states: PinsState[] = [];
	const calls: { path: string; pinned: boolean }[] = [];
	const waiting: { ok: (pins: string[]) => void; fail: (cause: unknown) => void }[] = [];
	let unauthorized = 0;
	const store = createLibraryPins({
		save: (path, pinned) => {
			calls.push({ path, pinned });
			return new Promise((resolve, reject) =>
				waiting.push({ ok: (pins) => resolve({ pins }), fail: reject }),
			);
		},
		onChange: (state) => states.push(state),
		onUnauthorized: () => {
			unauthorized++;
		},
	});
	if (initial) store.list(initial);
	const latest = (): PinsState => states[states.length - 1] as PinsState;
	const shown = (): [string, boolean][] | undefined =>
		latest().list?.files.map((one) => [one.path, one.pinned === true] as [string, boolean]);
	return {
		store,
		states,
		calls,
		waiting,
		latest,
		shown,
		unauthorized: () => unauthorized,
		settle: () => new Promise((resolve) => setImmediate(resolve)),
	};
}

test("pin toggle: the mark shows at once, the PUT goes out, and the reply is the confirmed state (the machine never reorders: the panel's groups carry the order)", async () => {
	const r = pinsRig({
		files: [file({ path: "old.txt" }), file({ path: "new.md" })],
	});
	r.store.toggle("new.md", true);
	// Optimistic: the pin shows before any answer, and the list keeps the server's order (no pinned-first sort: that would
	// double-apply over the panel's Pinned group — slice 8).
	assert.deepEqual(r.shown(), [
		["old.txt", false],
		["new.md", true],
	]);
	assert.deepEqual(r.calls, [{ path: "new.md", pinned: true }]);
	assert.equal(r.latest().error, undefined);
	r.waiting[0]?.ok(["new.md"]);
	await r.settle();
	assert.deepEqual(r.shown(), [
		["old.txt", false],
		["new.md", true],
	]);
	// An unpin the other way.
	r.store.toggle("new.md", false);
	r.waiting[1]?.ok([]);
	await r.settle();
	assert.deepEqual(r.shown(), [
		["old.txt", false],
		["new.md", false],
	]);
});

test("pin toggle: a refusal drops the show-at-once mark back to the server's last confirmed state and says why in a plain line", async () => {
	const r = pinsRig({ files: [file({ path: "new.md" }), file({ path: "old.txt" })] });
	r.store.toggle("new.md", true);
	assert.deepEqual(r.shown(), [
		["new.md", true],
		["old.txt", false],
	]);
	r.waiting[0]?.fail(new Error("A bot can pin at most 50 files."));
	await r.settle();
	assert.deepEqual(r.shown(), [
		["new.md", false],
		["old.txt", false],
	]);
	assert.equal(r.latest().error, "A bot can pin at most 50 files.");
	// The next toggle clears it.
	r.store.toggle("old.txt", true);
	assert.equal(r.latest().error, undefined);
});

test("pin toggle: the 10 s poll reconciles — a list that agrees settles the toggle, one that disagrees keeps showing the ask", async () => {
	const r = pinsRig({ files: [file({ path: "a.txt" }), file({ path: "b.txt" })] });
	r.store.toggle("a.txt", true);
	// The poll answers before the PUT does, and already carries the pin: the toggle is no longer in doubt.
	r.store.list({ files: [file({ path: "a.txt", pinned: true }), file({ path: "b.txt" })] });
	assert.deepEqual(r.shown(), [
		["a.txt", true],
		["b.txt", false],
	]);
	r.waiting[0]?.ok(["a.txt"]);
	await r.settle();
	assert.deepEqual(r.shown(), [
		["a.txt", true],
		["b.txt", false],
	]);

	// A stale poll (not yet carrying the pin) does not undo the show-at-once mark.
	r.store.toggle("b.txt", true);
	r.store.list({ files: [file({ path: "a.txt", pinned: true }), file({ path: "b.txt" })] });
	assert.deepEqual(
		r.latest().list?.files.map((one) => [one.path, one.pinned === true]),
		[
			["a.txt", true],
			["b.txt", true],
		],
		"the pending pin still shows over the stale list",
	);
	r.waiting[1]?.ok(["a.txt", "b.txt"]);
	await r.settle();
});

test("pin toggle: a failed ask keeps the list and the quiet line; a 401 goes to the app's sign-in handling", async () => {
	const r = pinsRig({ files: [file({ path: "a.txt" })] });
	r.store.list(undefined);
	assert.equal(r.latest().failed, true);
	assert.deepEqual(
		r.latest().list?.files.map((one) => one.path),
		["a.txt"],
	);
	r.store.list({ files: [file({ path: "a.txt" })] });
	assert.equal(r.latest().failed, false);
	const { UnauthorizedError } = await import("../../web/src/api.ts");
	r.store.toggle("a.txt", true);
	r.waiting[0]?.fail(new UnauthorizedError());
	await r.settle();
	assert.equal(r.unauthorized(), 1);
	assert.equal(r.latest().error, undefined, "a lost session is not a pin error");
});

// ───────────────────────────── api wrapper ─────────────────────────────

type Seen = { url: string; init: RequestInit };

async function withFetch(
	answer: () => Response,
	use: (seen: Seen[]) => Promise<void>,
): Promise<void> {
	const real = globalThis.fetch;
	const seen: Seen[] = [];
	globalThis.fetch = (async (url: string, init: RequestInit) => {
		seen.push({ url, init });
		return answer();
	}) as typeof fetch;
	try {
		await use(seen);
	} finally {
		globalThis.fetch = real;
	}
}

const json = (status: number, body: unknown): Response =>
	new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("api.setPin: PUT /api/bots/<slug>/pins { path, pinned } with the session cookie; the reply's pins come back", async () => {
	await withFetch(
		() => json(200, { pins: ["a/b.txt"] }),
		async (seen) => {
			assert.deepEqual(await api.setPin("my bot", "a/b.txt", true), { pins: ["a/b.txt"] });
			assert.equal(seen.length, 1);
			assert.equal(seen[0]?.url, "/api/bots/my%20bot/pins", "the slug is escaped");
			assert.equal(seen[0]?.init.method, "PUT");
			assert.equal(seen[0]?.init.credentials, "same-origin");
			assert.equal(seen[0]?.init.body, JSON.stringify({ path: "a/b.txt", pinned: true }));
		},
	);
});

// ───────────────────────────── markup ─────────────────────────────

const entry = `
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { LibraryCardContent, LibraryPanel } from "./web/src/InfoPane.tsx";

export function renderLibrary(state, now) {
	return renderToString(createElement(LibraryPanel, { slug: "scout", botName: "Scout", state, now }));
}
export function renderCard(file) {
	return renderToString(createElement(LibraryCardContent, { slug: "scout", botName: "Scout", file }));
}
`;

type Ssr = {
	renderLibrary(state: { list: unknown; failed: boolean; error?: string }, now: number): string;
	renderCard(file: { path: string; size: number; mtime: number }): string;
};

async function withSsr(use: (ssr: Ssr) => void): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-library-rows-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "library-rows.ts" },
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		use(createRequire(import.meta.url)(outfile));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const strip = (html: string): string => html.replaceAll("<!-- -->", "");

test("rows (SSR): the display name (save stamp stripped), the age and the '…' button with its aria; no folder, no size", async () => {
	await withSsr((ssr) => {
		const html = strip(
			ssr.renderLibrary(
				{
					failed: false,
					list: {
						files: [
							{ path: "uploads/20261118-093015-ab12-report.pdf", size: 2048, mtime: NOW - 60_000 },
							{ path: "notes.md", size: 12, mtime: NOW - 5_000 },
						],
					},
				},
				NOW,
			),
		);
		const rows = html.split('<li class="library-item">').slice(1);
		assert.equal(rows.length, 2);
		assert.match(
			rows[0] ?? "",
			/<span class="library-name">report\.pdf<\/span><\/span><span class="library-age">1m<\/span>/,
			"the name, then the age",
		);
		assert.match(
			rows[0] ?? "",
			/title="uploads\/20261118-093015-ab12-report\.pdf"/,
			"the full stored path stays the tooltip",
		);
		assert.match(rows[1] ?? "", /<span class="library-name">notes\.md<\/span>/);
		// Slice 8 drops the folder text and the size from the row (and the size leaves the UI: the float card has none either).
		assert.doesNotMatch(html, /library-dir|uploads<\/span>|library-size|2 KB|12 B/);
		// Three buttons per row: the row itself, delete, then "…" (siblings — their clicks cannot open the file).
		for (const row of rows) {
			assert.match(
				row,
				/<button type="button" class="ghost library-delete" aria-label="Delete [^"]+"/,
			);
			assert.match(
				row,
				/<button type="button" class="ghost icon-btn library-more" aria-label="File actions" aria-haspopup="menu" aria-expanded="false">/,
			);
			assert.equal([...row.matchAll(/<button/g)].length, 3);
			assert.ok(
				row.indexOf('class="ghost icon-btn library-more"') > row.indexOf('class="library-row"'),
				"the \u2026 follows the row button",
			);
		}
		// No float card before a hover: the card mounts only from that state.
		assert.doesNotMatch(html, /library-card/);
	});
});

test("rows (SSR): All by default — a 'Pinned' group header over the pinned block, then the rest flat, newest-first in each group", async () => {
	await withSsr((ssr) => {
		const html = strip(
			ssr.renderLibrary(
				{
					failed: false,
					list: {
						files: [
							{ path: "newest.txt", size: 1, mtime: NOW },
							{ path: "keep.png", size: 2, mtime: NOW - 1000, pinned: true },
							{ path: "older.txt", size: 3, mtime: NOW - 2000 },
							{ path: "kept-too.md", size: 4, mtime: NOW - 3000, pinned: true },
						],
					},
				},
				NOW,
			),
		);
		assert.match(html, /<h3 class="library-group-head" id="library-pinned">Pinned<\/h3>/);
		const names = [...html.matchAll(/class="library-name">([^<]+)</g)].map((one) => one[1]);
		assert.deepEqual(names, ["keep.png", "kept-too.md", "newest.txt", "older.txt"]);
		// Two lists, each named by its header: the pinned block, then the rest under Grok's 'Older'.
		const lists = [...html.matchAll(/<ul class="library-list"([^>]*)>/g)].map((one) => one[1]);
		assert.deepEqual(lists, [
			' aria-labelledby="library-pinned"',
			' aria-labelledby="library-older"',
		]);
		// Exactly two headings: Pinned over the pins, Older over the rest.
		assert.equal([...html.matchAll(/library-group-head/g)].length, 2);
		assert.match(html, /<h3 class="library-group-head" id="library-older">Older<\/h3>/);
	});
});

test("rows (SSR): All with nothing pinned shows just the 'Older' group header over the one list", async () => {
	await withSsr((ssr) => {
		const html = strip(
			ssr.renderLibrary(
				{
					failed: false,
					list: {
						files: [
							{ path: "newest.txt", size: 1, mtime: NOW },
							{ path: "older.txt", size: 3, mtime: NOW - 2000 },
						],
					},
				},
				NOW,
			),
		);
		assert.doesNotMatch(html, /id="library-pinned"/, "no Pinned header without pins");
		assert.match(html, /<h3 class="library-group-head" id="library-older">Older<\/h3>/);
		assert.equal([...html.matchAll(/<ul class="library-list"/g)].length, 1);
		assert.deepEqual(
			[...html.matchAll(/class="library-name">([^<]+)</g)].map((one) => one[1]),
			["newest.txt", "older.txt"],
		);
	});
});

test("filter pills (SSR): Pinned | All under the tabs, All pressed (the server render has no storage)", async () => {
	await withSsr((ssr) => {
		const html = strip(
			ssr.renderLibrary(
				{ failed: false, list: { files: [{ path: "a.txt", size: 1, mtime: NOW }] } },
				NOW,
			),
		);
		assert.match(
			html,
			/<div class="library-filters" role="group" aria-label="Which files"><button type="button" class="library-filter" aria-pressed="false">Pinned<\/button><button type="button" class="library-filter" aria-pressed="true">All<\/button><\/div>/,
		);
		// The pills sit under the tabs, above the rows.
		assert.ok(html.indexOf('class="library-filters"') < html.indexOf('class="library-list"'));
	});
});

test("filter pills: the remembered 'pinned' is what the panel picks up (localStorage, like the pane's other state)", async () => {
	await withSsr((ssr) => {
		// The browser's own store, as the panel's state initializer reads it when the component mounts.
		const stored = new Map<string, string>([[LIBRARY_FILTER_KEY, "pinned"]]);
		globalThis.localStorage = {
			getItem: (key: string) => stored.get(key) ?? null,
			setItem: (key: string, value: string) => void stored.set(key, value),
		} as unknown as Storage;
		try {
			const html = strip(
				ssr.renderLibrary(
					{
						failed: false,
						list: {
							files: [
								{ path: "newest.txt", size: 1, mtime: NOW },
								{ path: "keep.png", size: 2, mtime: NOW - 1000, pinned: true },
							],
						},
					},
					NOW,
				),
			);
			assert.match(html, /aria-pressed="true">Pinned<\/button>/);
			assert.match(html, /aria-pressed="false">All<\/button>/);
			// Only the pinned file: no group header (there is nothing else to group), no rest.
			assert.deepEqual(
				[...html.matchAll(/class="library-name">([^<]+)</g)].map((one) => one[1]),
				["keep.png"],
			);
			assert.doesNotMatch(html, /library-group-head|newest\.txt/);
		} finally {
			delete (globalThis as { localStorage?: Storage }).localStorage;
		}
	});
});

test("filter pills (SSR): the Pinned view with nothing pinned says so in one quiet line", async () => {
	await withSsr((ssr) => {
		globalThis.localStorage = {
			getItem: () => "pinned",
			setItem: () => undefined,
		} as unknown as Storage;
		try {
			const html = strip(
				ssr.renderLibrary(
					{ failed: false, list: { files: [{ path: "a.txt", size: 1, mtime: NOW }] } },
					NOW,
				),
			);
			assert.match(html, /<p class="quiet info-library-none">No pinned files yet\.<\/p>/);
			assert.doesNotMatch(html, /library-list|library-name/);
			// The library is not empty (the general empty copy is not it).
			assert.doesNotMatch(html, /Pages, files, and apps/);
		} finally {
			delete (globalThis as { localStorage?: Storage }).localStorage;
		}
	});
});

test("rows (SSR): a refused pin shows the avatar editor's inline line, not a dialog", async () => {
	await withSsr((ssr) => {
		const html = strip(
			ssr.renderLibrary(
				{
					failed: false,
					list: { files: [{ path: "a.txt", size: 1, mtime: NOW }] },
					error: "A bot can pin at most 50 files.",
				},
				NOW,
			),
		);
		assert.match(html, /<div class="alert" role="alert">/);
		assert.match(html, /Couldn&#x27;t change the pin\./);
		assert.match(html, /Details/);
	});
});

test("float card (SSR): an image's kind word, display name and 'bot · full date'; svg gets no preview", async () => {
	await withSsr((ssr) => {
		const png = strip(
			ssr.renderCard({ path: "uploads/20261118-093015-ab12-shot.png", size: 9, mtime: NOW }),
		);
		assert.match(
			png,
			/<img class="library-card-img" src="\/api\/bots\/scout\/library\/file\?path=uploads%2F20261118-093015-ab12-shot\.png" alt=""\/>/,
		);
		assert.match(png, /<span class="library-card-kind">Image<\/span>/);
		assert.match(png, /<span class="library-card-name">shot\.png<\/span>/);
		assert.match(
			png,
			/<span class="library-card-line">Scout · [A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M<\/span>/,
		);
		const svg = strip(ssr.renderCard({ path: "logo.svg", size: 9, mtime: NOW }));
		assert.doesNotMatch(svg, /<img/, "svg is served as an attachment: never previewed");
		assert.match(svg, /<span class="library-card-kind">File<\/span>/);
		assert.match(svg, /class="library-card-name">logo\.svg</);
		const text = strip(ssr.renderCard({ path: "notes.md", size: 9, mtime: NOW }));
		assert.doesNotMatch(text, /<img/);
		assert.match(text, /library-card-kind">Text</);
		const pdf = strip(ssr.renderCard({ path: "report.pdf", size: 9, mtime: NOW }));
		assert.match(pdf, /library-card-kind">PDF</);
		// The size left the UI entirely (slice 8): it is not here either.
		assert.doesNotMatch(png + svg + text + pdf, /\b9 B\b|library-card-size/);
	});
});

// ───────────────────────────── wiring ─────────────────────────────

test("wiring: the '…' shows on hover and focus-within through CSS only, the menu is the BotMenu portal, and the hover card waits", () => {
	assert.equal(LIBRARY_HOVER_MS, 300);
	const pane = source("InfoPane.tsx");
	// The hover state is the card's own; the "…" is CSS (`opacity` on :hover / :focus-within), not JS.
	assert.match(css, /\.library-more \{[^}]*opacity: 0;/);
	assert.match(
		css,
		/\.library-item:hover \.library-more,\n\.library-item:focus-within \.library-more,/,
	);
	// The age follows the same CSS rule (no JS state of its own).
	assert.match(css, /\.library-age \{[^}]*opacity: 0;/);
	assert.match(
		css,
		/\.library-item:hover \.library-age,\n\.library-item:focus-within \.library-age \{\n\topacity: 1;/,
	);
	// The one class the JS puts on the button is the open menu's own (it keeps its "…" visible while open).
	assert.equal([...pane.matchAll(/className=\{opened \?/g)].length, 1);
	// The row's button opens the file; the "…" is a sibling and stops nothing less than a click of its own.
	assert.match(
		pane,
		/onClick=\{\(event\) => \{\s*event\.stopPropagation\(\);\s*hideCard\(\);\s*openMenu\(file, event\.currentTarget\);/,
	);
	// The menu primitive is the bot menu's (the lightest reuse: the same portal, with Attach to chat, Pin/Unpin, Download, Delete).
	assert.match(
		pane,
		/<BotMenuPortal\s+label=(?:"File actions"|\{tr\("File actions"\)\})\s+items=\{\[[\s\S]*?\{ action: "attach" as const, label: tr\("Attach to chat"\) \}[\s\S]*?\{ \.\.\.pinItem\(menu\.pinned\), icon: "pin" \},\s*\{ action: "download", label: (?:tr\()?"Download"\)?, separated: true \},\s*\.\.\.\(!menu\.file\.path\.startsWith\("runs\/"\)\s*\?\s*\[\{ action: "delete" as const, label: tr\("Delete"\), danger: true, separated: true \}\]\s*:\s*\[\]\),\s*\]\}/,
	);
	assert.match(source("useLibraryHover.ts"), /window\.setTimeout\([\s\S]{0,220}LIBRARY_HOVER_MS/);
	// Gone on mouse leave (the row, and the whole panel) and on any scroll; a tab switch unmounts the panel.
	assert.equal([...pane.matchAll(/onMouseLeave=\{hideCard\}/g)].length, 2);
	assert.match(source("useLibraryHover.ts"), /document\.addEventListener\("scroll", away, true\)/);
	// The card is decorative and never blocks the rows.
	assert.match(pane, /className="library-card" aria-hidden="true"/);
	assert.match(css, /\.library-card \{[^}]*pointer-events: none;/);
	assert.match(css, /\.library-card-img \{[^}]*height: 160px;[^}]*object-fit: cover;/);
	// The pin toggle is wired to the api's own PUT.
	assert.match(
		source("api.ts"),
		/setPin: \(slug: string, path: string, pinned: boolean\): Promise<\{ pins: string\[\] \}> =>\s*call\("PUT", `\$\{bot\(slug\)\}\/pins`, \{ path, pinned \}\),/,
	);
});

test("filter wiring: the pills read and write one localStorage key (lazily, so the server render has All), and another bot starts from the pane's own mount", () => {
	const pane = source("InfoPane.tsx");
	// The state's initializer is the loader itself: read at mount (inside the library panel, which a server render builds too —
	// `loadLibraryFilter` says All without storage), never at module scope.
	assert.match(pane, /const \[filter, setFilter\] = useState<LibraryFilter>\(loadLibraryFilter\);/);
	assert.match(pane, /setFilter\(next\);\s*saveLibraryFilter\(next\);/);
	assert.equal(LIBRARY_FILTER_KEY, "pibot.library.filter");
	// The panel lives inside the bot pane, and the bot pane is remounted per bot (App keys the workspace by slug): another
	// bot (and another tab, which unmounts the panel) reads the filter afresh. Same wiring the tab's own state relies on.
	const app = source("App.tsx");
	assert.match(app, /<Workspace\s+key=\{current\.slug\}/);
	assert.match(pane, /\{tab === "library" \? \(\s*<LibraryPanel/);
});

test("SSR safety: nothing at module scope or in a render reads window (the card mounts only from a hover's state)", () => {
	const pane = source("InfoPane.tsx");
	// No top-level window use anywhere in the pane or its hooks (the module is shared with the server render).
	for (const file of [
		"InfoPane.tsx",
		"useWide.ts",
		"useInfoPaneModal.ts",
		"useComputer.ts",
		"useLibraryHover.ts",
		"useLibrary.ts",
	]) {
		assert.doesNotMatch(
			source(file),
			/^(?:export )?(?:const|let|var) [^=]*=[^;]*\bwindow\./m,
			file,
		);
	}
	// Every window use in the panel sits inside a handler or an effect, never in the JSX: the panel renders without a DOM.
	const panel = pane.slice(
		pane.indexOf("export function LibraryPanel"),
		pane.indexOf("export function BotInfoPane"),
	);
	assert.doesNotMatch(panel, /typeof window|window\.matchMedia|window\.innerWidth/);
	assert.doesNotMatch(
		source("useLibraryHover.ts"),
		/typeof window|window\.matchMedia|window\.innerWidth/,
	);
	assert.match(panel, /const section = useRef<HTMLElement>\(null\)/);
	// The panel's JSX is what a server render produces (the tests above render it with no window at all).
	assert.match(pane, /\{hover && section\.current \? \(/);
});
