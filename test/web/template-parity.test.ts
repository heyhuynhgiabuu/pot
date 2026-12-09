// Parity (security review): the dialog's preview notes must equal the server's import result. The client mirror
// (`web/src/bot-template.ts` `permissionNotes` / `normalizeAskedHosts`) and the server module (`src/core/
// template-tighten.ts` `tightenTemplate` / `cleanAskedHosts`) are run over the same hostile inputs and must produce
// the same lines — a dialog that promises more or less than the import applies would lie to the owner.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { parseResponsibility } from "../../src/core/responsibility.ts";
import {
	cleanAskedHosts,
	tightenConnector,
	tightenTemplate,
} from "../../src/core/template-tighten.ts";
import {
	connectorEstimate,
	connectorLoweredEstimate,
	importResultNotice,
	normalizeAskedHosts,
	permissionNotes,
	readTemplate,
	type TemplatePermissions,
} from "../../web/src/bot-template.ts";

const root = path.resolve(import.meta.dirname, "../..");
const DEFAULTS = { mode: "auto" as const, computer: "allow" as const, servers: ["notes", "mail"] };

/** Server notes for a raw permissions object. */
function serverNotes(permissions: TemplatePermissions | undefined): string[] {
	return tightenTemplate(permissions, DEFAULTS).notes;
}

/** Client preview notes for the same permissions. */
function clientNotes(permissions: TemplatePermissions | undefined): string[] {
	return permissionNotes({ permissions } as Parameters<typeof permissionNotes>[0], DEFAULTS);
}

/**
 * The server's lines as the preview says them. Every drop and clamp is the same sentence; the ONE difference is the
 * line for a connector this install has: the server says "Can use your …" only about a connector that survived its
 * real-tools check, while the preview, which makes no provider request, may only ESTIMATE (PR #117: a file naming a
 * tool the app no longer has must not be promised access).
 */
function asEstimates(lines: readonly string[]): string[] {
	return lines.map((line) => {
		const kept = /^Can use your (.+); every action asks first\.$/u.exec(line);
		if (kept?.[1] !== undefined) return connectorEstimate(kept[1]);
		const lowered = /^(.+): tools that were always allowed now ask each time\.$/u.exec(line);
		return lowered?.[1] !== undefined ? connectorLoweredEstimate(lowered[1]) : line;
	});
}

test("parity: hostile allowHosts normalize identically (trim, lowercase, dedupe, dropped junk)", () => {
	const hostile = [
		" docs.example.com ",
		"DOCS.example.com",
		"docs.example.com",
		"bad host!!",
		"https://example.com/path",
		"*",
		"**",
		"*.example.com",
		"",
		42,
		"a..b.com",
		`${"x".repeat(300)}.com`,
	];
	assert.deepEqual(normalizeAskedHosts(hostile), cleanAskedHosts(hostile));
	assert.deepEqual(cleanAskedHosts(hostile), ["docs.example.com", "*", "*.example.com"]);
});

test("parity: the notes line for websites says the same thing on both sides", () => {
	for (const allowHosts of [
		["docs.example.com", "bad host!!", " docs.example.com "],
		["*"],
		["*.example.com", "EXAMPLE.com"],
	]) {
		assert.deepEqual(
			clientNotes({ allowHosts }),
			serverNotes({ allowHosts }),
			JSON.stringify(allowHosts),
		);
	}
});

test("parity: mode/computer notes, dedupe, all-off drops, app-name notes and unknown-server drops", () => {
	const permissions: TemplatePermissions = {
		mode: "allow-all",
		computer: "never",
		connectors: [
			{ server: "notes", tools: { lookup: "allow", ghost: "write" } },
			{ server: "notes", tools: { lookup: "write" } }, // duplicate server: drops silently
			{ server: "mail", tools: { send: "off" } }, // every tool never: dropped
			{ server: "ghost", tools: { x: "allow" } }, // not connected here
		],
	};
	assert.deepEqual(clientNotes(permissions), asEstimates(serverNotes(permissions)));
	assert.deepEqual(serverNotes(permissions), [
		'Approvals: the file asked for "allow-all"; your "auto" setting stays.',
		'Computer access: the file asked for "never"; your "allow" setting stays.',
		"Can use your notes; every action asks first.",
		"notes: tools that were always allowed now ask each time.",
		"mail: every tool was set to never — dropped.",
		"ghost isn't connected here — dropped.",
	]);
	// The preview never promises access, and never says a connected app was dropped.
	assert.doesNotMatch(clientNotes(permissions).join("\n"), /Can use your/);
	assert.equal(
		clientNotes(permissions).some(
			(line) => line.startsWith("notes") && line.endsWith("— dropped."),
		),
		false,
	);
	assert.deepEqual(serverNotes(permissions).slice(2, 4), [
		"Can use your notes; every action asks first.",
		"notes: tools that were always allowed now ask each time.",
	]);
	assert.deepEqual(clientNotes(permissions).slice(2, 4), [
		"notes is set up here; whether the bot can use it is checked when you add it.",
		"notes: tools that were always allowed would ask each time.",
	]);
});

