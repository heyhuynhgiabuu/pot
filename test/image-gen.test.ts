// Tests for `generate_image` (src/core/image-gen.ts): pi-ai image providers, direct Google Gemini and OpenAI
// REST adapters, symlink-safe workspace reads/writes, sniffFile format enforcement, 5 MiB cap, 4-image per-run cap
// (sequential and parallel), context/computer/helper/job/routine blocks, spend-limit gates, zero-total usage
// recording, SQLite restart safety (`replay: "unsafe"`), and `entryDtos` projection validation.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ImageModel, Provider, ToolResultMessage } from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import { createBot, ensureRoomConversation } from "../src/core/bots.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import {
	GENERATED_DIR,
	IMAGE_GEN_INPUT_MAX_BYTES,
	IMAGE_GEN_MAX_BYTES,
} from "../src/core/image-gen.ts";
import { createBotModels } from "../src/core/models.ts";
import { setPermissions } from "../src/core/permissions-store.ts";
import { ASK_ENTRY_KIND } from "../src/core/team.ts";
import { messageText } from "../src/core/text.ts";
import { SPEND_LIMIT_ENTRY_KIND, WEEKLY_LIMIT_ENTRY_KIND } from "../src/core/usage.ts";
import { entryDtos } from "../src/web/dto.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;

// Minimal valid 1x1 PNG bytes.
const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);
const TINY_PNG_B64 = TINY_PNG.toString("base64");
const TEST_GOOGLE_KEY = "AIzaTestFakeKey-DO-NOT-LEAK-987654";
const TEST_OPENAI_KEY = "sk-test-fake-openai-key-DO-NOT-LEAK-123456";

async function withDir(fn: (dataDir: string) => Promise<void>) {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-image-gen-"));
	try {
		await fn(dataDir);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
}

async function openHarness(
	dataDir: string,
	options: {
		fetch?: typeof globalThis.fetch;
		afterOpen?: (fullPath: string) => Promise<void> | void;
		oauthChat?: boolean;
		setupModels?: (
			models: ReturnType<typeof createBotModels>,
			credentials: ReturnType<typeof fileCredentialStore>,
		) => Promise<void>;
	} = {},
) {
	const credentials = fileCredentialStore(`${dataDir}/state/model-auth.json`);
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const models = createBotModels(credentials, {
		authContext: { env: async () => undefined, fileExists: async () => false },
	});
	if (options.oauthChat) {
		await credentials.modify(FAUX_PROVIDER, async () => ({
			type: "oauth",
			access: "tok",
			refresh: "ref",
			expires: Date.now() + 3_600_000,
		}));
		const wrapped: Provider = {
			...faux.provider,
			auth: {
				oauth: {
					name: "OAuth",
					isSubscription: true,
					login: async () => ({
						type: "oauth",
						access: "tok",
						refresh: "ref",
						expires: Date.now() + 3_600_000,
					}),
					refresh: async (credential) => credential,
					toAuth: async (credential) => ({ apiKey: credential.access }),
				},
			},
		};
		models.setProvider(wrapped);
	} else {
		models.setProvider(faux.provider);
	}
	if (options.setupModels) await options.setupModels(models, credentials);
	let tick = 0;
	const bot = await openBotHarness({
		models,
		dataDir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
		now: () => Date.UTC(2026, 11, 22, 10, 0, 0) + tick++ * 1000,
		imageGen: {
			...(options.fetch ? { fetch: options.fetch } : {}),
			...(options.afterOpen ? { afterOpen: options.afterOpen } : {}),
			rand: () => "ab12",
		},
	});
	return { bot, faux, models, credentials };
}

const ask = async (conversation: Conversation, content: string, requestId: string) =>
	(await conversation.submit({ type: "input", content, requestId }, ctx)).wait(ctx);

async function toolResults(conversation: Conversation) {
	const page = await conversation.commit(
		(tx) => tx.scanEntries({ conversationId: conversation.id }, 100, undefined),
		ctx,
	);
	return page.items
		.filter((entry) => ToolResultEntry.is(entry))
		.reverse()
		.flatMap((entry) => {
			const message = entry.model?.[0];
			return message?.role === "toolResult"
				? [{ entry, message: message as ToolResultMessage }]
				: [];
		});
}

function makeFakePiImageProvider(options: {
	id: string;
	modelId: string;
	onCall?: () => void;
	cost?: number;
	input?: number;
	output?: number;
	mimeType?: string;
	data?: string;
}) {
	const model: ImageModel<"pi-image"> = {
		id: options.modelId,
		name: options.modelId,
		api: "pi-image",
		provider: options.id,
		type: "image",
		baseUrl: "https://images.example.test",
		input: ["text", "image"],
		output: ["image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	return createProvider({
		id: options.id,
		name: options.id,
		auth: {
			apiKey: {
				name: "Key",
				resolve: async () => ({ auth: { apiKey: "fake-pi-key" } }),
			},
		},
		models: [model],
		images: {
			"pi-image": {
				generateImages: async () => {
					options.onCall?.();
					return {
						api: "pi-image",
						provider: options.id,
						model: options.modelId,
						output: [
							{
								type: "image",
								mimeType: options.mimeType ?? "image/png",
								data: options.data ?? TINY_PNG_B64,
							},
						],
						usage: {
							input: options.input ?? 10,
							output: options.output ?? 20,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: (options.input ?? 10) + (options.output ?? 20),
							cost: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								total: options.cost ?? 0.04,
							},
						},
						stopReason: "stop",
						timestamp: Date.now(),
					};
				},
			},
		},
	});
}

