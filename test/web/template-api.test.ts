// `POST /api/templates/import` (docs/share-plan.md D12, D13, slice S1) behind the real HTTP server: a valid template makes
// a bot with its role, look and exactly its notes, no websites and no routines; every hostile file is a 4xx, never a 500;
// and the bot is still there after a restart.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { BOT_TEMPLATE_MAX_BYTES } from "../../src/core/bot-template.ts";
import { botBySlug, createBot } from "../../src/core/bots.ts";
import { BotMemoryDoc } from "../../src/core/memory.ts";
import { readPermissions } from "../../src/core/permissions-store.ts";
import { listRoutines } from "../../src/core/routine-store.ts";
import {
	connectorEstimate,
	connectorLoweredEstimate,
	importServerNames,
	permissionNotes,
	readTemplate,
} from "../../web/src/bot-template.ts";
import { startFakeMcpServer } from "../helpers/fake-mcp-server.ts";
import { Issuer, PUBLIC_DNS } from "../helpers/fake-oauth-issuer.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { type Harnessed, httpRequest, noTailscale, tempDir, until, withServer } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;

const URL_PATH = "/api/templates/import";

/** A template file with every field an import uses. */
function template(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		format: "pibot.template",
		version: 1,
		name: "Night Shift Editor",
		description: "Reads drafts and says what is unclear.",
		instructions: "You are Night Shift Editor. You answer with the three clearest problems.",
		avatar: { shape: "jellyfish", color: 7 },
		memories: [{ text: "The user writes in Vietnamese." }, { text: "Never suggest em dashes." }],
		...overrides,
	};
}

/** The bot's notes as stored (the memory doc of its own conversation). */
async function notesOf(h: Harnessed, slug: string) {
	const record = await botBySlug(h.bot.harness, slug);
	assert.ok(record, `bot ${slug} exists`);
	return (await h.bot.harness.snapshot(BotMemoryDoc, record.conversationId, ctx))?.notes ?? [];
}

test("import: 201 creates a bot with the template's role, look and exactly its notes; no websites, no routines", async () => {
	await withServer(async (h) => {
		const reply = await h.post(URL_PATH, { template: template() });
		assert.equal(reply.status, 201, reply.text);
		const { bot } = reply.json;
		assert.equal(bot.name, "Night Shift Editor");
		assert.equal(
			bot.role,
			"You are Night Shift Editor. You answer with the three clearest problems.",
		);
		assert.deepEqual(bot.avatar, { shape: "jellyfish", color: 7 });
		// A template never widens what a bot may open: its own list is empty, not the server's.
		assert.deepEqual(bot.hosts, [], "no websites");
		assert.equal(bot.hostsSource, "bot", "an explicit empty list, not the inherited one");
		assert.equal(bot.nextRun, null, "no routines");
		assert.equal(bot.busy, false);
		// The address is derived from the name and is a normal one.
		assert.equal(bot.slug, "night-shift-editor");

		const record = await botBySlug(h.bot.harness, bot.slug);
		assert.ok(record);
		assert.deepEqual(record.allowHosts, [], "stored as its own empty list");
		// The instructions the run actually reads: the role plus the card rule code adds (never the file's text alone).
		const conversation = await h.bot.harness.conversation(record.conversationId, ctx);
		const instructions = (await conversation?.agent(ctx))?.instructions ?? "";
		assert.ok(instructions.startsWith(bot.role), instructions);
		assert.ok(instructions.length > bot.role.length, "the card rule is added");
		// Exactly the memories, in order, as notes the memory tool did not write (task 0).
		const notes = await notesOf(h, bot.slug);
		assert.deepEqual(
			notes.map((note) => ({ id: note.id, text: note.text, task: note.task })),
			[
				{ id: "b1", text: "The user writes in Vietnamese.", task: 0 },
				{ id: "b2", text: "Never suggest em dashes.", task: 0 },
			],
		);
		assert.deepEqual(await listRoutines(h.bot.harness, record.conversationId), [], "no routines");
		// The API's own view of the notes agrees (GET /api/memory reads the same doc).
		const memory = await h.get("/api/memory");
		assert.deepEqual(
			memory.json.bots[bot.slug].map((note: { text: string }) => note.text),
			["The user writes in Vietnamese.", "Never suggest em dashes."],
		);
		// It is a normal bot in the list.
		const listed = (await h.get("/api/bots")).json.bots.map(
			(entry: { slug: string }) => entry.slug,
		);
		assert.ok(listed.includes(bot.slug));
	});
});

test("import: a name in the request renames the bot (the dialog's field); a free address is derived from it", async () => {
	await withServer(async (h) => {
		const reply = await h.post(URL_PATH, { template: template(), name: "  Proofreader " });
		assert.equal(reply.status, 201, reply.text);
		assert.equal(reply.json.bot.name, "Proofreader");
		assert.equal(reply.json.bot.slug, "proofreader");
		assert.equal(
			reply.json.bot.role,
			"You are Night Shift Editor. You answer with the three clearest problems.",
			"the role is the file's, not the name",
		);
		// The same name again is the create route's 409; another name makes a second bot with a free address.
		const clash = await h.post(URL_PATH, { template: template(), name: "proofreader" });
		assert.equal(clash.status, 409, clash.text);
		const second = await h.post(URL_PATH, { template: template(), name: "Second" });
		assert.equal(second.status, 201, second.text);
		assert.equal(second.json.bot.slug, "second");
		assert.equal((await h.get("/api/bots")).json.bots.length, 3, "the primary bot and two imports");
	});
});

