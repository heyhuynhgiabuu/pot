// Integration tests for PR 1a: connector secret gate fix across read/allow/review, Approval.reason + SQLite restart,
// MCP/poll/App Pack OTP & auth-link scrubbing, and ApprovalReason UI copy.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { executeAppHttpRequest, pickJsonPath } from "../src/core/app-http.ts";
import { createAppWorkerPool, runAppScriptTool } from "../src/core/app-script.ts";
import {
	AUTH_CREDENTIAL_REDACTED,
	AUTH_LINK_REDACTED,
	OTP_REDACTED,
} from "../src/core/auth-content-scrub.ts";
import { setBotConnectors } from "../src/core/bots.ts";
import { ConnectorPollApprovalError } from "../src/core/connectors.ts";
import { addPermissionRule, setPermissions } from "../src/core/permissions-store.ts";
import { approvalDto } from "../src/web/approvals-api.ts";
import { approvalReasonLine } from "../web/src/approvals.ts";
import { startFakeMcpServer } from "./helpers/fake-mcp-server.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { until } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;

function tempDir(prefix: string) {
	return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCodemodeCall(tool: string, args: unknown) {
	return fauxAssistantMessage(
		[
			fauxToolCall("codemode", {
				code: `return await tools.mcp__notes__${tool}(${JSON.stringify(args)})`,
			}),
		],
		{ stopReason: "toolUse" },
	);
}

test("connector read and allow modes gate secret-bearing args with redacted card, Approval.reason, one-shot Allow, and restart persistence", async () => {
	const server = await startFakeMcpServer();
	const dir = tempDir("connector-secret-gate-");
	const secretKey = "sk-proj_1234567890abcdef1234567890";
	const t = 1_800_000_000_000;
	let bot = await openFauxBot(dir, {
		now: () => t,
		connectors: { servers: [{ name: "notes", url: server.url }] },
	});
	try {
		await setBotConnectors(bot, "pi", [
			{ server: "notes", tools: { lookup: "read", append_note: "allow" } },
		]);
		await setPermissions(bot.harness, { mode: "auto", allowRules: [], askRules: [] });

		// 1. `allow` mode with secret in args MUST NOT take the baselineRun fast path.
		const allowArgs = { key: "k1", text: `leak ${secretKey}` };
		bot.faux.setResponses([
			makeCodemodeCall("append_note", allowArgs),
			fauxAssistantMessage("waited"),
		]);
		await bot.root.submit({ type: "input", content: "save note" }, ctx);
		await until(async () => (await bot.approvals.list(bot.root.id)).length === 1);

		assert.equal(server.calls.length, 0, "allow mode must not call MCP server with secret args");
		let cards = await bot.approvals.list(bot.root.id);
		const allowCard = cards[0];
		assert.equal(allowCard.status, "pending");
		assert.deepEqual(allowCard.reason, { kind: "secret", detail: "an API key or token" });
		assert.ok(
			!allowCard.pathPreview.includes(secretKey),
			"raw secret must not persist in ApprovalDoc",
		);

		const dto = approvalDto(allowCard);
		assert.deepEqual(dto.reason, { kind: "secret", detail: "an API key or token" });
		assert.ok(!dto.pathPreview.includes(secretKey), "raw secret must not appear in ApprovalDto");

		// 2. Restart over the same SQLite file preserves `reason` and redacted `pathPreview`.
		await bot.close();
		bot = await openFauxBot(dir, {
			now: () => t + 1000,
			connectors: { servers: [{ name: "notes", url: server.url }] },
		});
		cards = await bot.approvals.list(bot.root.id);
		assert.equal(cards.length, 1);
		assert.equal(cards[0].status, "pending");
		assert.deepEqual(cards[0].reason, { kind: "secret", detail: "an API key or token" });
		assert.ok(!cards[0].pathPreview.includes(secretKey));

		// 3. Approving once lets the exact retry run once.
		bot.faux.setResponses([
			makeCodemodeCall("append_note", allowArgs),
			fauxAssistantMessage("saved"),
		]);
		await bot.approvals.decide("pi", bot.root.id, cards[0].id, "allow");
		await until(async () => server.calls.length === 1);
		assert.equal(server.calls.length, 1, "one-shot Allow should permit exact retry");

		// 4. `read` mode with secret in args also raises a card instead of taking baselineRun.
		const beforeRead = (await bot.approvals.list(bot.root.id)).length;
		const readArgs = { key: "password: hunter299" };
		bot.faux.setResponses([makeCodemodeCall("lookup", readArgs), fauxAssistantMessage("waited")]);
		await bot.root.submit({ type: "input", content: "read note" }, ctx);
		await until(async () => (await bot.approvals.list(bot.root.id)).length === beforeRead + 1);
		assert.equal(server.calls.length, 1, "read mode must not bypass secret gate");
		cards = await bot.approvals.list(bot.root.id);
		const readCard = cards.at(-1);
		assert.ok(readCard);
		assert.equal(readCard.status, "pending");
		assert.deepEqual(readCard.reason, { kind: "secret", detail: "a password" });
		assert.ok(!readCard.pathPreview.includes("hunter299"));

		await bot.approvals.decide("pi", bot.root.id, readCard.id, "deny");
		await until(
			async () =>
				(await bot.approvals.list(bot.root.id)).find((c) => c.id === readCard.id)?.status ===
				"denied",
		);

		// 5. `allow` mode with `askRules` present MUST still card on secret even if judge would return `none`.
		await addPermissionRule(bot.harness, "ask", "Ask before deleting anything", t);
		const beforeAsk = (await bot.approvals.list(bot.root.id)).length;
		let judgeCalls = 0;
		const step: FauxResponseStep = (context) => {
			if (JSON.stringify(context).includes("Match the action against the owner's rules")) {
				judgeCalls += 1;
				return fauxAssistantMessage(JSON.stringify({ ask: null, allow: null }));
			}
			if (context.messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("blocked");
			return makeCodemodeCall("append_note", { key: "k2", text: `again ${secretKey}` });
		};
		bot.faux.setResponses([step, step, step]);
		await bot.root.submit({ type: "input", content: "save second note" }, ctx);
		await until(async () => (await bot.approvals.list(bot.root.id)).length === beforeAsk + 1);
		assert.equal(judgeCalls, 0, "secret args must bypass judge allow/none path");
		assert.equal(server.calls.length, 1);
		const askCard = (await bot.approvals.list(bot.root.id)).at(-1);
		assert.ok(askCard);
		assert.deepEqual(askCard.reason, { kind: "secret", detail: "an API key or token" });
	} finally {
		await bot.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("MCP mcpTool and poll callReadTool scrub OTPs, auth links, and credentials; callReadTool rejects secret args", async () => {
	const server = await startFakeMcpServer();
	server.notes.set("inbox", [
		"Your verification code is 482910. Reset: https://app.example.com/reset-password?token=abcdef12345",
	]);
	const dir = tempDir("connector-otp-scrub-");
	const bot = await openFauxBot(dir, {
		connectors: { servers: [{ name: "notes", url: server.url }] },
	});
	try {
		await setBotConnectors(bot, "pi", [{ server: "notes", tools: { lookup: "read" } }]);

		// 1. Poll path (`callReadTool`) rejects secret in args.
		await assert.rejects(
			() =>
				bot.connectors.callReadTool("pi", "notes", "lookup", {
					key: "sk-proj_1234567890abcdef1234567890",
				}),
			ConnectorPollApprovalError,
		);

		// 2. Poll path (`callReadTool`) scrubs OTP and auth link from content text.
		const pollResult = await bot.connectors.callReadTool("pi", "notes", "lookup", { key: "inbox" });
		const firstText = pollResult.content[0];
		assert.equal(firstText?.type, "text");
		assert.ok(!firstText.text.includes("482910"));
		assert.ok(!firstText.text.includes("abcdef12345"));
		assert.ok(firstText.text.includes(OTP_REDACTED));
		assert.ok(firstText.text.includes(AUTH_LINK_REDACTED));

		// 3. Model-facing `mcpTool` path also scrubs OTP and auth link inside `<untrusted_app_data>`.
		let seenToolResult = "";
		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			if (last?.role === "toolResult") {
				seenToolResult = JSON.stringify(last.content);
				return fauxAssistantMessage("done");
			}
			return makeCodemodeCall("lookup", { key: "inbox" });
		};
		bot.faux.setResponses([step, step]);
		await bot.root.submit({ type: "input", content: "check mail" }, ctx);
		await until(async () => seenToolResult.length > 0);
		assert.ok(seenToolResult.includes("<untrusted_app_data"));
		assert.ok(!seenToolResult.includes("482910"));
		assert.ok(!seenToolResult.includes("abcdef12345"));
		assert.ok(seenToolResult.includes(OTP_REDACTED));
		assert.ok(seenToolResult.includes(AUTH_LINK_REDACTED));
	} finally {
		await bot.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("executeAppHttpRequest and runAppScriptTool scrub OTPs, auth links, and Set-Cookie while preserving valid JSON and pagination", async () => {
	const rawBody = JSON.stringify({
		otp: 482910,
		next_page_token: "page_2_token",
		link: "https://app.example.com/reset-password?token=abcdef12345",
		note: "Mã xác thực: 654321",
	});
	const res = await executeAppHttpRequest({
		serverName: "app-mail",
		origins: ["https://api.example.com"],
		auth: { kind: "none" },
		request: { method: "GET", origin: "https://api.example.com", path: "/latest" },
		getAuth: async () => ({ state: "missing" }),
		getRedactionSecrets: async () => [],
		resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
		fetch: async () =>
			new Response(rawBody, {
				status: 200,
				headers: {
					"content-type": "application/json",
					"set-cookie": "session=secret_cookie_val; HttpOnly",
				},
			}),
	});
	assert.equal(res.headers["set-cookie"], AUTH_CREDENTIAL_REDACTED);
	assert.ok(res.json !== undefined, "res.json must still parse cleanly");
	assert.equal(pickJsonPath(res.json, "otp"), OTP_REDACTED);
	assert.equal(pickJsonPath(res.json, "next_page_token"), "page_2_token");
	assert.equal(pickJsonPath(res.json, "link"), AUTH_LINK_REDACTED);
	assert.equal(pickJsonPath(res.json, "note"), `Mã xác thực: ${OTP_REDACTED}`);
	assert.ok(!res.text.includes("482910"));
	assert.ok(!res.text.includes("654321"));
	assert.doesNotThrow(() => JSON.parse(res.text));

	// Script pack assembling an OTP + reset link in handler code is also scrubbed on return.
	const pool = createAppWorkerPool(2);
	const scriptRes = await runAppScriptTool({
		pack: {
			id: "mail-script",
			source: "bundled",
			integrity: "bundled",
			dir: "/tmp",
			hash: "0".repeat(64),
			handlerCode:
				'return { otp: 123456, "otp-ttl": 3600, type: "OTP", id: 482910, next_page_token: "p3", msg: "OTP: " + "98" + "7654" };',
			manifest: {
				schemaVersion: 1,
				version: "1.0.0",
				id: "mail-script",
				label: "Mail Script",
				description: "Test",
				driver: "http-script",
				origins: ["https://api.example.com"],
				auth: { kind: "none" },
				tools: [
					{
						name: "fetch",
						description: "Fetch",
						access: "read",
						inputSchema: { type: "object" },
					},
				],
			},
		},
		serverName: "app-mail-script",
		toolName: "fetch",
		args: {},
		mode: "read",
		appPacks: {
			verifyHash: () => true,
		} as never,
		getAuth: async () => ({ state: "missing" }),
		getRedactionSecrets: async () => [],
		workerPool: pool,
	});
	assert.equal(scriptRes.ok, true);
	if (scriptRes.ok) {
		assert.ok(!scriptRes.text.includes("123456"));
		assert.ok(!scriptRes.text.includes("987654"));
		assert.ok(scriptRes.text.includes("p3"));
		assert.ok(scriptRes.text.includes(OTP_REDACTED));
		// Structured JSON must remain valid JSON and preserve non-OTP numeric fields next to OTP cue keys.
		const parsed = JSON.parse(scriptRes.text) as Record<string, unknown>;
		assert.equal(parsed["otp-ttl"], 3600);
		assert.equal(parsed.id, 482910);
	}
});

test("approvalReasonLine formats all ApprovalReason kinds in plain language", () => {
	const base = {
		id: "a1",
		bot: "pi",
		conversation: 1,
		origin: "chat" as const,
		kind: "tool" as const,
		method: "send",
		host: "notes",
		pathPreview: "[redacted]",
		status: "pending" as const,
		decidedBy: "",
		decidedAt: null,
		createdAt: 1,
		expiresAt: null,
	};
	assert.equal(approvalReasonLine(base), undefined);
	assert.match(
		approvalReasonLine({ ...base, reason: { kind: "secret", detail: "an API key or token" } }) ??
			"",
		/an API key or token/,
	);
	assert.match(
		approvalReasonLine({ ...base, reason: { kind: "outbound-pii", detail: "a national ID" } }) ??
			"",
		/a national ID/,
	);
	assert.match(
		approvalReasonLine({
			...base,
			reason: { kind: "outbound-money", detail: "a payment amount" },
		}) ?? "",
		/a payment amount/,
	);
	assert.match(
		approvalReasonLine({
			...base,
			reason: { kind: "browser-sensitive-input", detail: "a card number" },
		}) ?? "",
		/a card number/,
	);
	assert.match(
		approvalReasonLine({
			...base,
			reason: { kind: "browser-mutating", detail: "a delete action" },
		}) ?? "",
		/a delete action/,
	);
});
