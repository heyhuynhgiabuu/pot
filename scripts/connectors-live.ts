#!/usr/bin/env node
// A live check of the connectors slice (docs/connectors-design.md slice 4), run by hand: NO test fixture stands in for the
// wire. It starts the standalone MCP server (scripts/connectors-mcp-server.ts) as a child process over real HTTP on
// 127.0.0.1 behind a bearer token, then a real pi-bot harness and web server on a fresh temp data dir (never the live
// one), and walks the owner's whole path through the HTTP API with nothing but fetch:
//
//   GET  /api/connectors/servers                      (empty)
//   POST /api/connectors/servers                      add it: name, loopback URL, bearer
//   GET  /api/connectors/servers/:server/tools        refused (409) until a credential exists
//   PUT  /api/connectors/credentials/:server/:account store the token (the reply never carries it)
//   GET  /api/connectors/servers/:server/tools        the read and write groups, from the real server
//   PATCH /api/bots/:slug { connectors }              give the tools to a bot; the DTO says "ready"
//   …a run: a read tool (allowed) and a write tool (a `tool` card), GET /api/approvals, Allow, retry writes once
//   DELETE the credential, then the server: the tools go, and nothing of it is left
//
// The runs use the repo's faux provider (a scripted model, as the tests do) so the check needs no model provider and no
// external request. The LIVE MODEL check — a real model choosing the calls itself — runs only with `--model`, and only
// with a model whose endpoint is a local one (a provider configured at 127.0.0.1/localhost, e.g. llama.cpp): this
// machine's rule is that no request leaves to a third party, so a hosted provider is never contacted. Without it the line
// says `unverified` and why. Always cleaned up in `finally`; exits non-zero on the first failure.
//
//   node scripts/connectors-live.ts [--model]
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import { botBySlug, createBot } from "../src/core/bots.ts";
import { connectorToolName } from "../src/core/connectors-store.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { createBotModels } from "../src/core/models.ts";
import { startWebServer } from "../src/web/app.ts";
import { Auth, loadOwnerKey } from "../src/web/auth.ts";
import { SessionStore } from "../src/web/session-store.ts";
import { openFauxBot } from "../test/helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const repo = path.resolve(import.meta.dirname, "..");
/** The bearer token the live server requires; printed only as "the token", never its value. */
const TOKEN = "live-check-token-7f1c-do-not-print";