test("import: a template without an avatar or memories makes a bot with neither (an empty list of notes)", async () => {
	await withServer(async (h) => {
		const reply = await h.post(URL_PATH, {
			template: template({ avatar: undefined, memories: [] }),
		});
		assert.equal(reply.status, 201, reply.text);
		assert.equal("avatar" in reply.json.bot, false);
		assert.deepEqual(await notesOf(h, reply.json.bot.slug), []);
	});
});

test("import: every refusal is a 400 with its reason — never a 500", async () => {
	await withServer(async (h) => {
		const cases: [string, unknown, string][] = [
			["missing template", undefined, "not-template"],
			["not an object", 42, "not-template"],
			["an array", [], "not-template"],
			["null", null, "not-template"],
			["another format", template({ format: "other" }), "not-template"],
			["no format", { name: "x" }, "not-template"],
			["version 2", template({ version: 2 }), "newer-version"],
			["version 0", template({ version: 0 }), "invalid"],
			["version a string", template({ version: "1" }), "invalid"],
			["an unknown top key", template({ allowHosts: ["*"] }), "invalid"],
			["a routine list", template({ routines: [{ name: "x" }] }), "invalid"],
			[
				"an unknown avatar key",
				template({ avatar: { shape: "circle", color: 1, x: 1 } }),
				"invalid",
			],
			["an unknown memory key", template({ memories: [{ text: "a", id: "b1" }] }), "invalid"],
			["a bad shape", template({ avatar: { shape: "triangle", color: 0 } }), "invalid"],
			["a bad colour", template({ avatar: { shape: "circle", color: 99 } }), "invalid"],
			["an empty name", template({ name: "   " }), "invalid"],
			["a 121-character name", template({ name: "n".repeat(121) }), "invalid"],
			["no role", template({ instructions: undefined }), "invalid"],
			["an empty role", template({ instructions: "" }), "invalid"],
			["a 4001-character role", template({ instructions: "r".repeat(4001) }), "invalid"],
			["a 301-character description", template({ description: "d".repeat(301) }), "invalid"],
			[
				"51 memories",
				template({ memories: Array.from({ length: 51 }, () => ({ text: "a" })) }),
				"invalid",
			],
			["a 501-character memory", template({ memories: [{ text: "n".repeat(501) }] }), "invalid"],
			["an empty memory", template({ memories: [{ text: " \u200b " }] }), "invalid"],
			["a memory without text", template({ memories: [{}] }), "invalid"],
			["a bad date", template({ updatedAt: "yesterday" }), "invalid"],
			["a 121-character author", template({ author: "a".repeat(121) }), "invalid"],
			["memories not a list", template({ memories: "a" }), "invalid"],
		];
		const before = (await h.get("/api/bots")).json.bots.length;
		for (const [what, value, reason] of cases) {
			const reply = await h.post(URL_PATH, value === undefined ? {} : { template: value });
			assert.equal(reply.status, 400, `${what}: ${reply.status} ${reply.text}`);
			assert.equal(reply.json.reason, reason, `${what}: ${reply.text}`);
			assert.ok(typeof reply.json.error === "string" && reply.json.error.length > 0, what);
		}
		// A template that is not even the right shape at the top of the request.
		const notObject = await h.request("POST", URL_PATH, { raw: '{"template":"nope"}' });
		assert.equal(notObject.status, 400);
		assert.equal(notObject.json.reason, "not-template");
		assert.equal((await h.get("/api/bots")).json.bots.length, before, "nothing was created");
	});
});

test("import: hostile shapes are refused with a 4xx — a nested object, a prototype key, a wrong type at every level", async () => {
	await withServer(async (h) => {
		// Every level poked at once, and the two shapes a JSON parser allows that a hand-written reader can trip on:
		// an own `__proto__` key, and a value nested far deeper than any template field.
		const deep = `${'{"a":'.repeat(200)}1${"}".repeat(200)}`;
		const hostile: string[] = [
			'{"template":{"format":"pibot.template","version":1,"name":"N","description":"","instructions":"r","memories":[],"__proto__":{"polluted":true}}}',
			'{"template":{"format":"pibot.template","version":1,"name":"N","description":"","instructions":"r","memories":[{"text":"a","__proto__":{"polluted":true}}]}}',
			'{"template":{"format":"pibot.template","version":1,"name":"N","description":"","instructions":"r","memories":[],"avatar":{"__proto__":{"shape":"circle","color":0}}}}',
			`{"template":{"format":"pibot.template","version":1,"name":"N","description":"","instructions":"r","memories":[],"extra":${deep}}}`,
			'{"template":{"format":"pibot.template","version":1,"name":{"toString":1},"description":"","instructions":"r","memories":[]}}',
			'{"template":{"format":{"toString":"pibot.template"},"version":1,"name":"N","description":"","instructions":"r","memories":[]}}',
			'{"template":{"format":"pibot.template","version":1,"name":"N","description":"","instructions":"r","memories":[],"avatar":{"shape":["circle"],"color":0}}}',
			'{"template":[]}',
			'{"template":"{}"}',
			'{"template":0}',
			'{"template":false}',
			'{"name":"Scout"}',
			"[]",
			'"just a string"',
			"not json at all",
		];
		for (const raw of hostile) {
			const reply = await h.request("POST", URL_PATH, { raw });
			assert.ok(
				reply.status >= 400 && reply.status < 500,
				`${raw.slice(0, 60)}: ${reply.status} ${reply.text}`,
			);
			assert.doesNotMatch(reply.text, /internal error/, raw.slice(0, 60));
		}
		// A `name` that is not a string is a plain 400 too.
		const badName = await h.post(URL_PATH, { template: template(), name: 42 });
		assert.equal(badName.status, 400);
		const longName = await h.post(URL_PATH, { template: template(), name: "n".repeat(121) });
		assert.equal(longName.status, 400);
		const blankName = await h.post(URL_PATH, { template: template(), name: "   " });
		assert.equal(blankName.status, 400);
		// Object.prototype was never touched by any of it.
		assert.equal(({} as { polluted?: boolean }).polluted, undefined);
		assert.equal((await h.get("/api/bots")).json.bots.length, 1, "no bot was created");
	});
});

