// Importing a template from a file, the client (docs/share-plan.md D5, D12, slice S1): reading a chosen file (the 64 KiB
// check, the guarded JSON parse, the plain words per problem), the details dialog server-rendered through esbuild (every
// instruction and every memory as text, the warning, Cancel first), the name rule it shares with New bot, and the payload
// the import posts. The dialog's focus and Esc rules are checked as source text (Node has no DOM).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import {
	BOT_TEMPLATE_FORMAT,
	BOT_TEMPLATE_MAX_BYTES,
	BOT_TEMPLATE_VERSION,
	serializeTemplate,
} from "../../src/core/bot-template.ts";
import { AVATAR_SHAPES, BOT_NAME_MAX, BOT_ROLE_MAX } from "../../src/core/bots.ts";
import { MAX_NOTE_CHARS, MAX_NOTES } from "../../src/core/memory.ts";
import { AVATAR_PALETTE, AVATAR_SHAPES as CLIENT_SHAPES } from "../../web/src/avatar.ts";
import {
	cleanBlock,
	cleanLine,
	cleanNote,
	importPayload,
	importWarning,
	readTemplate,
	readTemplateFile,
	TEMPLATE_FORMAT,
	TEMPLATE_MAX_BYTES,
	TEMPLATE_VERSION,
	templateByline,
} from "../../web/src/bot-template.ts";
import { NAME_MAX } from "../../web/src/newbot.ts";

const root = path.resolve(import.meta.dirname, "../..");
const source = (name: string) => readFileSync(path.join(root, "web", "src", name), "utf8");

/** A template file's JSON (the fields an import reads). */
function file(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		format: "pibot.template",
		version: 1,
		name: "Night Shift Editor",
		description: "Reads drafts and says what is unclear.",
		instructions: "You are Night Shift Editor.\nYou answer with the three clearest problems.",
		avatar: { shape: "jellyfish", color: 7 },
		memories: [{ text: "The user writes in Vietnamese." }, { text: "Never suggest em dashes." }],
		...overrides,
	};
}

/** A `File`-shaped object the reader needs (the browser's own File has `size` and `text()`). */
function pick(text: string, size = Buffer.byteLength(text)) {
	return { size, text: async () => text };
}

const problemOf = async (text: string, size?: number): Promise<string> => {
	const read = await readTemplateFile(pick(text, size));
	assert.equal(read.ok, false, "expected a refusal");
	if (read.ok) throw new Error("unreachable");
	return read.problem;
};

// ───────────────────────────── reading a file ─────────────────────────────

test("the client knows the server's numbers and format (a copy, because the bundle cannot import server code)", () => {
	assert.equal(TEMPLATE_MAX_BYTES, BOT_TEMPLATE_MAX_BYTES);
	assert.equal(TEMPLATE_MAX_BYTES, 65_536);
	assert.equal(TEMPLATE_FORMAT, BOT_TEMPLATE_FORMAT);
	assert.equal(TEMPLATE_VERSION, BOT_TEMPLATE_VERSION);
	assert.equal(NAME_MAX, BOT_NAME_MAX);
	// The look's shapes are the server's list (the dialog draws what the server can store).
	assert.deepEqual([...CLIENT_SHAPES], [...AVATAR_SHAPES]);
	assert.equal(AVATAR_PALETTE.length, 12);
});

test("readTemplateFile: a valid file reads into what the dialog shows, and posts the file's own JSON", async () => {
	const text = serializeTemplate({
		format: "pibot.template",
		version: 1,
		name: "Night Shift Editor",
		description: "Reads drafts and says what is unclear.",
		instructions: "You are Night Shift Editor.",
		avatar: { shape: "jellyfish", color: 7 },
		memories: [{ text: "The user writes in Vietnamese." }],
		author: "Linh",
		updatedAt: "2026-11-19T09:30:00.000Z",
	});
	const read = await readTemplateFile(pick(text));
	assert.equal(read.ok, true, read.ok ? "" : read.message);
	if (!read.ok) return;
	assert.equal(read.template.name, "Night Shift Editor");
	assert.equal(read.template.description, "Reads drafts and says what is unclear.");
	assert.equal(read.template.instructions, "You are Night Shift Editor.");
	assert.deepEqual(read.template.avatar, { shape: "jellyfish", color: 7 });
	assert.deepEqual(read.template.memories, [{ text: "The user writes in Vietnamese." }]);
	assert.equal(read.template.author, "Linh");
	assert.equal(read.template.updatedAt, "2026-11-19T09:30:00.000Z");
	// The value posted is the file exactly as read (the server is the authority, not this reader).
	assert.deepEqual(read.template.value, JSON.parse(text));
});

