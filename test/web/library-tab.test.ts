// The info pane's Library tab (docs/info-pane-plan.md, slice 6b): the tabs and the rows (server-rendered through esbuild like
// info-pane.test.ts), the pure helpers, the poll (hand-driven clock, tab and server), the api wrapper (fake `fetch`) and the wiring.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { ApiError, api, UnauthorizedError } from "../../web/src/api.ts";
import {
	fileKind,
	formatSize,
	LIBRARY_CAP,
	LIBRARY_POLL_MS,
	libraryFileUrl,
	mtimeMs,
	parseLibrary,
	splitPath,
	watchLibrary,
} from "../../web/src/library.ts";
import { withServer } from "./helpers.ts";

const root = path.resolve(import.meta.dirname, "../..");
const source = (name: string): string => readFileSync(path.join(root, "web", "src", name), "utf8");

// ───────────────────────────── helpers ─────────────────────────────

test("libraryFileUrl: the file route of the bot, slug and path escaped", () => {
	assert.equal(
		libraryFileUrl("scout", "site/index.html"),
		"/api/bots/scout/library/file?path=site%2Findex.html",
	);
	assert.equal(
		libraryFileUrl("my bot", "a b/c&d#e.txt"),
		"/api/bots/my%20bot/library/file?path=a%20b%2Fc%26d%23e.txt",
	);
	// A bare `+` in a query decodes to a space: it must arrive as %2B.
	assert.equal(libraryFileUrl("scout", "a+b.txt"), "/api/bots/scout/library/file?path=a%2Bb.txt");
});

test("fileKind: the icon kind comes from the extension (case-insensitive); no extension and dot-names are 'other'", () => {
	assert.equal(fileKind("a/shot.PNG"), "image");
	assert.equal(fileKind("logo.svg"), "image");
	assert.equal(fileKind("notes.md"), "text");
	assert.equal(fileKind("deep/dir/data.json"), "text");
	assert.equal(fileKind("report.pdf"), "pdf");
	assert.equal(fileKind("archive.zip"), "other");
	assert.equal(fileKind("Makefile"), "other");
	assert.equal(
		fileKind("dir.png/Makefile"),
		"other",
		"the extension is the file's, not a folder's",
	);
	assert.equal(fileKind(".png"), "other");
});

test("splitPath: the name, and the folder it is in ('' at the top)", () => {
	assert.deepEqual(splitPath("a.txt"), { name: "a.txt", dir: "" });
	assert.deepEqual(splitPath("site/img/a.png"), { name: "a.png", dir: "site/img" });
});

test("formatSize: bytes, then KB / MB / GB, one decimal under 10", () => {
	assert.equal(formatSize(0), "0 B");
	assert.equal(formatSize(512), "512 B");
	assert.equal(formatSize(1024), "1 KB");
	assert.equal(formatSize(1536), "1.5 KB");
	assert.equal(formatSize(12 * 1024), "12 KB");
	assert.equal(formatSize(3.4 * 1024 * 1024), "3.4 MB");
	assert.equal(formatSize(20 * 1024 * 1024), "20 MB");
	assert.equal(formatSize(5 * 1024 ** 3), "5 GB");
	assert.equal(formatSize(-1), "");
	assert.equal(formatSize(Number.NaN), "");
});

test("parseLibrary: the contract's list; junk entries are dropped, junk replies are no list", () => {
	assert.deepEqual(
		parseLibrary({
			files: [{ path: "a.txt", size: 3, mtime: "2026-11-18T10:00:00.000Z" }],
			truncated: true,
		}),
		{ files: [{ path: "a.txt", size: 3, mtime: "2026-11-18T10:00:00.000Z" }], truncated: true },
	);
	assert.deepEqual(parseLibrary({ files: [] }), { files: [], truncated: false });
	// The server sends epoch ms today; an ISO string is read too (the handoff's contract).
	assert.deepEqual(parseLibrary({ files: [{ path: "a", size: 1, mtime: 1_700_000_000_000 }] }), {
		files: [{ path: "a", size: 1, mtime: 1_700_000_000_000 }],
		truncated: false,
	});
	assert.equal(mtimeMs(1_700_000_000_000), 1_700_000_000_000);
	assert.equal(mtimeMs("2026-11-18T10:00:00.000Z"), Date.parse("2026-11-18T10:00:00.000Z"));
	assert.ok(Number.isNaN(mtimeMs("")));
	assert.deepEqual(parseLibrary({ files: [null, 4, { size: 1 }, { path: "" }, { path: "ok" }] }), {
		files: [{ path: "ok", size: 0, mtime: "" }],
		truncated: false,
	});
	for (const junk of [undefined, null, "files", [], {}, { files: "no" }])
		assert.equal(parseLibrary(junk), undefined, JSON.stringify(junk));
	assert.equal(LIBRARY_CAP, 500);
});

