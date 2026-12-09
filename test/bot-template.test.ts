// The template format (docs/share-plan.md D12, slice S1): the exact bytes `serializeTemplate` writes, the round trip, the
// cleaning (`parseTemplate` is what both the dialog and the import trust), and every refusal a hostile file can earn.
import assert from "node:assert/strict";
import test from "node:test";
import {
	BOT_TEMPLATE_AUTHOR_MAX,
	BOT_TEMPLATE_DESCRIPTION_MAX,
	BOT_TEMPLATE_FORMAT,
	BOT_TEMPLATE_MAX_BYTES,
	BOT_TEMPLATE_VERSION,
	type BotTemplate,
	parseTemplate,
	serializeTemplate,
} from "../src/core/bot-template.ts";
import { AVATAR_COLORS, AVATAR_SHAPES, BOT_NAME_MAX, BOT_ROLE_MAX } from "../src/core/bots.ts";
import { MAX_NOTE_CHARS, MAX_NOTES } from "../src/core/memory.ts";

/** A fixture with every optional field: what View Details shows and what an import seeds. */
const FIXTURE: BotTemplate = {
	format: "pibot.template",
	version: 1,
	name: "Night Shift Editor",
	description: "Reads drafts, says what is unclear, and suggests smaller sentences.",
	instructions:
		"You are Night Shift Editor. You read a draft and answer with the three clearest problems.",
	avatar: { shape: "jellyfish", color: 7 },
	memories: [{ text: "The user writes in Vietnamese." }, { text: "Never suggest em dashes." }],
	author: "Linh",
	updatedAt: "2026-11-19T09:30:00.000Z",
};

/** The same template as JSON text: 2-space indent, one fixed key order, one trailing newline. */
const FIXTURE_BYTES = `{
  "format": "pibot.template",
  "version": 1,
  "name": "Night Shift Editor",
  "description": "Reads drafts, says what is unclear, and suggests smaller sentences.",
  "instructions": "You are Night Shift Editor. You read a draft and answer with the three clearest problems.",
  "avatar": {
    "shape": "jellyfish",
    "color": 7
  },
  "memories": [
    {
      "text": "The user writes in Vietnamese."
    },
    {
      "text": "Never suggest em dashes."
    }
  ],
  "author": "Linh",
  "updatedAt": "2026-11-19T09:30:00.000Z"
}
`;

/** A minimal template with the fields a file must have (no avatar, author or updatedAt). */
function minimal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		format: BOT_TEMPLATE_FORMAT,
		version: BOT_TEMPLATE_VERSION,
		name: "Scout",
		description: "",
		instructions: "You look things up.",
		memories: [],
		...overrides,
	};
}

/** The first refusal of `value`, asserting it is one. */
function refusal(value: unknown, reason?: string) {
	const result = parseTemplate(value);
	assert.equal(result.ok, false, `expected a refusal for ${JSON.stringify(value)?.slice(0, 80)}`);
	if (result.ok) throw new Error("unreachable");
	if (reason !== undefined) assert.equal(result.reason, reason);
	assert.ok(result.message.length > 0, "every refusal says something");
	return result;
}

/** The template of a value that parses. */
function parsed(value: unknown): BotTemplate {
	const result = parseTemplate(value);
	assert.equal(result.ok, true, result.ok ? "" : result.message);
	if (!result.ok) throw new Error("unreachable");
	return result.template;
}