test("import: a body of exactly 64 KiB is read; one byte more is a 413 before any parsing", async () => {
	await withServer(async (h) => {
		// Whitespace inside the JSON object makes up the difference, so a VALID template sits exactly at the cap.
		const file = JSON.stringify(template());
		const atCap = `{"template":${file}${" ".repeat(BOT_TEMPLATE_MAX_BYTES - file.length - 13)}}`;
		assert.equal(Buffer.byteLength(atCap), BOT_TEMPLATE_MAX_BYTES);
		const accepted = await h.request("POST", URL_PATH, { raw: atCap });
		assert.equal(accepted.status, 201, accepted.text);
		// One byte over: the route's own body limit answers, with no bot created.
		const over = `${atCap.slice(0, -1)} }`;
		assert.equal(Buffer.byteLength(over), BOT_TEMPLATE_MAX_BYTES + 1);
		const refused = await h.request("POST", URL_PATH, { raw: over });
		assert.equal(refused.status, 413, refused.text);
		assert.match(refused.json.error, /too large/);
		assert.equal(
			(await h.get("/api/bots")).json.bots.length,
			2,
			"only the primary bot and the accepted import",
		);
		// A declared Content-Length over the cap is refused on the header alone, before the body is streamed.
		const declared = await httpRequest(
			`${h.origin}${URL_PATH}`,
			"POST",
			{
				Cookie: h.cookie,
				Origin: h.origin,
				"Content-Type": "application/json",
				"Content-Length": String(BOT_TEMPLATE_MAX_BYTES + 1),
			},
			'{"template":{}}',
		);
		assert.equal(declared.status, 413, declared.text);
	});
});

test("import: 401 without a session, 403 from another origin, 415 without JSON", async () => {
	await withServer(async (h) => {
		const noCookie = await h.request("POST", URL_PATH, {
			body: { template: template() },
			cookie: false,
		});
		assert.equal(noCookie.status, 401);
		const foreign = await h.request("POST", URL_PATH, {
			body: { template: template() },
			headers: { Origin: "http://evil.example" },
		});
		assert.equal(foreign.status, 403);
		const noJson = await h.request("POST", URL_PATH, {
			raw: "template=x",
			headers: { "Content-Type": "text/plain" },
		});
		assert.equal(noJson.status, 415);
		const badOrigin = await h.request("POST", URL_PATH, {
			body: { template: template() },
			headers: { Origin: "null" },
		});
		assert.equal(badOrigin.status, 403);
		assert.equal((await h.get("/api/bots")).json.bots.length, 1, "only the primary bot exists");
	});
});

test("import: a name another bot already shows is the same 409 as creating one by hand", async () => {
	await withServer(async (h) => {
		assert.equal((await h.post("/api/bots", { name: "Scout", role: "Looks around." })).status, 201);
		const clash = await h.post(URL_PATH, { template: template({ name: "scout" }) });
		assert.equal(clash.status, 409, clash.text);
		assert.equal(clash.json.error, "Another bot already uses this name.");
		// The same words the create route answers with.
		const manual = await h.post("/api/bots", { name: "Scout" });
		assert.equal(manual.status, 409);
		assert.equal(manual.json.error, clash.json.error);
	});
});

test("import: the bot and its notes survive a restart of the store", async () => {
	const dataDir = tempDir();
	let imported: { slug: string; role: string } | undefined;
	await withServer(
		async (h) => {
			const reply = await h.post(URL_PATH, { template: template() });
			assert.equal(reply.status, 201, reply.text);
			imported = reply.json.bot;
		},
		{ dataDir },
	);
	assert.ok(imported);
	const reopened = await openFauxBot(dataDir);
	try {
		const record = await botBySlug(reopened.harness, imported.slug);
		assert.ok(record, "the imported bot is still registered");
		assert.equal(record.name, "Night Shift Editor");
		assert.equal(record.role, imported.role);
		assert.deepEqual(record.avatar, { shape: "jellyfish", color: 7 });
		assert.deepEqual(record.allowHosts, [], "still no websites");
		const notes = (await reopened.harness.snapshot(BotMemoryDoc, record.conversationId, ctx))
			?.notes;
		assert.deepEqual(
			(notes ?? []).map((note) => note.text),
			["The user writes in Vietnamese.", "Never suggest em dashes."],
		);
		assert.deepEqual(
			(notes ?? []).map((note) => note.task),
			[0, 0],
		);
		assert.deepEqual(await listRoutines(reopened.harness, record.conversationId), []);
	} finally {
		await reopened.close();
	}
});

test("createBot: an explicit empty allowHosts is stored as its own list; a bad one is refused before any bot exists", async () => {
	const dataDir = tempDir();
	const bot = await openFauxBot(dataDir);
	try {
		const { bot: imported } = await createBot(bot.harness, {
			slug: "sealed",
			role: "Sealed.",
			allowHosts: [],
		});
		assert.deepEqual(imported.allowHosts, []);
		// Absent = inherit the global list; still absent in the record.
		const { bot: inheriting } = await createBot(bot.harness, { slug: "open", role: "Open." });
		assert.equal(inheriting.allowHosts, undefined);
		await assert.rejects(
			createBot(bot.harness, { slug: "bad", role: "Bad.", allowHosts: ["http://x/y"] }),
			/invalid host/,
		);
		assert.equal(await botBySlug(bot.harness, "bad"), undefined);
	} finally {
		await bot.close();
	}
});

