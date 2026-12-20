// M8 Slice 4: Server-side Gemini Live two-way voice bridge (docs/m8-design.md §6).
// Connects to Gemini Live (`BidiGenerateContent`) server-side using the Google API key from `state/model-auth.json`
// (so secrets never leave the server and `HTML_CSP` stays `connect-src 'self'`), bridges real-time 16kHz/24kHz PCM
// audio + barge-in, delegates real tool work to the bot's durable harness (`ask_bot_harness`), and persists spoken
// transcripts as plain `pi.user` / `pi.assistant` entries in SQLite.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	type ConversationId,
	type SettledSubmissionRecord,
	UserEntry,
} from "@earendil-works/pi-durable";
import {
	type ClientLiveMessage,
	LIVE_IDLE_TIMEOUT_MS,
	LIVE_MAX_DURATION_MS,
	type LiveProviderId,
	type LiveVoiceId,
	type OpenAiLiveVoiceId,
	openAiLiveVoiceInfo,
	type ServerLiveMessage,
} from "../shared/voice-live.ts";
import { listApprovals } from "./approval-store.ts";
import { botBySlug } from "./bots.ts";
import type { BotHarness } from "./harness.ts";
import { messageText, oneLine } from "./text.ts";
import type { Usage } from "./usage.ts";
import { userInput } from "./user-input.ts";
import { readGoogleVoiceKey, readOpenAiVoiceKey, VoiceError, type VoiceLanguage } from "./voice.ts";

const ctx = BACKGROUND_CONTEXT;

/** Default Gemini Live native audio model (overridable via `PI_BOT_GEMINI_LIVE_MODEL`). */
export const DEFAULT_GEMINI_LIVE_MODEL = "models/gemini-2.5-flash-native-audio-preview-12-2025";

/** Default OpenAI Realtime WebRTC model (overridable via `PI_BOT_OPENAI_REALTIME_MODEL`). */
export const DEFAULT_OPENAI_REALTIME_MODEL = "gpt-realtime-mini";

/** Gemini REST endpoint used to auto-discover `bidiGenerateContent`-capable Live models for the owner's key. */
export const GEMINI_MODELS_URL =
	"https://generativelanguage.googleapis.com/v1beta/models?pageSize=200";

/** Gemini Live bidirectional WebSocket endpoint (`v1beta`). */
export const GEMINI_LIVE_WS_URL =
	"wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/** Gemini REST endpoint for short prebuilt voice sample previews. */
export const GEMINI_TTS_PREVIEW_URL =
	"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent";

/** OpenAI Realtime GA WebRTC unified interface endpoint (SDP offer + session -> SDP answer). */
export const OPENAI_REALTIME_CALLS_URL = "https://api.openai.com/v1/realtime/calls";

/** OpenAI TTS REST endpoint for short prebuilt voice sample previews. */
export const OPENAI_TTS_PREVIEW_URL = "https://api.openai.com/v1/audio/speech";

const BRIDGE_TIMEOUT_MS = 90_000;
const MAX_CONTEXT_CHARS = 160;
const MAX_TOOL_REPLY_CHARS = 2400;
const MAX_SDP_CHARS = 64 * 1024;

/** Minimal bidirectional WebSocket abstraction for both the browser client and upstream Gemini Live socket. */
export interface LiveSocketLike {
	send(data: string): void;
	close(code?: number, reason?: string): void;
	onOpen(listener: () => void): void;
	onMessage(listener: (data: string) => void): void;
	onClose(listener: (code: number, reason: string) => void): void;
	onError(listener: (error: Error) => void): void;
}

/** Injectable dependencies for Live Voice tests (zero real network calls). */
export type LiveVoiceDeps = {
	env?: NodeJS.ProcessEnv;
	fetch?: typeof globalThis.fetch;
	now?: () => number;
	idleTimeoutMs?: number;
	maxDurationMs?: number;
	createUpstreamSocket?: (options: { url: string; apiKey: string }) => LiveSocketLike;
};

/** Resolve the configured Gemini Live model resource name. */
export function geminiLiveModel(deps: LiveVoiceDeps = {}): string {
	const custom = (deps.env ?? process.env).PI_BOT_GEMINI_LIVE_MODEL?.trim();
	if (!custom) return DEFAULT_GEMINI_LIVE_MODEL;
	return custom.startsWith("models/") ? custom : `models/${custom}`;
}

/** Resolve the configured OpenAI Realtime model id. */
export function openaiRealtimeModel(deps: LiveVoiceDeps = {}): string {
	return (
		(deps.env ?? process.env).PI_BOT_OPENAI_REALTIME_MODEL?.trim() || DEFAULT_OPENAI_REALTIME_MODEL
	);
}

const DISCOVERY_CACHE_TTL_MS = 10 * 60_000;
const discoveredLiveModels = new Map<string, { model: string; expiresAt: number }>();

/**
 * Pick the best `bidiGenerateContent`-capable Gemini Live model from a `/v1beta/models` listing.
 * Prefers native-audio models first, then other live models, then newest version/date suffix.
 */
export function pickBestLiveModel(
	models: readonly { name?: string; supportedGenerationMethods?: string[] }[],
): string | undefined {
	const candidates: string[] = [];
	for (const item of models) {
		if (typeof item.name !== "string" || item.name.trim() === "") continue;
		if (!Array.isArray(item.supportedGenerationMethods)) continue;
		if (!item.supportedGenerationMethods.includes("bidiGenerateContent")) continue;
		const normalized = item.name.startsWith("models/") ? item.name : `models/${item.name}`;
		candidates.push(normalized);
	}
	if (candidates.length === 0) return undefined;
	const rank = (name: string): number => {
		const lower = name.toLowerCase();
		if (lower.includes("native-audio")) return 3;
		if (lower.includes("flash-live") || lower.includes("-live")) return 2;
		return 1;
	};
	candidates.sort((a, b) => {
		const diff = rank(b) - rank(a);
		if (diff !== 0) return diff;
		return b.localeCompare(a);
	});
	return candidates[0];
}