test("serializeTemplate: exact bytes — 2 spaces, the fixed key order, one trailing newline, and the same again on a second run", () => {
	assert.equal(serializeTemplate(FIXTURE), FIXTURE_BYTES);
	assert.equal(serializeTemplate(FIXTURE), serializeTemplate(FIXTURE), "deterministic");
	// The optional fields that are absent leave no keys behind (never `"avatar": null`).
	const plain = { ...FIXTURE, avatar: undefined, author: undefined, updatedAt: undefined };
	assert.equal(
		serializeTemplate(plain),
		`{
  "format": "pibot.template",
  "version": 1,
  "name": "Night Shift Editor",
  "description": "Reads drafts, says what is unclear, and suggests smaller sentences.",
  "instructions": "You are Night Shift Editor. You read a draft and answer with the three clearest problems.",
  "memories": [
    {
      "text": "The user writes in Vietnamese."
    },
    {
      "text": "Never suggest em dashes."
    }
  ]
}
`,
	);
	// Key order does not depend on the object's own order.
	const shuffled = {
		updatedAt: FIXTURE.updatedAt,
		memories: FIXTURE.memories,
		instructions: FIXTURE.instructions,
		description: FIXTURE.description,
		name: FIXTURE.name,
		version: 1 as const,
		format: "pibot.template" as const,
		author: FIXTURE.author,
		avatar: FIXTURE.avatar,
	};
	assert.equal(serializeTemplate(shuffled), FIXTURE_BYTES);
});

test("round trip: the fixture's bytes parse back to the same template, and serialize again to the same bytes", () => {
	const back = parsed(JSON.parse(FIXTURE_BYTES));
	assert.deepEqual(back, FIXTURE);
	assert.equal(serializeTemplate(back), FIXTURE_BYTES);
	// An absent avatar stays absent (the browser derives the look from the new address).
	const plain = parsed(minimal());
	assert.equal("avatar" in plain, false);
	assert.equal("author" in plain, false);
	assert.equal("updatedAt" in plain, false);
});

test("refusals: not a template — a non-object, an array, another format string, a missing format", () => {
	for (const value of [null, undefined, 42, "pibot.template", [], true])
		refusal(value, "not-template");
	refusal(minimal({ format: "pibot.template2" }), "not-template");
	refusal(minimal({ format: undefined }), "not-template");
	const { format: _format, ...withoutFormat } = minimal();
	refusal(withoutFormat, "not-template");
});

test("refusals: a version that is not a whole number is invalid; 2 says it was made by a newer Pi Bot", () => {
	refusal(minimal({ version: 2 }), "newer-version");
	refusal(minimal({ version: 99 }), "newer-version");
	// A newer file's own new fields do not turn "newer version" into "unknown field": that check comes after.
	refusal(minimal({ version: 3, skills: [] }), "newer-version");
	for (const version of [0, -1, 1.5, "1", null, undefined])
		refusal(minimal({ version }), "invalid");
});

test("refusals: an unknown key at any level — top, avatar, a memory", () => {
	refusal(minimal({ allowHosts: ["*"] }), "invalid");
	refusal(minimal({ routines: [] }), "invalid");
	refusal(minimal({ avatar: { shape: "circle", color: 1, extra: true } }), "invalid");
	refusal(minimal({ memories: [{ text: "a", id: "b1" }] }), "invalid");
	// The refusal names the field, so a person can see what the file carried.
	assert.match(refusal(minimal({ allowHosts: ["*"] })).message, /"allowHosts"/);
	assert.match(
		refusal(minimal({ avatar: { shape: "circle", color: 1, extra: true } })).message,
		/avatar\.extra/,
	);
});

test("refusals: name — not a string, empty (even after cleaning), over BOT_NAME_MAX", () => {
	for (const name of [undefined, null, 42, {}, []]) refusal(minimal({ name }), "invalid");
	refusal(minimal({ name: "" }), "invalid");
	refusal(minimal({ name: "   " }), "invalid");
	refusal(minimal({ name: "\u200b\u200e\u202e" }), "invalid");
	refusal(minimal({ name: "x".repeat(BOT_NAME_MAX + 1) }), "invalid");
	// Exactly the cap is fine.
	assert.equal(parsed(minimal({ name: "x".repeat(BOT_NAME_MAX) })).name.length, BOT_NAME_MAX);
});

test("name: one line, NFC, invisible characters out but U+200D kept", () => {
	const name = parsed(
		minimal({
			name: "  N\u0069\u0301ght\u202e  Shift\n\n Editor \u200b\u200e\ud83d\udc69\u200d\ud83d\udcbb ",
		}),
	).name;
	assert.equal(name, "N\u00edght Shift Editor \ud83d\udc69\u200d\ud83d\udcbb");
	assert.equal(name.includes("\u202e"), false, "no bidi override reaches the model");
	assert.equal(name.includes("\u200b"), false, "no zero-width space");
	assert.equal(name.includes("\n"), false, "one line");
});

