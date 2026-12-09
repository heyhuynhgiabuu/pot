// Shared M8 Slice 4 Live Two-Way Voice constants, voice catalogs (Gemini Live + OpenAI Realtime),
// and same-origin WebSocket wire protocol (`/api/voice/live/ws`). Pure module: zero node:* imports.

/** Supported Live Voice providers (`google` is the default). */
export const LIVE_PROVIDERS = ["openai", "google"] as const;
export type LiveProviderId = (typeof LIVE_PROVIDERS)[number];
export type LiveProviderPreference = LiveProviderId;

/** Type guard for saved Live Voice provider preferences. */
export function isLiveProviderPreference(value: unknown): value is LiveProviderPreference {
	return isLiveProviderId(value);
}

/** Type guard for concrete Live Voice provider identifiers. */
export function isLiveProviderId(value: unknown): value is LiveProviderId {
	return value === "openai" || value === "google";
}

/** Supported Gemini Live prebuilt voice identifiers (docs/m8-design.md §6). */
export const LIVE_VOICES = [
	{ id: "Zephyr", label: "Zephyr", trait: "Bright and clear", tone: "warm" },
	{ id: "Puck", label: "Puck", trait: "Upbeat and lively", tone: "coral" },
	{ id: "Charon", label: "Charon", trait: "Calm and informative", tone: "indigo" },
	{ id: "Kore", label: "Kore", trait: "Strong and steady", tone: "amber" },
	{ id: "Fenrir", label: "Fenrir", trait: "Energetic and bold", tone: "crimson" },
	{ id: "Leda", label: "Leda", trait: "Warm and friendly", tone: "rose" },
	{ id: "Orus", label: "Orus", trait: "Focused and composed", tone: "teal" },
	{ id: "Aoede", label: "Aoede", trait: "Smooth and relaxed", tone: "violet" },
] as const;

export type LiveVoiceInfo = (typeof LIVE_VOICES)[number];
export type LiveVoiceId = LiveVoiceInfo["id"];
export type LiveVoiceTone = LiveVoiceInfo["tone"];

/** Supported OpenAI Realtime voice identifiers (reusing the same orb color tokens). */
export const OPENAI_LIVE_VOICES = [
	{ id: "marin", label: "Marin", trait: "Clear and natural", tone: "warm" },
	{ id: "cedar", label: "Cedar", trait: "Warm and grounded", tone: "amber" },
	{ id: "alloy", label: "Alloy", trait: "Balanced and crisp", tone: "teal" },
	{ id: "ash", label: "Ash", trait: "Calm and focused", tone: "indigo" },
	{ id: "ballad", label: "Ballad", trait: "Expressive and smooth", tone: "violet" },
	{ id: "coral", label: "Coral", trait: "Bright and friendly", tone: "coral" },
	{ id: "sage", label: "Sage", trait: "Steady and thoughtful", tone: "rose" },
	{ id: "verse", label: "Verse", trait: "Lively and upbeat", tone: "crimson" },
] as const;

export type OpenAiLiveVoiceInfo = (typeof OPENAI_LIVE_VOICES)[number];
export type OpenAiLiveVoiceId = OpenAiLiveVoiceInfo["id"];
export type AnyLiveVoiceInfo = LiveVoiceInfo | OpenAiLiveVoiceInfo;

/** Default Gemini Live voice when the owner has not chosen one yet. */
export const DEFAULT_LIVE_VOICE: LiveVoiceId = "Zephyr";

/** Default OpenAI Realtime voice when the owner has not chosen one yet. */
export const DEFAULT_OPENAI_LIVE_VOICE: OpenAiLiveVoiceId = "marin";

/** Auto-disconnect a Live Voice session after 3 minutes of silence (cost guard). */
export const LIVE_IDLE_TIMEOUT_MS = 3 * 60_000;

/** Hard cap on one Live Voice session duration (30 minutes). */
export const LIVE_MAX_DURATION_MS = 30 * 60_000;

/** Type guard for valid Gemini Live prebuilt voice names. */
export function isLiveVoiceId(value: unknown): value is LiveVoiceId {
	return typeof value === "string" && LIVE_VOICES.some((item) => item.id === value);
}

/** Look up Gemini Live voice metadata by id, falling back to the default voice. */
export function liveVoiceInfo(id: string | undefined): LiveVoiceInfo {
	return LIVE_VOICES.find((item) => item.id === id) ?? LIVE_VOICES[0];
}

/** Type guard for valid OpenAI Realtime voice identifiers. */
export function isOpenAiLiveVoiceId(value: unknown): value is OpenAiLiveVoiceId {
	return typeof value === "string" && OPENAI_LIVE_VOICES.some((item) => item.id === value);
}

/** Look up OpenAI Realtime voice metadata by id, falling back to the default voice. */
export function openAiLiveVoiceInfo(id: string | undefined): OpenAiLiveVoiceInfo {
	return OPENAI_LIVE_VOICES.find((item) => item.id === id) ?? OPENAI_LIVE_VOICES[0];
}

/** Return the voice catalog for one Live Voice provider. */
export function liveVoicesForProvider(provider: LiveProviderId): readonly AnyLiveVoiceInfo[] {
	return provider === "openai" ? OPENAI_LIVE_VOICES : LIVE_VOICES;
}

/** Look up voice metadata for a specific Live Voice provider. */
export function liveVoiceInfoForProvider(
	provider: LiveProviderId,
	id: string | undefined,
): AnyLiveVoiceInfo {
	return provider === "openai" ? openAiLiveVoiceInfo(id) : liveVoiceInfo(id);
}

/** Messages sent from the browser UI to the same-origin `/api/voice/live/ws` bridge. */
export type ClientLiveMessage =
	| { type: "audio"; data: string }
	| { type: "audioEnd" }
	| { type: "text"; text: string }
	| { type: "end" };

/** Messages sent from `/api/voice/live/ws` back to the browser UI. */
export type ServerLiveMessage =
	| { type: "ready"; voice: LiveVoiceId; model: string; botName: string }
	| { type: "state"; state: "listening" | "thinking" | "working" | "speaking" }
	| { type: "audio"; data: string }
	| { type: "interrupted" }
	| { type: "transcript"; role: "user" | "assistant"; text: string; final: boolean }
	| { type: "tool"; status: "running" | "done" | "error"; label: string }
	| {
			type: "error";
			message: string;
			code?: "unavailable" | "limit" | "upstream" | "timeout";
	  }
	| { type: "ending"; reason: string }
	| { type: "closed"; reason: string };