// ───────────────────────────── markup ─────────────────────────────

const entry = `
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { BotInfoPane, InfoTabs, LibraryPanel, openLibraryFile, RoomInfoPane } from "./web/src/InfoPane.tsx";
import { closeLightbox, lightboxSnapshot, openFileOrLightbox } from "./web/src/lightbox-state.ts";

const noop = () => {};
let calls = [];
const bot = (extra) => ({ slug: "scout", name: "Scout", role: "Watches the news.", busy: false, failed: false, lastActivityAt: 0, preview: "", pinned: false, pinnedAt: null, hidden: false, ...extra });
export function renderBotPane(defaultTab) {
	return renderToString(createElement(BotInfoPane, { bot: bot({}), onAvatar: async () => {}, onUpload: async () => {}, onCompose: noop, onUnauthorized: noop, onProblem: noop, onClose: noop, defaultTab }));
}
export function renderRoomPane() {
	const room = { id: "r1", title: "Trip planning", members: [{ slug: "scout", name: "Scout" }], busy: false, failed: false, lastActivityAt: 0 };
	return renderToString(createElement(RoomInfoPane, { room, roles: () => "", bots: [bot({})], busyOf: () => false, onClose: noop }));
}
export function renderTabs(tab) {
	return renderToString(createElement(InfoTabs, { tab, onTab: noop }));
}
export function renderLibrary(state, now) {
	return renderToString(createElement(LibraryPanel, { slug: "scout", state, now }));
}
export function openOrLightbox(path, files) {
	openFileOrLightbox("scout", path, files, (one) => openLibraryFile("scout", one, (...args) => calls.push(args)));
}
export function openCalls() {
	return calls;
}
export { closeLightbox, lightboxSnapshot as state };
`;

type Ssr = {
	renderBotPane(defaultTab?: string): string;
	renderRoomPane(): string;
	renderTabs(tab: string): string;
	renderLibrary(state: { list: unknown; failed: boolean }, now: number): string;
	openOrLightbox(path: string, files: string[]): void;
	openCalls(): unknown[][];
	closeLightbox(): void;
	state(): unknown;
};

async function withSsr(use: (ssr: Ssr) => void): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-library-tab-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "library-entry.ts" },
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
const NOW = Date.parse("2026-11-18T12:00:00.000Z");

test("tabs (SSR): two pills under the name, Activity pressed by default, Library not; both are real buttons", async () => {
	await withSsr((ssr) => {
		const html = strip(ssr.renderBotPane());
		assert.match(
			html,
			/<h2 id="info-pane-title" tabindex="-1">Scout<\/h2><div class="info-tabs" role="group" aria-label="Pane view"><button type="button" class="info-tab" aria-pressed="true">Activity<\/button><button type="button" class="info-tab" aria-pressed="false">Library<\/button><button type="button" class="info-tab" aria-pressed="false">Jobs<\/button><\/div>/,
		);
		// Activity is today's content; no Library panel yet.
		assert.match(html, /Suggested/);
		assert.match(html, /Create a routine/);
		assert.doesNotMatch(html, /info-library|Pages, files, and apps/);
		const tabs = strip(ssr.renderTabs("library"));
		assert.match(tabs, /aria-pressed="false">Activity<\/button>/);
		assert.match(tabs, /aria-pressed="true">Library<\/button>/);
	});
});

