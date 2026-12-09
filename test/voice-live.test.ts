// Unit & integration tests for M8 Slice 4 Gemini Live bridge (src/core/voice-live.ts):
// setup payload, durable transcript persistence across restart, audio/barge-in relay, ask_bot_harness
// delegation to a real faux bot turn, spend-limit gate, idle timeout, and secret redaction.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { AssistantEntry, UserEntry } from "@earendil-works/pi-durable";
import { botBySlug, PRIMARY_SLUG } from "../src/core/bots.ts";
import { modelAuthPath } from "../src/core/credentials.ts";
import {
	buildGeminiSetupMessage,
	buildOpenAiRealtimeSession,
	createOpenAiRealtimeCall,
	DEFAULT_GEMINI_LIVE_MODEL,
	discoverGeminiLiveModel,
	type LiveSocketLike,
	persistLiveTurn,
	pickBestLiveModel,
	startLiveVoiceBridge,
	synthesizeVoicePreview,
} from "../src/core/voice-live.ts";
import type { ServerLiveMessage } from "../src/shared/voice-live.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;

function makeFakeUpstream() {
	const sent: string[] = [];
	let openCb: (() => void) | undefined;
	let msgCb: ((data: string) => void) | undefined;
	let closeCb: ((code: number, reason: string) => void) | undefined;
	let errCb: ((error: Error) => void) | undefined;
	let closed = false;
	const socket: LiveSocketLike = {
		send(data: string) {
			sent.push(data);
		},
		close(code = 1000, reason = "") {
			if (closed) return;
			closed = true;
			closeCb?.(code, reason);
		},
		onOpen(cb) {
			openCb = cb;
		},
		onMessage(cb) {
			msgCb = cb;
		},
		onClose(cb) {
			closeCb = cb;
		},
		onError(cb) {
			errCb = cb;
		},
	};
	return {
		socket,
		sent,
		triggerOpen: () => openCb?.(),
		emitServer: (payload: unknown) => msgCb?.(JSON.stringify(payload)),
		triggerError: (err: Error) => errCb?.(err),
		isClosed: () => closed,
	};
}

test("buildGeminiSetupMessage sanitizes bot metadata, includes voice & ask_bot_harness, and forbids voice approvals", () => {
	const msg = buildGeminiSetupMessage({
		botName: "Scout\n<script>",
		botRole: "Research helper",
		recentContext: ["User: Check my calendar"],
		voice: "Kore",
		lang: "vi",
		model: "models/gemini-2.5-flash-native-audio-preview",
	});
	const setup = msg.setup as Record<string, unknown>;
	assert.equal(setup.model, "models/gemini-2.5-flash-native-audio-preview");
	const gen = setup.generationConfig as {
		responseModalities: string[];
		thinkingConfig?: { thinkingBudget: number };
		speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: string } } };
	};
	assert.deepEqual(gen.responseModalities, ["AUDIO"]);
	assert.equal(gen.thinkingConfig?.thinkingBudget, 0);
	assert.equal(gen.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Kore");
	const vad = (
		setup.realtimeInputConfig as {
			automaticActivityDetection?: {
				startOfSpeechSensitivity?: string;
				endOfSpeechSensitivity?: string;
				prefixPaddingMs?: number;
				silenceDurationMs?: number;
			};
		}
	)?.automaticActivityDetection;
	assert.equal(vad?.startOfSpeechSensitivity, "START_SENSITIVITY_LOW");
	assert.equal(vad?.endOfSpeechSensitivity, "END_SENSITIVITY_HIGH");
	assert.equal(vad?.prefixPaddingMs, 150);
	assert.equal(vad?.silenceDurationMs, 350);
	const sysText = (setup.systemInstruction as { parts: { text: string }[] }).parts[0]
		?.text as string;
	assert.match(sysText, /Scout/);
	assert.doesNotMatch(sysText, /\n<script>/);
	assert.match(sysText, /ask_bot_harness/);
	assert.match(sysText, /end_live_voice/);
	assert.match(sysText, /Never claim that an approval card was approved by voice/i);
	const decls = (setup.tools as { functionDeclarations: { name: string }[] }[])[0]
		?.functionDeclarations;
	assert.deepEqual(
		decls?.map((d) => d.name),
		["ask_bot_harness", "end_live_voice"],
	);
});