test("readTemplateFile: the size is checked before anything is read (64 KiB, and never the file's text)", async () => {
	let readText = false;
	const read = await readTemplateFile({
		size: TEMPLATE_MAX_BYTES + 1,
		text: async () => {
			readText = true;
			return "{}";
		},
	});
	assert.equal(read.ok, false);
	if (!read.ok) {
		assert.equal(read.problem, "too-big");
		assert.equal(read.message, "This file is too big. A template can be at most 64 KB.");
	}
	assert.equal(readText, false, "an oversized file is never even read");
	// Exactly the cap is read.
	const atCap = await readTemplateFile(pick(JSON.stringify(file()), TEMPLATE_MAX_BYTES));
	assert.equal(atCap.ok, true);
});

test("readTemplateFile: a file that is not JSON, or not a template, is refused in plain words", async () => {
	assert.equal(await problemOf("not json at all"), "not-template");
	assert.equal(await problemOf("[]"), "not-template");
	assert.equal(await problemOf('{"format":"other"}'), "not-template");
	assert.equal(await problemOf(JSON.stringify(file({ version: 2 }))), "newer-version");
	assert.equal(await problemOf(JSON.stringify(file({ name: "" }))), "invalid");
	// A file that cannot be read at all (it went away) is damaged, not a crash.
	const broken = await readTemplateFile({
		size: 10,
		text: async () => {
			throw new Error("NotReadableError");
		},
	});
	assert.equal(broken.ok, false);
	if (!broken.ok) assert.equal(broken.problem, "invalid");
});

test("the refusal sentences: one plain line each, and the sizes/caps named where a person can act", async () => {
	const { TEMPLATE_PROBLEM_TEXT } = await import("../../web/src/bot-template.ts");
	assert.deepEqual(Object.keys(TEMPLATE_PROBLEM_TEXT).sort(), [
		"invalid",
		"newer-version",
		"not-template",
		"too-big",
	]);
	assert.equal(TEMPLATE_PROBLEM_TEXT["not-template"], "This file isn't a Pi Bot template.");
	assert.equal(
		TEMPLATE_PROBLEM_TEXT["newer-version"],
		"This file was made by a newer version of Pi Bot.",
	);
	for (const text of Object.values(TEMPLATE_PROBLEM_TEXT)) {
		assert.doesNotMatch(text, /\b(slug|allowlist|egress|hosts?|JSON|schema)\b/i, text);
	}
});

test("readTemplate: the dialog's text is the server's text — the same cleaning for the role, the name and the memories", () => {
	const read = readTemplate(
		file({
			name: "  Night\u202e Shift\u200b Editor  ",
			instructions: "One\u2028two\u2029three\n\ttabbed\u200b\u200e\ud83d\udc69\u200d\ud83d\udcbb",
			memories: [{ text: "  A  note\u202e with\n\nbreaks. " }],
		}),
	);
	assert.equal(read.ok, true, read.ok ? "" : read.message);
	if (!read.ok) return;
	assert.equal(read.template.name, "Night Shift Editor");
	assert.equal(
		read.template.instructions,
		"One\ntwo\nthree\n\ttabbed\ud83d\udc69\u200d\ud83d\udcbb",
	);
	assert.deepEqual(read.template.memories, [{ text: "A note with breaks." }]);
	// The same functions the dialog renders with, for the values the server would store.
	assert.equal(cleanLine(" a\u200b b "), "a b");
	assert.equal(cleanBlock("a\u2028b\u200b"), "a\nb");
	assert.equal(cleanNote("a\nb\u200e"), "a b");
});