test("tabs (SSR): the Library tab replaces Activity's content (no Suggested, no Computer); the name and tabs stay", async () => {
	await withSsr((ssr) => {
		const html = strip(ssr.renderBotPane("library"));
		assert.match(html, /aria-pressed="false">Activity<\/button>/);
		assert.match(html, /aria-pressed="true">Library<\/button>/);
		assert.match(html, /<section class="info-library" aria-label="Library">/);
		assert.doesNotMatch(html, /Suggested|Create a routine|Computer/);
		// Nothing asked yet (an effect, not a server render): neither rows nor the empty copy.
		assert.doesNotMatch(html, /library-row|Pages, files, and apps/);
	});
});

test("tabs (SSR): a group chat's pane has no tabs", async () => {
	await withSsr((ssr) => {
		const html = strip(ssr.renderRoomPane());
		assert.doesNotMatch(html, /info-tab|Activity|Library/);
	});
});

test("library rows (SSR): a thumbnail for a picture (never svg), the kind's glyph for the rest, the name; no folder, no size; the age and the '…' are in the markup (hover-only is CSS)", async () => {
	await withSsr((ssr) => {
		const html = strip(
			ssr.renderLibrary(
				{
					failed: false,
					list: {
						files: [
							{ path: "site/img/logo.png", size: 2048, mtime: "2026-11-18T11:30:00.000Z" },
							{ path: "notes.md", size: 12, mtime: "2026-11-18T09:00:00.000Z" },
							{ path: "mark.svg", size: 3, mtime: "2026-11-18T09:30:00.000Z" },
							{ path: "report.pdf", size: 3.4 * 1024 * 1024, mtime: "2026-11-11T09:00:00.000Z" },
							{ path: "data.bin", size: 5120, mtime: "not a date" },
							{ path: "epoch.txt", size: 1, mtime: NOW - 2 * 60 * 60 * 1000 },
						],
					},
				},
				NOW,
			),
		);
		const rows = html.split('<li class="library-item">').slice(1);
		assert.equal(rows.length, 6);
		// A picture: the file route in a 28px box, decorative (alt="", aria-hidden), lazy.
		assert.match(
			rows[0] ?? "",
			/<button type="button" class="library-row" data-kind="image" title="site\/img\/logo.png"><span class="library-thumb"><img src="\/api\/bots\/scout\/library\/file\?path=site%2Fimg%2Flogo\.png" loading="lazy" alt="" aria-hidden="true"\/><\/span><span class="library-text"><span class="library-name">logo\.png<\/span><\/span><span class="library-age">30m<\/span><\/button>/,
		);
		// Everything else keeps the kind's glyph — never an `<img>` (svg is served as an attachment).
		assert.match(
			rows[1] ?? "",
			/data-kind="text"[^>]*><span class="library-thumb"><svg class="icon"[^>]*>.*<\/svg><\/span>/,
		);
		assert.doesNotMatch(rows[1] ?? "", /<img/);
		assert.match(rows[2] ?? "", /data-kind="image"[^>]*><span class="library-thumb"><svg/);
		assert.doesNotMatch(rows[2] ?? "", /<img/, "svg gets no thumbnail");
		assert.doesNotMatch(rows[1] ?? "", /library-dir/, "the folder is dropped");
		// No folder and no size anywhere in the rows (the size left the UI; it is not in the float card either).
		assert.doesNotMatch(html, /library-dir|library-size|2 KB|12 B|3\.4 MB|5 KB/);
		// The age is in the markup (hover-only is the CSS's business); an unreadable date shows none.
		assert.match(rows[1] ?? "", /<span class="library-age">3h<\/span>/);
		assert.match(rows[3] ?? "", /<span class="library-age">Nov 11<\/span>/);
		assert.doesNotMatch(rows[4] ?? "", /library-age/, "an unreadable date shows no age");
		assert.match(rows[5] ?? "", /epoch\.txt.*<span class="library-age">2h<\/span>/, "epoch ms too");
		// One "…" per row, with its accessible name.
		assert.equal(
			[...html.matchAll(/class="ghost icon-btn library-more" aria-label="File actions"/g)].length,
			6,
		);
		assert.doesNotMatch(html, /Newest|Pages, files, and apps|role="status"/);
		// The glyphs: one per non-picture row (five of the six), plus delete and "…" for each row.
		assert.equal(
			[...html.matchAll(/<svg/g)].length,
			5 + 6 + 6,
			'a glyph per non-picture row + delete + "…" each',
		);
	});
});