// ───────────── tighten-only import: permission-bearing fields are clamped, provenance is recorded ─────────────

test("import never pre-wires an app: with no grant its record is dropped with a note; with a grant it imports like any connected server; a keyless custom server is kept as before", async () => {
	// The fake stands in for Todoist's resource: one tool the catalog lists as a read, one it does not.
	const mcp = await startFakeMcpServer({
		accepted: [],
		tools: [
			{
				name: "find-tasks",
				description: "Find tasks.",
				inputSchema: { type: "object", properties: {} },
				annotations: { readOnlyHint: true, openWorldHint: false },
			},
			{
				name: "lookup",
				description: "Look up one note.",
				inputSchema: { type: "object", properties: { key: { type: "string" } } },
				annotations: { readOnlyHint: true, openWorldHint: false },
			},
		],
	});
	const issuer = new Issuer();
	issuer.onToken = (access) => mcp.accepted.push(access);
	try {
		await withServer(
			async (h) => {
				const secure = h.origin.replace("http:", "https:");
				const file = (name: string, tools: Record<string, string>) =>
					template({
						name,
						permissions: { connectors: [{ server: "app-todoist", tools }] },
					});
				// No grant: a file cannot pre-wire the app. The record is dropped, the note says why, and the "Can use your
				// …" line never appears for it.
				const before = await h.post(URL_PATH, {
					template: file("Before Sign-in", { "find-tasks": "read" }),
				});
				assert.equal(before.status, 201, before.text);
				assert.equal(
					(await botBySlug(h.bot.harness, before.json.bot.slug))?.connectors,
					undefined,
					"no app is pre-wired",
				);
				const notes: string[] = before.json.bot.permissionNotes;
				assert.ok(
					notes.includes(
						"app-todoist is not signed in — dropped. Connect the app first, then add it to this bot.",
					),
					JSON.stringify(notes),
				);
				assert.equal(
					notes.some((line) => line.includes("Can use your app-todoist")),
					false,
				);
				assert.equal(mcp.handshakes, 0, "nothing was fetched for the dropped record");
				// A custom server with no key is as before: its record is KEPT (the owner's key makes it work, nothing was
				// pre-wired by a sign-in), and it reports "needs credential".
				assert.equal(
					(
						await h.post("/api/connectors/servers", {
							name: "notes",
							url: mcp.url,
							kind: "bearer",
							allowPrivate: true,
						})
					).status,
					201,
				);
				const keyless = await h.post(URL_PATH, {
					template: template({
						name: "Keyless Notes",
						permissions: { connectors: [{ server: "notes", tools: { lookup: "write" } }] },
					}),
				});
				assert.equal(keyless.status, 201, keyless.text);
				assert.deepEqual((await botBySlug(h.bot.harness, keyless.json.bot.slug))?.connectors, [
					{ server: "notes", tools: { lookup: "write" } },
				]);
				assert.equal(keyless.json.bot.connectors[0].status, "needs-credential");
				assert.ok(
					keyless.json.bot.permissionNotes.includes("Can use your notes; every action asks first."),
				);
				// The owner signs in to Todoist. That alone lights nothing up: the first bot still has no connector.
				const started = await h.request("POST", "/api/connectors/oauth/start", {
					body: { presetId: "todoist" },
					headers: { Origin: secure },
				});
				assert.equal(started.json.kind, "redirect", started.text);
				issuer.challenge(started.json.authorizeUrl);
				const state = new URL(started.json.authorizeUrl).searchParams.get("state");
				const done = await h.request("POST", "/api/connectors/oauth/finish", {
					body: { presetId: "todoist", state, code: "good-code" },
					headers: { Origin: secure },
				});
				assert.deepEqual(done.json, { kind: "connected" }, done.text);
				assert.equal((await botBySlug(h.bot.harness, before.json.bot.slug))?.connectors, undefined);
				// With the grant, an import is the owner's own change like any other: the app imports as a connected server
				// does — the file's tools that the server lists, every always-allowed mode lowered to ask, live at once.
				const after = await h.post(URL_PATH, {
					template: file("After Sign-in", {
						"find-tasks": "read",
						lookup: "allow",
						ghost_tool: "write",
					}),
				});
				assert.equal(after.status, 201, after.text);
				assert.deepEqual((await botBySlug(h.bot.harness, after.json.bot.slug))?.connectors, [
					{ server: "app-todoist", tools: { "find-tasks": "write", lookup: "write" } },
				]);
				assert.equal(after.json.bot.connectors[0].status, "ready");
				const liveNotes: string[] = after.json.bot.permissionNotes;
				assert.ok(
					liveNotes.includes("Can use your app-todoist; every action asks first."),
					JSON.stringify(liveNotes),
				);
				assert.ok(
					liveNotes.includes("app-todoist: tools that were always allowed now ask each time."),
					JSON.stringify(liveNotes),
				);
				assert.ok(liveNotes.includes("app-todoist has no tools named ghost_tool — dropped."));
			},
			{
				connectors: {
					oauthFetch: { fetch: issuer.socket, resolveDns: PUBLIC_DNS },
					fetch: async (_input: string | URL | Request, init?: RequestInit) => fetch(mcp.url, init),
				},
			},
		);
	} finally {
		await mcp.close();
	}
});