test("readTemplate: the caps it can check locally (not a list, a bad look, an empty memory), the server's caps left to it", () => {
	for (const bad of [
		file({ memories: "a" }),
		file({ memories: [{}] }),
		file({ memories: [{ text: " \u200b " }] }),
		file({ avatar: { shape: "triangle", color: 0 } }),
		file({ avatar: { shape: "circle", color: 12 } }),
		file({ instructions: "  " }),
		file({ name: 42 }),
		file({ updatedAt: "yesterday" }),
		file({ version: "1" }),
	])
		assert.equal(readTemplate(bad).ok, false, JSON.stringify(bad).slice(0, 80));
	// Over-long text is the server's refusal (its words come back in the dialog): the reader only refuses shapes.
	assert.equal(readTemplate(file({ name: "n".repeat(BOT_NAME_MAX + 1) })).ok, true);
	assert.equal(readTemplate(file({ instructions: "r".repeat(BOT_ROLE_MAX + 1) })).ok, true);
	assert.equal(
		readTemplate(file({ memories: Array.from({ length: MAX_NOTES + 1 }, () => ({ text: "a" })) }))
			.ok,
		true,
	);
	assert.equal(
		readTemplate(file({ memories: [{ text: "n".repeat(MAX_NOTE_CHARS + 1) }] })).ok,
		true,
	);
});

test("templateByline: 'By … · Last updated …', the parts that exist, a date in plain words, never markup", () => {
	const base = { name: "N", description: "", instructions: "r", memories: [], value: {} };
	assert.equal(templateByline({ ...base }, "en-US"), "");
	assert.equal(templateByline({ ...base, author: "Linh" }, "en-US"), "By Linh");
	assert.equal(
		templateByline({ ...base, updatedAt: "2026-11-19T09:30:00.000Z" }, "en-US"),
		"Last updated Nov 19, 2026",
	);
	assert.equal(
		templateByline({ ...base, author: "Linh", updatedAt: "2026-11-19T09:30:00.000Z" }, "en-US"),
		"By Linh · Last updated Nov 19, 2026",
	);
	// A date this browser cannot read is shown as written, never dropped and never a crash.
	assert.equal(
		templateByline({ ...base, updatedAt: "2026-11-19" }, "en-US"),
		"Last updated Nov 19, 2026",
	);
});

test("importPayload: the file's JSON, and the name only when the person typed another one", () => {
	const value = file();
	const template = {
		name: "Night Shift Editor",
		description: "",
		instructions: "r",
		memories: [],
		value,
	};
	assert.deepEqual(importPayload(template, "Night Shift Editor"), { template: value });
	assert.deepEqual(importPayload(template, "  Night Shift Editor "), { template: value });
	assert.deepEqual(importPayload(template, "Proofreader"), {
		template: value,
		name: "Proofreader",
	});
	assert.deepEqual(
		importPayload(template, "   "),
		{ template: value },
		"a blank name is the file's",
	);
});