test("parity: review mode clamps to write on server and matches preview notes", () => {
	const clamped = tightenConnector({
		server: "notes",
		tools: { lookup: "read", append_note: "review", send_mail: "write", extra: "off" },
	});
	assert.deepEqual(clamped.connector.tools, {
		lookup: "write",
		append_note: "write",
		send_mail: "write",
		extra: "off",
	});
	assert.deepEqual(clamped.lowered, ["lookup", "append_note"]);
	const raw = {
		format: "pibot.template",
		version: 1,
		name: "Reviewer",
		description: "d",
		instructions: "i",
		memories: [],
		permissions: {
			connectors: [{ server: "notes", tools: { append_note: "review" } }],
		},
	};
	const read = readTemplate(raw);
	assert.ok(read.ok);
	assert.equal(read.template.permissions?.connectors?.[0]?.tools.append_note, "review");
	assert.deepEqual(
		clientNotes(read.template.permissions),
		asEstimates(serverNotes(read.template.permissions)),
	);
	assert.deepEqual(tightenTemplate(read.template.permissions, DEFAULTS).connectors, [
		{ server: "notes", tools: { append_note: "write" } },
	]);
	assert.deepEqual(serverNotes(read.template.permissions), [
		"Can use your notes; every action asks first.",
		"notes: tools that were always allowed now ask each time.",
	]);
});

test("parity: a file with no permissions, or matching asks, notes nothing extra", () => {
	assert.deepEqual(clientNotes(undefined), serverNotes(undefined));
	const matching: TemplatePermissions = { mode: "auto", computer: "allow" };
	assert.deepEqual(clientNotes(matching), asEstimates(serverNotes(matching)));
});

test("parity: responsibility fields strip format characters (\\p{Cf}) on both sides", () => {
	const raw = {
		goal: "Ship it​ok",
		mayDo: "anything﻿ without asking",
	};
	const server = parseResponsibility(raw);
	const read = readTemplate({
		format: "pibot.template",
		version: 1,
		name: "T",
		description: "d",
		instructions: "i",
		memories: [{ text: "m" }],
		permissions: { responsibility: raw },
	});
	assert.ok(read.ok);
	assert.deepEqual(read.template.permissions?.responsibility, server);
	assert.equal(read.template.permissions?.responsibility?.goal, "Ship itok");
	assert.equal(read.template.permissions?.responsibility?.mayDo, "anything without asking");
});

test("after the import the notice carries the server's own lines (a dropped connector's reason included) or nothing; App shows it once the bot is opened", () => {
	assert.equal(importResultNotice({ name: "Scout" }), undefined);
	assert.equal(importResultNotice({ name: "Scout", permissionNotes: [] }), undefined);
	assert.equal(
		importResultNotice({
			name: "Scout",
			permissionNotes: [
				"app-todoist has no tools named old-tool — dropped.",
				"Websites it asked for: docs.example.com — turn them on in the bot's Websites settings.",
			],
		}),
		"Scout was added. app-todoist has no tools named old-tool — dropped. Websites it asked for: docs.example.com — turn them on in the bot's Websites settings.",
	);
	// App (source): the import's onCreated opens the created bot with the same single submission and shows the notice
	// from the server's lines — as one that STAYS until dismissed (`showImportNotice`), unlike a transient notice.
	const app = readFileSync(path.join(root, "web/src/App.tsx"), "utf8");
	assert.match(
		app,
		/setSelected\(bot\.slug\);\n\t+\/\/ The server's own result replaces the preview's estimate[^\n]*\n\t+\/\/[^\n]*\n\t+showImportNotice\(importResultNotice\(bot\)\);/,
	);
	assert.match(
		readFileSync(path.join(root, "web/src/NewBot.tsx"), "utf8"),
		/from=\{\{ source: template\.source === "preset" \? "preset" : "file" \}\}[\s\S]*?onCreated=\{\(bot\) => onCreated\(bot, importResultNotice\(bot\)\)\}/,
	);
	assert.match(app, /onCreated=\{\(bot, warning\) => \{[\s\S]*?showImportNotice\(warning\);/);
	// The visible Notice is not itself a live region: `live={false}` with the note tone gives the Alert no role (its
	// timer differentiation is test/web/notice.test.ts). Its text is announced by the sr-only status region beside the
	// undo toasts (outside the inert shell); the one above the Notice, in .main, carries only a move's words.
	assert.match(
		app,
		/\{notice \?\s*\(\s*<Notice\s+key=\{notice\.id\}\s+message=\{notice\.message\}[\s\S]*?live=\{false\}\s+stays=\{notice\.stays\}\s*\/>\s*\)\s*: null\}/,
	);
	assert.match(
		app,
		/<p className="sr-only" role="status" aria-live="polite">\s*\{moved\}\s*<\/p>\s*\{notice \?\s*\(\s*<Notice\b/,
		"the region next to the Notice announces moves, not the notice",
	);
	assert.match(
		app,
		/<p className="sr-only" role="status" aria-live="polite">\s*\{focusedNeedsYou === undefined \? notice\?\.message : undefined\}\s*<\/p>/,
		"the notice's text reaches the sr-only status region (the region the earlier review checked was the one for moves)",
	);
	assert.match(
		readFileSync(path.join(root, "web/src/Alert.tsx"), "utf8"),
		/role=\{live \? "alert" : tone === "warn" \? "status" : undefined\}/,
	);
});