let failed = false;
function expect(ok: boolean, what: string, detail?: string): boolean {
	console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok || detail === undefined ? "" : ` — ${detail}`}`);
	if (!ok) failed = true;
	return ok;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait for the child's URL file (it writes it once listening) and return the endpoint. */
async function waitForUrl(file: string, child: ReturnType<typeof spawn>): Promise<string> {
	for (let attempt = 0; attempt < 600; attempt += 1) {
		if (existsSync(file)) {
			const text = readFileSync(file, "utf8").trim();
			if (text !== "") return text;
		}
		if (child.exitCode !== null) throw new Error(`the MCP server exited with ${child.exitCode}`);
		await sleep(25);
	}
	throw new Error("the MCP server never reported its URL");
}

type Reply = {
	status: number;
	text: string;
	json: Record<string, unknown>;
};

/** One HTTP call as the owner: the session cookie, and the Origin the CSRF guard wants on a change. */
async function call(
	base: string,
	cookie: string,
	method: string,
	route: string,
	body?: unknown,
): Promise<Reply> {
	const headers: Record<string, string> = { Cookie: cookie };
	const init: RequestInit = { method, headers };
	if (method !== "GET") {
		headers.Origin = base;
		headers["Content-Type"] = "application/json";
		init.body = JSON.stringify(body ?? {});
	}
	const res = await fetch(`${base}${route}`, init);
	const text = await res.text();
	let json: unknown = {};
	try {
		json = JSON.parse(text);
	} catch {}
	return { status: res.status, text, json: json as Reply["json"] };
}

/** Sign in through the one-time link the server prints at start. */
async function signIn(signinUrl: string): Promise<string> {
	const res = await fetch(signinUrl, { headers: { Host: new URL(signinUrl).host } });
	const cookie = res.headers.get("set-cookie");
	if (res.status !== 200 || !cookie) throw new Error(`sign-in failed: ${res.status}`);
	return (cookie.split(";")[0] as string).trim();
}

/** The newest tool result the model saw, as JSON text (the code mode script's own output lives here). */
async function newestToolText(conversation: Conversation): Promise<string> {
	const page = await conversation.commit(
		(tx) => tx.scanEntries({ conversationId: conversation.id, order: "ascending" }, 400, undefined),
		ctx,
	);
	const results = page.items.filter((entry) => entry.kind === "pi.tool-result");
	return JSON.stringify(results.at(-1)?.model ?? "");
}

/** Every tool name the model was offered or could call, from the conversation's agent. */
async function offeredTools(conversation: Conversation): Promise<string[]> {
	const agent = await conversation.agent(ctx);
	return [...agent.tools, ...agent.callable].map((tool) => tool.name);
}

const scriptThenAnswer = (code: string, answer: string): FauxResponseStep[] => [
	fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
	fauxAssistantMessage(answer),
];

/** Where provider `id` sends its requests (`baseUrl`, or its own env like llama.cpp's `LLAMA_BASE_URL`). */
function endpointOf(providerId: string): string {
	const provider = createBotModels(fileCredentialStore()).getProvider(providerId) as
		| { baseUrl?: string }
		| undefined;
	if (provider?.baseUrl) return provider.baseUrl;
	if (providerId.startsWith("llama")) return process.env.LLAMA_BASE_URL ?? "";
	return "";
}

/** Whether that endpoint is this machine: the only kind of model this script may talk to (company-machine rule). */
function localEndpoint(base: string): boolean {
	return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(base);
}

/** An answer to a user message, waited for with a deadline (a real model can be slow; it must not hang the script). */
async function runTurn(conversation: Conversation, text: string, timeoutMs: number) {
	const submitted = await conversation.submit({ type: "input", content: text }, ctx);
	const settled = await Promise.race([
		submitted.wait(ctx),
		new Promise<never>((_resolve, reject) => {
			setTimeout(
				() => reject(new Error(`the model's run did not finish in ${timeoutMs / 1000}s`)),
				timeoutMs,
			);
		}),
	]);
	await conversation.waitForIdle(ctx);
	return settled;
}

/**
 * The LIVE MODEL check (`--model`): a REAL model, at a LOCAL endpoint, choosing the connector calls itself. It returns
 * false — with the reason printed — when no local model is configured, because this machine never contacts a hosted one.
 * The rest of the script uses the repo's scripted faux provider, so it proves the API and the wire without a model; only
 * this last part proves that a model can drive the connector on its own.
 */
