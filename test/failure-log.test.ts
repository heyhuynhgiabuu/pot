// Server stderr log for failed bot turns (src/core/failure-log.ts): one line per failure, never on aborts.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type {
	CommitObservation,
	ConversationId,
	Harness,
	TaskId,
} from "@earendil-works/pi-durable";
import { formatTurnFailure, watchTurnFailures } from "../src/core/failure-log.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

test("formatTurnFailure: single line, clipped to 500 chars, omits empty detail", () => {
	assert.equal(
		formatTurnFailure("pi", "model_error", "line1\n  line2"),
		"pi-bot: pi: turn failed: model_error: line1 line2",
	);
	assert.equal(formatTurnFailure("scout", "faulted"), "pi-bot: scout: turn failed: faulted");
	const long = "x".repeat(700);
	const formatted = formatTurnFailure("pi", "model_error", long);
	assert.ok(formatted.startsWith("pi-bot: pi: turn failed: model_error: "));
	const detail = formatted.slice("pi-bot: pi: turn failed: model_error: ".length);
	assert.equal(detail.length, 500);
	assert.ok(detail.endsWith("..."));
});

test("watchTurnFailures: logs runFailure even when live.run is set (queued follow-up) and deduplicates by taskId", async () => {
	let advance:
		| ((publication: {
				changes: {
					type: "document";
					kind: "change";
					record: { kind: string };
					conversationId: ConversationId;
					value: unknown;
				}[];
		  }) => void)
		| undefined;
	const fakeHarness = {
		observeCommits: (observer: {
			advance: NonNullable<typeof advance>;
			end: () => void;
		}): CommitObservation => {
			advance = observer.advance;
			return { detach: () => {} };
		},
		snapshot: async () => undefined,
	} as unknown as Harness;

	const logs: string[] = [];
	const watcher = watchTurnFailures(fakeHarness, (line) => logs.push(line));
	assert.ok(advance);

	const conv = 1 as unknown as ConversationId;
	const task = 42 as unknown as TaskId;
	const change = {
		type: "document" as const,
		kind: "change" as const,
		record: { kind: "pi.live" },
		conversationId: conv,
		value: {
			run: { taskId: 43, inputs: [2], turns: 0 },
			runFailure: { taskId: task, inputs: [1], reason: "model_error", detail: "400 queued_fail" },
		},
	};
	advance({ changes: [change] });
	advance({ changes: [change] });
	await watcher.close();
	assert.deepEqual(logs, ["pi-bot: conversation-1: turn failed: model_error: 400 queued_fail"]);
});