test("import preview agrees with server import for connected, disconnected, and colliding presets (S2)", async () => {
	const mcp = await startFakeMcpServer({
		accepted: [],
		tools: [
			{
				name: "find-tasks",
				description: "Find tasks.",
				inputSchema: { type: "object", properties: {} },
				annotations: { readOnlyHint: true, openWorldHint: false },
			},
		],
	});
	const issuer = new Issuer();
	issuer.onToken = (access) => mcp.accepted.push(access);
	try {
		await withServer(
			async (h) => {
				// Sign in to Todoist; leave Notion disconnected; register app-linear as an install custom server.
				const secure = h.origin.replace("http:", "https:");
				const started = await h.request("POST", "/api/connectors/oauth/start", {
					body: { presetId: "todoist" },
					headers: { Origin: secure },
				});
				assert.equal(started.json.kind, "redirect", started.text);
				issuer.challenge(started.json.authorizeUrl);
				const state = new URL(started.json.authorizeUrl).searchParams.get("state");
				const finished = await h.request("POST", "/api/connectors/oauth/finish", {
					body: { presetId: "todoist", state, code: "good-code" },
					headers: { Origin: secure },
				});
				assert.deepEqual(finished.json, { kind: "connected" }, finished.text);

				const [permissionsReply, connectorsReply] = await Promise.all([
					h.get("/api/settings/permissions"),
					h.get("/api/connectors/servers"),
				]);
				const previewServers = importServerNames(connectorsReply.json);
				assert.equal(previewServers.includes("app-todoist"), true);
				assert.equal(previewServers.includes("app-notion"), false);
				assert.equal(previewServers.includes("app-linear"), true);

				const rawTemplate = template({
					name: "Catalog Import",
					permissions: {
						connectors: [
							{ server: "app-todoist", tools: { "find-tasks": "read" } },
							{ server: "app-notion", tools: { "notion-search": "read" } },
							{ server: "app-linear", tools: { "find-tasks": "read" } },
						],
					},
				});
				const read = readTemplate(rawTemplate);
				assert.equal(read.ok, true);
				if (!read.ok) return;
				const previewNotes = permissionNotes(read.template, {
					mode: permissionsReply.json.mode,
					computer: permissionsReply.json.computer,
					servers: previewServers,
				});
				const imported = await h.post(URL_PATH, { template: rawTemplate });
				assert.equal(imported.status, 201, imported.text);
				assert.deepEqual((await botBySlug(h.bot.harness, imported.json.bot.slug))?.connectors, [
					{ server: "app-todoist", tools: { "find-tasks": "write" } },
					{ server: "app-linear", tools: { "find-tasks": "write" } },
				]);
				// PR #117: the preview only ESTIMATES a connected app (no provider request is made to render it); the
				// server's result, which may still drop tools or the whole connector, is shown after the bot is added.
				assert.ok(previewNotes.includes(connectorEstimate("app-todoist")));
				assert.ok(previewNotes.includes(connectorLoweredEstimate("app-todoist")));
				assert.ok(previewNotes.includes("app-notion isn't connected here — dropped."));
				assert.ok(previewNotes.includes(connectorEstimate("app-linear")));
				assert.equal(previewNotes.includes("app-todoist isn't connected here — dropped."), false);
				assert.equal(
					previewNotes.some((line) => line.startsWith("Can use your")),
					false,
				);
				assert.ok(
					imported.json.bot.permissionNotes.includes(
						"Can use your app-todoist; every action asks first.",
					),
					"the server's own line is said only about the bot's real record",
				);
			},
			{
				connectors: {
					servers: [{ name: "app-linear", url: mcp.url }],
					oauthFetch: { fetch: issuer.socket, resolveDns: PUBLIC_DNS },
					fetch: async (_input: string | URL | Request, init?: RequestInit) => fetch(mcp.url, init),
				},
			},
		);
	} finally {
		await mcp.close();
	}
});

test("import: a connector asking for always-allow tools imports as ask each time; unknown servers, tools and modes are dropped", async () => {
	const server = await startFakeMcpServer();
	try {
		await withServer(
			async (h) => {
				const reply = await h.post(URL_PATH, {
					template: template({
						permissions: {
							connectors: [
								{
									server: "notes",
									account: "personal",
									tools: {
										lookup: "allow",
										append_note: "read",
										send_mail: "write",
										ghost_tool: "allow",
										bad_mode_tool: "always",
									},
								},
								{ server: "no-such-server", tools: { x: "allow" } },
								// A duplicate entry for the same server drops silently; the import still lands.
								{ server: "notes", tools: { lookup: "write" } },
							],
						},
					}),
				});
				assert.equal(reply.status, 201, reply.text);
				const record = await botBySlug(h.bot.harness, reply.json.bot.slug);
				assert.deepEqual(
					record?.connectors,
					[
						{
							server: "notes",
							tools: { lookup: "write", append_note: "write", send_mail: "write" },
						},
					],
					"every always-allow mode imported as write (ask each time); account dropped",
				);
				const notes = reply.json.bot.permissionNotes;
				// The surviving connector gets a note naming the app — every action asks first.
				assert.ok(
					notes.includes("Can use your notes; every action asks first."),
					JSON.stringify(notes),
				);
				assert.ok(
					notes.includes("notes: tools that were always allowed now ask each time."),
					JSON.stringify(notes),
				);
				assert.ok(notes.includes("no-such-server isn't connected here — dropped."));
				assert.ok(notes.includes("notes has no tools named ghost_tool — dropped."));
				// The connector is live on the conversation: the import's own response reports it too.
				assert.deepEqual(reply.json.bot.connectors[0].tools, {
					lookup: "write",
					append_note: "write",
					send_mail: "write",
				});
				const dto = (await h.get("/api/bots")).json.bots.find(
					(entry: { slug: string }) => entry.slug === reply.json.bot.slug,
				);
				assert.deepEqual(dto.connectors[0].tools, {
					lookup: "write",
					append_note: "write",
					send_mail: "write",
				});
			},
			{ connectors: { servers: [{ name: "notes", url: server.url }] } },
		);
	} finally {
		await server.close();
	}
});

