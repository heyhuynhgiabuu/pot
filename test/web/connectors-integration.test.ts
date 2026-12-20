// Connectors end to end over REAL HTTP (docs/connectors-design.md slice 4): the standalone MCP server under scripts/ runs as
// a child process on 127.0.0.1, and the whole owner path goes through the web routes — add the server, store its bearer
// token, list its tools, give them to a bot, then run a code mode script as that bot. The read tool answers; the write
// tool raises a `tool` card on GET /api/approvals, Allow through the decision route opens exactly one call, and the retry
// writes one line. The bot is the repo's faux provider: the model is scripted, the server and the wire are not.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import { createBot } from "../../src/core/bots.ts";
import { connectorToolName } from "../../src/core/connectors-store.ts";
import { withServer } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;
const repo = path.resolve(import.meta.dirname, "../..");

/** The bearer token the live MCP server requires: known to the test and the vault, never to a response. */
const TOKEN = "live-token-2b7c-SENTINEL";

/** Wait for `file` to appear and return its first line (the server writes its URL once it listens). */
async function waitForFile(file: string, timeoutMs = 15_000): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	while (!existsSync(file)) {
		if (Date.now() > deadline) throw new Error(`${file} never appeared`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	const text = readFileSync(file, "utf8").trim();
	if (text === "") {
		await new Promise((resolve) => setTimeout(resolve, 25));
		return waitForFile(file, timeoutMs);
	}
	return text;
}

/** Start `scripts/connectors-mcp-server.ts` as a child process and stop it when `body` ends. */
async function withMcpServer(body: (server: { url: string; notes: string }) => Promise<void>) {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-mcp-live-"));
	const notes = path.join(dir, "notes");
	const urlFile = path.join(dir, "url");
	const child = spawn(
		process.execPath,
		[
			path.join(repo, "scripts", "connectors-mcp-server.ts"),
			"--port",
			"0",
			"--token",
			TOKEN,
			"--notes",
			notes,
			"--url-file",
			urlFile,
		],
		{ cwd: repo, stdio: ["ignore", "pipe", "pipe"] },
	);
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		stderr += chunk;
	});
	let printedToken = false;
	try {
		const url = await waitForFile(urlFile);
		assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/, "a real loopback endpoint");
		await body({ url, notes });
	} finally {
		child.kill("SIGTERM");
		await new Promise((resolve) => child.once("exit", resolve));
		rmSync(dir, { recursive: true, force: true });
		printedToken = stderr.includes(TOKEN);
	}
	assert.equal(printedToken, false, "the server never printed its token");
}

/** A faux script: one code mode call with `code`, then an answer. */
function scriptThenAnswer(code: string, answer: string): FauxResponseStep[] {
	return [
		fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
		fauxAssistantMessage(answer),
	];
}

/** The text of the newest tool result the model saw (the code mode script's own answer). */
async function newestToolText(conversation: Conversation): Promise<string> {
	const page = await conversation.commit(
		(tx) => tx.scanEntries({ conversationId: conversation.id, order: "ascending" }, 200, undefined),
		ctx,
	);
	const results = page.items.filter((entry) => entry.kind === "pi.tool-result");
	const last = results.at(-1);
	assert.ok(last, "the run left a tool result");
	return JSON.stringify(last.model ?? "");
}

const say = async (conversation: Conversation, content: string) =>
	(await conversation.submit({ type: "input", content }, ctx)).wait(ctx);