test("server failure log: 503 recovery logs 0, two failures with same text log 2, abort logs 0", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-failure-log-"));
	const logs: string[] = [];
	const bot = await openFauxBot(dir, {
		slowToolMs: 200,
		setTimer: (fn) => {
			const timer = setTimeout(fn, 1);
			return () => clearTimeout(timer);
		},
		responses: [
			// 1. A 503 that recovers on retry -> 0 lines
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "503 Service Unavailable",
			}),
			fauxAssistantMessage("recovered"),
		],
		log: (line) => logs.push(line),
	});
	try {
		const recovered = await bot.root.submit(
			{ type: "input", content: "retry me" },
			BACKGROUND_CONTEXT,
		);
		await recovered.wait(BACKGROUND_CONTEXT);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(logs.length, 0);

		// 2. Two consecutive failed turns with the exact same error text -> 2 lines
		const err = fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "400 invalid_request_error\nrequest_id=req_abc",
		});
		bot.faux.setResponses([err, err]);
		const fail1 = await bot.root.submit({ type: "input", content: "fail 1" }, BACKGROUND_CONTEXT);
		await fail1.wait(BACKGROUND_CONTEXT);
		const fail2 = await bot.root.submit({ type: "input", content: "fail 2" }, BACKGROUND_CONTEXT);
		await fail2.wait(BACKGROUND_CONTEXT);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(logs.length, 2);
		assert.equal(
			logs[0],
			"pi-bot: pi: turn failed: model_error: 400 invalid_request_error request_id=req_abc",
		);
		assert.equal(logs[1], logs[0]);

		// 3. A user abort logs nothing.
		bot.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("slow", { ms: "2000" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("ok"),
		]);
		const aborted = await bot.root.submit(
			{ type: "input", content: "stop me" },
			BACKGROUND_CONTEXT,
		);
		await bot.root.abort(BACKGROUND_CONTEXT);
		await aborted.wait(BACKGROUND_CONTEXT);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(logs.length, 2);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("formatTurnFailure redacts OAuth token responses, bearer tokens, and secret keys", () => {
	const oauthJson = formatTurnFailure(
		"pi",
		"model_error",
		'OpenAI OAuth token request failed (400): {"access_token":"eyJ-SECRET-ACCESS","refresh_token":"rt-SECRET-REFRESH"}',
	);
	assert.doesNotMatch(oauthJson, /eyJ-SECRET-ACCESS|rt-SECRET-REFRESH/);
	assert.match(oauthJson, /redacted auth\/OAuth error detail/);

	const bearer = formatTurnFailure(
		"pi",
		"model_error",
		"401 Unauthorized: Authorization: Bearer tok_super_secret_987654321",
	);
	assert.doesNotMatch(bearer, /tok_super_secret_987654321/);
	assert.match(bearer, /Bearer \[redacted\]/);

	const apiKey = formatTurnFailure(
		"pi",
		"model_error",
		"401 Incorrect API key provided: sk-proj-abcdefghijklmnopqrstuvwxyz1234",
	);
	assert.doesNotMatch(apiKey, /sk-proj-abcdefghijklmnopqrstuvwxyz1234/);
	assert.match(apiKey, /redacted secret error detail/);

	const basic = formatTurnFailure(
		"pi",
		"model_error",
		"401 Unauthorized: Authorization: Basic dXNlcjpwYXNz",
	);
	assert.doesNotMatch(basic, /dXNlcjpwYXNz/);
	assert.match(basic, /Basic \[redacted\]/);

	const requestId = formatTurnFailure(
		"pi",
		"model_error",
		"429 Rate limit reached for gpt-5 (Request ID: req_a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6)",
	);
	assert.match(requestId, /429 Rate limit reached/);
	assert.match(requestId, /req_a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6/);

	const invalidToken = formatTurnFailure(
		"pi",
		"model_error",
		"invalid_token: The access token expired",
	);
	assert.equal(
		invalidToken,
		"pi-bot: pi: turn failed: model_error: invalid_token: The access token expired",
	);

	// OAuth login payload shapes from @earendil-works/pi-ai: authorization_code, device_code, device_auth_id,
	// escaped JSON, camelCase, prefixed secret keys, and callback URL query secrets.
	for (const [sample, secret] of [
		['Invalid device auth response: {"authorization_code":"ac-SECRET-1"}', "ac-SECRET-1"],
		['Invalid device auth response: {"device_code":"dc-SECRET-2"}', "dc-SECRET-2"],
		['Invalid device auth response: {"device_auth_id":"da-SECRET-3"}', "da-SECRET-3"],
		['Wrapped: "{\\"access_token\\":\\"eyJ-SECRET-4\\"}"', "eyJ-SECRET-4"],
		['Camel: {"refreshToken":"rt-SECRET-5"}', "rt-SECRET-5"],
		['Prefixed: {"oauth_token":"ot-SECRET-6","x_api_key":"ak-SECRET-7"}', "ot-SECRET-6"],
		["Callback https://auth.example.com/cb?code=cb-SECRET-8&state=ok", "cb-SECRET-8"],
		["Authorization: Bearer%20tok-SECRET-9", "tok-SECRET-9"],
	] as const) {
		const out = formatTurnFailure("pi", "model_error", sample);
		assert.ok(!out.includes(secret), `${sample} leaked ${secret}: ${out}`);
	}
});