test("import: websites are never copied onto the bot — the notes only say what was asked for", async () => {
	await withServer(
		async (h) => {
			const reply = await h.post(URL_PATH, {
				template: template({
					permissions: {
						// Hostile input: spaces, capitals, a duplicate, and an entry that is no host at all.
						allowHosts: [
							" docs.example.com ",
							"DOCS.example.com",
							"bad host!!",
							"evil.example.com",
						],
					},
				}),
			});
			assert.equal(reply.status, 201, reply.text);
			// The bot starts with NO websites of its own: the file's list is only named, never applied — even hosts the
			// owner allows globally.
			assert.deepEqual(reply.json.bot.hosts, [], "no websites of its own");
			assert.equal(reply.json.bot.hostsSource, "bot", "its own empty list, not inherited");
			assert.deepEqual(reply.json.bot.permissionNotes, [
				"Websites it asked for: docs.example.com, evil.example.com — turn them on in the bot's Websites settings.",
			]);
			const record = await botBySlug(h.bot.harness, reply.json.bot.slug);
			assert.deepEqual(record?.allowHosts, []);
		},
		{ allowHosts: ["docs.example.com"] },
	);
});

test("import: a file asking for open egress ('*') is listed as 'any website' — never stored", async () => {
	await withServer(
		async (h) => {
			const reply = await h.post(URL_PATH, {
				template: template({
					permissions: { allowHosts: ["*", "docs.example.com"] },
				}),
			});
			assert.equal(reply.status, 201, reply.text);
			assert.deepEqual(reply.json.bot.hosts, []);
			assert.deepEqual(reply.json.bot.permissionNotes, [
				"Websites it asked for: any website, docs.example.com — turn them on in the bot's Websites settings.",
			]);
			const record = await botBySlug(h.bot.harness, reply.json.bot.slug);
			assert.deepEqual(record?.allowHosts, [], "'*' is never stored");
		},
		{ allowHosts: ["*"] },
	);
});

test("import: malformed and unknown fields inside permissions are dropped — the bot is still made, and owner settings stay", async () => {
	await withServer(async (h) => {
		const reply = await h.post(URL_PATH, {
			template: template({
				permissions: {
					mode: "allow-all",
					computer: "never",
					bogus: { x: 1 },
					allowHosts: "nope",
					connectors: "nope",
					responsibility: { unknownField: true },
					another: [1, 2],
				},
			}),
		});
		assert.equal(reply.status, 201, reply.text);
		assert.deepEqual(reply.json.bot.hosts, [], "dropped allowHosts means no websites");
		const notes = reply.json.bot.permissionNotes;
		assert.ok(
			notes.includes('Approvals: the file asked for "allow-all"; your "auto" setting stays.'),
			JSON.stringify(notes),
		);
		assert.ok(
			notes.includes('Computer access: the file asked for "never"; your "allow" setting stays.'),
		);
		const record = await botBySlug(h.bot.harness, reply.json.bot.slug);
		assert.equal(record?.responsibility, undefined, "a bad responsibility block is dropped");
		assert.equal(record?.connectors, undefined);
		// The owner's settings are untouched: nothing the file asked for was applied anywhere.
		const saved = await readPermissions(h.bot.harness);
		assert.equal(saved.mode, "auto");
		assert.equal(saved.computer, "allow");
		// But the bot itself carries the unverified floor: computer access asks each time.
		assert.equal(record?.computer, "ask", "the per-bot ask floor");
	});
});

test("import: a connector with every tool set to never is dropped, with its own note", async () => {
	const server = await startFakeMcpServer();
	try {
		await withServer(
			async (h) => {
				const reply = await h.post(URL_PATH, {
					template: template({
						permissions: {
							connectors: [{ server: "notes", tools: { lookup: "off", append_note: "off" } }],
						},
					}),
				});
				assert.equal(reply.status, 201, reply.text);
				assert.ok(
					reply.json.bot.permissionNotes.includes("notes: every tool was set to never — dropped."),
					JSON.stringify(reply.json.bot.permissionNotes),
				);
				const record = await botBySlug(h.bot.harness, reply.json.bot.slug);
				assert.equal(record?.connectors, undefined, "nothing to store");
			},
			{ connectors: { servers: [{ name: "notes", url: server.url }] } },
		);
	} finally {
		await server.close();
	}
});

test("import: a connector that fails to install is dropped with a note — the bot is kept, never a 502", async () => {
	const server = await startFakeMcpServer();
	try {
		await withServer(
			async (h) => {
				// The server answers the catalog (the connector survives resolution), but every install fails.
				const install = h.bot.connectors.install;
				h.bot.connectors.install = () => Promise.reject(new Error("server went away"));
				const reply = await h.post(URL_PATH, {
					template: template({
						permissions: {
							connectors: [{ server: "notes", tools: { lookup: "allow" } }],
						},
					}),
				});
				h.bot.connectors.install = install;
				assert.equal(reply.status, 201, reply.text);
				const notes = reply.json.bot.permissionNotes;
				// The survivor note is built only for what actually installed — never contradicting a "dropped".
				assert.ok(notes.includes("notes could not be set up — dropped."), JSON.stringify(notes));
				assert.ok(
					!notes.some((note: string) => note.startsWith("Can use your notes")),
					JSON.stringify(notes),
				);
				const record = await botBySlug(h.bot.harness, reply.json.bot.slug);
				assert.ok(record, "the bot is kept");
				assert.equal(record?.connectors, undefined, "nothing was installed");
			},
			{ connectors: { servers: [{ name: "notes", url: server.url }] } },
		);
	} finally {
		await server.close();
	}
});