async function liveModelCheck(url: string, runDir: string): Promise<boolean> {
	const models = createBotModels(fileCredentialStore());
	let available: readonly { provider: string; id: string }[] = [];
	let lookupError: string | undefined;
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		available = await Promise.race([
			models.getAvailable(),
			new Promise<never>((_resolve, reject) => {
				timeout = setTimeout(() => reject(new Error("the model lookup timed out")), 15_000);
			}),
		]);
	} catch (error) {
		lookupError = error instanceof Error ? error.message : String(error);
	} finally {
		if (timeout !== undefined) clearTimeout(timeout);
	}
	if (lookupError !== undefined) {
		console.log(`unverified live model check: the model lookup failed (${lookupError})`);
		return false;
	}
	const local = available.filter((model) => localEndpoint(endpointOf(model.provider)));
	if (local.length === 0) {
		// What the credential file holds that pi-bot's own provider list does not (a CLI-only provider, such as llama.cpp):
		// worth naming, since a local endpoint is exactly what a real-model run needs.
		let unlisted: string[] = [];
		try {
			unlisted = (await fileCredentialStore().list())
				.map((entry) => entry.providerId)
				.filter((id) => models.getProvider(id) === undefined);
		} catch {}
		console.log(
			`unverified live model check: ${available.length} model provider(s) are configured and every one is hosted; ` +
				"this machine sends nothing to a third party, so no real-model turn was run." +
				(unlisted.length > 0
					? ` The credential file also names ${unlisted.join(", ")}, which pi-bot's provider list does not include, so it cannot select a model there.`
					: "") +
				" Configure a LOCAL model provider (an OpenAI-compatible server on 127.0.0.1) and run `node scripts/connectors-live.ts --model`.",
		);
		return false;
	}
	const chosen = local[0] as { provider: string; id: string };
	console.log(
		`· live model check: ${chosen.provider}/${chosen.id} at ${endpointOf(chosen.provider)}`,
	);
	const dataDir = path.join(runDir, "model");
	const bot = await openBotHarness({
		models,
		dataDir,
		model: { provider: chosen.provider, modelId: chosen.id },
		sandbox: false, // the connector needs no VM: its tools run in this process
		connectors: { servers: [{ name: "docs", url, auth: { kind: "bearer" } }] },
	});
	let web: Awaited<ReturnType<typeof startWebServer>> | undefined;
	try {
		web = await startWebServer({
			bot,
			auth: new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir)),
			host: "127.0.0.1",
			port: 0,
			log: () => {},
		});
		const base = web.url;
		const cookie = await signIn(web.signinUrl());
		const created = await call(base, cookie, "POST", "/api/bots", { name: "Live check" });
		expect(
			created.status === 201,
			`the real-model bot → ${created.status}`,
			created.text.slice(0, 200),
		);
		const slug = String((created.json.bot as { slug?: string } | undefined)?.slug ?? "");
		const stored = await call(base, cookie, "PUT", "/api/connectors/credentials/docs/default", {
			secret: TOKEN,
		});
		expect(stored.status === 200, "its credential is stored through the route");
		const catalog = await call(base, cookie, "GET", "/api/connectors/servers/docs/tools");
		const all = [
			...((catalog.json.read as { name: string }[] | undefined) ?? []),
			...((catalog.json.write as { name: string }[] | undefined) ?? []),
		].map((tool) => tool.name);
		const tools = Object.fromEntries(
			all.map((name) => [name, name === "append_note" ? "write" : "read"]),
		);
		const patched = await call(base, cookie, "PATCH", `/api/bots/${slug}`, {
			connectors: [{ server: "docs", tools }],
		});
		expect(
			patched.status === 200,
			`its connectors → ${patched.status}`,
			patched.text.slice(0, 300),
		);

		const record = await botBySlug(bot.harness, slug);
		const conversation = record
			? await bot.harness.conversation(record.conversationId, ctx)
			: undefined;
		if (!record || !conversation) throw new Error("the real-model bot's conversation is gone");

		// (1) A real model, a read tool: it decides to search the docs and answers with what it found.
		const read = await runTurn(
			conversation,
			'Use the docs connector to search docs/ for "connector", then tell me in one line which file matched.',
			180_000,
		);
		expect(read.status === "done", `the read turn ended ${read.status}`);
		const readText = await newestToolText(conversation);
		expect(readText.includes("connectors-design.md"), "the model saw the real server's answer");

		// (2) A real model, a write tool: it asks for a note, the card appears, the route allows it, its own retry writes.
		const notesBefore = existsSync(path.join(runDir, "notes", "live.txt"))
			? readFileSync(path.join(runDir, "notes", "live.txt"), "utf8")
			: "";
		const write = await runTurn(
			conversation,
			'Use the docs connector to append the note "live-checked" to the note named "live", then say done.',
			180_000,
		);
		expect(write.status === "done", `the write turn ended ${write.status}`);
		const after = readFileSync(path.join(runDir, "notes", "live.txt"), "utf8");
		const pending = await call(base, cookie, "GET", "/api/approvals");
		const card = (
			pending.json.approvals as { kind: string; id: string; conversation: number }[] | undefined
		)?.find((approval) => approval.kind === "tool");
		if (card === undefined) {
			// The model may have answered without calling the tool; the check is then unverified, not passed.
			expect(false, "the model asked to write (a tool card appeared)", pending.text.slice(0, 300));
			return false;
		}
		expect(after === notesBefore, "nothing was written before the decision");
		const allowed = await call(base, cookie, "POST", `/api/bots/${slug}/approvals/${card.id}`, {
			conversation: card.conversation,
			decision: "allow",
		});
		expect(allowed.status === 200, `the Allow → ${allowed.status}`, allowed.text.slice(0, 200));
		await conversation.waitForIdle(ctx);
		const lines = existsSync(path.join(runDir, "notes", "live.txt"))
			? readFileSync(path.join(runDir, "notes", "live.txt"), "utf8")
					.split("\n")
					.filter((line) => line !== "")
			: [];
		expect(
			lines.length === notesBefore.split("\n").filter((line) => line !== "").length + 1,
			`the model's retry wrote exactly once: ${JSON.stringify(lines)}`,
		);
		return true;
	} finally {
		await web?.close().catch(() => {});
		await bot.close().catch(() => {});
	}
}