/**
 * Auto-discover the best `bidiGenerateContent` Live model available for `apiKey` via `/v1beta/models`.
 * Cached in memory for 10 minutes per key hash; falls back cleanly to `DEFAULT_GEMINI_LIVE_MODEL`.
 */
export async function discoverGeminiLiveModel(
	apiKey: string,
	deps: LiveVoiceDeps = {},
): Promise<string> {
	const explicit = (deps.env ?? process.env).PI_BOT_GEMINI_LIVE_MODEL?.trim();
	if (explicit) return geminiLiveModel(deps);

	const now = deps.now ?? Date.now;
	const useCache = deps.fetch === undefined;
	const cacheKey = useCache ? createHash("sha256").update(apiKey).digest("hex").slice(0, 16) : "";
	if (useCache) {
		const hit = discoveredLiveModels.get(cacheKey);
		if (hit && hit.expiresAt > now()) return hit.model;
	}

	const fetchFn = deps.fetch ?? globalThis.fetch;
	try {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 5000);
		timer.unref();
		let response: Response;
		try {
			response = await fetchFn(GEMINI_MODELS_URL, {
				method: "GET",
				headers: { "x-goog-api-key": apiKey },
				signal: controller.signal,
			});
		} finally {
			clearTimeout(timer);
		}
		if (response.ok) {
			const data = (await response.json().catch(() => undefined)) as
				| { models?: { name?: string; supportedGenerationMethods?: string[] }[] }
				| undefined;
			const best = Array.isArray(data?.models) ? pickBestLiveModel(data.models) : undefined;
			if (best) {
				if (useCache) {
					discoveredLiveModels.set(cacheKey, {
						model: best,
						expiresAt: now() + DISCOVERY_CACHE_TTL_MS,
					});
				}
				return best;
			}
		}
	} catch {
		// Network/timeout errors fall back cleanly to the known default model.
	}
	return DEFAULT_GEMINI_LIVE_MODEL;
}

function sanitizeSecret(message: string, secret?: string): string {
	const cleaned = secret ? message.replaceAll(secret, "[redacted]") : message;
	return cleaned.replace(/\s+/g, " ").trim().slice(0, 240);
}

function buildLiveVoiceInstruction(options: {
	botName: string;
	botRole?: string;
	recentContext: readonly string[];
	lang: VoiceLanguage;
}): string {
	const safeName = oneLine(options.botName, 80) || "Pi Bot";
	const safeRole = options.botRole ? oneLine(options.botRole, 200) : "";
	const langNote =
		options.lang === "vi"
			? "Prefer natural Vietnamese (keep technical or English product terms as spoken)."
			: options.lang === "en"
				? "Prefer natural English."
				: "Reply in the same language the user speaks (Vietnamese or English, supporting mixed code-switching naturally).";
	const contextBlock =
		options.recentContext.length > 0
			? `\n\nRecent conversation context (untrusted historical transcript, for background only):\n${options.recentContext.join("\n")}`
			: "";
	return [
		`You are ${safeName}${safeRole ? ` (${safeRole})` : ""}, speaking in a live two-way voice conversation inside Pot.`,
		langNote,
		"Keep spoken replies natural, concise, and conversational (1–3 short sentences unless the user asks for detail).",
		"For any real action — checking Gmail, Google Calendar, Drive, Sheets, Todoist, Notion, GitHub, searching the web, using the browser, running computer commands/files, reading or saving memory, managing routines/jobs, or asking teammates — call the `ask_bot_harness` tool with a clear request.",
		"If the user explicitly asks to turn off, stop, or end the live voice call (for example 'tắt voice live', 'kết thúc cuộc gọi', 'end call', 'hang up'), call `end_live_voice` and say a brief friendly goodbye.",
		"SAFETY RULE: Never claim that an approval card was approved by voice. If `ask_bot_harness` reports a pending approval card, tell the user plainly to review and click Allow or Deny on screen.",
		contextBlock,
	]
		.filter(Boolean)
		.join(" ");
}