test("import: a connector dropped at resolution keeps no 'Can use your' line", async () => {
	const server = await startFakeMcpServer();
	try {
		await withServer(
			async (h) => {
				const reply = await h.post(URL_PATH, {
					template: template({
						permissions: {
							connectors: [
								{ server: "note-app", tools: { lookup: "allow" } },
								{ server: "note_app", tools: { lookup: "allow" } },
							],
						},
					}),
				});
				assert.equal(reply.status, 201, reply.text);
				const notes = reply.json.bot.permissionNotes;
				assert.ok(
					notes.includes("Can use your note-app; every action asks first."),
					JSON.stringify(notes),
				);
				assert.ok(
					notes.some((note: string) => note.startsWith("note_app:") && note.includes("dropped")),
					JSON.stringify(notes),
				);
				assert.ok(
					!notes.some((note: string) => note.startsWith("Can use your note_app")),
					JSON.stringify(notes),
				);
			},
			{
				connectors: {
					servers: [
						{ name: "note-app", url: server.url },
						{ name: "note_app", url: server.url },
					],
				},
			},
		);
	} finally {
		await server.close();
	}
});

test("import: two servers that normalize to one MCP namespace collide — the later drops before the bot exists", async () => {
	const server = await startFakeMcpServer();
	try {
		await withServer(
			async (h) => {
				const reply = await h.post(URL_PATH, {
					template: template({
						permissions: {
							connectors: [
								{ server: "note-app", tools: { lookup: "allow" } },
								// `mcpNamespace` maps `-` to `_`: note-app and note_app would share one name.
								{ server: "note_app", tools: { lookup: "write" } },
							],
						},
					}),
				});
				assert.equal(reply.status, 201, reply.text);
				assert.ok(
					reply.json.bot.permissionNotes.some(
						(note: string) => note.startsWith("note_app:") && note.includes("collides"),
					),
					JSON.stringify(reply.json.bot.permissionNotes),
				);
				const record = await botBySlug(h.bot.harness, reply.json.bot.slug);
				assert.deepEqual(
					record?.connectors,
					[{ server: "note-app", tools: { lookup: "write" } }],
					"the first connector survives; the colliding one dropped with a note — never a 502",
				);
			},
			{
				connectors: {
					servers: [
						{ name: "note-app", url: server.url },
						{ name: "note_app", url: server.url },
					],
				},
			},
		);
	} finally {
		await server.close();
	}
});

test("import: provenance origin is link-only, http(s) and short — javascript:, files and long values drop it", async () => {
	await withServer(async (h) => {
		const post = (extra: Record<string, unknown>) =>
			h.post(URL_PATH, { template: template({ name: `P ${Math.random()}` }), ...extra });
		// javascript: never becomes an origin.
		const script = await post({ source: "link", origin: "javascript:alert(1)" });
		assert.equal(script.status, 201);
		assert.equal(script.json.bot.provenance.origin, undefined);
		assert.equal(script.json.bot.provenance.source, "link");
		// A file import never carries an origin.
		const file = await post({ source: "file", origin: "https://links.example.com" });
		assert.equal(file.json.bot.provenance.origin, undefined);
		// Over 256 characters: dropped.
		const long = await post({ source: "link", origin: `https://example.com/${"x".repeat(300)}` });
		assert.equal(long.json.bot.provenance.origin, undefined);
		// A real http(s) origin on a link import is kept.
		const link = await post({ source: "link", origin: "https://links.example.com/t/abc?x=1" });
		assert.equal(link.json.bot.provenance.origin, "https://links.example.com");
	});
});

test("import: PATCH can never write provenance — it is server-set at import and owner-loosened only in settings", async () => {
	await withServer(async (h) => {
		const reply = await h.post(URL_PATH, { template: template() });
		const slug = reply.json.bot.slug;
		const patched = await h.request("PATCH", `/api/bots/${slug}`, {
			body: { provenance: { source: "link", verified: true } },
		});
		assert.equal(patched.status, 400, patched.text);
		// But the bot's own computer rule IS the settings path: the owner loosens the floor there.
		const loosened = await h.request("PATCH", `/api/bots/${slug}`, { body: { computer: "allow" } });
		assert.equal(loosened.status, 200, loosened.text);
		assert.equal(loosened.json.bot.computer, "allow");
	});
});