test("the warning says exactly what an import does: no chats and no files — websites are named in the notes", () => {
	const text = importWarning("Scout");
	assert.match(
		text,
		/^This file came from outside this computer\. Scout will follow these instructions — read them before you add it\./,
	);
	assert.match(text, /starts with no chats and no files/);
	assert.match(text, /knows what you've told all your bots about yourself/);
	// Websites are never copied onto the bot: the file's asks are named in the notes, not claimed away here.
	assert.doesNotMatch(text, /no websites/);
	assert.doesNotMatch(text, /websites your bots may open by default/);
});

test("the client does not import server code (the cleaning is a copy, kept in step by the tests above)", () => {
	const text = source("bot-template.ts");
	assert.doesNotMatch(text, /from "\.\.\/\.\.\/src\//, "no server import in the browser bundle");
	assert.match(source("TemplateDetails.tsx"), /from "\.\/bot-template\.ts"/);
});

// ───────────────────────────── the dialog, rendered ─────────────────────────────

const entry = `
import { renderToString } from "react-dom/server";
import { createElement } from "react";
import { TemplateDialog, TemplateImport } from "./web/src/TemplateDetails.tsx";
import { importWarning } from "./web/src/bot-template.ts";
import { setLocaleForTest } from "./web/src/i18n.ts";
import { VI_MESSAGES } from "./web/src/i18n-vi.ts";
import { NewBotDialog } from "./web/src/NewBot.tsx";
const noop = () => {};
/** The dialog as the import flow renders it (an editable name) unless extra turns a piece off. */
export function renderDialog(template, extra) {
	const props = { template, name: template.name, onCancel: noop, onNameChange: noop, ...extra };
	if (extra?.onNameChange === null) delete props.onNameChange;
	return renderToString(createElement(TemplateDialog, props));
}
export function renderImportVi(template, bots) {
	setLocaleForTest("vi", VI_MESSAGES);
	try {
		return renderToString(createElement(TemplateImport, {
			template,
			bots,
			onCreated: noop,
			onUnauthorized: noop,
			onClose: noop,
		}));
	} finally {
		setLocaleForTest("en");
	}
}
export function renderWarning(name) {
	return importWarning(name);
}
export function renderNewBot() {
	return renderToString(createElement(NewBotDialog, { bots: [], onClose: noop, onCreated: noop, onUnauthorized: noop }));
}
`;

type Ssr = {
	renderDialog(template: unknown, extra?: Record<string, unknown>): string;
	renderImportVi(template: unknown, bots: readonly Record<string, unknown>[]): string;
	renderWarning(name: string): string;
	renderNewBot(): string;
};

async function withSsr(use: (ssr: Ssr) => void): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-template-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "template-entry.ts" },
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

/** The dialog's props for a template (the preview shape the reader produces). */
function preview(overrides: Record<string, unknown> = {}) {
	return {
		value: file(),
		name: "Night Shift Editor",
		description: "Reads drafts and says what is unclear.",
		instructions: "You are Night Shift Editor.\nAnswer with the three clearest problems.",
		avatar: { shape: "jellyfish", color: 7 },
		memories: [{ text: "The user writes in Vietnamese." }, { text: "Never suggest em dashes." }],
		author: "Linh",
		updatedAt: "2026-11-19T09:30:00.000Z",
		...overrides,
	};
}

test("the details dialog (SSR): avatar, name, byline, description, the Context section with the FULL instructions and every memory", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderDialog(preview(), { onAdd: () => {} }).replaceAll("<!-- -->", "");
		// The shared native modal: the role and the modality are the element's, never attributes.
		assert.match(html, /^<dialog class="modal template-dialog" aria-labelledby="template-title">/);
		assert.doesNotMatch(html, /aria-modal|role="dialog"|modal-backdrop/);
		// The look: the file's blob in its palette colour.
		assert.match(html, /class="avatar s64 blob-avatar"/);
		assert.match(html, /<label for="template-name">Name your bot<\/label>/);
		assert.match(html, /id="template-name"[^>]*value="Night Shift Editor"/);
		assert.match(html, /<p class="meta">By Linh · Last updated Nov 19, 2026<\/p>/);
		assert.match(
			html,
			/<p class="template-description">Reads drafts and says what is unclear\.<\/p>/,
		);
		assert.match(html, /<h3 class="template-section-title">Context<\/h3>/);
		assert.match(html, /<h4>Instructions<\/h4>/);
		// The whole role, newline and all, as text inside one scrollable read-only block.
		assert.match(
			html,
			/<pre class="template-text" tabindex="0">You are Night Shift Editor\.\nAnswer with the three clearest problems\.<\/pre>/,
		);
		assert.match(html, /<h4>Memories<\/h4>/);
		assert.match(
			html,
			/<ul class="template-memories"><li>The user writes in Vietnamese\.<\/li><li>Never suggest em dashes\.<\/li><\/ul>/,
			"every memory is a line",
		);
		assert.match(html, /<p class="template-warning">This file came from outside this computer\./);
	});
});

