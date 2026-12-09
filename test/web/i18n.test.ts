// Unit & static-coverage tests for M6 Vietnamese UI (web/src/i18n.ts + web/src/i18n-vi.ts):
// verifies locale parsing, placeholder interpolation, plurals, zero missing Vietnamese keys,
// matching placeholders across en/vi, and zero banned technical jargon in Vietnamese UI copy.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	approvalTitle,
	BOT_CAN_DO_LINE,
	BOT_CAN_SEE_LINE,
	SAFETY_LINE,
	WAITING_WORDS,
} from "../../web/src/approvals.ts";
import { DIAL_TITLE, STOPS, stopLabel } from "../../web/src/autonomy.ts";
import {
	dateLocale,
	locale,
	parseLocale,
	setLocaleForTest,
	tr,
	trPlural,
} from "../../web/src/i18n.ts";
import { VI_MESSAGES } from "../../web/src/i18n-vi.ts";
import {
	APPROVAL_CHOICES,
	APPROVAL_DESCRIPTIONS,
	COMPUTER_CHOICES,
	PERMISSION_RULES,
	statusWords,
	whenWords,
} from "../../web/src/permission-words.ts";
import { runningButtonText } from "../../web/src/running.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const webSrc = path.join(root, "web", "src");

function placeholdersOf(text: string): string[] {
	return [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1] as string))].sort();
}

function unescapeJsString(raw: string): string {
	return raw
		.replace(/\\n/g, "\n")
		.replace(/\\t/g, "\t")
		.replace(/\\"/g, '"')
		.replace(/\\'/g, "'")
		.replace(/\\\\/g, "\\");
}

/** Extract all literal English keys passed to `tr("...")` and `trPlural(n, "...", "...")` in web/src. */
function scanUsedTranslationKeys(): Set<string> {
	const used = new Set<string>();
	// Dynamic lookups from fixed option maps in web/src/appearance.ts & AppearanceRows.tsx.
	for (const label of [
		"Follow System",
		"Light",
		"Dark",
		"Bot color",
		"Blue",
		"Green",
		"Amber",
		"Rose",
		"Violet",
		"Teal",
		"Off",
		"Auto",
		"On",
	]) {
		used.add(label);
	}

	const files: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (
				(entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) &&
				entry.name !== "i18n-vi.ts"
			) {
				files.push(full);
			}
		}
	};
	walk(webSrc);
	const trDouble = /\btr\(\s*"((?:[^"\\]|\\.)*)"/g;
	const trSingle = /\btr\(\s*'((?:[^'\\]|\\.)*)'/g;
	const pluralDouble = /\btrPlural\([^,]+,\s*"(?:[^"\\]|\\.)*",\s*"((?:[^"\\]|\\.)*)"/g;
	const pluralSingle = /\btrPlural\([^,]+,\s*'(?:[^'\\]|\\.)*',\s*'((?:[^'\\]|\\.)*)'/g;

	for (const full of files) {
		const src = readFileSync(full, "utf8");
		for (const re of [trDouble, trSingle, pluralDouble, pluralSingle]) {
			for (const match of src.matchAll(re)) {
				const key = unescapeJsString(match[1] ?? "");
				if (key) used.add(key);
			}
		}
	}
	return used;
}

test("parseLocale, dateLocale, tr, and trPlural work cleanly in English and Vietnamese", () => {
	assert.equal(parseLocale("vi"), "vi");
	assert.equal(parseLocale("en"), "en");
	assert.equal(parseLocale("fr"), "en");
	assert.equal(parseLocale(null), "en");

	try {
		setLocaleForTest("en");
		assert.equal(locale(), "en");
		assert.equal(dateLocale(), undefined);
		assert.equal(tr("Language"), "Language");
		assert.equal(tr("Hello {name}", { name: "Pi" }), "Hello Pi");
		assert.equal(trPlural(1, "{n} item", "{n} items"), "1 item");
		assert.equal(trPlural(3, "{n} item", "{n} items"), "3 items");

		setLocaleForTest("vi", {
			Language: "Ngôn ngữ",
			"Hello {name}": "Xin chào {name}",
			"{n} items": "{n} mục",
		});
		assert.equal(locale(), "vi");
		assert.equal(dateLocale(), "vi-VN");
		assert.equal(tr("Language"), "Ngôn ngữ");
		assert.equal(tr("Hello {name}", { name: "Pi" }), "Xin chào Pi");
		assert.equal(trPlural(1, "{n} item", "{n} items"), "1 mục");
		assert.equal(trPlural(5, "{n} item", "{n} items"), "5 mục");
	} finally {
		setLocaleForTest("en");
	}
});

test("VI_MESSAGES covers every tr()/trPlural() call in web/src with matching placeholders and zero jargon", () => {
	const used = scanUsedTranslationKeys();
	const missing: string[] = [];
	for (const key of used) {
		const val = VI_MESSAGES[key];
		if (typeof val !== "string" || val.trim() === "") {
			missing.push(key);
		}
	}
	assert.deepEqual(missing, [], `Missing Vietnamese translations:\n${missing.join("\n")}`);

	const banned = /\b(slug|allowlist|SSE|SQLite|CDP|daemon|localhost)\b/i;
	for (const [en, vi] of Object.entries(VI_MESSAGES)) {
		assert.ok(vi.trim().length > 0, `Empty Vietnamese translation for "${en}"`);
		assert.deepEqual(
			placeholdersOf(vi),
			placeholdersOf(en),
			`Placeholder mismatch for "${en}" -> "${vi}"`,
		);
		assert.ok(!banned.test(vi), `Banned technical word in Vietnamese copy: "${en}" -> "${vi}"`);
	}
});

test("Vietnamese runtime helpers and constants resolve to Vietnamese under VI_MESSAGES", () => {
	try {
		setLocaleForTest("vi", VI_MESSAGES);
		assert.equal(statusWords("pending"), "Đang chờ");
		assert.equal(statusWords("allowed"), "Đã cho phép 1 lần");
		assert.equal(whenWords(1_000_000, 1_000_000), "Vừa xong");
		assert.equal(runningButtonText(2), "2 việc đang chạy");
		assert.equal(stopLabel(1), "Hỏi tôi trước");
		assert.equal(
			approvalTitle("Pi", { kind: "egress", method: "POST", host: "example.com" }),
			"Cho phép Pi gửi dữ liệu tới example.com?",
		);
		for (const key of [
			SAFETY_LINE,
			WAITING_WORDS,
			BOT_CAN_DO_LINE,
			BOT_CAN_SEE_LINE,
			DIAL_TITLE,
			...STOPS.map((s) => s.label),
			...STOPS.map((s) => s.description),
			...APPROVAL_CHOICES.map((c) => c.label),
			...COMPUTER_CHOICES.map((c) => c.label),
			...Object.values(APPROVAL_DESCRIPTIONS),
			...PERMISSION_RULES,
		]) {
			assert.notEqual(tr(key), key, `Expected Vietnamese translation for constant "${key}"`);
		}
	} finally {
		setLocaleForTest("en");
	}
});