test("refusals: description over 300, unknown types; the role must be a string, non-empty and at most BOT_ROLE_MAX", () => {
	refusal(minimal({ description: "d".repeat(BOT_TEMPLATE_DESCRIPTION_MAX + 1) }), "invalid");
	refusal(minimal({ description: undefined }), "invalid");
	assert.equal(
		parsed(minimal({ description: "d".repeat(BOT_TEMPLATE_DESCRIPTION_MAX) })).description.length,
		BOT_TEMPLATE_DESCRIPTION_MAX,
	);
	for (const instructions of [undefined, null, 42]) refusal(minimal({ instructions }), "invalid");
	refusal(minimal({ instructions: "" }), "invalid");
	refusal(minimal({ instructions: " \n\t " }), "invalid");
	refusal(minimal({ instructions: "r".repeat(BOT_ROLE_MAX + 1) }), "invalid");
	assert.equal(
		parsed(minimal({ instructions: "r".repeat(BOT_ROLE_MAX) })).instructions.length,
		BOT_ROLE_MAX,
	);
});

test("instructions: NFC, U+2028/2029 as newlines, \\n and \\t kept, other control and format characters out, U+200D kept", () => {
	const instructions = parsed(
		minimal({
			instructions:
				"Line one \u2028line two\u2029line three\n\ttabbed \u200b\u200e\u202e after\ud83d\udc69\u200d\ud83d\udcbb\u0007",
		}),
	).instructions;
	assert.equal(
		instructions,
		"Line one \nline two\nline three\n\ttabbed  after\ud83d\udc69\u200d\ud83d\udcbb",
	);
	assert.equal(/[\u2028\u2029]/u.test(instructions), false, "the line separators became newlines");
	assert.equal(instructions.includes("\u202e"), false, "no bidi override");
	assert.equal(instructions.includes("\u200b"), false, "no zero-width space");
	assert.equal(instructions.includes("\u0007"), false, "no bell");
});

test("refusals: avatar — a shape or colour this build cannot draw refuses the whole file; unknown keys too", () => {
	refusal(minimal({ avatar: { shape: "triangle", color: 0 } }), "invalid");
	refusal(minimal({ avatar: { shape: "circle", color: AVATAR_COLORS } }), "invalid");
	refusal(minimal({ avatar: { shape: "circle", color: 1.5 } }), "invalid");
	refusal(minimal({ avatar: { shape: "circle", color: "1" } }), "invalid");
	refusal(minimal({ avatar: { shape: "circle" } }), "invalid");
	refusal(minimal({ avatar: { color: 1 } }), "invalid");
	refusal(minimal({ avatar: [] }), "invalid");
	refusal(minimal({ avatar: "circle" }), "invalid");
	// null is "no avatar", the same as absent.
	assert.equal("avatar" in parsed(minimal({ avatar: null })), false);
	for (const [index, shape] of AVATAR_SHAPES.entries()) {
		assert.deepEqual(parsed(minimal({ avatar: { shape, color: index % AVATAR_COLORS } })).avatar, {
			shape,
			color: index % AVATAR_COLORS,
		});
	}
});