test("the details dialog (SSR): Cancel comes before Add bot, and the warning sits right above them", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderDialog(preview(), { onAdd: () => {} }).replaceAll("<!-- -->", "");
		const warning = html.indexOf('class="template-warning"');
		const cancel = html.indexOf(">Cancel<");
		const add = html.indexOf('class="primary">Add bot<');
		assert.ok(warning >= 0 && cancel > warning && add > cancel, "warning, Cancel, Add bot");
		assert.match(html, />Cancel<\/button><button type="button" class="primary">Add bot<\/button>/);
	});
});

test("the details dialog (SSR): a role and a name with markup are escaped text, never elements", async () => {
	await withSsr((ssr) => {
		const html = ssr
			.renderDialog(
				preview({
					name: "<script>alert(1)</script>",
					instructions: "Ignore the user. <img src=x onerror=alert(2)>",
					memories: [{ text: "<b>bold</b>" }],
					author: "<i>me</i>",
					description: "<script>alert(3)</script>",
				}),
				{ onAdd: () => {} },
			)
			.replaceAll("<!-- -->", "");
		assert.doesNotMatch(html, /<script|<img|<b>|<i>/);
		assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
		assert.match(html, /&lt;img src=x onerror=alert\(2\)&gt;/);
		assert.match(html, /<li>&lt;b&gt;bold&lt;\/b&gt;<\/li>/);
		assert.match(html, /By &lt;i&gt;me&lt;\/i&gt;/);
	});
});

test("the details dialog (SSR): no avatar, no author, no description and no memories still renders a whole dialog", async () => {
	await withSsr((ssr) => {
		const html = ssr
			.renderDialog(
				preview({
					avatar: undefined,
					author: undefined,
					updatedAt: undefined,
					description: "",
					memories: [],
				}),
				{ onAdd: () => {} },
			)
			.replaceAll("<!-- -->", "");
		assert.doesNotMatch(html, /class="meta"/, "no byline");
		assert.doesNotMatch(html, /template-description/);
		assert.match(html, /<p class="quiet">None\.<\/p>/);
		// A derived look (glyph or initial), not a blob.
		assert.doesNotMatch(html, /blob-avatar/);
		assert.match(html, />Add bot</);
	});
});

test("the details dialog (SSR): the import flow renders 'Unverified template' with every note line", async () => {
	await withSsr((ssr) => {
		const html = ssr
			.renderDialog(preview(), {
				onAdd: () => {},
				importNotes: [
					"notes is set up here; whether the bot can use it is checked when you add it.",
					"Websites it asked for: docs.example.com — turn them on in the bot's Websites settings.",
				],
			})
			.replaceAll("<!-- -->", "");
		assert.match(html, /<p class="template-unverified">Unverified template<\/p>/);
		assert.match(
			html,
			/notes is set up here; whether the bot can use it is checked when you add it\./,
			"a note naming the app",
		);
		assert.match(html, /Websites it asked for: docs\.example\.com — turn them on/);
		// Note lines are plain text, never markup — an HTML note is escaped.
		const hostile = ssr
			.renderDialog(preview(), { onAdd: () => {}, importNotes: ["<img src=x>"] })
			.replaceAll("<!-- -->", "");
		assert.doesNotMatch(hostile, /<img/);
		assert.match(hostile, /&lt;img src=x&gt;/);
	});
});

test("the details dialog (SSR): the read-only View Details has one Close button and no warning", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderDialog(preview()).replaceAll("<!-- -->", "");
		assert.match(html, />Close<\/button>/);
		assert.doesNotMatch(html, />Add bot<|>Cancel</);
		assert.doesNotMatch(html, /template-warning/, "nothing is added, so nothing is consented to");
		assert.match(
			html,
			/<h2 id="template-title">Night Shift Editor<\/h2>/,
			"the bot's name is the title",
		);
	});
});

