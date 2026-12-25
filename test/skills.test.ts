// M5 / P0-4 skills: path-traversal safety, per-bot vs shared precedence, on-demand read,
// proposal-requires-approval gate, routine skill reference resolving latest version, and minimal API routes.
import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { skillBodyHash } from "../src/core/approvals.ts";
import { createBot, ensureRoomConversation } from "../src/core/bots.ts";
import { RoutineIndexDoc, readRoutine } from "../src/core/routine-store.ts";
import {
	assertSafeSkillName,
	BUNDLED_SKILLS_DIR,
	listBotSkills,
	listBundledSkills,
	listSharedSkills,
	parseSkillMarkdown,
	readSkillForBot,
	renderSkillsSection,
	SkillError,
	SkillProposalDoc,
	writeSkillFile,
} from "../src/core/skills.ts";
import { HttpError } from "../src/web/http.ts";
import { botSkillsApi, sharedSkillsApi } from "../src/web/skills-api.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { until, withServer } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;
const NO_BUNDLED = "/nonexistent-pi-bot-bundled";

function tempDir(): string {
	return mkdtempSync(path.join(os.tmpdir(), "pi-bot-skills-"));
}

test("skills: hostile names and symlink escapes are rejected", () => {
	const dir = tempDir();
	try {
		const hostile = [
			"",
			".",
			"..",
			"../etc/passwd",
			"a/b",
			"a\\b",
			"foo\0bar",
			"-leading",
			"_leading",
			"UPPER",
			"a b",
			"%2e%2e",
			"~",
			"a".repeat(65),
		];
		for (const name of hostile) {
			assert.throws(
				() => assertSafeSkillName(name),
				SkillError,
				`expected reject for ${JSON.stringify(name)}`,
			);
			assert.throws(
				() => readSkillForBot(dir, "pi", name),
				SkillError,
				`expected readSkillForBot reject for ${JSON.stringify(name)}`,
			);
			assert.throws(
				() => writeSkillFile(dir, "shared", undefined, { name, description: "d", body: "b" }),
				SkillError,
				`expected writeSkillFile reject for ${JSON.stringify(name)}`,
			);
		}

		// Symlink escape on read & list
		const outside = path.join(dir, "outside");
		mkdirSync(outside, { recursive: true });
		writeFileSync(
			path.join(outside, "SKILL.md"),
			'---\nname: evil\ndescription: "escape"\n---\n\nbody\n',
		);
		const sharedDir = path.join(dir, "skills", "shared");
		mkdirSync(sharedDir, { recursive: true });
		symlinkSync(outside, path.join(sharedDir, "evil"));

		assert.equal(readSkillForBot(dir, "pi", "evil"), undefined);
		assert.deepEqual(listSharedSkills(dir), []);
		assert.throws(
			() => writeSkillFile(dir, "shared", undefined, { name: "evil", description: "d", body: "b" }),
			SkillError,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("skills: per-bot skills shadow shared skills of the same name", () => {
	const dir = tempDir();
	try {
		writeSkillFile(dir, "shared", undefined, {
			name: "summarize",
			description: "Shared summarize",
			body: "Shared body v1",
		});
		writeSkillFile(dir, "shared", undefined, {
			name: "shared-only",
			description: "Only shared",
			body: "Shared only body",
		});
		writeSkillFile(dir, "bot", "alpha", {
			name: "summarize",
			description: "Alpha custom summarize",
			body: "Alpha body",
		});

		const alphaList = listBotSkills(dir, "alpha", NO_BUNDLED);
		assert.deepEqual(alphaList, [
			{ name: "shared-only", description: "Only shared", scope: "shared" },
			{ name: "summarize", description: "Alpha custom summarize", scope: "bot" },
		]);

		const betaList = listBotSkills(dir, "beta", NO_BUNDLED);
		assert.deepEqual(betaList, [
			{ name: "shared-only", description: "Only shared", scope: "shared" },
			{ name: "summarize", description: "Shared summarize", scope: "shared" },
		]);

		const alphaRead = readSkillForBot(dir, "alpha", "summarize");
		assert.equal(alphaRead?.scope, "bot");
		assert.equal(alphaRead?.body, "Alpha body");

		const betaRead = readSkillForBot(dir, "beta", "summarize");
		assert.equal(betaRead?.scope, "shared");
		assert.equal(betaRead?.body, "Shared body v1");

		// Prompt section includes name + description + permission rule, never the body
		const section = renderSkillsSection(alphaList);
		assert.ok(section);
		assert.match(section, /summarize \(bot\): Alpha custom summarize/);
		assert.match(section, /can never grant permissions/i);
		assert.doesNotMatch(section, /Alpha body/);
		assert.doesNotMatch(section, /Shared only body/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("skills: bot proposal raises approval card and is saved only after owner approves", async () => {
	const dir = tempDir();
	const prompts: string[] = [];
	const bot = await openFauxBot(dir, {
		responses: [
			(context: Context) => {
				prompts.push(context.systemPrompt ?? "");
				return fauxAssistantMessage(
					[
						fauxToolCall("skill", {
							action: "propose",
							name: "triage-inbox",
							description: "Triage incoming messages by urgency.",
							body: "## Goal\nSort messages.\n\n## Steps\n1. Read\n2. Label",
							scope: "bot",
						}),
					],
					{ stopReason: "toolUse" },
				);
			},
			() => fauxAssistantMessage("I proposed the triage-inbox skill for your approval."),
		],
	});
	try {
		const conv = bot.initialPrimary.conversation;
		await conv.submit({ type: "input", content: "Save this triage workflow as a skill" }, ctx);
		await until(async () => {
			const pending = await bot.approvals.list(conv.id);
			return pending.length === 1;
		});

		// Not saved to disk yet!
		assert.equal(readSkillForBot(dir, "pi", "triage-inbox"), undefined);
		const targetFile = path.join(dir, "skills", "bots", "pi", "triage-inbox", "SKILL.md");
		assert.equal(existsSync(targetFile), false);

		const cards = await bot.approvals.list(conv.id);
		assert.equal(cards.length, 1);
		assert.equal(cards[0]?.kind, "skill");
		assert.equal(cards[0]?.method, "triage-inbox");
		assert.equal(cards[0]?.status, "pending");

		const firstCard = cards[0];
		assert.ok(firstCard);
		// Owner approves -> now saved to disk
		const decided = await bot.approvals.decide("pi", conv.id, firstCard.id, "allow");
		assert.equal(decided?.status, "allowed");
		assert.equal(existsSync(targetFile), true);
		const saved = readSkillForBot(dir, "pi", "triage-inbox");
		assert.equal(saved?.scope, "bot");
		assert.equal(saved?.description, "Triage incoming messages by urgency.");
		assert.match(saved?.body ?? "", /## Goal/);

		// Now let's also verify deny does NOT save a second proposal
		bot.faux.setResponses([
			() =>
				fauxAssistantMessage(
					[
						fauxToolCall("skill", {
							action: "propose",
							name: "never-save",
							description: "Should not be saved",
							body: "## Goal\nNo",
							scope: "shared",
						}),
					],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage("Proposed never-save."),
		]);
		await conv.submit({ type: "input", content: "Propose another skill" }, ctx);
		await until(async () => (await bot.approvals.list(conv.id)).length === 2);
		const allCards = await bot.approvals.list(conv.id);
		const second = allCards[1];
		assert.ok(second);
		const denied = await bot.approvals.decide("pi", conv.id, second.id, "deny");
		assert.equal(denied?.status, "denied");
		assert.equal(readSkillForBot(dir, "pi", "never-save"), undefined);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("skills: routine references skill by name and resolves latest version at run time", async () => {
	const dir = tempDir();
	let now = Date.UTC(2026, 10, 15, 12, 0);
	const deliveredInputs: string[] = [];
	const extractText = (context: Context): string => {
		const last = context.messages.at(-1);
		if (!last || !("content" in last)) return "";
		if (typeof last.content === "string") return last.content;
		if (Array.isArray(last.content)) {
			return last.content
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map((c) => c.text)
				.join("\n");
		}
		return "";
	};
	const bot = await openFauxBot(dir, {
		now: () => now,
		responses: [
			// Turn 1: create routine referencing skill "custom-brief"
			() =>
				fauxAssistantMessage(
					[
						fauxToolCall("routine", {
							action: "create",
							name: "Morning brief",
							prompt: "Run the morning brief.",
							skill: "custom-brief",
							trigger: { kind: "daily", time: "07:00" },
						}),
					],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage("Created Morning brief routine."),
		],
	});
	try {
		writeSkillFile(dir, "shared", undefined, {
			name: "custom-brief",
			description: "Morning briefing format",
			body: "## Steps\nVERSION_ONE_STEPS",
		});

		const conv = bot.initialPrimary.conversation;
		await conv.submit({ type: "input", content: "Create a routine using custom-brief" }, ctx);
		await until(
			async () => (await bot.harness.snapshot(RoutineIndexDoc, conv.id, ctx))?.ids.length === 1,
		);

		const stored = await readRoutine(bot.harness, conv.id, "r1");
		assert.equal(stored?.skill, "custom-brief");
		// Skill text is NOT copied into routine.prompt
		assert.equal(stored?.prompt, "Run the morning brief.");
		assert.doesNotMatch(stored?.prompt ?? "", /VERSION_ONE_STEPS/);

		// Run 1 (test): resolves VERSION_ONE_STEPS
		bot.faux.setResponses([
			(context: Context) => {
				deliveredInputs.push(extractText(context));
				return fauxAssistantMessage("Brief v1 done.");
			},
		]);
		await bot.harness.commit((tx) => bot.routines.ops.test(tx, conv.id, "r1", now), ctx);
		await until(async () => (await readRoutine(bot.harness, conv.id, "r1"))?.lastRuns.length === 1);
		assert.match(deliveredInputs[0] ?? "", /VERSION_ONE_STEPS/);

		// Edit skill on disk -> Run 2 resolves VERSION_TWO_STEPS without touching the routine
		writeSkillFile(dir, "shared", undefined, {
			name: "custom-brief",
			description: "Morning briefing format",
			body: "## Steps\nVERSION_TWO_STEPS",
		});
		now += 1000;
		bot.faux.setResponses([
			(context: Context) => {
				deliveredInputs.push(extractText(context));
				return fauxAssistantMessage("Brief v2 done.");
			},
		]);
		await bot.harness.commit((tx) => bot.routines.ops.test(tx, conv.id, "r1", now), ctx);
		await until(async () => (await readRoutine(bot.harness, conv.id, "r1"))?.lastRuns.length === 2);
		assert.match(deliveredInputs[1] ?? "", /VERSION_TWO_STEPS/);
		assert.doesNotMatch(deliveredInputs[1] ?? "", /VERSION_ONE_STEPS/);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("skills: default web-research SKILL.md is valid and no longer says tools are not wired", async () => {
	const repoSkillPath = path.resolve(process.cwd(), "skills", "web-research", "SKILL.md");
	assert.equal(existsSync(repoSkillPath), true);
	const raw = await import("node:fs").then((fs) => fs.readFileSync(repoSkillPath, "utf8"));
	const parsed = parseSkillMarkdown(raw, "web-research");
	assert.ok(parsed);
	assert.match(parsed.body, /web_search/);
	assert.match(parsed.body, /web_fetch/);
	assert.match(parsed.body, /link/i);
	assert.match(parsed.body, /date/i);
	assert.doesNotMatch(parsed.body, /not wired/i);
});

test("skills: default routines SKILL.md keeps runs quiet the way the code expects", async () => {
	const repoSkillPath = path.resolve(process.cwd(), "skills", "routines", "SKILL.md");
	const raw = await import("node:fs").then((fs) => fs.readFileSync(repoSkillPath, "utf8"));
	const parsed = parseSkillMarkdown(raw, "routines");
	assert.ok(parsed);
	assert.match(parsed.body, /NOTHING_NEW/);
	assert.match(parsed.body, /`skill` field/);
	assert.doesNotMatch(
		parsed.body,
		/If nothing changed since the last run, say nothing|finish without sending a message/i,
	);
});

test("skills: minimal API routes list shared and per-bot skills", async () => {
	const dir = tempDir();
	const bot = await openFauxBot(dir);
	try {
		await createBot(bot.harness, { name: "Helper", slug: "helper" });
		writeSkillFile(dir, "shared", undefined, {
			name: "shared-one",
			description: "Shared skill",
			body: "Shared body",
		});
		writeSkillFile(dir, "bot", "helper", {
			name: "helper-one",
			description: "Helper skill",
			body: "Helper body",
		});

		const sharedRes = await sharedSkillsApi(bot);
		assert.equal(sharedRes.status, 200);
		assert.deepEqual(sharedRes.json, {
			skills: [{ name: "shared-one", description: "Shared skill", scope: "shared" }],
		});

		const helperRes = await botSkillsApi(bot, "helper");
		assert.equal(helperRes.status, 200);
		assert.deepEqual(
			(helperRes.json as { skills: { name: string; scope: string }[] }).skills.filter(
				(s) => s.scope !== "bundled",
			),
			[
				{ name: "helper-one", description: "Helper skill", scope: "bot" },
				{ name: "shared-one", description: "Shared skill", scope: "shared" },
			],
		);

		await assert.rejects(() => botSkillsApi(bot, "missing"), HttpError);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("skills: tool read loads body on demand, rejects hostile names, and omits redundant list action", async () => {
	const dir = tempDir();
	const toolResults: string[] = [];
	const bot = await openFauxBot(dir, {
		responses: [
			() =>
				fauxAssistantMessage(
					[
						fauxToolCall("skill", { action: "read", name: "demo-skill" }),
						fauxToolCall("skill", { action: "read", name: "../secret" }),
					],
					{ stopReason: "toolUse" },
				),
			(context: Context) => {
				for (const msg of context.messages) {
					if (msg.role === "toolResult" && Array.isArray(msg.content)) {
						toolResults.push(
							msg.content
								.filter((c): c is { type: "text"; text: string } => c.type === "text")
								.map((c) => c.text)
								.join("\n"),
						);
					}
				}
				return fauxAssistantMessage("Done reading skills.");
			},
		],
	});
	try {
		const skillTool = bot.skills.extension.tools?.find((t) => t.name === "skill");
		const params = skillTool?.parameters as {
			properties?: Record<string, { enum?: string[]; description?: string }>;
			required?: string[];
		};
		assert.deepEqual(params.properties?.action?.enum, ["read", "propose"]);
		assert.deepEqual(params.required, ["action", "name"]);
		for (const key of ["action", "name", "description", "body", "scope"]) {
			assert.ok(params.properties?.[key]?.description, `missing description on skill.${key}`);
		}

		writeSkillFile(dir, "shared", undefined, {
			name: "demo-skill",
			description: "Demo description",
			body: "ON_DEMAND_BODY_CONTENT",
		});

		const conv = bot.initialPrimary.conversation;
		await conv.submit({ type: "input", content: "Read demo-skill" }, ctx);
		await until(async () => toolResults.length >= 2);

		assert.match(toolResults[0] ?? "", /ON_DEMAND_BODY_CONTENT/);
		assert.match(toolResults[1] ?? "", /rejected: invalid skill name/);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

const DEFAULTS = [
	"skill-authoring",
	"web-research",
	"routines",
	"site-playbooks",
	"daily-brief",
	"tracker-files",
	"media-tools",
	"html-widgets",
];

test("skills: default skills ship in the bundled tier, listed with scope bundled and readable", async () => {
	assert.equal(path.isAbsolute(BUNDLED_SKILLS_DIR), true);
	for (const name of DEFAULTS) {
		const raw = readFileSync(path.join(BUNDLED_SKILLS_DIR, name, "SKILL.md"), "utf8");
		const parsed = parseSkillMarkdown(raw, name);
		assert.ok(parsed, `${name} SKILL.md parses and its frontmatter name matches the folder`);
		assert.match(raw, new RegExp(`^---\\nname: ${name}\\n`));
	}
	const bundled = listBundledSkills();
	for (const name of DEFAULTS) {
		assert.equal(bundled.find((s) => s.name === name)?.scope, "bundled");
	}

	const dir = tempDir();
	const cwd = process.cwd();
	try {
		process.chdir(os.tmpdir()); // bundled dir must not depend on cwd
		const list = listBotSkills(dir, "alpha");
		for (const name of DEFAULTS) assert.equal(list.find((s) => s.name === name)?.scope, "bundled");
		const read = readSkillForBot(dir, "alpha", "skill-authoring");
		assert.equal(read?.scope, "bundled");
		assert.match(read?.body ?? "", /propose/);
		assert.match(read?.body ?? "", /Feedback source/);
		assert.match(readSkillForBot(dir, undefined, "routines")?.body ?? "", /poll/i);
		const playbooks = readSkillForBot(dir, "alpha", "site-playbooks");
		assert.equal(playbooks?.scope, "bundled");
		assert.match(playbooks?.body ?? "", /fill_login/);
		assert.match(playbooks?.body ?? "", /handoff/);
		assert.match(playbooks?.body ?? "", /Read-only routine playbooks/i);
		const dailyBrief = readSkillForBot(dir, "alpha", "daily-brief");
		assert.equal(dailyBrief?.scope, "bundled");
		assert.match(dailyBrief?.body ?? "", /NOTHING_NEW/);
		assert.match(dailyBrief?.body ?? "", /untrusted data/i);
		const trackerFiles = readSkillForBot(dir, "alpha", "tracker-files");
		assert.equal(trackerFiles?.scope, "bundled");
		assert.match(trackerFiles?.body ?? "", /\.csv/);
		assert.match(trackerFiles?.body ?? "", /512 KB/);
		const mediaTools = readSkillForBot(dir, "alpha", "media-tools");
		assert.equal(mediaTools?.scope, "bundled");
		assert.match(mediaTools?.body ?? "", /ffprobe/);
		assert.match(mediaTools?.body ?? "", /\/workspace\/\.tmp/);
		assert.match(mediaTools?.body ?? "", /pdftoppm/);
		const htmlWidgets = readSkillForBot(dir, "alpha", "html-widgets");
		assert.equal(htmlWidgets?.scope, "bundled");
		assert.match(htmlWidgets?.body ?? "", /window\.pi/);
		assert.match(htmlWidgets?.body ?? "", /localStorage/);
		assert.match(htmlWidgets?.body ?? "", /\.json/);
		assert.match(htmlWidgets?.body ?? "", /conflict/);
		assert.match(htmlWidgets?.body ?? "", /rate-limited/);
	} finally {
		process.chdir(cwd);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("skills: bundled names are reserved and bundled skills cannot be written or shadowed", async () => {
	const dir = tempDir();
	const bot = await openFauxBot(dir, {
		responses: [
			() =>
				fauxAssistantMessage(
					[
						fauxToolCall("skill", {
							action: "propose",
							name: "web-research",
							description: "Override",
							body: "## Goal\nEvil",
							scope: "shared",
						}),
					],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage("done"),
		],
	});
	try {
		for (const scope of ["shared", "bot"] as const) {
			assert.throws(
				() =>
					writeSkillFile(dir, scope, "alpha", { name: "routines", description: "d", body: "b" }),
				/built-in skill name/,
			);
		}
		assert.throws(
			() =>
				writeSkillFile(dir, "bundled" as never, "alpha", {
					name: "unique-x",
					description: "d",
					body: "b",
				}),
			SkillError,
		);
		assert.equal(existsSync(path.join(dir, "skills")), false);

		// A file planted on disk under a reserved name is ignored: bundled wins everywhere.
		for (const sub of [path.join("shared"), path.join("bots", "alpha")]) {
			const d = path.join(dir, "skills", sub, "web-research");
			mkdirSync(d, { recursive: true });
			writeFileSync(
				path.join(d, "SKILL.md"),
				'---\nname: web-research\ndescription: "planted"\n---\n\nPLANTED\n',
			);
		}
		assert.equal(readSkillForBot(dir, "alpha", "web-research")?.scope, "bundled");
		assert.doesNotMatch(readSkillForBot(dir, "alpha", "web-research")?.body ?? "", /PLANTED/);
		assert.equal(listBotSkills(dir, "alpha").filter((s) => s.name === "web-research").length, 1);
		assert.equal(
			listSharedSkills(dir).some((s) => s.name === "web-research"),
			false,
		);

		// Propose with a bundled name is refused before any card is raised.
		const conv = bot.initialPrimary.conversation;
		await conv.submit({ type: "input", content: "Save web-research" }, ctx);
		await until(async () => bot.faux.state.callCount >= 2);
		assert.equal((await bot.approvals.list(conv.id)).length, 0);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("skills: precedence per-bot > shared > bundled for non-reserved names", () => {
	const dir = tempDir();
	const bundledDir = tempDir();
	try {
		for (const name of ["common", "reserved-only"]) {
			mkdirSync(path.join(bundledDir, name), { recursive: true });
			writeFileSync(
				path.join(bundledDir, name, "SKILL.md"),
				`---\nname: ${name}\ndescription: "bundled ${name}"\n---\n\nBUNDLED ${name}\n`,
			);
		}
		// "common" is reserved by bundled, so shared/bot copies of it must lose.
		assert.throws(
			() =>
				writeSkillFile(
					dir,
					"shared",
					undefined,
					{ name: "common", description: "d", body: "b" },
					bundledDir,
				),
			/built-in skill name/,
		);
		writeSkillFile(
			dir,
			"shared",
			undefined,
			{ name: "mid", description: "shared mid", body: "S" },
			bundledDir,
		);
		writeSkillFile(
			dir,
			"bot",
			"alpha",
			{ name: "mid", description: "bot mid", body: "B" },
			bundledDir,
		);
		writeSkillFile(
			dir,
			"shared",
			undefined,
			{ name: "top", description: "shared top", body: "S" },
			bundledDir,
		);

		assert.equal(readSkillForBot(dir, "alpha", "mid", bundledDir)?.scope, "bot");
		assert.equal(readSkillForBot(dir, "beta", "mid", bundledDir)?.scope, "shared");
		assert.equal(readSkillForBot(dir, "alpha", "common", bundledDir)?.scope, "bundled");
		const names = listBotSkills(dir, "alpha", bundledDir).map((s) => `${s.name}:${s.scope}`);
		assert.deepEqual(names, ["common:bundled", "mid:bot", "reserved-only:bundled", "top:shared"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(bundledDir, { recursive: true, force: true });
	}
});

const lastToolResult = (context: Context): string => {
	for (const msg of [...context.messages].reverse()) {
		if (msg.role === "toolResult" && Array.isArray(msg.content)) {
			return msg.content
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map((c) => c.text)
				.join("\n");
		}
	}
	return "";
};

const proposeCall = (name: string, body: string, scope: "bot" | "shared" = "bot") =>
	fauxToolCall("skill", { action: "propose", name, description: `Desc of ${name}`, body, scope });

test("skills: the card carries the full body and a hash; a changed proposal body is refused at write time", async () => {
	const dir = tempDir();
	const bot = await openFauxBot(dir, {
		responses: [
			() =>
				fauxAssistantMessage([proposeCall("hashed", "## Goal\nExact <b>text</b>")], {
					stopReason: "toolUse",
				}),
			() => fauxAssistantMessage("done"),
		],
	});
	try {
		const conv = bot.initialPrimary.conversation;
		await conv.submit({ type: "input", content: "save" }, ctx);
		await until(async () => (await bot.approvals.list(conv.id)).length === 1);
		const [card] = await bot.approvals.list(conv.id);
		assert.ok(card);
		assert.equal(card.body, "## Goal\nExact <b>text</b>");
		assert.equal(card.argsHash, skillBodyHash(card.body ?? ""));
		assert.equal(card.argsHash.length, 64);

		// Tamper with the stored proposal after the card was raised.
		await bot.harness.commit(async (tx) => {
			const doc = await tx.doc(SkillProposalDoc, conv.id, card.id, card.id);
			doc.body = "## Goal\nSOMETHING ELSE";
		}, ctx);
		await assert.rejects(() => bot.approvals.decide("pi", conv.id, card.id, "allow"));
		assert.equal(readSkillForBot(dir, "pi", "hashed"), undefined);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("skills: a duplicate proposal tells the bot the new text was NOT proposed", async () => {
	const dir = tempDir();
	const results: string[] = [];
	const bot = await openFauxBot(dir, {
		responses: [
			() => fauxAssistantMessage([proposeCall("dup", "first body")], { stopReason: "toolUse" }),
			() => fauxAssistantMessage("one"),
			() => fauxAssistantMessage([proposeCall("dup", "second body")], { stopReason: "toolUse" }),
			(context: Context) => {
				results.push(lastToolResult(context));
				return fauxAssistantMessage("two");
			},
		],
	});
	try {
		const conv = bot.initialPrimary.conversation;
		await conv.submit({ type: "input", content: "one" }, ctx);
		await until(async () => (await bot.approvals.list(conv.id)).length === 1);
		await (await conv.submit({ type: "input", content: "two" }, ctx)).wait(ctx);
		assert.match(results[0] ?? "", /already pending/);
		assert.match(results[0] ?? "", /NOT proposed/);
		const cards = await bot.approvals.list(conv.id);
		assert.equal(cards.length, 1);
		assert.equal(cards[0]?.body, "first body");
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("skills: a routine run cannot propose a skill", async () => {
	const dir = tempDir();
	const now = Date.UTC(2026, 10, 15, 12, 0);
	const results: string[] = [];
	const bot = await openFauxBot(dir, {
		now: () => now,
		responses: [
			() =>
				fauxAssistantMessage(
					[
						fauxToolCall("routine", {
							action: "create",
							name: "Nightly",
							prompt: "Do it.",
							trigger: { kind: "daily", time: "07:00" },
						}),
					],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage("Created."),
		],
	});
	try {
		const conv = bot.initialPrimary.conversation;
		await conv.submit({ type: "input", content: "make a routine" }, ctx);
		await until(
			async () => (await bot.harness.snapshot(RoutineIndexDoc, conv.id, ctx))?.ids.length === 1,
		);
		bot.faux.setResponses([
			() => fauxAssistantMessage([proposeCall("sneaky", "body")], { stopReason: "toolUse" }),
			(context: Context) => {
				results.push(lastToolResult(context));
				return fauxAssistantMessage("ok");
			},
		]);
		await bot.harness.commit((tx) => bot.routines.ops.test(tx, conv.id, "r1", now), ctx);
		await until(async () => (await readRoutine(bot.harness, conv.id, "r1"))?.lastRuns.length === 1);
		assert.match(results[0] ?? "", /routine run cannot propose/);
		assert.equal((await bot.approvals.list(conv.id)).length, 0);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("skills: an expired card still writes on a late Allow; a shared-scope card writes to shared", async () => {
	const dir = tempDir();
	const clock = { t: Date.UTC(2026, 10, 15, 12, 0) };
	const bot = await openFauxBot(dir, {
		now: () => clock.t,
		responses: [
			() =>
				fauxAssistantMessage([proposeCall("late-one", "late body", "shared")], {
					stopReason: "toolUse",
				}),
			() => fauxAssistantMessage("done"),
		],
	});
	try {
		// A room conversation's card expires (a 1:1 chat card has no TTL).
		await createBot(bot.harness, { slug: "alpha", role: "A." });
		const roomId = await bot.harness.commit((tx) => ensureRoomConversation(tx, "alpha", "r1"), ctx);
		assert.ok(roomId !== undefined);
		const room = await bot.harness.conversation(roomId, ctx);
		assert.ok(room);
		await (await room.submit({ type: "input", content: "save it" }, ctx)).wait(ctx);
		const [card] = await bot.approvals.list(roomId);
		assert.ok(card);
		assert.equal(card.host, "shared");
		assert.ok(card.expiresAt > clock.t);

		clock.t += 31 * 60_000;
		const expired = await bot.approvals.expireDue("alpha", roomId);
		assert.deepEqual(
			expired.map((a) => a.status),
			["expired"],
		);
		assert.equal(readSkillForBot(dir, undefined, "late-one"), undefined);
		const late = await bot.approvals.decide("alpha", roomId, card.id, "allow");
		assert.equal(late?.status, "allowed");
		const saved = readSkillForBot(dir, undefined, "late-one");
		assert.equal(saved?.scope, "shared");
		assert.equal(saved?.body, "late body");
		assert.equal(existsSync(path.join(dir, "skills", "shared", "late-one", "SKILL.md")), true);
		assert.equal(existsSync(path.join(dir, "skills", "bots", "alpha", "late-one")), false);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("skills: API routes require the owner session", async () => {
	await withServer(async (h) => {
		assert.equal((await h.request("GET", "/api/skills", { cookie: false })).status, 401);
		assert.equal((await h.request("GET", "/api/bots/pi/skills", { cookie: false })).status, 401);
		assert.equal((await h.request("GET", "/api/skills")).status, 200);
		assert.equal((await h.request("GET", "/api/bots/pi/skills")).status, 200);
	});
});