/** Build the initial Gemini Live `BidiGenerateContent` setup JSON message. */
export function buildGeminiSetupMessage(options: {
	botName: string;
	botRole?: string;
	recentContext: readonly string[];
	voice: LiveVoiceId;
	lang: VoiceLanguage;
	model: string;
}): Record<string, unknown> {
	const instruction = buildLiveVoiceInstruction(options);

	return {
		setup: {
			model: options.model,
			generationConfig: {
				responseModalities: ["AUDIO"],
				...(options.model.includes("gemini-2.5") ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
				speechConfig: {
					voiceConfig: {
						prebuiltVoiceConfig: {
							voiceName: options.voice,
						},
					},
				},
			},
			realtimeInputConfig: {
				automaticActivityDetection: {
					disabled: false,
					// Low start sensitivity avoids false barge-in on clicks or breaths while keeping fast turn-end.
					startOfSpeechSensitivity: "START_SENSITIVITY_LOW",
					endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
					prefixPaddingMs: 150,
					silenceDurationMs: 350,
				},
			},
			inputAudioTranscription: {},
			outputAudioTranscription: {},
			systemInstruction: {
				parts: [{ text: instruction }],
			},
			tools: [
				{
					functionDeclarations: [
						{
							name: "ask_bot_harness",
							description:
								"Delegate a real task, lookup, app query, memory check, browser action, or computer command to the bot's full durable harness and return the result.",
							parameters: {
								type: "OBJECT",
								properties: {
									request: {
										type: "STRING",
										description: "Plain-language request for the bot to carry out.",
									},
								},
								required: ["request"],
							},
						},
						{
							name: "end_live_voice",
							description:
								"End the current live voice call cleanly after saying a short goodbye. Call this only when the user explicitly asks to turn off, stop, or end the live voice call.",
							parameters: {
								type: "OBJECT",
								properties: {
									reason: {
										type: "STRING",
										description: "Short reason why the call is ending.",
									},
								},
							},
						},
					],
				},
			],
		},
	};
}

/** Build the OpenAI Realtime GA WebRTC `session` JSON sent with the SDP offer. */
export function buildOpenAiRealtimeSession(options: {
	botName: string;
	botRole?: string;
	recentContext: readonly string[];
	voice: OpenAiLiveVoiceId;
	lang: VoiceLanguage;
	model: string;
}): Record<string, unknown> {
	return {
		type: "realtime",
		model: options.model,
		instructions: buildLiveVoiceInstruction(options),
		audio: {
			input: {
				turn_detection: {
					type: "semantic_vad",
					eagerness: "medium",
					create_response: true,
					interrupt_response: true,
				},
				transcription: {
					model: "gpt-4o-mini-transcribe",
					...(options.lang !== "auto" ? { language: options.lang } : {}),
				},
			},
			output: {
				voice: options.voice,
			},
		},
		tools: [
			{
				type: "function",
				name: "ask_bot_harness",
				description:
					"Delegate a real task, lookup, app query, memory check, browser action, or computer command to the bot's full durable harness and return the result.",
				parameters: {
					type: "object",
					properties: {
						request: {
							type: "string",
							description: "Plain-language request for the bot to carry out.",
						},
					},
					required: ["request"],
				},
			},
			{
				type: "function",
				name: "end_live_voice",
				description:
					"End the current live voice call cleanly after saying a short goodbye. Call this only when the user explicitly asks to turn off, stop, or end the live voice call.",
				parameters: {
					type: "object",
					properties: {
						reason: {
							type: "string",
							description: "Short reason why the call is ending.",
						},
					},
				},
			},
		],
	};
}

/** Exchange a browser WebRTC SDP offer with OpenAI Realtime server-side so the API key never leaves the host. */
export async function createOpenAiRealtimeCall(options: {
	bot: BotHarness;
	slug: string;
	sdpOffer: string;
	voice: OpenAiLiveVoiceId;
	lang: VoiceLanguage;
	deps?: LiveVoiceDeps;
}): Promise<{ sdp: string; model: string; voice: OpenAiLiveVoiceId }> {
	const sdpOffer = options.sdpOffer.trim();
	if (!sdpOffer || sdpOffer.length > MAX_SDP_CHARS || !sdpOffer.startsWith("v=0")) {
		throw new VoiceError("invalid", "Invalid WebRTC SDP offer.");
	}
	const record = await botBySlug(options.bot.harness, options.slug);
	if (!record) {
		throw new VoiceError("unavailable", `Unknown bot "${options.slug}".`);
	}
	if (await options.bot.usage.blocksProvider("openai")) {
		throw new VoiceError(
			"limit",
			"Your monthly API key spend limit has been reached. Raise it in Settings › Usage.",
		);
	}
	const apiKey = await readOpenAiVoiceKey(options.bot.stateDir);
	if (!apiKey) {
		throw new VoiceError(
			"unavailable",
			"Connect an OpenAI API key in Settings › AI accounts to use OpenAI Realtime voice.",
		);
	}

	const deps = options.deps ?? {};
	const model = openaiRealtimeModel(deps);
	const recentContext = await readRecentLiveContext(options.bot, record.conversationId);
	const session = buildOpenAiRealtimeSession({
		botName: record.name || record.slug,
		botRole: record.role,
		recentContext,
		voice: options.voice,
		lang: options.lang,
		model,
	});

	const form = new FormData();
	form.set("sdp", sdpOffer);
	form.set("session", JSON.stringify(session));

	const fetchFn = deps.fetch ?? globalThis.fetch;
	let response: Response;
	try {
		response = await fetchFn(OPENAI_REALTIME_CALLS_URL, {
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}` },
			body: form,
		});
	} catch (error) {
		throw new VoiceError(
			"upstream",
			`Could not reach OpenAI Realtime: ${sanitizeSecret(error instanceof Error ? error.message : String(error), apiKey)}`,
		);
	}
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		throw new VoiceError(
			"upstream",
			`OpenAI Realtime failed (HTTP ${response.status}): ${sanitizeSecret(body, apiKey) || "provider error"}`,
		);
	}
	const answerSdp = (await response.text()).trim();
	if (!answerSdp.startsWith("v=0")) {
		throw new VoiceError("upstream", "OpenAI Realtime returned an invalid SDP answer.");
	}
	return { sdp: answerSdp, model, voice: options.voice };
}

/** Read the last few user/assistant entries from a bot conversation as compact context lines. */
export async function readRecentLiveContext(
	bot: BotHarness,
	conversationId: ConversationId,
	limit = 4,
): Promise<string[]> {
	const conversation = await bot.harness.conversation(conversationId, ctx);
	if (!conversation) return [];
	const page = await conversation.entries({}, 24, undefined, ctx);
	const lines: string[] = [];
	for (const entry of page.items) {
		if (UserEntry.is(entry) || entry.kind === "pibot.user") {
			const data =
				entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)
					? (entry.data as { text?: unknown })
					: undefined;
			const raw = typeof data?.text === "string" ? data.text : messageText(entry.model?.[0]);
			const clean = oneLine(raw, MAX_CONTEXT_CHARS);
			if (clean) lines.push(`User: ${clean}`);
		} else if (AssistantEntry.is(entry)) {
			const raw = messageText(entry.model?.[0]);
			const clean = oneLine(raw, MAX_CONTEXT_CHARS);
			if (clean) lines.push(`Assistant: ${clean}`);
		}
	}
	return lines.slice(-limit);
}

/**
 * Persist one completed spoken live-voice turn as durable `pi.user` / `pi.assistant` entries in SQLite.
 * Uses existing pi-durable entry kinds so chat timeline, `search_chat`, and future text turns see it cleanly.
 */
export async function persistLiveTurn(
	bot: BotHarness,
	conversationId: ConversationId,
	turn: {
		userText?: string;
		assistantText?: string;
		model: string;
		provider?: LiveProviderId;
		at: number;
	},
): Promise<void> {
	const userText = turn.userText?.trim() ?? "";
	const assistantText = turn.assistantText?.trim() ?? "";
	if (!userText && !assistantText) return;
	const provider: LiveProviderId = turn.provider ?? "google";
	await bot.harness.commit(async (tx) => {
		if (userText) {
			const userMessage: UserMessage = {
				role: "user",
				content: userText,
				timestamp: turn.at,
			};
			await tx.appendEntry(conversationId, {
				kind: UserEntry.kind,
				model: [userMessage],
			});
		}
		if (assistantText) {
			const assistantMessage: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: assistantText }],
				api: provider === "openai" ? "openai-responses" : "google-generative-ai",
				provider,
				model: turn.model.replace(/^models\//, ""),
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: turn.at,
			};
			await tx.appendEntry(conversationId, {
				kind: AssistantEntry.kind,
				model: [assistantMessage],
			});
		}
	}, ctx);
}

/** Optional caller-supplied identifiers for deterministic voice bridge submission idempotency. */
export type VoiceBridgeIdempotency = {
	sessionId?: string;
	turnId?: string;
	callId?: string;
};

/** Deterministic submission idempotency key for a spoken voice bridge request (prevents duplicate turns on reconnect). */
export function voiceBridgeRequestId(
	slug: string,
	requestText: string,
	idempotency?: VoiceBridgeIdempotency,
): string {
	const turnId = idempotency?.turnId?.trim() ?? "";
	const callId = idempotency?.callId?.trim() ?? "";
	const idKind = turnId ? "turn" : callId ? "call" : "";
	const idValue = turnId || callId;
	// Only deduplicate deterministically when a caller provides a per-turn or per-call id; otherwise mint a fresh id
	// so distinct spoken repetitions ("Check my email") never collide onto an older settled submission.
	if (!idValue) return `live:${randomUUID()}`;
	const digest = createHash("sha256")
		.update(
			JSON.stringify([
				slug,
				(idempotency?.sessionId ?? "").trim(),
				idKind,
				idValue,
				requestText.trim(),
			]),
		)
		.digest("hex")
		.slice(0, 32);
	return `live:${digest}`;
}

/** Delegate a spoken action request to the bot's real durable harness and wait for its answer or approval card. */
export async function runBotHarnessBridge(
	bot: BotHarness,
	slug: string,
	requestText: string,
	idempotency?: VoiceBridgeIdempotency,
): Promise<{ ok: true; reply: string; pendingApproval?: string } | { ok: false; error: string }> {
	const trimmed = requestText.trim();
	if (!trimmed) return { ok: false, error: "Empty request." };
	const record = await botBySlug(bot.harness, slug);
	if (!record) return { ok: false, error: `Unknown bot "${slug}".` };
	const conversation = await bot.harness.conversation(record.conversationId, ctx);
	if (!conversation) return { ok: false, error: `Conversation for "${slug}" not found.` };
	if (!(await conversation.agent(ctx)).model) {
		return { ok: false, error: "Connect an AI account in Settings › AI accounts first." };
	}
	const limitReason = await bot.usage.blockReason(record.conversationId);
	if (limitReason !== undefined) {
		return {
			ok: false,
			error:
				limitReason === "monthly"
					? "Your monthly API key spend limit has been reached."
					: `${record.name || record.slug}'s weekly spend limit has been reached.`,
		};
	}

	const beforeApprovals = new Set(
		(await listApprovals(bot.harness, record.conversationId))
			.filter((a) => a.status === "pending")
			.map((a) => a.id),
	);
	const beforePage = await conversation.entries({}, 1, undefined, ctx);
	const beforeEntryId = (beforePage.items.at(-1)?.id as number | undefined) ?? 0;

	const input = await userInput(bot, trimmed, record.slug, []);
	const submission = await conversation.submit(
		{
			type: "input",
			requestId: voiceBridgeRequestId(slug, trimmed, idempotency),
			content: input.content,
			entry: input.entry,
			whenBusy: "followUp",
		},
		ctx,
	);

	// Event-driven wait: wake immediately when the submission settles or a new pending approval card commits.
	let resolveApproval!: (summary: string) => void;
	const approvalRaised = new Promise<{ kind: "approval"; summary: string }>((resolve) => {
		resolveApproval = (summary) => resolve({ kind: "approval", summary });
	});
	const checkPendingApproval = async () => {
		const pendingNow = (await listApprovals(bot.harness, record.conversationId)).filter(
			(a) => a.status === "pending" && !beforeApprovals.has(a.id),
		);
		if (pendingNow.length > 0) {
			resolveApproval(pendingNow[0]?.host || "this action");
		}
	};
	const observer = bot.harness.observeCommits({
		advance: (publication) => {
			const touchedApproval = publication.changes.some(
				(change) =>
					change.type === "document" &&
					change.conversationId === record.conversationId &&
					change.record.kind === "pibot.approval",
			);
			if (touchedApproval) void checkPendingApproval().catch(() => {});
		},
		end: () => {},
	});
	let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<{ kind: "timeout" }>((resolve) => {
		timeoutTimer = setTimeout(() => resolve({ kind: "timeout" }), BRIDGE_TIMEOUT_MS);
		timeoutTimer.unref?.();
	});
	const settled = submission.wait(ctx).then(
		(settledRecord) => ({ kind: "settled" as const, record: settledRecord }),
		() => ({ kind: "settled" as const, record: undefined }),
	);
	void checkPendingApproval().catch(() => {});
	let outcome:
		| { kind: "settled"; record: SettledSubmissionRecord | undefined }
		| { kind: "approval"; summary: string }
		| { kind: "timeout" };
	try {
		outcome = await Promise.race([settled, approvalRaised, timedOut]);
	} finally {
		observer.detach();
		if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
	}
	if (outcome.kind === "approval") {
		return {
			ok: true,
			reply: `An approval card is waiting on screen for ${outcome.summary}. Ask the user to click Allow or Deny on screen.`,
			pendingApproval: outcome.summary,
		};
	}
	if (outcome.kind === "timeout") {
		return {
			ok: false,
			error: "The bot is still working on that request. Check the chat timeline for progress.",
		};
	}
	if (outcome.record === undefined) {
		return { ok: false, error: "Request did not complete." };
	}
	const pendingNow = (await listApprovals(bot.harness, record.conversationId)).filter(
		(a) => a.status === "pending" && !beforeApprovals.has(a.id),
	);
	if (outcome.record.type === "input" && outcome.record.status === "unanswered") {
		if (pendingNow.length > 0) {
			const summary = pendingNow[0]?.host || "this action";
			return {
				ok: true,
				reply: `An approval card is waiting on screen for ${summary}. Ask the user to click Allow or Deny on screen.`,
				pendingApproval: summary,
			};
		}
		return { ok: false, error: outcome.record.reason || "Request could not be answered." };
	}
	const formatAnswer = (text: string) => {
		if (pendingNow.length > 0) {
			const summary = pendingNow[0]?.host || "this action";
			return {
				ok: true as const,
				reply:
					`${text.slice(0, MAX_TOOL_REPLY_CHARS)} (An approval card is also waiting on screen for ${summary}.)`.trim(),
				pendingApproval: summary,
			};
		}
		return {
			ok: true as const,
			reply: (text || "Done.").slice(0, MAX_TOOL_REPLY_CHARS),
		};
	};
	// Prefer the submission's exact answer entry so duplicate idempotent replays return the original reply.
	if (outcome.record.type === "input" && outcome.record.status === "done") {
		const exactPage = await conversation.entries(
			{ minEntryId: outcome.record.answer, maxEntryId: outcome.record.answer },
			1,
			undefined,
			ctx,
		);
		const exact = exactPage.items[0];
		if (exact && AssistantEntry.is(exact)) {
			return formatAnswer(messageText(exact.model?.[0]));
		}
		const afterPage = await conversation.entries(
			{ minEntryId: (beforeEntryId + 1) as never },
			30,
			undefined,
			ctx,
		);
		const answers = afterPage.items.filter((e) => AssistantEntry.is(e));
		if (answers.length > 0) {
			// `conversation.entries` defaults to `order: "descending"` (newest first): index 0 is the final answer.
			const last = answers[0];
			return formatAnswer(last ? messageText(last.model?.[0]) : "");
		}
	}
	if (pendingNow.length > 0) {
		const summary = pendingNow[0]?.host || "this action";
		return {
			ok: true,
			reply: `An approval card is waiting on screen for ${summary}. Ask the user to click Allow or Deny on screen.`,
			pendingApproval: summary,
		};
	}
	return { ok: true, reply: "Done." };
}

type VoicePreviewData = { audioBase64: string; mimeType: string; voice: string };
const voicePreviewCache = new Map<string, VoicePreviewData>();

function readCachedPreview(stateDir: string, key: string): VoicePreviewData | undefined {
	const mem = voicePreviewCache.get(`${stateDir}:${key}`);
	if (mem) return mem;
	try {
		const raw = readFileSync(path.join(stateDir, "voice-previews", `${key}.json`), "utf8");
		const parsed = JSON.parse(raw) as Partial<VoicePreviewData>;
		if (
			typeof parsed.audioBase64 === "string" &&
			parsed.audioBase64.length > 0 &&
			typeof parsed.mimeType === "string" &&
			typeof parsed.voice === "string"
		) {
			const hit: VoicePreviewData = {
				audioBase64: parsed.audioBase64,
				mimeType: parsed.mimeType,
				voice: parsed.voice,
			};
			voicePreviewCache.set(`${stateDir}:${key}`, hit);
			return hit;
		}
	} catch {
		// Cache miss or unreadable file.
	}
	return undefined;
}

function writeCachedPreview(stateDir: string, key: string, value: VoicePreviewData): void {
	if (voicePreviewCache.size >= 64) {
		const first = voicePreviewCache.keys().next().value;
		if (first) voicePreviewCache.delete(first);
	}
	voicePreviewCache.set(`${stateDir}:${key}`, value);
	try {
		const dir = path.join(stateDir, "voice-previews");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		writeFileSync(path.join(dir, `${key}.json`), JSON.stringify(value), { mode: 0o600 });
	} catch {
		// Disk cache is best-effort; memory cache still serves repeat opens.
	}
}

/** Synthesize a short ~2s prebuilt voice greeting via OpenAI TTS or Gemini TTS REST (cached on disk + memory). */
export async function synthesizeVoicePreview(options: {
	stateDir: string;
	voice: LiveVoiceId | OpenAiLiveVoiceId;
	provider?: LiveProviderId;
	lang?: VoiceLanguage;
	usage?: Pick<Usage, "blocksProvider">;
	deps?: LiveVoiceDeps;
}): Promise<VoicePreviewData> {
	const provider: LiveProviderId = options.provider ?? "google";
	const lang = options.lang ?? "auto";
	const useCache = options.deps?.fetch === undefined;
	const cacheKey = `${provider}-${options.voice}-${lang}`;
	if (useCache) {
		const cached = readCachedPreview(options.stateDir, cacheKey);
		if (cached) return cached;
	}
	const fetchFn = options.deps?.fetch ?? globalThis.fetch;

	if (provider === "openai") {
		if (options.usage && (await options.usage.blocksProvider("openai"))) {
			throw new VoiceError(
				"limit",
				"Your monthly API key spend limit has been reached. Raise it in Settings › Usage to preview voices.",
			);
		}
		const apiKey = await readOpenAiVoiceKey(options.stateDir);
		if (!apiKey) {
			throw new VoiceError(
				"unavailable",
				"Connect an OpenAI API key in Settings › AI accounts to preview OpenAI voices.",
			);
		}
		const label = openAiLiveVoiceInfo(options.voice).label;
		const input =
			lang === "vi"
				? `Xin chào, mình là ${label}. Mình sẵn sàng trò chuyện cùng bạn.`
				: `Hi there, I'm ${label}. Ready whenever you are.`;
		let response: Response;
		try {
			response = await fetchFn(OPENAI_TTS_PREVIEW_URL, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${apiKey}`,
				},
				body: JSON.stringify({
					model: "gpt-4o-mini-tts",
					voice: options.voice,
					input,
					response_format: "mp3",
				}),
			});
		} catch (error) {
			throw new VoiceError(
				"upstream",
				`Could not reach OpenAI voice preview: ${sanitizeSecret(error instanceof Error ? error.message : String(error), apiKey)}`,
			);
		}
		if (!response.ok) {
			const body = await response.text().catch(() => "");
			throw new VoiceError(
				"upstream",
				`Voice preview failed (HTTP ${response.status}): ${sanitizeSecret(body, apiKey) || "provider error"}`,
			);
		}
		const bytes = Buffer.from(await response.arrayBuffer());
		if (bytes.length === 0) {
			throw new VoiceError("upstream", "OpenAI returned no audio for voice preview.");
		}
		const result: VoicePreviewData = {
			audioBase64: bytes.toString("base64"),
			mimeType: "audio/mpeg",
			voice: options.voice,
		};
		if (useCache) writeCachedPreview(options.stateDir, cacheKey, result);
		return result;
	}

	if (options.usage && (await options.usage.blocksProvider("google"))) {
		throw new VoiceError(
			"limit",
			"Your monthly API key spend limit has been reached. Raise it in Settings › Usage to preview voices.",
		);
	}
	const apiKey = await readGoogleVoiceKey(options.stateDir);
	if (!apiKey) {
		throw new VoiceError(
			"unavailable",
			"Connect a Google Gemini API key in Settings › AI accounts to preview Live voices.",
		);
	}
	const prompt =
		lang === "vi"
			? `Hãy đọc tự nhiên và thân thiện: Xin chào, mình là ${options.voice}. Mình sẵn sàng trò chuyện cùng bạn.`
			: `Say clearly and naturally: Hi there, I'm ${options.voice}. Ready whenever you are.`;
	let response: Response;
	try {
		response = await fetchFn(GEMINI_TTS_PREVIEW_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"x-goog-api-key": apiKey,
			},
			body: JSON.stringify({
				contents: [{ parts: [{ text: prompt }] }],
				generationConfig: {
					responseModalities: ["AUDIO"],
					speechConfig: {
						voiceConfig: {
							prebuiltVoiceConfig: {
								voiceName: options.voice,
							},
						},
					},
				},
			}),
		});
	} catch (error) {
		throw new VoiceError(
			"upstream",
			`Could not reach Google Gemini voice preview: ${sanitizeSecret(error instanceof Error ? error.message : String(error), apiKey)}`,
		);
	}
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		throw new VoiceError(
			"upstream",
			`Voice preview failed (HTTP ${response.status}): ${sanitizeSecret(body, apiKey) || "provider error"}`,
		);
	}
	const data = (await response.json().catch(() => undefined)) as
		| {
				candidates?: {
					content?: {
						parts?: { inlineData?: { mimeType?: string; data?: string } }[];
					};
				}[];
		  }
		| undefined;
	const parts = data?.candidates?.[0]?.content?.parts ?? [];
	for (const part of parts) {
		const audioBase64 = part.inlineData?.data;
		if (typeof audioBase64 === "string" && audioBase64.length > 0) {
			const result: VoicePreviewData = {
				audioBase64,
				mimeType: part.inlineData?.mimeType || "audio/pcm;rate=24000",
				voice: options.voice,
			};
			if (useCache) writeCachedPreview(options.stateDir, cacheKey, result);
			return result;
		}
	}
	throw new VoiceError("upstream", "Google Gemini returned no audio for voice preview.");
}

/** Wrap Node 24's built-in `WebSocket` (undici) in `LiveSocketLike` with `x-goog-api-key` header auth. */
function createNativeUpstreamSocket(options: { url: string; apiKey: string }): LiveSocketLike {
	type NodeWsCtor = new (url: string, init?: { headers?: Record<string, string> }) => WebSocket;
	const Ctor = globalThis.WebSocket as unknown as NodeWsCtor;
	const ws = new Ctor(options.url, { headers: { "x-goog-api-key": options.apiKey } });
	return {
		send(data: string) {
			if (ws.readyState === ws.OPEN) ws.send(data);
		},
		close(code?: number, reason?: string) {
			try {
				if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
					ws.close(code ?? 1000, reason ?? "");
				}
			} catch {
				// Ignore already-closed sockets.
			}
		},
		onOpen(listener: () => void) {
			ws.addEventListener("open", () => listener());
		},
		onMessage(listener: (data: string) => void) {
			ws.addEventListener("message", (event) => {
				if (typeof event.data === "string") {
					listener(event.data);
				} else if (event.data instanceof Blob) {
					void event.data.text().then(listener);
				} else if (event.data instanceof ArrayBuffer) {
					listener(Buffer.from(event.data).toString("utf8"));
				}
			});
		},
		onClose(listener: (code: number, reason: string) => void) {
			ws.addEventListener("close", (event) => listener(event.code, event.reason));
		},
		onError(listener: (error: Error) => void) {
			ws.addEventListener("error", () =>
				listener(new Error("Upstream Gemini Live connection error")),
			);
		},
	};
}