test("library (SSR): the empty state, the 'Newest 500 shown' note, and the quiet error line", async () => {
	await withSsr((ssr) => {
		const empty = strip(ssr.renderLibrary({ failed: false, list: { files: [] } }, NOW));
		assert.match(
			empty,
			/<p class="quiet info-library-empty">Pages, files, and apps this bot makes show up here\.<\/p>/,
		);
		assert.doesNotMatch(empty, /library-list|Newest/);

		const capped = strip(
			ssr.renderLibrary(
				{
					failed: false,
					list: {
						files: [{ path: "a.txt", size: 1, mtime: "2026-11-18T11:59:30.000Z" }],
						truncated: true,
					},
				},
				NOW,
			),
		);
		assert.match(capped, /<p class="quiet library-truncated">Newest 500 shown<\/p>/);
		assert.match(capped, /<span class="library-age">now<\/span>/);
		const whole = strip(
			ssr.renderLibrary(
				{ failed: false, list: { files: [{ path: "a", size: 1, mtime: "" }], truncated: false } },
				NOW,
			),
		);
		assert.doesNotMatch(whole, /Newest/);

		// Loading: nothing yet. Failed with no list: only the quiet line (never the empty copy). Failed over a list: both.
		assert.doesNotMatch(strip(ssr.renderLibrary({ failed: false, list: undefined }, NOW)), /<p/);
		const failed = strip(ssr.renderLibrary({ failed: true, list: undefined }, NOW));
		assert.match(
			failed,
			/<p class="quiet" role="status">Couldn&#x27;t load the files\. Trying again\.<\/p>/,
		);
		assert.doesNotMatch(failed, /Pages, files/);
		const stale = strip(
			ssr.renderLibrary(
				{ failed: true, list: { files: [{ path: "a.txt", size: 1, mtime: "" }] } },
				NOW,
			),
		);
		assert.match(stale, /role="status"/);
		assert.match(stale, /library-name">a\.txt/);
	});
});

test("row click: a previewable image opens the app's lightbox, every other file the route in a new tab with noopener", async () => {
	await withSsr((ssr) => {
		// The branch is `openFileOrLightbox`'s: a non-image goes to the injected opener, an image to the module state.
		ssr.openOrLightbox("a.png", ["a.png", "b.pdf", "c.jpg"]);
		assert.deepEqual(ssr.openCalls(), [], "an image opens in the app, not a tab");
		assert.deepEqual(ssr.state(), { slug: "scout", files: ["a.png", "c.jpg"], index: 0 });
		ssr.closeLightbox();
		ssr.openOrLightbox("b.pdf", ["a.png", "b.pdf"]);
		assert.deepEqual(ssr.openCalls(), [
			["/api/bots/scout/library/file?path=b.pdf", "_blank", "noopener"],
		]);
		assert.equal(ssr.state(), undefined, "a non-image opens no lightbox");
	});
	const pane = source("InfoPane.tsx");
	assert.match(pane, /onClick=\{\(\) => open\(file\.path\)\}/);
	assert.match(pane, /window\.open\(url, target, features\)/);
	// The row's own opener branches on the file (slice 9): a picture is the lightbox, the rest is the new tab.
	assert.match(
		pane,
		/openFileOrLightbox\(\s*slug,\s*path,\s*files\.map\(\(file\) => file\.path\),/,
	);
});

// ───────────────────────────── the poll ─────────────────────────────

/** A hand-driven clock, tab and server for `watchLibrary`. */
function rig(initial: { visible?: boolean } = {}) {
	let visible = initial.visible ?? true;
	let tick: (() => void) | undefined;
	let onVisibility: (() => void) | undefined;
	const calls: string[] = [];
	const seen: unknown[] = [];
	const pending: { resolve: (reply: unknown) => void; reject: (e: unknown) => void }[] = [];
	const state = { intervalMs: 0, unauthorized: 0, cleared: 0, unlistened: 0 };
	const stop = watchLibrary({
		fetchList: () => {
			calls.push("fetch");
			return new Promise((resolve, reject) => pending.push({ resolve, reject }));
		},
		onList: (list) => seen.push(list),
		onUnauthorized: () => {
			state.unauthorized++;
		},
		visible: () => visible,
		onVisibility: (listener) => {
			onVisibility = listener;
			return () => {
				state.unlistened++;
				onVisibility = undefined;
			};
		},
		every: (fn, ms) => {
			tick = fn;
			state.intervalMs = ms;
			return () => {
				state.cleared++;
				tick = undefined;
			};
		},
	});
	return {
		stop,
		calls,
		seen,
		state,
		pending,
		settle: () => new Promise((resolve) => setImmediate(resolve)),
		tick: () => tick?.(),
		isTicking: () => tick !== undefined,
		show: (value: boolean) => {
			visible = value;
			onVisibility?.();
		},
	};
}

const listOf = (...paths: string[]) => ({
	files: paths.map((p) => ({ path: p, size: 1, mtime: "2026-11-18T10:00:00.000Z" })),
});

test("library poll: asks at once on activation, then every 10 s; the newest answer is what shows", async () => {
	const r = rig();
	assert.equal(LIBRARY_POLL_MS, 10_000);
	assert.equal(r.state.intervalMs, 10_000);
	assert.deepEqual(r.calls, ["fetch"], "on activation");
	r.pending[0]?.resolve(listOf("a"));
	await r.settle();
	r.tick();
	r.pending[1]?.resolve({ ...listOf("b", "a"), truncated: true });
	await r.settle();
	assert.deepEqual(
		r.seen.map((l) => (l as { files: { path: string }[] }).files.map((f) => f.path)),
		[["a"], ["b", "a"]],
	);
	assert.equal(r.calls.length, 2);
});

test("library poll: stopping (the pane closes, another bot opens, or the tab switches back) clears the timer and listener and drops an answer in flight", async () => {
	const r = rig();
	r.stop();
	assert.equal(r.state.cleared, 1);
	assert.equal(r.state.unlistened, 1);
	assert.equal(r.isTicking(), false);
	r.pending[0]?.resolve(listOf("a"));
	await r.settle();
	assert.deepEqual(r.seen, [], "nothing is shown after the stop");
	r.tick();
	r.show(true);
	assert.equal(r.calls.length, 1, "no further request");
});

test("library poll: a hidden page does not ask (not even on activation); it asks at once when it comes back; a slow answer is not asked over", async () => {
	const r = rig({ visible: false });
	assert.deepEqual(r.calls, []);
	r.tick();
	assert.deepEqual(r.calls, [], "the interval ticks while hidden, silently");
	r.show(true);
	assert.deepEqual(r.calls, ["fetch"], "back in front: asks now");
	r.tick();
	assert.equal(r.calls.length, 1, "the first request is still out");
	r.show(false);
	r.pending[0]?.resolve(listOf("a"));
	await r.settle();
	r.tick();
	assert.equal(r.calls.length, 1, "hidden again");
});

test("library poll: 401 goes to the app's unauthorized handling and stops; any other failure (or a reply that is no list) is a quiet 'unknown' and it keeps trying", async () => {
	const r = rig();
	r.pending[0]?.reject(new Error("HTTP 500"));
	await r.settle();
	assert.deepEqual(r.seen, [undefined]);
	assert.equal(r.state.unauthorized, 0);
	r.tick();
	r.pending[1]?.resolve({ nope: true });
	await r.settle();
	assert.deepEqual(r.seen, [undefined, undefined]);
	r.tick();
	r.pending[2]?.resolve(listOf("a"));
	await r.settle();
	assert.equal(r.seen.length, 3, "it comes back by itself");
	r.tick();
	r.pending[3]?.reject(new UnauthorizedError());
	await r.settle();
	assert.equal(r.state.unauthorized, 1);
	assert.equal(r.isTicking(), false, "no polling after the session is gone");
	assert.equal(r.seen.length, 3);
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

test("api.library: GET /api/bots/<slug>/library with the session cookie; the list comes back as sent", async () => {
	const body = {
		files: [{ path: "a/b.txt", size: 4, mtime: "2026-11-18T10:00:00.000Z" }],
		truncated: true,
	};
	await withFetch(
		() => json(200, body),
		async (seen) => {
			assert.deepEqual(await api.library("my bot"), body);
			assert.equal(seen.length, 1);
			assert.equal(seen[0]?.url, "/api/bots/my%20bot/library", "the slug is escaped");
			assert.equal(seen[0]?.init.method, "GET");
			assert.equal(seen[0]?.init.credentials, "same-origin");
			assert.equal(seen[0]?.init.body, undefined);
		},
	);
});

test("api.library: 401 is UnauthorizedError; 404 and 500 are ApiError (the server's sentence, else 'HTTP n')", async () => {
	await withFetch(
		() => json(401, { error: "no" }),
		async () => {
			await assert.rejects(api.library("scout"), UnauthorizedError);
		},
	);
	await withFetch(
		() => json(404, { error: "No such bot" }),
		async () => {
			await assert.rejects(api.library("nobody"), (cause: unknown) => {
				assert.ok(cause instanceof ApiError);
				assert.equal(cause.status, 404);
				assert.equal(cause.message, "No such bot");
				return true;
			});
		},
	);
	await withFetch(
		() => new Response("<html>", { status: 500 }),
		async () => {
			await assert.rejects(api.library("scout"), (cause: unknown) => {
				assert.ok(cause instanceof ApiError);
				assert.equal(cause.status, 500);
				assert.equal(cause.message, "HTTP 500");
				return true;
			});
		},
	);
});

// ───────────────────────────── against the real server ─────────────────────────────

test("contract: the server's list is what the panel parses, and the URL a row opens serves the file (newest first, folder paths)", async () => {
	await withServer(async (h) => {
		const root = h.bot.workspaceFor("pi");
		mkdirSync(path.join(root, "site"), { recursive: true });
		writeFileSync(path.join(root, "site", "index.html"), "<h1>hi</h1>");
		writeFileSync(path.join(root, "notes.txt"), "hello");
		const list = parseLibrary((await h.get("/api/bots/pi/library")).json);
		assert.ok(list, "the reply is a list the panel understands");
		assert.deepEqual(list.files.map((f) => f.path).sort(), ["notes.txt", "site/index.html"]);
		assert.equal(list.truncated, false);
		for (const file of list.files) {
			assert.equal(typeof file.size, "number");
			assert.equal(Number.isNaN(mtimeMs(file.mtime)), false, "mtime reads as a moment");
		}
		// The row's URL, as built by the client, is served (the session cookie is the browser's own).
		const row = libraryFileUrl("pi", "notes.txt");
		assert.equal(row, "/api/bots/pi/library/file?path=notes.txt");
		const served = await h.get(row);
		assert.equal(served.status, 200);
		assert.equal(served.text, "hello");
	});
});

// ───────────────────────────── wiring ─────────────────────────────

test("wiring: the Library poll runs only while the tab is active, restarts per bot and stops on unmount; the tab state is the bot pane's own (a bot's pane is remounted per bot)", () => {
	const pane = source("InfoPane.tsx");
	const libraryHook = source("useLibrary.ts");
	assert.match(
		pane,
		/const library = useLibrary\(bot\.slug, tab === "library", props\.onUnauthorized\);/,
	);
	assert.match(libraryHook, /if \(!active\) return;\s*return watchLibrary\(/);
	assert.match(libraryHook, /\}, \[slug, active, store\]\);/);
	assert.match(libraryHook, /fetchList: \(\) => api\.library\(slug\)/);
	assert.match(libraryHook, /document\.visibilityState === "visible"/);
	assert.match(pane, /useState<InfoTab>\(props\.defaultTab \?\? "activity"\)/);
	// Tabs are the bot pane's only: the room pane has none.
	const room = pane.slice(pane.indexOf("export function RoomInfoPane"));
	assert.doesNotMatch(room, /InfoTabs|tabs=|Library/);
	// The pane (hence the Library state and poll) is inside the workspace that App keys by slug: another bot = a fresh pane on Activity.
	const app = source("App.tsx");
	assert.match(app, /<Workspace\s+key=\{current\.slug\}/);
	const workspace = app.slice(
		app.indexOf("function Workspace("),
		app.indexOf("function RoomWorkspace("),
	);
	assert.match(workspace, /\{infoOpen \? \(\s*<BotInfoPane/);
	assert.match(
		source("api.ts"),
		/library: \(\s*slug: string,?\s*\): Promise<\{\s*files: \{ path: string; size: number; mtime: string; pinned\?: true \}\[\];\s*truncated\?: boolean;?\s*\}> =>\s*call\("GET", `\$\{bot\(slug\)\}\/library`\),/,
	);
});