test("pi-ai image provider loops sequentially for count > 1, saves to generated/, and records usage", async () => {
	await withDir(async (dataDir) => {
		let calls = 0;
		const { bot, faux } = await openHarness(dataDir, {
			setupModels: async (models) => {
				models.setProvider(
					makeFakePiImageProvider({
						id: "openrouter",
						modelId: "google/gemini-3.1-flash-image",
						onCall: () => {
							calls += 1;
						},
						cost: 0.05,
					}),
				);
			},
		});
		try {
			faux.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("generate_image", { prompt: "two tiny cats", count: 2 })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Here are your images."),
			]);
			assert.equal((await ask(bot.root, "make 2 cats", "img:pi-2")).status, "done");
			assert.equal(calls, 2);

			const results = await toolResults(bot.root);
			const last = results.at(-1);
			assert.ok(last?.message);
			assert.equal(last.message.isError, false);
			const details = last.message.details as {
				generatedImages: { path: string; name: string; size: number }[];
			};
			assert.equal(details.generatedImages.length, 2);
			for (const img of details.generatedImages) {
				assert.match(img.path, /^generated\/[A-Za-z0-9._-]+\.png$/);
				const disk = readFileSync(path.join(bot.workspaceFor("pi"), img.path));
				assert.deepEqual(disk, TINY_PNG);
			}
			const report = await bot.usage.report();
			const entry = report.byModel.find((m) => m.provider === "openrouter");
			assert.ok(entry);
			assert.equal(entry.calls, 2);
			assert.ok(Math.abs(entry.cost - 0.1) < 1e-6);

			const dtos = entryDtos([last.entry]);
			assert.equal(dtos[0]?.kind, "tool");
			assert.equal(dtos[0]?.images?.length, 2);
		} finally {
			await bot.close().catch(() => {});
		}
	});
});

