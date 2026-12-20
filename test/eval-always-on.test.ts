// Always-on runtime evals (Stage 2A): MCP schema guardrails, ToolNamespace.pending non-blocking behavior,
// compact task API discovery, non-blocking connectorRestoreWaitMs, and pi-images fit/idle-release behavior.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, defineExtension, defineTool, ToolResultEntry } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { setBotConnectors } from "../src/core/bots.ts";
import { compactTaskApiCatalog } from "../src/core/connectors.ts";
import {
	connectorExtensionName,
	normalizeConnectorToolSchema,
} from "../src/core/connectors-store.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const MINIMAL_JPEG_B64 =
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";

function tempDir(prefix: string): string {
	return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("Eval 2A-1: undeclarable MCP schema guarded; pending namespace does not block unrelated tools; unavailable settles cleanly; compactTaskApiCatalog handles pending", async () => {
	const badSchema = {
		type: "object",
		properties: {
			$vectorSearch: { type: "string" },
			"StartTime<": { type: "string" },
		},
	};
	const normalized = normalizeConnectorToolSchema(badSchema, ["model", "tools"]);
	assert.deepEqual(normalized.callers, ["tools"]);
	assert.equal(normalized.declarable, false);

	const goodSchema = {
		type: "object",
		properties: { query: { type: "string" } },
	};
	const declarable = normalizeConnectorToolSchema(goodSchema, ["model", "tools"]);
	assert.deepEqual(declarable.callers, ["model", "tools"]);
	assert.equal(declarable.declarable, true);

	let releaseMcp!: () => void;
	const mcpGate = new Promise<void>((resolve) => {
		releaseMcp = resolve;
	});
	const slowServer = http.createServer((_req, res) => {
		void mcpGate.then(() => {
			res.writeHead(503, { "Content-Type": "text/plain" });
			res.end("unavailable");
		});
	});
	await new Promise<void>((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
	const addr = slowServer.address();
	assert.ok(addr && typeof addr === "object");
	const slowUrl = `http://127.0.0.1:${addr.port}/mcp`;

	const dir = tempDir("pibot-eval-2a1-");
	const bot = await openFauxBot(dir, {
		connectors: {
			servers: [{ name: "slow-mcp", url: slowUrl }],
			retryDelaysMs: [60_000],
		},
	});
	try {
		const installPromise = bot.connectors
			.install("pi", { server: "slow-mcp", tools: { ping: "read" } })
			.catch(() => {});
		await new Promise((r) => setTimeout(r, 40));

		const extName = connectorExtensionName("slow-mcp", "pi");
		await bot.harness.commit(async (tx) => {
			const agent = await tx.doc(AgentDoc, bot.root.id);
			if (Array.isArray(agent.extensions)) {
				if (!agent.extensions.includes(extName)) agent.extensions.push(extName);
			} else {
				const added = new Set(agent.extensions?.add ?? []);
				added.add(extName);
				agent.extensions = { ...(agent.extensions ?? {}), add: [...added] };
			}
		}, ctx);

		// compactTaskApiCatalog must handle a pending namespace cleanly within maxChars.
		const agent = await bot.root.agent(ctx);
		const catalog = compactTaskApiCatalog(agent, undefined, 1_500);
		assert.ok(catalog === undefined || catalog.length <= 1_500);

		// Unrelated tool (`memory`) runs immediately while `slow-mcp` is connecting.
		bot.faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("memory", { action: "add", scope: "bot", text: "pending-ok" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Unrelated tool finished."),
		]);
		await (await bot.root.submit({ type: "input", content: "Save a note" }, ctx)).wait(ctx);

		releaseMcp();
		await installPromise;
		const status = bot.connectors.status("pi").find((s) => s.server === "slow-mcp");
		assert.equal(
			status?.state,
			"unavailable",
			"failed connector must record unavailable state, not stay pending",
		);
	} finally {
		releaseMcp();
		await bot.close();
		await new Promise<void>((resolve) => slowServer.close(() => resolve()));
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Eval 2A-2: non-blocking connectorRestoreWaitMs avoids head-of-line blocking, deadlock on setBotConnectors, and hung close()", async () => {
	const connDir = tempDir("pibot-eval-2a2-");
	let hangMcp = false;
	const makeMcpHandler = (name: string, shouldHang: () => boolean) =>
		http.createServer((req, res) => {
			if (shouldHang()) return;
			const chunks: Buffer[] = [];
			req.on("data", (chunk) => chunks.push(chunk as Buffer));
			req.on("end", () => {
				let body: { id?: unknown; method?: string } = {};
				try {
					body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
						id?: unknown;
						method?: string;
					};
				} catch {
					// ignore
				}
				res.writeHead(200, { "content-type": "application/json" });
				if (body.method === "initialize") {
					res.end(
						JSON.stringify({
							jsonrpc: "2.0",
							id: body.id,
							result: {
								protocolVersion: "2025-03-26",
								capabilities: { tools: {} },
								serverInfo: { name, version: "1" },
							},
						}),
					);
				} else if (body.method === "tools/list") {
					res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [] } }));
				} else {
					res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
				}
			});
		});
	const hungServer = makeMcpHandler("hung-mcp", () => hangMcp);
	const healthyServer = makeMcpHandler("healthy-mcp", () => false);
	await new Promise<void>((resolve) => hungServer.listen(0, "127.0.0.1", resolve));
	await new Promise<void>((resolve) => healthyServer.listen(0, "127.0.0.1", resolve));
	const hungAddr = hungServer.address();
	const healthyAddr = healthyServer.address();
	assert.ok(hungAddr && typeof hungAddr === "object");
	assert.ok(healthyAddr && typeof healthyAddr === "object");
	const servers = [
		{ name: "hung-mcp", url: `http://127.0.0.1:${hungAddr.port}/mcp` },
		{ name: "healthy-mcp", url: `http://127.0.0.1:${healthyAddr.port}/mcp` },
	];
	try {
		const setup = await openFauxBot(connDir, {
			connectors: { servers, requestTimeoutMs: 2_000, retryDelaysMs: [] },
		});
		try {
			await setBotConnectors(setup, "pi", [
				{ server: "hung-mcp", tools: {} },
				{ server: "healthy-mcp", tools: {} },
			]);
		} finally {
			await setup.close();
		}
		hangMcp = true;

		const startMs = Date.now();
		const bot = await openFauxBot(connDir, {
			connectorRestoreWaitMs: 250,
			connectors: { servers, requestTimeoutMs: 5_000, retryDelaysMs: [] },
			responses: [
				fauxAssistantMessage(
					[fauxToolCall("memory", { action: "add", scope: "bot", text: "fast-start" })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Unrelated tool ran immediately."),
			],
		});
		const openElapsedMs = Date.now() - startMs;
		try {
			assert.ok(
				openElapsedMs < 1_500,
				`openBotHarness with connectorRestoreWaitMs: 250 must not wait for hung MCP (took ${openElapsedMs}ms)`,
			);
			const healthyStatus = bot.connectors.status("pi").find((s) => s.server === "healthy-mcp");
			assert.equal(
				healthyStatus?.state,
				"ready",
				"healthy-mcp must not be head-of-line blocked by hung-mcp on the same bot",
			);
			await (await bot.root.submit({ type: "input", content: "Save note" }, ctx)).wait(ctx);

			// Removing hung-mcp via setBotConnectors must succeed immediately (withBotLock not held across handshake).
			const mutateStart = Date.now();
			await setBotConnectors(bot, "pi", [{ server: "healthy-mcp", tools: {} }]);
			const mutateElapsed = Date.now() - mutateStart;
			assert.ok(
				mutateElapsed < 1_000,
				`setBotConnectors must not block behind hung restore (took ${mutateElapsed}ms)`,
			);
		} finally {
			const closeStartMs = Date.now();
			await bot.close();
			const closeElapsedMs = Date.now() - closeStartMs;
			assert.ok(
				closeElapsedMs < 2_500,
				`bot.close() must abort in-flight MCP restore without hanging (took ${closeElapsedMs}ms)`,
			);
		}
	} finally {
		hungServer.closeAllConnections?.();
		hungServer.close();
		healthyServer.closeAllConnections?.();
		healthyServer.close();
		rmSync(connDir, { recursive: true, force: true });
	}
});

test("Eval 2A-3: pi-images fits top-level tool images via createFitImagesExtension and fires onImagesDropped after idle", async () => {
	const dir = tempDir("pibot-eval-2a3-");
	let droppedCount = 0;
	const imgTool = defineExtension({
		name: "test-img-tool",
		tools: [
			defineTool({
				name: "emit_test_images",
				description: "Emit one valid JPEG and one corrupt image.",
				parameters: obj({}),
				replay: "safe",
				execute: async () => ({
					output: [
						{ type: "image", mimeType: "image/jpeg", data: MINIMAL_JPEG_B64 },
						{
							type: "image",
							mimeType: "image/png",
							data: Buffer.from("not-a-valid-png").toString("base64"),
						},
					],
				}),
			}),
		],
	});
	const bot = await openFauxBot(dir, {
		extensions: [imgTool],
		onImagesDropped: () => {
			droppedCount += 1;
		},
		responses: [
			fauxAssistantMessage([fauxToolCall("emit_test_images", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("Processed images."),
		],
	});
	try {
		await (await bot.root.submit({ type: "input", content: "Emit images" }, ctx)).wait(ctx);
		const entries = (await bot.root.entries({ order: "descending" }, 10, undefined, ctx)).items;
		const toolEntry = entries.find((e) => ToolResultEntry.is(e));
		assert.ok(toolEntry && ToolResultEntry.is(toolEntry), "expected tool result entry");
		const rawContent = toolEntry.model?.[0]?.content;
		assert.ok(Array.isArray(rawContent), "expected array content on tool result");
		const images = rawContent.filter((c) => c.type === "image");
		const texts = rawContent.filter((c) => c.type === "text");
		assert.equal(images.length, 1, "valid JPEG survives createFitImagesExtension");
		assert.equal(images[0]?.mimeType, "image/jpeg");
		assert.ok(texts.length >= 1, "corrupt image must be replaced with an omission note");

		// Wait past idleMs (1_000ms) for `pi-images` WASM instance release callback.
		const deadline = Date.now() + 3_500;
		while (droppedCount === 0 && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 100));
		}
		assert.ok(droppedCount >= 1, "expected onImagesDropped to fire after idle timeout");
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