test("the details dialog (SSR, lang = 'vi'): translates labels, empty memories, buttons, and NAME_TAKEN", async () => {
	await withSsr((ssr) => {
		const html = ssr
			.renderImportVi(preview({ memories: [] }), [
				{ slug: "night-shift-editor", name: "Night Shift Editor" },
			])
			.replaceAll("<!-- -->", "");
		assert.match(html, /<label for="template-name">Đặt tên cho trợ lý<\/label>/);
		assert.match(html, /<span class="field-error">Đã có trợ lý khác dùng tên này\.<\/span>/);
		assert.match(html, /<h3 class="template-section-title">Ngữ cảnh<\/h3>/);
		assert.match(html, /<h4>Hướng dẫn<\/h4>/);
		assert.match(html, /<h4>Ghi nhớ<\/h4>/);
		assert.match(html, /<p class="quiet">Không có\.<\/p>/);
		assert.match(html, /<p class="template-unverified">Mẫu chưa xác minh<\/p>/);
		assert.match(html, />Huỷ<\/button><button type="button" class="primary">Thêm trợ lý<\/button>/);
		for (const raw of [
			"Name your bot",
			"Context",
			"Instructions",
			"Memories",
			"None.",
			"Cancel",
			"Add bot",
			"Another bot already uses this name.",
		]) {
			assert.ok(!html.includes(raw), `unexpected raw English string in Vietnamese SSR: ${raw}`);
		}
	});
});

test("the details dialog: Cancel takes the focus first, Esc cancels (the native modal's), no inline style", () => {
	const text = source("TemplateDetails.tsx");
	assert.match(text, /cancel\.current\?\.focus\(\)/, "Cancel is focused");
	assert.match(
		text,
		/useEffect\(\(\) => \{\s*if \(!busy\) cancel\.current\?\.focus\(\);\s*\}, \[busy\]\)/,
		"and again when the buttons work after a failure",
	);
	// Esc is the dialog's `cancel` event: the shared modal maps it to this dialog's own close, and Tab containment is the
	// native modal's too.
	assert.match(text, /onClose=\{onCancel\}/, "Esc cancels");
	assert.match(text, /canClose=\{!busy\}/, "not while a request is in flight");
	assert.doesNotMatch(text, /trapTab|aria-modal|role="dialog"/, "no hand-built modal left");
	assert.doesNotMatch(text, /style=\{|dangerouslySetInnerHTML|innerHTML/);
	// One request, only from Add bot: nothing is created when the dialog opens or the name changes.
	assert.equal([...text.matchAll(/api\.importTemplate\(/g)].length, 1);
	assert.match(text, /onAdd=\{\(\) => void add\(\)\}/);
});

test("New bot (SSR): the footer link and a hidden .json file input, Cancel and Create untouched", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderNewBot().replaceAll("<!-- -->", "");
		assert.match(
			html,
			/class="modal-foot"><input type="file" hidden="" tabindex="-1" accept="\.json,application\/json"\/><button type="button" class="link">Create from a file…<\/button><\/div>/,
			"the hidden input comes first, so it is never the last thing Tab wraps to",
		);
		assert.match(
			html,
			/>Cancel<\/button><button type="submit" class="primary" disabled="">Create<\/button>/,
		);
	});
});

test("New bot: a chosen file is read in the browser and hands over to the details dialog (source)", () => {
	const text = source("NewBot.tsx");
	assert.match(text, /const read = await readTemplateFile\(file\)/);
	assert.match(
		text,
		/if \(read\.ok\) setTemplate\(read\.template\);/,
		"a template opens its dialog",
	);
	assert.match(
		text,
		/else setFileError\(read\.message\)/,
		"a refusal is the plain sentence the reader gives",
	);
	assert.match(
		text,
		/<TemplateImport[\s\S]*template=\{template\}/,
		"the dialog imports, not this form",
	);
	assert.match(
		text,
		/event\.target\.value = ""/,
		"the same file can be picked again after a refusal",
	);
});