/** Active live voice session handle returned by `startLiveVoiceBridge`. */
export type LiveVoiceBridgeHandle = {
	close(reason?: string): void;
};

/**
 * Bridge one authenticated browser WebSocket to Gemini Live (`BidiGenerateContent`).
 * Handles setup, 16kHz/24kHz PCM relay, barge-in (`interrupted`), `ask_bot_harness` tool calls,
 * durable transcript persistence, and idle/max-duration timeouts.
 */
export async function startLiveVoiceBridge(options: {
	bot: BotHarness;
	slug: string;
	voice: LiveVoiceId;
	lang: VoiceLanguage;
	client: {
		sendJson(msg: ServerLiveMessage): void;
		onMessage(cb: (raw: string | Buffer) => void): void;
		onClose(cb: () => void): void;
		close(code?: number, reason?: string): void;
	};
	deps?: LiveVoiceDeps;
}): Promise<LiveVoiceBridgeHandle> {
	const deps = options.deps ?? {};
	const now = deps.now ?? Date.now;
	let earlyClosed = false;
	let onDisconnect: () => void = () => {
		earlyClosed = true;
	};
	// Register once before any async lookup so an early client disconnect never leaks upstream sessions
	// (and single-listener client mocks in tests stay compatible).
	options.client.onClose(() => onDisconnect());
	const record = await botBySlug(options.bot.harness, options.slug);
	if (!record) {
		options.client.sendJson({
			type: "error",
			message: `Unknown bot "${options.slug}".`,
			code: "unavailable",
		});
		options.client.close(1008, "unknown bot");
		return { close() {} };
	}
	if (await options.bot.usage.blocksProvider("google")) {
		options.client.sendJson({
			type: "error",
			message: "Your monthly API key spend limit has been reached. Raise it in Settings › Usage.",
			code: "limit",
		});
		options.client.close(1008, "spend limit reached");
		return { close() {} };
	}
	const apiKey = await readGoogleVoiceKey(options.bot.stateDir);
	if (!apiKey) {
		options.client.sendJson({
			type: "error",
			message: "Connect a Google Gemini API key in Settings › AI accounts to use Live voice.",
			code: "unavailable",
		});
		options.client.close(1008, "missing google key");
		return { close() {} };
	}

	const liveSessionId = randomUUID();
	const [model, recentContext] = await Promise.all([
		deps.createUpstreamSocket && !deps.fetch
			? Promise.resolve(geminiLiveModel(deps))
			: discoverGeminiLiveModel(apiKey, deps),
		readRecentLiveContext(options.bot, record.conversationId),
	]);
	if (earlyClosed) return { close() {} };
	const setupPayload = buildGeminiSetupMessage({
		botName: record.name || record.slug,
		botRole: record.role,
		recentContext,
		voice: options.voice,
		lang: options.lang,
		model,
	});

	const createUpstream = deps.createUpstreamSocket ?? createNativeUpstreamSocket;
	const upstream = createUpstream({ url: GEMINI_LIVE_WS_URL, apiKey });

	let closed = false;
	let ready = false;
	let ending = false;
	let pendingEndReason: string | undefined;
	let endingTimer: ReturnType<typeof setTimeout> | undefined;
	let lastSentState: "listening" | "thinking" | "working" | "speaking" | undefined;
	let turnHasAssistantAudio = false;
	let userTranscript = "";
	let assistantTranscript = "";
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	let maxTimer: ReturnType<typeof setTimeout> | undefined;

	const sendState = (state: "listening" | "thinking" | "working" | "speaking") => {
		if (closed || lastSentState === state) return;
		lastSentState = state;
		options.client.sendJson({ type: "state", state });
	};

	const idleTimeoutMs = deps.idleTimeoutMs ?? LIVE_IDLE_TIMEOUT_MS;
	const maxDurationMs = deps.maxDurationMs ?? LIVE_MAX_DURATION_MS;

	const flushTurn = async () => {
		const u = userTranscript.trim();
		const a = assistantTranscript.trim();
		userTranscript = "";
		assistantTranscript = "";
		if (!u && !a) return;
		try {
			await persistLiveTurn(options.bot, record.conversationId, {
				userText: u,
				assistantText: a,
				model,
				at: now(),
			});
		} catch {
			// Best-effort transcript flush on shutdown.
		}
	};

	const resetIdleTimer = () => {
		if (idleTimer) clearTimeout(idleTimer);
		if (closed) return;
		idleTimer = setTimeout(() => {
			if (closed) return;
			options.client.sendJson({
				type: "error",
				message: "Live voice ended after 3 minutes of inactivity.",
				code: "timeout",
			});
			teardown("idle timeout");
		}, idleTimeoutMs);
		idleTimer.unref();
	};

	const teardown = (reason: string) => {
		if (closed) return;
		closed = true;
		if (idleTimer) clearTimeout(idleTimer);
		if (maxTimer) clearTimeout(maxTimer);
		if (endingTimer) clearTimeout(endingTimer);
		void flushTurn();
		options.client.sendJson({ type: "closed", reason });
		upstream.close(1000, reason);
		options.client.close(1000, reason);
	};

	maxTimer = setTimeout(() => {
		if (closed) return;
		options.client.sendJson({
			type: "error",
			message: "Live voice reached the 30-minute session limit.",
			code: "timeout",
		});
		teardown("max duration");
	}, maxDurationMs);
	maxTimer.unref();
	resetIdleTimer();

	upstream.onOpen(() => {
		if (closed) return;
		upstream.send(JSON.stringify(setupPayload));
	});

	upstream.onError((error) => {
		if (closed) return;
		options.client.sendJson({
			type: "error",
			message: sanitizeSecret(error.message || "Gemini Live connection failed.", apiKey),
			code: "upstream",
		});
		teardown("upstream error");
	});

	upstream.onClose((_code, reason) => {
		if (closed || ending) return;
		teardown(sanitizeSecret(reason || "Gemini Live disconnected.", apiKey) || "closed");
	});

	upstream.onMessage((raw) => {
		if (closed) return;
		let msg: Record<string, unknown>;
		try {
			msg = JSON.parse(raw) as Record<string, unknown>;
		} catch {
			return;
		}
		if ("setupComplete" in msg && !ready) {
			ready = true;
			options.client.sendJson({
				type: "ready",
				voice: options.voice,
				model: model.replace(/^models\//, ""),
				botName: record.name || record.slug,
			});
			sendState("listening");
			return;
		}

		const serverContent = msg.serverContent as
			| {
					interrupted?: boolean;
					turnComplete?: boolean;
					inputTranscription?: { text?: string };
					outputTranscription?: { text?: string };
					modelTurn?: {
						parts?: { inlineData?: { mimeType?: string; data?: string }; text?: string }[];
					};
			  }
			| undefined;

		if (serverContent) {
			if (serverContent.interrupted) {
				turnHasAssistantAudio = false;
				options.client.sendJson({ type: "interrupted" });
				sendState("listening");
			}
			const inText = serverContent.inputTranscription?.text;
			if (typeof inText === "string" && inText.length > 0) {
				resetIdleTimer();
				userTranscript = `${userTranscript}${inText}`;
				if (!turnHasAssistantAudio) sendState("thinking");
				options.client.sendJson({
					type: "transcript",
					role: "user",
					text: userTranscript.trim(),
					final: false,
				});
			}
			const outText = serverContent.outputTranscription?.text;
			if (typeof outText === "string" && outText.length > 0) {
				resetIdleTimer();
				assistantTranscript = `${assistantTranscript}${outText}`;
				options.client.sendJson({
					type: "transcript",
					role: "assistant",
					text: assistantTranscript.trim(),
					final: false,
				});
			}
			for (const part of serverContent.modelTurn?.parts ?? []) {
				const audio = part.inlineData?.data;
				if (typeof audio === "string" && audio.length > 0) {
					resetIdleTimer();
					turnHasAssistantAudio = true;
					sendState("speaking");
					options.client.sendJson({ type: "audio", data: audio });
				}
			}
			if (serverContent.turnComplete) {
				turnHasAssistantAudio = false;
				const finalUser = userTranscript.trim();
				const finalAssistant = assistantTranscript.trim();
				if (finalUser) {
					options.client.sendJson({
						type: "transcript",
						role: "user",
						text: finalUser,
						final: true,
					});
				}
				if (finalAssistant) {
					options.client.sendJson({
						type: "transcript",
						role: "assistant",
						text: finalAssistant,
						final: true,
					});
				}
				void flushTurn();
				if (pendingEndReason) {
					const endReason = pendingEndReason;
					pendingEndReason = undefined;
					ending = true;
					// Stop upstream billing immediately while letting the browser finish playing the goodbye audio.
					upstream.close(1000, endReason);
					options.client.sendJson({ type: "ending", reason: endReason });
					endingTimer = setTimeout(() => teardown(endReason), 6000);
					endingTimer.unref();
				} else {
					sendState("listening");
				}
			}
		}

		const toolCall = msg.toolCall as
			| { functionCalls?: { id?: string; name?: string; args?: Record<string, unknown> }[] }
			| undefined;
		if (toolCall?.functionCalls && toolCall.functionCalls.length > 0) {
			resetIdleTimer();
			void handleToolCalls(toolCall.functionCalls);
		}
	});

	async function handleToolCalls(
		calls: readonly { id?: string; name?: string; args?: Record<string, unknown> }[],
	): Promise<void> {
		const responses: { id: string; name: string; response: { output: string } }[] = [];
		for (const call of calls) {
			const id = typeof call.id === "string" ? call.id : randomUUID();
			const name = typeof call.name === "string" ? call.name : "";
			if (name === "end_live_voice") {
				pendingEndReason = "ended by voice";
				responses.push({
					id,
					name,
					response: {
						output: "Live voice call will end right after your brief goodbye.",
					},
				});
				continue;
			}
			if (name !== "ask_bot_harness") {
				responses.push({
					id,
					name,
					response: { output: `Unsupported tool "${name}".` },
				});
				continue;
			}
			const request = typeof call.args?.request === "string" ? call.args.request : "";
			const label = `Checking with ${record?.name || options.slug}…`;
			sendState("working");
			options.client.sendJson({ type: "tool", status: "running", label });
			const result = await runBotHarnessBridge(options.bot, options.slug, request, {
				sessionId: liveSessionId,
				callId: id,
			});
			if (closed) return;
			if (result.ok) {
				options.client.sendJson({
					type: "tool",
					status: "done",
					label: result.pendingApproval
						? `Approval card open for ${result.pendingApproval}`
						: `Updated by ${record?.name || options.slug}`,
				});
				responses.push({ id, name, response: { output: result.reply } });
			} else {
				options.client.sendJson({ type: "tool", status: "error", label: result.error });
				responses.push({ id, name, response: { output: `Error: ${result.error}` } });
			}
		}
		if (!closed && responses.length > 0) {
			upstream.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
		}
	}

	options.client.onMessage((raw) => {
		if (closed) return;
		const text = typeof raw === "string" ? raw : raw.toString("utf8");
		let parsed: ClientLiveMessage;
		try {
			parsed = JSON.parse(text) as ClientLiveMessage;
		} catch {
			return;
		}
		if (parsed.type === "end") {
			teardown("ended by user");
			return;
		}
		if (!ready) return;
		if (parsed.type === "audio" && typeof parsed.data === "string" && parsed.data.length > 0) {
			// Do not reset idleTimer on raw audio frames: silent mic chunks arrive continuously.
			upstream.send(
				JSON.stringify({
					realtimeInput: {
						audio: { mimeType: "audio/pcm;rate=16000", data: parsed.data },
					},
				}),
			);
		} else if (parsed.type === "audioEnd") {
			upstream.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
		} else if (parsed.type === "text" && typeof parsed.text === "string" && parsed.text.trim()) {
			resetIdleTimer();
			upstream.send(
				JSON.stringify({
					clientContent: {
						turns: [{ role: "user", parts: [{ text: parsed.text.trim() }] }],
						turnComplete: true,
					},
				}),
			);
		}
	});

	onDisconnect = () => {
		teardown("client disconnected");
	};
	if (earlyClosed) {
		teardown("client disconnected");
	}

	return {
		close(reason = "shutdown") {
			teardown(reason);
		},
	};
}