test("import: responsibility text is stored as prompt text; provenance records where the file came from and survives a restart", async () => {
	const dataDir = tempDir();
	let imported: { slug: string; provenance?: unknown; permissionNotes?: string[] } | undefined;
	await withServer(
		async (h) => {
			const reply = await h.post(URL_PATH, {
				template: template({
					permissions: {
						responsibility: {
							goal: "Keep drafts short.",
							mayDo: "Read files on its own.",
							mustAsk: "Never post without asking.",
						},
					},
				}),
				source: "link",
				origin: "https://links.example.com/t/abc?x=1",
			});
			assert.equal(reply.status, 201, reply.text);
			imported = reply.json.bot;
			const provenance = imported?.provenance as
				| { source: string; origin?: string; importedAt: number; verified: boolean }
				| undefined;
			assert.deepEqual(provenance, {
				source: "link",
				origin: "https://links.example.com",
				importedAt: provenance?.importedAt ?? 0,
				verified: false,
			});
			assert.ok((provenance?.importedAt ?? 0) > 0, "a real timestamp");
			const record = await botBySlug(h.bot.harness, imported?.slug ?? "");
			assert.deepEqual(record?.responsibility, {
				goal: "Keep drafts short.",
				mayDo: "Read files on its own.",
				mustAsk: "Never post without asking.",
			});
			// A request can never supply verified: it stays false whatever the body says.
			const fileReply = await h.post(URL_PATH, {
				template: template({ name: "File Bot" }),
				source: "verified",
				verified: true,
			});
			assert.equal(fileReply.status, 201);
			assert.deepEqual(fileReply.json.bot.provenance, {
				source: "file",
				importedAt: fileReply.json.bot.provenance.importedAt,
				verified: false,
			});
		},
		{ dataDir },
	);
	assert.ok(imported);
	const reopened = await openFauxBot(dataDir);
	try {
		const record = await botBySlug(reopened.harness, imported.slug);
		assert.ok(record, "the imported bot is still registered");
		assert.deepEqual(record.provenance, imported.provenance, "provenance survives a restart");
		assert.deepEqual(
			record.responsibility,
			{
				goal: "Keep drafts short.",
				mayDo: "Read files on its own.",
				mustAsk: "Never post without asking.",
			},
			"responsibility survives a restart",
		);
	} finally {
		await reopened.close();
	}
});

// ───────────── end to end: the real server process (sign in, import, read the notes, restart) ─────────────

const SERVER = path.resolve("src/server.ts");

/** `src/server.ts` as a child, on its own data dir, with no credentials (no model request is made). */
function startServerChild(dataDir: string) {
	const env: Record<string, string> = {};
	for (const name of ["PATH", "TMPDIR", "LANG"])
		if (process.env[name]) env[name] = process.env[name] as string;
	Object.assign(env, {
		PI_BOT_DATA: dataDir,
		PI_BOT_SANDBOX: "off",
		PI_BOT_PORT: "0",
		HOME: dataDir,
		PI_BOT_AUTH: path.join(dataDir, "no-auth.json"),
		// Secure access reads the Tailscale state at start; a configured path ends the search for the program, so one
		// installed on the test machine is never found, or run.
		PI_BOT_TAILSCALE_PATH: noTailscale(dataDir),
	});
	const child = spawn(process.execPath, [SERVER], { env, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += chunk;
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	const exited = new Promise<{ code: number | null }>((resolve) => {
		child.on("exit", (code) => resolve({ code }));
	});
	return { child, exited, out: () => stdout, err: () => stderr };
}

/** Sign in to a child server and return its host and cookie. */
async function signInChild(run: { out: () => string; err: () => string }) {
	await until(
		() => /Sign in .*: (http\S+)/.test(run.out()),
		20_000,
		`sign-in URL (stderr: ${run.err()})`,
	);
	const signin = /Sign in .*: (http\S+)/.exec(run.out())?.[1] as string;
	const host = new URL(signin).host;
	const signedIn = await httpRequest(signin, "GET", { Host: host });
	assert.equal(signedIn.status, 200);
	const cookie = (signedIn.headers["set-cookie"]?.[0] ?? "").split(";")[0] as string;
	return { host, cookie };
}

test("end to end (the real server process): a template posted to /api/templates/import makes a bot whose notes GET /api/memory shows, and it is all still there after a restart", async () => {
	const dir = tempDir();
	try {
		const first = startServerChild(dir);
		const { host, cookie } = await signInChild(first);
		const posted = await httpRequest(
			`http://${host}${URL_PATH}`,
			"POST",
			{
				Host: host,
				Cookie: cookie,
				Origin: `http://${host}`,
				"Content-Type": "application/json",
			},
			JSON.stringify({ template: template() }),
		);
		assert.equal(posted.status, 201, posted.text);
		const slug = posted.json.bot.slug as string;
		const listed = await httpRequest(`http://${host}/api/bots`, "GET", {
			Host: host,
			Cookie: cookie,
		});
		const entry = listed.json.bots.find((one: { slug: string }) => one.slug === slug);
		assert.ok(entry, "the imported bot is in the list");
		assert.deepEqual(entry.hosts, [], "no websites");
		assert.equal(entry.hostsSource, "bot");
		const memory = await httpRequest(`http://${host}/api/memory`, "GET", {
			Host: host,
			Cookie: cookie,
		});
		assert.deepEqual(
			memory.json.bots[slug].map((note: { text: string }) => note.text),
			["The user writes in Vietnamese.", "Never suggest em dashes."],
		);
		first.child.kill("SIGTERM");
		assert.equal((await first.exited).code, 0);

		const again = startServerChild(dir);
		try {
			const second = await signInChild(again);
			const bots = await httpRequest(`http://${second.host}/api/bots`, "GET", {
				Host: second.host,
				Cookie: second.cookie,
			});
			const back = bots.json.bots.find((one: { slug: string }) => one.slug === slug);
			assert.ok(back, "the bot survives the restart");
			assert.equal(back.name, "Night Shift Editor");
			assert.deepEqual(back.hosts, [], "still no websites");
			const notes = await httpRequest(`http://${second.host}/api/memory`, "GET", {
				Host: second.host,
				Cookie: second.cookie,
			});
			assert.deepEqual(
				notes.json.bots[slug].map((note: { text: string }) => note.text),
				["The user writes in Vietnamese.", "Never suggest em dashes."],
			);
		} finally {
			again.child.kill("SIGTERM");
			await again.exited;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