test("refusals: memories — not a list, over 50 items, a memory over 500 characters, empty after cleaning, wrong shape", () => {
	refusal(minimal({ memories: undefined }), "invalid");
	refusal(minimal({ memories: {} }), "invalid");
	refusal(minimal({ memories: ["a note"] }), "invalid");
	refusal(minimal({ memories: [null] }), "invalid");
	refusal(minimal({ memories: [{ text: 42 }] }), "invalid");
	refusal(minimal({ memories: [{}] }), "invalid");
	refusal(minimal({ memories: [{ text: "" }] }), "invalid");
	refusal(minimal({ memories: [{ text: " \n\t " }] }), "invalid");
	// Invisible only: empty once cleaned, so there is nothing to remember.
	refusal(minimal({ memories: [{ text: "\u200b\u200e\u202e" }] }), "invalid");
	const many = Array.from({ length: MAX_NOTES + 1 }, (_all, index) => ({ text: `note ${index}` }));
	refusal(minimal({ memories: many }), "invalid");
	assert.equal(parsed(minimal({ memories: many.slice(1) })).memories.length, MAX_NOTES);
	refusal(minimal({ memories: [{ text: "n".repeat(MAX_NOTE_CHARS + 1) }] }), "invalid");
	assert.equal(
		parsed(minimal({ memories: [{ text: "n".repeat(MAX_NOTE_CHARS) }] })).memories[0]?.text.length,
		MAX_NOTE_CHARS,
	);
});

test("memories: each text is cleaned like a saved note (one line, control and format characters out), in order", () => {
	const memories = parsed(
		minimal({
			memories: [
				{ text: "  The user writes\n\nin  Vietnamese.\u202e " },
				{ text: "Never suggest em dashes.\u200b" },
			],
		}),
	).memories;
	assert.deepEqual(memories, [
		{ text: "The user writes in Vietnamese." },
		{ text: "Never suggest em dashes." },
	]);
});

test("author and updatedAt: optional, cleaned and capped; a date that does not parse is refused", () => {
	assert.equal(
		"author" in parsed(minimal({ author: "   " })),
		false,
		"a blank author is no author",
	);
	assert.equal(parsed(minimal({ author: "  Linh \u200b " })).author, "Linh");
	refusal(minimal({ author: 42 }), "invalid");
	refusal(minimal({ author: "a".repeat(BOT_TEMPLATE_AUTHOR_MAX + 1) }), "invalid");
	assert.equal(
		parsed(minimal({ author: "a".repeat(BOT_TEMPLATE_AUTHOR_MAX) })).author?.length,
		BOT_TEMPLATE_AUTHOR_MAX,
	);
	assert.equal(
		parsed(minimal({ updatedAt: "2026-11-19T09:30:00.000Z" })).updatedAt,
		"2026-11-19T09:30:00.000Z",
	);
	assert.equal(
		parsed(minimal({ updatedAt: "2026-11-19" })).updatedAt,
		"2026-11-19",
		"as given, never reformatted",
	);
	assert.equal("updatedAt" in parsed(minimal({ updatedAt: null })), false);
	for (const updatedAt of ["yesterday", "", 19_000, "x".repeat(60)])
		refusal(minimal({ updatedAt }), "invalid");
});

test("oversize: a template that serializes to more than 64 KiB is refused; one just under the cap is accepted", () => {
	// Field caps are counted in UTF-16 units, so 50 × 500 three-byte characters is ~75 KB of UTF-8: over the byte cap.
	const huge = minimal({
		instructions: "中".repeat(BOT_ROLE_MAX),
		memories: Array.from({ length: MAX_NOTES }, () => ({ text: "中".repeat(MAX_NOTE_CHARS) })),
	});
	assert.match(refusal(huge).message, /65536|64/);
	// The same shape in one-byte characters is 25 KB: accepted, and its bytes are under the cap.
	const fits = parseTemplate(
		minimal({
			instructions: "r".repeat(BOT_ROLE_MAX),
			memories: Array.from({ length: MAX_NOTES }, () => ({ text: "n".repeat(MAX_NOTE_CHARS) })),
		}),
	);
	assert.equal(fits.ok, true);
	if (fits.ok)
		assert.ok(Buffer.byteLength(serializeTemplate(fits.template)) <= BOT_TEMPLATE_MAX_BYTES);
	assert.equal(BOT_TEMPLATE_MAX_BYTES, 65_536);
});

test("the format constants: the strings a file carries", () => {
	assert.equal(BOT_TEMPLATE_FORMAT, "pibot.template");
	assert.equal(BOT_TEMPLATE_VERSION, 1);
});