test("a real MCP server over HTTP, end to end: add, store the token, list tools, give them to a bot, read, then a write behind a tool card", async () => {
	await withMcpServer(async ({ url, notes }) => {
		await withServer(async (h) => {
			const read = connectorToolName("docs", "search_docs");
			const write = connectorToolName("docs", "append_note");
			const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });

			// 1. The owner adds the server: a name, its loopback URL, and how it authenticates. Nothing is contacted.
			const added = await h.post("/api/connectors/servers", {
				name: "docs",
				url,
				kind: "bearer",
				allowPrivate: true,
			});
			assert.equal(added.status, 201, JSON.stringify(added.json));
			assert.equal(added.json.server.origin, new URL(url).origin);

			// 2. No credential yet: the catalog refuses (fail closed) instead of handshaking without one.
			assert.equal((await h.get("/api/connectors/servers/docs/tools")).status, 409);

			// 3. Store the bearer token; the reply never carries it.
			const stored = await h.request("PUT", "/api/connectors/credentials/docs/default", {
				body: { secret: TOKEN },
			});
			assert.equal(stored.status, 200);
			assert.equal(stored.text.includes(TOKEN), false);

			// 4. The catalog: the three read tools, and `append_note` as the one write.
			const catalog = await h.get("/api/connectors/servers/docs/tools");
			assert.equal(catalog.status, 200, JSON.stringify(catalog.json));
			assert.deepEqual(catalog.json.read.map((tool: { name: string }) => tool.name).sort(), [
				"list_docs",
				"read_doc",
				"search_docs",
			]);
			assert.deepEqual(
				catalog.json.write.map((tool: { name: string }) => tool.name),
				["append_note"],
			);

			// 5. Give them to the bot through PATCH, as slice 5's screen will.
			const patched = await h.request("PATCH", "/api/bots/alpha", {
				body: {
					connectors: [
						{
							server: "docs",
							tools: {
								list_docs: "read",
								read_doc: "read",
								search_docs: "read",
								append_note: "write",
							},
						},
					],
				},
			});
			assert.equal(patched.status, 200, JSON.stringify(patched.json));
			assert.deepEqual(patched.json.bot.connectors, [
				{
					server: "docs",
					account: "default",
					tools: {
						list_docs: "read",
						read_doc: "read",
						search_docs: "read",
						append_note: "write",
					},
					status: "ready",
				},
			]);

			// 6. The read tool, from a code mode script, as the bot: the real server answers over real HTTP.
			h.bot.faux.setResponses(
				scriptThenAnswer(`return await tools.${read}({ query: "connector" })`, "found it"),
			);
			assert.equal((await say(conversation, "search the docs")).status, "done");
			const readText = await newestToolText(conversation);
			assert.match(readText, /connectors-design\.md/, "the server's answer came back to the model");
			assert.match(
				readText,
				/\d+ document\(s\) contain/,
				"the tool's own answer text, not a placeholder",
			);

			// 7. The write tool parks at beforeTool before reaching the server: a `tool` card names the server and tool
			// without shipping the argument JSON to the pending card.
			h.bot.faux.setResponses(
				scriptThenAnswer(`return await tools.${write}({ key: "live", text: "one line" })`, "noted"),
			);
			const writeSub = await conversation.submit({ type: "input", content: "note it" }, ctx);
			let pending: Awaited<ReturnType<typeof h.get>> | undefined;
			let card:
				| {
						id: string;
						kind: string;
						bot: string;
						host: string;
						method: string;
						pathPreview: string;
						status: string;
						toolCallId: string;
						conversation: number;
				  }
				| undefined;
			for (let i = 0; i < 100 && !card; i += 1) {
				pending = await h.get("/api/approvals");
				assert.equal(pending.status, 200);
				card = pending.json.approvals.find(
					(approval: { kind: string; status: string }) =>
						approval.kind === "tool" && approval.status === "pending",
				);
				if (!card) await new Promise((r) => setTimeout(r, 15));
			}
			assert.ok(card && pending, `no tool card: ${pending?.text}`);
			assert.equal(existsSync(path.join(notes, "live.txt")), false, "nothing was written");
			assert.equal(card.bot, "alpha");
			assert.equal(card.host, "docs", "the card names the server");
			assert.equal(card.method, "append_note", "and the tool");
			assert.equal(card.pathPreview, "");
			assert.equal(card.status, "pending");
			assert.match(card.toolCallId, /\/c\d+$/);
			assert.equal(pending.text.includes(TOKEN), false, "the card carries no credential");

			// 8. Allow it through the route: wakes the parked tool in-place (no synthetic retry) and really writes — once.
			const allowed = await h.post(`/api/bots/alpha/approvals/${card.id}`, {
				conversation: card.conversation,
				decision: "allow",
			});
			assert.equal(allowed.status, 200, JSON.stringify(allowed.json));
			assert.equal(allowed.json.status, "allowed");
			assert.equal(allowed.json.kind, "tool");
			assert.equal(allowed.json.toolCallId, card.toolCallId);
			assert.equal((await writeSub.wait(ctx)).status, "done");
			await conversation.waitForIdle(ctx);
			const lines = readFileSync(path.join(notes, "live.txt"), "utf8")
				.split("\n")
				.filter((line) => line !== "");
			assert.deepEqual(lines, ["one line"], "exactly one write, and it is the approved one");

			// Deny works the same way, and lets nothing through: a second attempt gets its own card, and the answer is final.
			h.bot.faux.setResponses(
				scriptThenAnswer(
					`return await tools.${write}({ key: "live", text: "second line" })`,
					"waiting",
				),
			);
			const secondSub = await conversation.submit({ type: "input", content: "note it again" }, ctx);
			let second:
				| { id: string; kind: string; pathPreview: string; conversation: number }
				| undefined;
			for (let i = 0; i < 100 && !second; i += 1) {
				second = (await h.get("/api/approvals")).json.approvals.find(
					(approval: { kind: string; status: string }) =>
						approval.kind === "tool" && approval.status === "pending",
				);
				if (!second) await new Promise((r) => setTimeout(r, 15));
			}
			assert.ok(second, "a fresh card for the fresh arguments");
			assert.equal(second.pathPreview, "");
			const denied = await h.post(`/api/bots/alpha/approvals/${second.id}`, {
				conversation: second.conversation,
				decision: "deny",
			});
			assert.equal(denied.status, 200, JSON.stringify(denied.json));
			assert.equal(denied.json.status, "denied");
			await secondSub.wait(ctx);
			await conversation.waitForIdle(ctx);
			assert.deepEqual(
				readFileSync(path.join(notes, "live.txt"), "utf8")
					.split("\n")
					.filter((line) => line !== ""),
				["one line"],
				"a denial writes nothing",
			);
			assert.deepEqual(
				(await h.get("/api/approvals")).json.approvals,
				[],
				"and nothing is left waiting",
			);

			// Both decisions are in the bot's log, each with who and when: the card's own view of it.
			const after = await h.get("/api/bots/alpha/approvals");
			assert.equal(
				after.json.approvals.find((approval: { id: string }) => approval.id === card.id).status,
				"allowed",
			);
		});
	});
});