test("pickBestLiveModel and discoverGeminiLiveModel pick the best bidiGenerateContent model and respect overrides", async () => {
	assert.equal(
		pickBestLiveModel([
			{ name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
			{
				name: "models/gemini-2.0-flash-live-001",
				supportedGenerationMethods: ["bidiGenerateContent"],
			},
			{
				name: "models/gemini-2.5-flash-native-audio-preview-09-2025",
				supportedGenerationMethods: ["bidiGenerateContent"],
			},
			{
				name: "models/gemini-2.5-flash-native-audio-preview-12-2025",
				supportedGenerationMethods: ["bidiGenerateContent"],
			},
		]),
		"models/gemini-2.5-flash-native-audio-preview-12-2025",
	);

	// Env override wins without calling fetch.
	let fetchCalled = false;
	const overridden = await discoverGeminiLiveModel("key-1", {
		env: { PI_BOT_GEMINI_LIVE_MODEL: "gemini-3.1-flash-live-preview" },
		fetch: async () => {
			fetchCalled = true;
			return new Response("{}", { status: 200 });
		},
	});
	assert.equal(overridden, "models/gemini-3.1-flash-live-preview");
	assert.equal(fetchCalled, false);

	// Discovery sends x-goog-api-key header and returns best bidiGenerateContent model.
	let seenKey = "";
	const discovered = await discoverGeminiLiveModel("key-secret-2", {
		env: {},
		fetch: async (_url, init) => {
			const headers = (init?.headers ?? {}) as Record<string, string>;
			seenKey = headers["x-goog-api-key"] ?? "";
			return new Response(
				JSON.stringify({
					models: [
						{
							name: "models/gemini-2.5-flash-native-audio-preview-12-2025",
							supportedGenerationMethods: ["bidiGenerateContent"],
						},
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		},
	});
	assert.equal(seenKey, "key-secret-2");
	assert.equal(discovered, "models/gemini-2.5-flash-native-audio-preview-12-2025");

	// Upstream error falls back cleanly to DEFAULT_GEMINI_LIVE_MODEL.
	const fallback = await discoverGeminiLiveModel("key-3", {
		env: {},
		fetch: async () => new Response("error", { status: 500 }),
	});
	assert.equal(fallback, DEFAULT_GEMINI_LIVE_MODEL);
});

test("persistLiveTurn writes durable pi.user and pi.assistant entries that survive harness reopen", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-live-persist-"));
	try {
		const bot = await openFauxBot(dir, { exclusive: true });
		const primary = await botBySlug(bot.harness, PRIMARY_SLUG);
		assert.ok(primary);
		await persistLiveTurn(bot, primary.conversationId, {
			userText: "Mấy giờ rồi",
			assistantText: "Hiện tại là 2 giờ chiều.",
			model: "models/gemini-2.5-flash-native-audio-preview",
			at: 1_700_000_000_000,
		});
		await bot.close();

		const reopened = await openFauxBot(dir, { exclusive: true });
		const reopenedPrimary = await botBySlug(reopened.harness, PRIMARY_SLUG);
		assert.ok(reopenedPrimary);
		const conv = await reopened.harness.conversation(reopenedPrimary.conversationId, ctx);
		assert.ok(conv);
		const page = await conv.entries({}, 20, undefined, ctx);
		const userEntries = page.items.filter((e) => UserEntry.is(e));
		const assistantEntries = page.items.filter((e) => AssistantEntry.is(e));
		assert.equal(userEntries.length, 1);
		assert.equal(assistantEntries.length, 1);
		assert.equal(userEntries[0]?.model?.[0]?.content, "Mấy giờ rồi");
		const firstPart = assistantEntries[0]?.model?.[0]?.content?.[0];
		assert.ok(firstPart && typeof firstPart === "object" && firstPart.type === "text");
		assert.equal(firstPart.text, "Hiện tại là 2 giờ chiều.");
		await reopened.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("startLiveVoiceBridge relays audio, handles barge-in, delegates ask_bot_harness to real bot, persists turns, and enforces idle timeout", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-live-bridge-"));
	try {
		const bot = await openFauxBot(dir, {
			exclusive: true,
			responses: [fauxAssistantMessage("You have 2 unread emails from Alice.")],
		});
		writeFileSync(
			modelAuthPath(bot.stateDir),
			JSON.stringify({ google: { type: "api_key", key: "google-secret-live-key" } }),
			{ mode: 0o600 },
		);

		const upstream = makeFakeUpstream();
		const clientMsgs: ServerLiveMessage[] = [];
		let clientMsgCb: ((raw: string | Buffer) => void) | undefined;
		let clientCloseCb: (() => void) | undefined;
		let clientClosed = false;

		const bridge = await startLiveVoiceBridge({
			bot,
			slug: PRIMARY_SLUG,
			voice: "Puck",
			lang: "vi",
			client: {
				sendJson: (msg) => clientMsgs.push(msg),
				onMessage: (cb) => {
					clientMsgCb = cb;
				},
				onClose: (cb) => {
					clientCloseCb = cb;
				},
				close: () => {
					clientClosed = true;
					clientCloseCb?.();
				},
			},
			deps: {
				createUpstreamSocket: ({ apiKey }) => {
					assert.equal(apiKey, "google-secret-live-key");
					return upstream.socket;
				},
				idleTimeoutMs: 60_000,
			},
		});

		upstream.triggerOpen();
		assert.equal(upstream.sent.length, 1);
		const setupSent = JSON.parse(upstream.sent[0] ?? "{}") as { setup?: { model?: string } };
		assert.ok(setupSent.setup?.model);

		upstream.emitServer({ setupComplete: {} });
		assert.equal(clientMsgs[0]?.type, "ready");
		assert.equal(clientMsgs[1]?.type, "state");

		// Client audio chunk forwards to Gemini realtimeInput.audio (not deprecated mediaChunks).
		clientMsgCb?.(JSON.stringify({ type: "audio", data: "AAAA" }));
		const audioFwd = JSON.parse(upstream.sent[1] ?? "{}") as {
			realtimeInput?: { audio?: { mimeType: string; data: string }; mediaChunks?: unknown };
		};
		assert.equal(audioFwd.realtimeInput?.mediaChunks, undefined);
		assert.equal(audioFwd.realtimeInput?.audio?.mimeType, "audio/pcm;rate=16000");
		assert.equal(audioFwd.realtimeInput?.audio?.data, "AAAA");

		// Client audioEnd (Mute) forwards audioStreamEnd: true to flush server VAD immediately.
		clientMsgCb?.(JSON.stringify({ type: "audioEnd" }));
		const audioEndFwd = JSON.parse(upstream.sent[2] ?? "{}") as {
			realtimeInput?: { audioStreamEnd?: boolean };
		};
		assert.equal(audioEndFwd.realtimeInput?.audioStreamEnd, true);

		// Upstream audio + transcriptions + barge-in interrupted.
		upstream.emitServer({
			serverContent: {
				inputTranscription: { text: "Kiểm tra email" },
				outputTranscription: { text: "Để mình kiểm tra nhé." },
				modelTurn: {
					parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "BBBB" } }],
				},
			},
		});
		assert.ok(clientMsgs.some((m) => m.type === "audio" && m.data === "BBBB"));

		upstream.emitServer({ serverContent: { interrupted: true } });
		assert.ok(clientMsgs.some((m) => m.type === "interrupted"));

		// Tool call `ask_bot_harness` executes a real faux bot turn and replies to Gemini.
		upstream.emitServer({
			toolCall: {
				functionCalls: [
					{ id: "tc-1", name: "ask_bot_harness", args: { request: "Check my unread emails" } },
				],
			},
		});
		// Wait for faux bot turn + toolResponse to be sent upstream.
		const deadline = Date.now() + 5000;
		while (Date.now() < deadline && !upstream.sent.some((raw) => raw.includes('"toolResponse"'))) {
			await new Promise((r) => setTimeout(r, 40));
		}
		const toolReplyRaw = upstream.sent.find((raw) => raw.includes('"toolResponse"'));
		assert.ok(toolReplyRaw, "expected toolResponse to be sent upstream");
		const toolReply = JSON.parse(toolReplyRaw) as {
			toolResponse: { functionResponses: { id: string; response: { output: string } }[] };
		};
		assert.equal(toolReply.toolResponse.functionResponses[0]?.id, "tc-1");
		assert.match(
			toolReply.toolResponse.functionResponses[0]?.response.output ?? "",
			/2 unread emails from Alice/,
		);

		// Complete turn persists transcript.
		upstream.emitServer({ serverContent: { turnComplete: true } });
		await new Promise((r) => setTimeout(r, 80));
		bridge.close("done");
		assert.equal(clientClosed, true);
		assert.equal(upstream.isClosed(), true);

		// Idle timeout still fires even if continuous silent audio frames arrive.
		const idleUpstream = makeFakeUpstream();
		const idleMsgs: ServerLiveMessage[] = [];
		let idleClientMsg: ((raw: string | Buffer) => void) | undefined;
		await startLiveVoiceBridge({
			bot,
			slug: PRIMARY_SLUG,
			voice: "Zephyr",
			lang: "vi",
			client: {
				sendJson: (msg) => idleMsgs.push(msg),
				onMessage: (cb) => {
					idleClientMsg = cb;
				},
				onClose: () => {},
				close: () => {},
			},
			deps: {
				createUpstreamSocket: () => idleUpstream.socket,
				idleTimeoutMs: 60,
			},
		});
		idleUpstream.triggerOpen();
		idleUpstream.emitServer({ setupComplete: {} });
		for (let i = 0; i < 4; i += 1) {
			idleClientMsg?.(JSON.stringify({ type: "audio", data: "AAAA" }));
			await new Promise((r) => setTimeout(r, 25));
		}
		assert.ok(idleMsgs.some((m) => m.type === "error" && m.code === "timeout"));

		// Voice-triggered hangup (`end_live_voice`) lets goodbye audio play, closes upstream, and sends `{ type: "ending" }`.
		const endUpstream = makeFakeUpstream();
		const endClientMsgs: ServerLiveMessage[] = [];
		const endBridge = await startLiveVoiceBridge({
			bot,
			slug: PRIMARY_SLUG,
			voice: "Zephyr",
			lang: "vi",
			client: {
				sendJson: (msg) => endClientMsgs.push(msg),
				onMessage: () => {},
				onClose: () => {},
				close: () => {},
			},
			deps: {
				createUpstreamSocket: () => endUpstream.socket,
				idleTimeoutMs: 60_000,
			},
		});
		endUpstream.triggerOpen();
		endUpstream.emitServer({ setupComplete: {} });
		endUpstream.emitServer({
			toolCall: {
				functionCalls: [{ id: "tc-end", name: "end_live_voice", args: { reason: "user asked" } }],
			},
		});
		const endDeadline = Date.now() + 2000;
		while (
			Date.now() < endDeadline &&
			!endUpstream.sent.some((raw) => raw.includes('"end_live_voice"'))
		) {
			await new Promise((r) => setTimeout(r, 20));
		}
		assert.ok(endUpstream.sent.some((raw) => raw.includes('"tc-end"')));
		endUpstream.emitServer({
			serverContent: {
				inputTranscription: { text: "Tắt voice live dùm tao" },
				outputTranscription: { text: "Ok tạm biệt bạn nha!" },
				modelTurn: {
					parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "BYE=" } }],
				},
				turnComplete: true,
			},
		});
		assert.ok(endClientMsgs.some((m) => m.type === "audio" && m.data === "BYE="));
		assert.ok(endClientMsgs.some((m) => m.type === "ending" && m.reason === "ended by voice"));
		assert.equal(
			endClientMsgs.some((m) => m.type === "closed"),
			false,
		);
		assert.equal(endUpstream.isClosed(), true);
		endBridge.close("done");
		await bot.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("synthesizeVoicePreview uses x-goog-api-key header, enforces spend limit, and redacts API key on upstream errors", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-live-preview-"));
	try {
		const bot = await openFauxBot(dir, { exclusive: true });
		writeFileSync(
			modelAuthPath(bot.stateDir),
			JSON.stringify({ google: { type: "api_key", key: "secret-google-preview-key" } }),
			{ mode: 0o600 },
		);

		// Happy path
		let seenHeader = "";
		let seenUrl = "";
		const res = await synthesizeVoicePreview({
			stateDir: bot.stateDir,
			voice: "Zephyr",
			lang: "en",
			deps: {
				fetch: async (url, init) => {
					seenUrl = String(url);
					const headers = init?.headers as Record<string, string>;
					seenHeader = headers["x-goog-api-key"] ?? "";
					return new Response(
						JSON.stringify({
							candidates: [
								{
									content: {
										parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AQID" } }],
									},
								},
							],
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				},
			},
		});
		assert.equal(seenHeader, "secret-google-preview-key");
		assert.ok(!seenUrl.includes("secret-google-preview-key"));
		assert.equal(res.audioBase64, "AQID");
		assert.equal(res.voice, "Zephyr");

		// Spend-limit refusal
		await assert.rejects(
			() =>
				synthesizeVoicePreview({
					stateDir: bot.stateDir,
					voice: "Zephyr",
					usage: { blocksProvider: async () => true },
				}),
			/spend limit/i,
		);

		// Upstream error redacts secret
		await assert.rejects(
			() =>
				synthesizeVoicePreview({
					stateDir: bot.stateDir,
					voice: "Zephyr",
					deps: {
						fetch: async () => new Response("bad key secret-google-preview-key", { status: 403 }),
					},
				}),
			(err: unknown) => {
				assert.ok(err instanceof Error);
				assert.ok(!err.message.includes("secret-google-preview-key"));
				assert.match(err.message, /\[redacted\]/);
				return true;
			},
		);

		await bot.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("startLiveVoiceBridge emits thinking state on inputTranscription before assistant audio", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-live-thinking-"));
	try {
		const bot = await openFauxBot(dir);
		writeFileSync(
			modelAuthPath(bot.stateDir),
			JSON.stringify({ google: { type: "api_key", key: "google-thinking-key" } }),
			{ mode: 0o600 },
		);
		const upstream = makeFakeUpstream();
		const sentToClient: ServerLiveMessage[] = [];
		const handle = await startLiveVoiceBridge({
			bot,
			slug: PRIMARY_SLUG,
			voice: "Zephyr",
			lang: "vi",
			client: {
				sendJson: (msg) => sentToClient.push(msg),
				onMessage: () => {},
				onClose: () => {},
				close: () => {},
			},
			deps: { createUpstreamSocket: () => upstream.socket },
		});
		upstream.triggerOpen();
		upstream.emitServer({ setupComplete: {} });
		upstream.emitServer({ serverContent: { inputTranscription: { text: "Chào bot" } } });
		upstream.emitServer({
			serverContent: {
				modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } }] },
			},
		});
		upstream.emitServer({ serverContent: { turnComplete: true } });

		const states = sentToClient
			.filter((m): m is Extract<ServerLiveMessage, { type: "state" }> => m.type === "state")
			.map((m) => m.state);
		assert.deepEqual(states, ["listening", "thinking", "speaking", "listening"]);

		handle.close("done");
		await bot.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("buildOpenAiRealtimeSession includes semantic_vad, marin voice, language hint, tools, and no-voice-approval rule", () => {
	const session = buildOpenAiRealtimeSession({
		botName: "Scout\n<evil>",
		botRole: "Research helper",
		recentContext: ["User: Hello"],
		voice: "marin",
		lang: "vi",
		model: "gpt-realtime-mini",
	});
	assert.equal(session.type, "realtime");
	assert.equal(session.model, "gpt-realtime-mini");
	assert.match(String(session.instructions), /Scout/);
	assert.doesNotMatch(String(session.instructions), /\n<evil>/);
	assert.match(
		String(session.instructions),
		/Never claim that an approval card was approved by voice/i,
	);
	const audio = session.audio as {
		input: {
			turn_detection: { type: string };
			transcription: { model: string; language?: string };
		};
		output: { voice: string };
	};
	assert.equal(audio.input.turn_detection.type, "semantic_vad");
	assert.equal(audio.input.transcription.model, "gpt-4o-mini-transcribe");
	assert.equal(audio.input.transcription.language, "vi");
	assert.equal(audio.output.voice, "marin");
	const tools = session.tools as { name: string }[];
	assert.deepEqual(
		tools.map((t) => t.name),
		["ask_bot_harness", "end_live_voice"],
	);
});

test("createOpenAiRealtimeCall exchanges SDP via multipart FormData, enforces spend limit, and redacts API key", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-openai-rtc-"));
	try {
		const bot = await openFauxBot(dir);

		// Missing OpenAI key -> unavailable
		await assert.rejects(
			() =>
				createOpenAiRealtimeCall({
					bot,
					slug: PRIMARY_SLUG,
					sdpOffer: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n",
					voice: "marin",
					lang: "auto",
				}),
			/OpenAI API key/i,
		);

		writeFileSync(
			modelAuthPath(bot.stateDir),
			JSON.stringify({ openai: { type: "api_key", key: "sk-secret-openai-live-key" } }),
			{ mode: 0o600 },
		);

		// Invalid SDP rejected
		await assert.rejects(
			() =>
				createOpenAiRealtimeCall({
					bot,
					slug: PRIMARY_SLUG,
					sdpOffer: "not-an-sdp",
					voice: "marin",
					lang: "auto",
				}),
			/Invalid WebRTC SDP/i,
		);

		// Happy path
		let seenAuth = "";
		let seenSdp = "";
		let seenModel = "";
		const answer = await createOpenAiRealtimeCall({
			bot,
			slug: PRIMARY_SLUG,
			sdpOffer: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n",
			voice: "cedar",
			lang: "vi",
			deps: {
				fetch: async (_url, init) => {
					const headers = init?.headers as Record<string, string>;
					seenAuth = headers.Authorization ?? "";
					const form = init?.body as FormData;
					seenSdp = String(form.get("sdp") ?? "");
					const session = JSON.parse(String(form.get("session") ?? "{}")) as { model?: string };
					seenModel = session.model ?? "";
					return new Response("v=0\r\no=openai 2 2 IN IP4 0.0.0.0\r\n", {
						status: 201,
						headers: { "Content-Type": "application/sdp" },
					});
				},
			},
		});
		assert.equal(seenAuth, "Bearer sk-secret-openai-live-key");
		assert.match(seenSdp, /^v=0/);
		assert.equal(seenModel, "gpt-realtime-mini");
		assert.equal(answer.voice, "cedar");
		assert.match(answer.sdp, /^v=0/);

		// Upstream error redacts secret
		await assert.rejects(
			() =>
				createOpenAiRealtimeCall({
					bot,
					slug: PRIMARY_SLUG,
					sdpOffer: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n",
					voice: "marin",
					lang: "auto",
					deps: {
						fetch: async () =>
							new Response("invalid key sk-secret-openai-live-key", { status: 401 }),
					},
				}),
			(err: unknown) => {
				assert.ok(err instanceof Error);
				assert.ok(!err.message.includes("sk-secret-openai-live-key"));
				assert.match(err.message, /\[redacted\]/);
				return true;
			},
		);

		// OpenAI TTS preview happy path + redaction
		const preview = await synthesizeVoicePreview({
			stateDir: bot.stateDir,
			voice: "marin",
			provider: "openai",
			lang: "en",
			deps: {
				fetch: async (_url, init) => {
					const headers = init?.headers as Record<string, string>;
					assert.equal(headers.Authorization, "Bearer sk-secret-openai-live-key");
					return new Response(new Uint8Array([1, 2, 3, 4]), {
						status: 200,
						headers: { "Content-Type": "audio/mpeg" },
					});
				},
			},
		});
		assert.equal(preview.mimeType, "audio/mpeg");
		assert.equal(preview.audioBase64, Buffer.from([1, 2, 3, 4]).toString("base64"));

		// persistLiveTurn with provider: "openai"
		const rec = await botBySlug(bot.harness, PRIMARY_SLUG);
		assert.ok(rec);
		await persistLiveTurn(bot, rec.conversationId, {
			userText: "Hello realtime",
			assistantText: "Hi from OpenAI",
			model: "gpt-realtime-mini",
			provider: "openai",
			at: 1_765_000_000_000,
		});
		const conv = await bot.harness.conversation(rec.conversationId, ctx);
		assert.ok(conv);
		const page = await conv.entries({}, 20, undefined, ctx);
		const assistant = page.items.find((e) => AssistantEntry.is(e));
		assert.ok(assistant);
		const modelMsg = assistant.model?.[0] as { provider?: string; model?: string } | undefined;
		assert.equal(modelMsg?.provider, "openai");
		assert.equal(modelMsg?.model, "gpt-realtime-mini");

		await bot.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