test("direct Google Gemini uses x-goog-api-key header, records zero-cost usage, handles safety blocks, and redacts secrets", async () => {
	await withDir(async (dataDir) => {
		const seen: Array<{ url: string; headers: Headers; body: unknown }> = [];
		let mode: "ok" | "block" | "error" = "ok";
		const fakeFetch: typeof globalThis.fetch = async (input, init) => {
			const url = String(input);
			const headers = new Headers(init?.headers);
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			seen.push({ url, headers, body });
			if (mode === "block") {
				return new Response(JSON.stringify({ promptFeedback: { blockReason: "SAFETY" } }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (mode === "error") {
				return new Response(
					JSON.stringify({ error: { message: `Denied for key ${TEST_GOOGLE_KEY}` } }),
					{ status: 403, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(
				JSON.stringify({
					candidates: [
						{
							finishReason: "STOP",
							content: {
								parts: [{ inlineData: { mimeType: "image/png", data: TINY_PNG_B64 } }],
							},
						},
					],
					usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 24 },
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		};

		const { bot, faux } = await openHarness(dataDir, {
			fetch: fakeFetch,
			setupModels: async (_models, credentials) => {
				await credentials.modify("google", async () => ({
					type: "api_key",
					key: TEST_GOOGLE_KEY,
				}));
			},
		});
		try {
			faux.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("generate_image", { prompt: "a blue pot", aspect_ratio: "16:9" })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Done."),
			]);
			assert.equal((await ask(bot.root, "draw a blue pot", "img:google-ok")).status, "done");
			assert.equal(seen.length, 1);
			assert.match(seen[0]?.url ?? "", /\/models\/gemini-3\.1-flash-image:generateContent$/);
			assert.equal((seen[0]?.url ?? "").includes(TEST_GOOGLE_KEY), false);
			assert.equal(seen[0]?.headers.get("x-goog-api-key"), TEST_GOOGLE_KEY);
			assert.deepEqual((seen[0]?.body as { generationConfig?: unknown })?.generationConfig, {
				responseModalities: ["TEXT", "IMAGE"],
				imageConfig: { aspectRatio: "16:9" },
			});

			const report = await bot.usage.report();
			const googleUsage = report.byModel.find((m) => m.provider === "google");
			assert.ok(googleUsage);
			assert.equal(googleUsage.calls, 1);
			assert.equal(googleUsage.input, 12);
			assert.equal(googleUsage.output, 24);

			mode = "block";
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("generate_image", { prompt: "blocked prompt" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Blocked."),
			]);
			assert.equal((await ask(bot.root, "blocked", "img:google-block")).status, "done");
			const blockedResult = (await toolResults(bot.root)).at(-1);
			assert.equal(blockedResult?.message?.isError, true);
			assert.match(messageText(blockedResult?.message), /SAFETY/);

			mode = "error";
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("generate_image", { prompt: "oops" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Failed."),
			]);
			assert.equal((await ask(bot.root, "oops", "img:google-err")).status, "done");
			const errResult = (await toolResults(bot.root)).at(-1);
			assert.equal(errResult?.message?.isError, true);
			assert.equal(messageText(errResult?.message).includes(TEST_GOOGLE_KEY), false);
			assert.match(messageText(errResult?.message), /\[redacted\]/);
			const reportAfterErr = await bot.usage.report();
			const googleUsageAfterErr = reportAfterErr.byModel.find((m) => m.provider === "google");
			assert.equal(googleUsageAfterErr?.calls, 1);
		} finally {
			await bot.close().catch(() => {});
		}
	});
});

test("direct OpenAI supports generations aspect mapping, multipart edits, secret redaction, and rejects OAuth", async () => {
	await withDir(async (dataDir) => {
		const seen: Array<{
			url: string;
			auth: string | null;
			json?: Record<string, unknown>;
			form?: FormData;
		}> = [];
		let fail = false;
		const fakeFetch: typeof globalThis.fetch = async (input, init) => {
			const url = String(input);
			const headers = new Headers(init?.headers);
			const auth = headers.get("authorization");
			if (init?.body instanceof FormData) {
				seen.push({ url, auth, form: init.body });
			} else if (typeof init?.body === "string") {
				seen.push({ url, auth, json: JSON.parse(init.body) as Record<string, unknown> });
			}
			if (fail) {
				return new Response(
					JSON.stringify({ error: { message: `Invalid token ${TEST_OPENAI_KEY}` } }),
					{ status: 401, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(
				JSON.stringify({
					data: [{ b64_json: TINY_PNG_B64 }],
					usage: { input_tokens: 5, output_tokens: 15 },
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		};

		const { bot, faux, credentials } = await openHarness(dataDir, {
			fetch: fakeFetch,
			setupModels: async (_models, creds) => {
				await creds.modify("openai", async () => ({
					type: "api_key",
					key: TEST_OPENAI_KEY,
				}));
			},
		});
		try {
			// Write a reference image inside workspace.
			const ws = bot.workspaceFor("pi");
			mkdirSync(path.join(ws, "uploads"), { recursive: true });
			writeFileSync(path.join(ws, "uploads/ref.png"), TINY_PNG);

			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("generate_image", {
							prompt: "wide mountain",
							aspect_ratio: "16:9",
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Generated."),
			]);
			assert.equal((await ask(bot.root, "wide", "img:oai-gen")).status, "done");
			assert.match(seen[0]?.url ?? "", /\/images\/generations$/);
			assert.equal(seen[0]?.auth, `Bearer ${TEST_OPENAI_KEY}`);
			assert.equal(seen[0]?.json?.model, "gpt-image-2.6-flare");
			assert.equal(seen[0]?.json?.size, "1536x1024");
			assert.equal(seen[0]?.json?.output_format, "png");
			assert.equal("response_format" in (seen[0]?.json ?? {}), false);

			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("generate_image", {
							prompt: "turn sky sunset",
							aspect_ratio: "9:16",
							input_paths: ["uploads/ref.png"],
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Edited."),
			]);
			assert.equal((await ask(bot.root, "edit", "img:oai-edit")).status, "done");
			assert.match(seen[1]?.url ?? "", /\/images\/edits$/);
			assert.ok(seen[1]?.form instanceof FormData);
			assert.equal(seen[1]?.form?.get("size"), "1024x1536");
			assert.ok(seen[1]?.form?.get("image") instanceof Blob);

			fail = true;
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("generate_image", { prompt: "fail" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Err."),
			]);
			assert.equal((await ask(bot.root, "fail", "img:oai-err")).status, "done");
			const errResult = (await toolResults(bot.root)).at(-1);
			assert.equal(errResult?.message?.isError, true);
			assert.equal(messageText(errResult?.message).includes(TEST_OPENAI_KEY), false);

			// Invalid model ID injection rejected.
			faux.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("generate_image", { prompt: "bad", model: "google/../secret" })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Rejected."),
			]);
			assert.equal((await ask(bot.root, "bad", "img:bad-model")).status, "done");
			const badResult = (await toolResults(bot.root)).at(-1);
			assert.equal(badResult?.message?.isError, true);
			assert.match(messageText(badResult?.message), /not available/);

			// Switching OpenAI to OAuth disables generate_image.
			await credentials.modify("openai", async () => ({
				type: "oauth",
				access: "oauth-tok",
				refresh: "oauth-ref",
				expires: Date.now() + 60_000,
			}));
			assert.equal(await bot.refreshImageTools(), false);
		} finally {
			await bot.close().catch(() => {});
		}
	});
});

test("rejects spoofed SVG/HTML outputs, oversized outputs, symlinked generated dir, TOCTOU swap, and unsafe input_paths", async () => {
	await withDir(async (dataDir) => {
		let payload = Buffer.from("<svg><script>alert(1)</script></svg>", "utf8").toString("base64");
		let swapAfterOpen = false;
		const outside = path.join(dataDir, "outside");
		mkdirSync(outside, { recursive: true });
		const { bot, faux } = await openHarness(dataDir, {
			afterOpen: (fullPath) => {
				if (!swapAfterOpen) return;
				rmSync(fullPath, { force: true });
				const victim = path.join(outside, "victim.png");
				writeFileSync(victim, TINY_PNG);
				symlinkSync(victim, fullPath);
			},
			setupModels: async (models) => {
				models.setProvider(
					createProvider({
						id: "openrouter",
						name: "openrouter",
						auth: { apiKey: { name: "Key", resolve: async () => ({ auth: { apiKey: "k" } }) } },
						models: [
							{
								id: "google/gemini-3.1-flash-image",
								name: "g",
								api: "pi-image",
								provider: "openrouter",
								type: "image",
								baseUrl: "https://x.test",
								input: ["text", "image"],
								output: ["image"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							},
						],
						images: {
							"pi-image": {
								generateImages: async () => ({
									api: "pi-image",
									provider: "openrouter",
									model: "google/gemini-3.1-flash-image",
									output: [{ type: "image", mimeType: "image/png", data: payload }],
									stopReason: "stop",
									timestamp: Date.now(),
								}),
							},
						},
					}),
				);
			},
		});
		try {
			const ws = bot.workspaceFor("pi");
			mkdirSync(path.join(ws, "uploads"), { recursive: true });
			writeFileSync(path.join(ws, "uploads/not-img.png"), "<svg></svg>");
			writeFileSync(
				path.join(ws, "uploads/too-big.png"),
				Buffer.concat([TINY_PNG, Buffer.alloc(IMAGE_GEN_INPUT_MAX_BYTES)]),
			);
			const extFile = path.join(outside, "secret.png");
			writeFileSync(extFile, TINY_PNG);
			symlinkSync(extFile, path.join(ws, "uploads/escape.png"));

			// 1. Spoofed SVG output rejected.
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("generate_image", { prompt: "svg" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Refused."),
			]);
			assert.equal((await ask(bot.root, "svg", "sec:svg")).status, "done");
			assert.equal((await toolResults(bot.root)).at(-1)?.message?.isError, true);

			// 2. Oversized > 5 MiB output rejected.
			payload = Buffer.concat([TINY_PNG, Buffer.alloc(IMAGE_GEN_MAX_BYTES)]).toString("base64");
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("generate_image", { prompt: "huge" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Refused."),
			]);
			assert.equal((await ask(bot.root, "huge", "sec:huge")).status, "done");
			assert.match(messageText((await toolResults(bot.root)).at(-1)?.message), /inline limit/);

			// 3. Unsafe input_paths rejected.
			payload = TINY_PNG_B64;
			for (const [label, badPath] of [
				["traversal", "../outside/secret.png"],
				["symlink", "uploads/escape.png"],
				["spoofed-input", "uploads/not-img.png"],
				["huge-input", "uploads/too-big.png"],
			] as const) {
				faux.setResponses([
					fauxAssistantMessage(
						[fauxToolCall("generate_image", { prompt: "edit", input_paths: [badPath] })],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("Refused."),
				]);
				assert.equal((await ask(bot.root, label, `sec:${label}`)).status, "done");
				assert.equal((await toolResults(bot.root)).at(-1)?.message?.isError, true, label);
			}

			// 4. Symlinked generated/ directory refused.
			symlinkSync(outside, path.join(ws, GENERATED_DIR));
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("generate_image", { prompt: "symdir" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Refused."),
			]);
			assert.equal((await ask(bot.root, "symdir", "sec:symdir")).status, "done");
			assert.equal((await toolResults(bot.root)).at(-1)?.message?.isError, true);
			rmSync(path.join(ws, GENERATED_DIR));

			// 5. TOCTOU swap after open refused.
			swapAfterOpen = true;
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("generate_image", { prompt: "toctou" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Refused."),
			]);
			assert.equal((await ask(bot.root, "toctou", "sec:toctou")).status, "done");
			assert.equal((await toolResults(bot.root)).at(-1)?.message?.isError, true);
		} finally {
			await bot.close().catch(() => {});
		}
	});
});

test("enforces 4-image per-run cap (sequential and parallel), context/computer/helper/job-wake blocks, and spend limits", async () => {
	await withDir(async (dataDir) => {
		let calls = 0;
		const { bot, faux } = await openHarness(dataDir, {
			oauthChat: true,
			setupModels: async (models) => {
				models.setProvider(
					makeFakePiImageProvider({
						id: "openrouter",
						modelId: "google/gemini-3.1-flash-image",
						onCall: () => {
							calls += 1;
						},
						cost: 1.0,
					}),
				);
			},
		});
		try {
			// 1. Parallel tool calls asking 3 + 3 in one turn: only one batch runs, total <= 4.
			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("generate_image", { prompt: "batch a", count: 3 }),
						fauxToolCall("generate_image", { prompt: "batch b", count: 3 }),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Done."),
			]);
			assert.equal((await ask(bot.root, "parallel", "cap:parallel")).status, "done");
			assert.equal(calls, 3);
			const parallelResults = (await toolResults(bot.root)).slice(0, 2);
			assert.equal(parallelResults.filter((r) => !r.message?.isError).length, 1);
			assert.equal(parallelResults.filter((r) => r.message?.isError).length, 1);

			// 2. Sequential call exceeding 4 in the same run is blocked.
			calls = 0;
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("generate_image", { prompt: "first 2", count: 2 })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage([fauxToolCall("generate_image", { prompt: "next 3", count: 3 })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Stopped at cap."),
			]);
			assert.equal((await ask(bot.root, "seq", "cap:seq")).status, "done");
			assert.equal(calls, 2);
			assert.match(messageText((await toolResults(bot.root)).at(-1)?.message), /limit reached/i);

			// 3. Helper / ask turn blocked by beforeTool.
			calls = 0;
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("generate_image", { prompt: "from helper" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Blocked."),
			]);
			await (
				await bot.root.submit(
					{
						type: "input",
						content: "helper message",
						entry: { kind: ASK_ENTRY_KIND, data: { from: "scout", text: "draw" } },
						requestId: "cap:ask",
					},
					ctx,
				)
			).wait(ctx);
			assert.equal(calls, 0);
			assert.equal((await toolResults(bot.root)).at(-1)?.message?.isError, true);

			// 4. Job-wake turn blocked by beforeTool.
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("generate_image", { prompt: "from wake" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Blocked."),
			]);
			await (
				await bot.root.submit(
					{
						type: "input",
						content: "job wake",
						entry: {
							kind: "pibot.job-wake",
							data: { jobIds: ["j1"], title: "t", status: "done", at: 1 },
						},
						requestId: "cap:wake",
					},
					ctx,
				)
			).wait(ctx);
			assert.equal(calls, 0);

			// 5. Room conversation blocked by beforeTool (and hidden from tools).
			await createBot(bot.harness, { slug: "scout", role: "Scout." });
			const roomId = await bot.harness.commit((tx) => ensureRoomConversation(tx, "pi", "r1"), ctx);
			assert.ok(roomId !== undefined);
			const roomConv = await bot.harness.conversation(roomId, ctx);
			assert.ok(roomConv);
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("generate_image", { prompt: "room img" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Blocked."),
			]);
			assert.equal((await ask(roomConv, "room", "cap:room")).status, "done");
			assert.equal(calls, 0);

			// 6. Computer=Never blocks generate_image.
			await setPermissions(bot.harness, { computer: "never" });
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("generate_image", { prompt: "never img" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Blocked."),
			]);
			assert.equal((await ask(bot.root, "never", "cap:never")).status, "done");
			assert.equal(calls, 0);
			await setPermissions(bot.harness, { computer: "allow" });

			// 7. Spend limit blocks BEFORE calling provider and posts limit card.
			await bot.usage.setLimit(5.0);
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("generate_image", { prompt: "over budget" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Limit reached."),
			]);
			assert.equal((await ask(bot.root, "budget", "cap:monthly")).status, "done");
			assert.equal(calls, 0);
			const entriesAfterMonthly = await bot.root.commit(
				(tx) => tx.scanEntries({ conversationId: bot.root.id }, 100, undefined),
				ctx,
			);
			assert.ok(entriesAfterMonthly.items.some((e) => e.kind === SPEND_LIMIT_ENTRY_KIND));

			await bot.usage.setLimit(null);
			await bot.usage.setBotLimit("pi", 1.0);
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("generate_image", { prompt: "over weekly" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Weekly limit reached."),
			]);
			assert.equal((await ask(bot.root, "weekly", "cap:weekly")).status, "done");
			assert.equal(calls, 0);
			const entriesAfterWeekly = await bot.root.commit(
				(tx) => tx.scanEntries({ conversationId: bot.root.id }, 100, undefined),
				ctx,
			);
			assert.ok(entriesAfterWeekly.items.some((e) => e.kind === WEEKLY_LIMIT_ENTRY_KIND));
		} finally {
			await bot.close().catch(() => {});
		}
	});
});

test("usage.recordImage records zero-token zero-cost calls and SQLite restart keeps generatedImages + tampered path rejection", async () => {
	await withDir(async (dataDir) => {
		const first = await openHarness(dataDir, {
			setupModels: async (models) => {
				models.setProvider(
					makeFakePiImageProvider({
						id: "openrouter",
						modelId: "google/gemini-3.1-flash-image",
						cost: 0,
						input: 0,
						output: 0,
					}),
				);
			},
		});
		let savedPath = "";
		try {
			first.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("generate_image", { prompt: "persist me" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Saved."),
			]);
			assert.equal((await ask(first.bot.root, "persist", "restart:1")).status, "done");
			const last = (await toolResults(first.bot.root)).at(-1);
			const details = last?.message?.details as {
				generatedImages: { path: string; name: string; size: number }[];
			};
			savedPath = details.generatedImages[0]?.path ?? "";
			assert.match(savedPath, /^generated\/.+\.png$/);

			// Direct zero-token/zero-cost call still counted in usage ledger.
			const report = await first.bot.usage.report();
			const rec = report.byModel.find((m) => m.provider === "openrouter");
			assert.equal(rec?.calls, 1);

			// Tool declares replay: "unsafe".
			const agent = await first.bot.root.agent(ctx);
			const reg = agent.tools.find((t) => t.name === "generate_image");
			assert.equal(reg?.replay, "unsafe");
		} finally {
			await first.bot.close().catch(() => {});
		}

		// Reopen same SQLite file and verify persisted DTO projection.
		const second = await openHarness(dataDir, {
			setupModels: async (models) => {
				models.setProvider(
					makeFakePiImageProvider({
						id: "openrouter",
						modelId: "google/gemini-3.1-flash-image",
						cost: 0,
					}),
				);
			},
		});
		try {
			const page = await second.bot.root.commit(
				(tx) => tx.scanEntries({ conversationId: second.bot.root.id }, 100, undefined),
				ctx,
			);
			const dtos = entryDtos(page.items);
			const imgTool = dtos.find((d) => d.kind === "tool" && d.name === "generate_image");
			assert.ok(imgTool && imgTool.kind === "tool");
			assert.equal(imgTool.images?.[0]?.path, savedPath);

			// Tampered details rejected by entryDtos (including leading dot and mismatched name).
			const tampered = entryDtos([
				{
					id: 999 as never,
					conversationId: second.bot.root.id,
					kind: ToolResultEntry.kind,
					data: {},
					model: [
						{
							role: "toolResult",
							toolCallId: "t1",
							toolName: "generate_image",
							content: [{ type: "text", text: "ok" }],
							details: {
								generatedImages: [
									{ path: "../secret.png", name: "secret.png", size: 10 },
									{ path: "generated/bad.svg", name: "bad.svg", size: 10 },
									{ path: "generated/.hidden.png", name: ".hidden.png", size: 10 },
									{ path: "generated/a.png", name: "evil.png", size: 10 },
									{ path: "generated/ok.png", name: "a/b.png", size: 10 },
									{ path: "generated/huge.png", name: "huge.png", size: IMAGE_GEN_MAX_BYTES + 1 },
								],
							},
							isError: false,
							timestamp: 1,
						},
					],
				},
			]);
			assert.equal(tampered[0]?.kind, "tool");
			assert.equal(tampered[0]?.images, undefined);
		} finally {
			await second.bot.close().catch(() => {});
		}
	});
});

test("enforces reservation across execute/commit gap, mid-loop OAuth switch, non-user entries, and wrapped/oversized bodies", async () => {
	await withDir(async (dataDir) => {
		let calls = 0;
		const { bot, faux, credentials } = await openHarness(dataDir, {
			oauthChat: true,
			setupModels: async (models) => {
				models.setProvider(
					makeFakePiImageProvider({
						id: "openrouter",
						modelId: "google/gemini-3.1-flash-image",
						onCall: () => {
							calls += 1;
						},
						data: TINY_PNG_B64.replace(/(.{16})/g, "$1\n"),
						cost: 0,
					}),
				);
			},
		});
		try {
			// Three parallel count: 2 calls in one turn (6 requested) must produce exactly 4 images (2 succeed, 1 blocked).
			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("generate_image", { prompt: "p1", count: 2 }),
						fauxToolCall("generate_image", { prompt: "p2", count: 2 }),
						fauxToolCall("generate_image", { prompt: "p3", count: 2 }),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Done."),
			]);
			assert.equal((await ask(bot.root, "six", "gap:cap")).status, "done");
			assert.equal(calls, 4);
			const threeResults = (await toolResults(bot.root)).slice(0, 3);
			assert.equal(threeResults.filter((r) => !r.message?.isError).length, 2);
			assert.equal(threeResults.filter((r) => r.message?.isError).length, 1);

			// Reused toolCallId across rounds in the same run must NOT evict a live reservation (1 + 2 + 2 capped at 4).
			calls = 0;
			faux.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("generate_image", { prompt: "round 1", count: 1 }, { id: "call_1" })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage(
					[
						fauxToolCall("generate_image", { prompt: "round 2 a", count: 2 }, { id: "call_1" }),
						fauxToolCall("generate_image", { prompt: "round 2 b", count: 2 }, { id: "call_2" }),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Done."),
			]);
			assert.equal((await ask(bot.root, "reused id", "gap:reuse")).status, "done");
			assert.equal(calls, 3);
			const reuseResults = (await toolResults(bot.root)).slice(-3);
			assert.deepEqual(reuseResults.map((r) => r.message.toolCallId).sort(), [
				"call_1",
				"call_1",
				"call_2",
			]);
			assert.equal(reuseResults.filter((r) => !r.message?.isError).length, 2);
			assert.equal(reuseResults.filter((r) => r.message?.isError).length, 1);
			const reuseCount = reuseResults
				.filter((r) => !r.message.isError)
				.reduce(
					(sum, r) =>
						sum +
						((r.message.details as { generatedImages?: unknown[] } | undefined)?.generatedImages
							?.length ?? 0),
					0,
				);
			assert.equal(reuseCount, 3);

			// Non-user entry kind is rejected by checkAllowed (fail-closed).
			calls = 0;
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("generate_image", { prompt: "non-user" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Blocked."),
			]);
			await (
				await bot.root.submit(
					{
						type: "input",
						content: "synthetic non-user",
						entry: { kind: "pibot.synthetic-non-user", data: {} },
						requestId: "gap:non-user",
					},
					ctx,
				)
			).wait(ctx);
			assert.equal(calls, 0);
			assert.equal((await toolResults(bot.root)).at(-1)?.message?.isError, true);

			// Mid-loop OpenAI credential switch from api_key -> oauth must stop before sending OAuth token.
			await credentials.delete("openrouter");
		} finally {
			await bot.close().catch(() => {});
		}
	});

	await withDir(async (dataDir) => {
		let fetchCalls = 0;
		let switchToOAuth = false;
		let sawOversized = false;
		const { bot, faux, credentials } = await openHarness(dataDir, {
			fetch: async () => {
				fetchCalls += 1;
				if (sawOversized) {
					return new Response("x".repeat(16), {
						status: 200,
						headers: {
							"Content-Type": "application/json",
							"Content-Length": String(100 * 1024 * 1024),
						},
					});
				}
				if (switchToOAuth) {
					await credentials.modify("openai", async () => ({
						type: "oauth",
						access: "secret-oauth-bearer",
						refresh: "r",
						expires: Date.now() + 60_000,
					}));
				}
				return new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			},
			setupModels: async (_models, creds) => {
				await creds.modify("openai", async () => ({ type: "api_key", key: TEST_OPENAI_KEY }));
			},
		});
		try {
			// Oversized declared Content-Length body rejected before parsing.
			sawOversized = true;
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("generate_image", { prompt: "huge json" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Too big."),
			]);
			assert.equal((await ask(bot.root, "huge json", "oai:huge-json")).status, "done");
			assert.match(messageText((await toolResults(bot.root)).at(-1)?.message), /exceeded/);

			// Switch api_key -> oauth after first image inside count: 2 loop.
			sawOversized = false;
			switchToOAuth = true;
			fetchCalls = 0;
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("generate_image", { prompt: "two", count: 2 })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Partial."),
			]);
			assert.equal((await ask(bot.root, "two", "oai:mid-switch")).status, "done");
			assert.equal(fetchCalls, 1);
			const partial = (await toolResults(bot.root)).at(-1);
			assert.equal(partial?.message?.isError, false);
			assert.match(messageText(partial?.message), /API key is not available/i);
		} finally {
			await bot.close().catch(() => {});
		}
	});
});