async function main(): Promise<void> {
	const wantModel = process.argv.includes("--model");
	const root = mkdtempSync(path.join(os.tmpdir(), "pibot-connectors-live-"));
	const dataDir = path.join(root, "data");
	const notes = path.join(root, "notes");
	const urlFile = path.join(root, "mcp.url");
	console.log(`· data dir ${dataDir} (a temp dir, never the live one)`);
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
	let childErr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		childErr += chunk;
	});
	let web: Awaited<ReturnType<typeof startWebServer>> | undefined;
	let bot: Awaited<ReturnType<typeof openFauxBot>> | undefined;
	try {
		const url = await waitForUrl(urlFile, child);
		expect(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(url), `the MCP server listens on ${url}`);

		bot = await openFauxBot(dataDir, {});
		web = await startWebServer({
			bot,
			auth: new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir)),
			host: "127.0.0.1",
			port: 0,
			log: () => {},
		});
		const base = web.url;
		const cookie = await signIn(web.signinUrl());
		const { conversation } = await createBot(bot.harness, { slug: "alpha", role: "A." });
		console.log(`· pi-bot ${base}, bot alpha`);

		const servers0 = await call(base, cookie, "GET", "/api/connectors/servers");
		expect(
			servers0.status === 200 &&
				Array.isArray(servers0.json.servers) &&
				servers0.json.servers.length === 0,
			"the install starts with no server",
		);

		const added = await call(base, cookie, "POST", "/api/connectors/servers", {
			name: "docs",
			url,
			kind: "bearer",
			allowPrivate: true,
		});
		expect(added.status === 201, `POST the server → ${added.status}`, added.text.slice(0, 200));
		expect(
			!added.text.includes(TOKEN) && !added.text.includes("Bearer"),
			"the server entry carries no secret",
		);

		const before = await call(base, cookie, "GET", "/api/connectors/servers/docs/tools");
		expect(before.status === 409, "the catalog refuses until a credential exists (fail closed)");

		const stored = await call(base, cookie, "PUT", "/api/connectors/credentials/docs/default", {
			secret: TOKEN,
		});
		expect(
			stored.status === 200,
			`PUT the credential → ${stored.status}`,
			stored.text.slice(0, 200),
		);
		expect(!stored.text.includes(TOKEN), "the credential reply never echoes the secret");

		const catalog = await call(base, cookie, "GET", "/api/connectors/servers/docs/tools");
		const read =
			(catalog.json.read as { name: string }[] | undefined)?.map((tool) => tool.name) ?? [];
		const write =
			(catalog.json.write as { name: string }[] | undefined)?.map((tool) => tool.name) ?? [];
		expect(
			catalog.status === 200,
			`GET the catalog → ${catalog.status}`,
			catalog.text.slice(0, 200),
		);
		expect(
			["list_docs", "read_doc", "search_docs"].every((name) => read.includes(name)),
			`read group: ${read.join(", ")}`,
		);
		expect(write.join(",") === "append_note", `write group: ${write.join(", ")}`);

		const patched = await call(base, cookie, "PATCH", "/api/bots/alpha", {
			connectors: [
				{
					server: "docs",
					tools: { list_docs: "read", read_doc: "read", search_docs: "read", append_note: "write" },
				},
			],
		});
		expect(
			patched.status === 200,
			`PATCH the bot's connectors → ${patched.status}`,
			patched.text.slice(0, 300),
		);
		const status = (patched.json.bot as { connectors?: { status: string }[] } | undefined)
			?.connectors?.[0]?.status;
		expect(status === "ready", `the bot's connector is ready (${status})`);
		expect(!patched.text.includes(TOKEN), "the bot DTO carries no secret");

		const offered = await offeredTools(conversation);
		expect(
			offered.includes("codemode") &&
				offered.includes(connectorToolName("docs", "search_docs")) &&
				!offered.includes(connectorToolName("docs", "search_docs")) === false,
			"the bot has code mode and the connector's tools",
		);
		expect(
			(await conversation.agent(ctx)).tools.every((tool) => !tool.name.startsWith("mcp__")),
			"the connector's tools are code mode only (never offered to the model directly)",
		);

		// A read tool through a code mode script: the real server answers over real HTTP.
		bot.faux.setResponses(
			scriptThenAnswer(
				`return await tools.${connectorToolName("docs", "search_docs")}({ query: "connector" })`,
				"searched",
			),
		);
		const readRun = await (
			await conversation.submit({ type: "input", content: "search" }, ctx)
		).wait(ctx);
		const readText = await newestToolText(conversation);
		expect(readRun.status === "done", `the read run ended ${readRun.status}`);
		expect(
			readText.includes("connectors-design.md"),
			"the read tool's answer came back from the server",
		);

		// A write tool: a `tool` card, Allow through the route, one retry that really writes.
		const writeName = connectorToolName("docs", "append_note");
		bot.faux.setResponses(
			scriptThenAnswer(
				`return await tools.${writeName}({ key: "live", text: "one line" })`,
				"waiting",
			),
		);
		await (await conversation.submit({ type: "input", content: "note it" }, ctx)).wait(ctx);
		expect(!existsSync(path.join(notes, "live.txt")), "the write was stopped before the server");
		const pending = await call(base, cookie, "GET", "/api/approvals");
		const card = (
			pending.json.approvals as
				| {
						kind: string;
						id: string;
						host: string;
						method: string;
						pathPreview: string;
						conversation: number;
				  }[]
				| undefined
		)?.find((approval) => approval.kind === "tool");
		expect(card !== undefined, "GET the approvals → a tool card", pending.text.slice(0, 300));
		if (card) {
			expect(
				card.host === "docs" && card.method === "append_note",
				`the card names ${card.host}/${card.method}`,
			);
			expect(
				card.pathPreview === '{ "key": "live", "text": "one line" }',
				`the card shows the arguments: ${card.pathPreview}`,
			);
			expect(!pending.text.includes(TOKEN), "the card carries no secret");
			bot.faux.appendResponses(
				scriptThenAnswer(
					`return await tools.${writeName}({ key: "live", text: "one line" })`,
					"noted",
				),
			);
			const allowed = await call(base, cookie, "POST", `/api/bots/alpha/approvals/${card.id}`, {
				conversation: card.conversation,
				decision: "allow",
			});
			expect(allowed.status === 200, `the Allow → ${allowed.status}`, allowed.text.slice(0, 200));
			await conversation.waitForIdle(ctx);
			const lines = existsSync(path.join(notes, "live.txt"))
				? readFileSync(path.join(notes, "live.txt"), "utf8")
						.split("\n")
						.filter((line) => line !== "")
				: [];
			expect(
				lines.length === 1 && lines[0] === "one line",
				`exactly one write: ${JSON.stringify(lines)}`,
			);
		}

		// The live model check (a real model choosing the calls): only over this machine, only with --model.
		if (wantModel) await liveModelCheck(base, root);
		else
			console.log(
				"unverified live model check: not requested (run with --model; a hosted provider is never contacted from this machine)",
			);

		// Tidy: the credential goes, then the server; the bot's tools go with it.
		const cleared = await call(base, cookie, "DELETE", "/api/connectors/credentials/docs/default");
		expect(cleared.status === 200, "DELETE the credential");
		const off = await call(base, cookie, "PATCH", "/api/bots/alpha", { connectors: [] });
		expect(
			((off.json.bot as { connectors?: unknown[] } | undefined)?.connectors ?? []).length === 0,
			"the bot's connectors are gone",
		);
		const removed = await call(base, cookie, "DELETE", "/api/connectors/servers/docs");
		expect(
			removed.status === 200,
			`DELETE the server → ${removed.status}`,
			removed.text.slice(0, 200),
		);
		expect(
			!readFileSync(path.join(dataDir, "state", "vault.json"), "utf8").includes(TOKEN),
			"the vault holds nothing of the removed server",
		);
	} finally {
		await web?.close().catch(() => {});
		await bot?.close().catch(() => {});
		child.kill("SIGTERM");
		await new Promise((resolve) => child.once("exit", resolve));
		expect(!childErr.includes(TOKEN), "the MCP server never printed its token");
		rmSync(root, { recursive: true, force: true });
	}
}

try {
	await main();
} catch (error) {
	console.error(`FAIL ${error instanceof Error ? error.message : String(error)}`);
	failed = true;
}
console.log(failed ? "connectors live check: FAILED" : "connectors live check: passed");
process.exit(failed ? 1 : 0);
