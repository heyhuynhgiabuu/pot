// Server-side Voice SpeechEngine (M8, docs/m8-design.md Slices 2 & 3): magic-byte audio sniffing,
// durable voice engine preference (VoiceSettingsDoc), local-first whisper-cli / anomalyco/hex / Handy
// detection & execution (0600 temp files, always cleaned up), and cloud STT via existing model-auth.json
// keys (Groq whisper-large-v3-turbo, OpenAI gpt-4o-mini-transcribe, Google Gemini 2.5 Flash).
import { execFile as execFileCb } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { defineDoc } from "@earendil-works/pi-durable";
import {
	DEFAULT_LIVE_VOICE,
	DEFAULT_OPENAI_LIVE_VOICE,
	isLiveProviderPreference,
	isLiveVoiceId,
	isOpenAiLiveVoiceId,
	type LiveProviderId,
	type LiveProviderPreference,
	type LiveVoiceId,
	type OpenAiLiveVoiceId,
} from "../shared/voice-live.ts";
import { fileCredentialStore, modelAuthPath } from "./credentials.ts";
import type { Usage } from "./usage.ts";

const execFileAsync = promisify(execFileCb);
const ctx = BACKGROUND_CONTEXT;

/** Maximum accepted audio upload size in bytes (25 MiB, D5). */
export const VOICE_MAX_BYTES = 25 * 1024 * 1024;
/** Supported language hints for speech transcription (D4). */
export const VOICE_LANGUAGES = ["auto", "vi", "en"] as const;
export type VoiceLanguage = (typeof VOICE_LANGUAGES)[number];

/** Allowed engine preference values stored in VoiceSettingsDoc (D2). */
export const VOICE_PREFERENCES = [
	"auto",
	"whisper-cli",
	"hex",
	"handy",
	"groq",
	"openai",
	"google",
	"browser",
] as const;
export type VoicePreference = (typeof VOICE_PREFERENCES)[number];

/** Concrete server-side STT engine identifiers. */
export type VoiceEngineId = "whisper-cli" | "hex" | "handy" | "groq" | "openai" | "google";

/** Public metadata for one available server-side STT engine (never contains secrets). */
export type VoiceEngineInfo = {
	id: VoiceEngineId;
	label: string;
	kind: "local" | "cloud";
	model: string;
};

/** Result of transcribing one audio clip. */
export type VoiceResult = {
	text: string;
	engine: VoiceEngineId;
	model: string;
	durationMs: number;
};

/** Sniffed audio container format. */
export type AudioFormat = {
	ext: string;
	mime: string;
};

/** Structured error thrown by voice validation, limit gates, or STT backends. */
export class VoiceError extends Error {
	readonly code: "invalid" | "unavailable" | "limit" | "upstream";
	constructor(code: "invalid" | "unavailable" | "limit" | "upstream", message: string) {
		super(message);
		this.name = "VoiceError";
		this.code = code;
	}
}

/** Stored shape of `VoiceSettingsDoc` (additive optional Live Voice fields preserve v1 compatibility). */
export type VoiceSettingsDocValue = {
	engine: VoicePreference;
	liveProvider?: LiveProviderPreference;
	liveVoice?: LiveVoiceId;
	liveVoiceChosen?: boolean;
	liveVoicesByBot?: Record<string, LiveVoiceId>;
	openaiLiveVoice?: OpenAiLiveVoiceId;
	openaiLiveVoiceChosen?: boolean;
	openaiLiveVoicesByBot?: Record<string, OpenAiLiveVoiceId>;
};

/** Normalized voice settings returned to the web API and Live Voice bridge. */
export type VoiceSettings = {
	engine: VoicePreference;
	liveProvider: LiveProviderPreference;
	liveVoice: LiveVoiceId;
	liveVoiceChosen: boolean;
	liveVoicesByBot: Record<string, LiveVoiceId>;
	openaiLiveVoice: OpenAiLiveVoiceId;
	openaiLiveVoiceChosen: boolean;
	openaiLiveVoicesByBot: Record<string, OpenAiLiveVoiceId>;
};

/** Persistent session preference for STT engine (`auto` by default) and Live Voice selection. */
export const VoiceSettingsDoc = defineDoc<VoiceSettingsDocValue>({
	kind: "pibot.voice-settings",
	version: 1,
	scope: "session",
	initial: () => ({ engine: "auto" }),
	checkpointWhen: (_value: unknown, _ops: unknown, info: { deltasSinceBase: number }) =>
		info.deltasSinceBase >= 16,
});

/** Read all saved voice settings (STT engine + Live Voice preferences) with safe defaults. */
export async function getVoiceSettings(harness: Harness): Promise<VoiceSettings> {
	const raw = await harness.snapshot(VoiceSettingsDoc, ctx);
	const engine = raw?.engine && isVoicePreference(raw.engine) ? raw.engine : "auto";
	const liveProvider =
		raw?.liveProvider && isLiveProviderPreference(raw.liveProvider) ? raw.liveProvider : "google";
	const liveVoice =
		raw?.liveVoice && isLiveVoiceId(raw.liveVoice) ? raw.liveVoice : DEFAULT_LIVE_VOICE;
	const liveVoicesByBot: Record<string, LiveVoiceId> = {};
	if (raw?.liveVoicesByBot && typeof raw.liveVoicesByBot === "object") {
		for (const [slug, voice] of Object.entries(raw.liveVoicesByBot)) {
			if (isLiveVoiceId(voice)) liveVoicesByBot[slug] = voice;
		}
	}
	const openaiLiveVoice =
		raw?.openaiLiveVoice && isOpenAiLiveVoiceId(raw.openaiLiveVoice)
			? raw.openaiLiveVoice
			: DEFAULT_OPENAI_LIVE_VOICE;
	const openaiLiveVoicesByBot: Record<string, OpenAiLiveVoiceId> = {};
	if (raw?.openaiLiveVoicesByBot && typeof raw.openaiLiveVoicesByBot === "object") {
		for (const [slug, voice] of Object.entries(raw.openaiLiveVoicesByBot)) {
			if (isOpenAiLiveVoiceId(voice)) openaiLiveVoicesByBot[slug] = voice;
		}
	}
	return {
		engine,
		liveProvider,
		liveVoice,
		liveVoiceChosen: raw?.liveVoiceChosen === true,
		liveVoicesByBot,
		openaiLiveVoice,
		openaiLiveVoiceChosen: raw?.openaiLiveVoiceChosen === true,
		openaiLiveVoicesByBot,
	};
}

/** Read the saved voice engine preference (`auto` when unset). */
export async function getVoicePreference(harness: Harness): Promise<VoicePreference> {
	return (await getVoiceSettings(harness)).engine;
}

/** Persist the owner's preferred voice transcription engine. */
export async function setVoicePreference(
	harness: Harness,
	engine: VoicePreference,
): Promise<VoicePreference> {
	await harness.commit(async (tx) => {
		(await tx.doc(VoiceSettingsDoc)).engine = engine;
	}, ctx);
	return engine;
}

/** Persist the owner's preferred Live Voice provider (`auto`, `openai`, or `google`). */
export async function setLiveProvider(
	harness: Harness,
	provider: LiveProviderPreference,
): Promise<VoiceSettings> {
	await harness.commit(async (tx) => {
		(await tx.doc(VoiceSettingsDoc)).liveProvider = provider;
	}, ctx);
	return getVoiceSettings(harness);
}

/** Persist the owner's chosen Gemini Live voice (global default and optional per-bot override). */
export async function setLiveVoice(
	harness: Harness,
	voice: LiveVoiceId,
	botSlug?: string,
): Promise<VoiceSettings> {
	await harness.commit(async (tx) => {
		const doc = await tx.doc(VoiceSettingsDoc);
		doc.liveVoice = voice;
		doc.liveVoiceChosen = true;
		if (botSlug) {
			if (!doc.liveVoicesByBot) doc.liveVoicesByBot = {};
			doc.liveVoicesByBot[botSlug] = voice;
		}
	}, ctx);
	return getVoiceSettings(harness);
}

/** Persist the owner's chosen OpenAI Realtime voice (global default and optional per-bot override). */
export async function setOpenAiLiveVoice(
	harness: Harness,
	voice: OpenAiLiveVoiceId,
	botSlug?: string,
): Promise<VoiceSettings> {
	await harness.commit(async (tx) => {
		const doc = await tx.doc(VoiceSettingsDoc);
		doc.openaiLiveVoice = voice;
		doc.openaiLiveVoiceChosen = true;
		if (botSlug) {
			if (!doc.openaiLiveVoicesByBot) doc.openaiLiveVoicesByBot = {};
			doc.openaiLiveVoicesByBot[botSlug] = voice;
		}
	}, ctx);
	return getVoiceSettings(harness);
}

/** Resolve the effective Gemini Live voice for one bot (per-bot override if set, else global default). */
export function resolveLiveVoice(settings: VoiceSettings, botSlug?: string): LiveVoiceId {
	if (botSlug) {
		const specific = settings.liveVoicesByBot[botSlug];
		if (specific && isLiveVoiceId(specific)) return specific;
	}
	return settings.liveVoice;
}

/** Resolve the effective OpenAI Realtime voice for one bot (per-bot override if set, else global default). */
export function resolveOpenAiLiveVoice(
	settings: VoiceSettings,
	botSlug?: string,
): OpenAiLiveVoiceId {
	if (botSlug) {
		const specific = settings.openaiLiveVoicesByBot[botSlug];
		if (specific && isOpenAiLiveVoiceId(specific)) return specific;
	}
	return settings.openaiLiveVoice;
}

/** Resolve which concrete Live Voice provider is active for the saved preference and connected API keys. */
export function resolveActiveLiveProvider(
	pref: LiveProviderPreference,
	available: { openai: boolean; google: boolean },
): LiveProviderId | null {
	return pref === "openai"
		? available.openai
			? "openai"
			: null
		: available.google
			? "google"
			: null;
}

/** Read the saved Google Gemini API key from `state/model-auth.json`, if present (never log or return it). */
export async function readGoogleVoiceKey(stateDir: string): Promise<string | undefined> {
	return readCloudApiKey(stateDir, "google");
}

/** Read the saved OpenAI API key from `state/model-auth.json`, if present (never log or return it). */
export async function readOpenAiVoiceKey(stateDir: string): Promise<string | undefined> {
	return readCloudApiKey(stateDir, "openai");
}

/** Type guard for valid `VoicePreference` values. */
export function isVoicePreference(value: unknown): value is VoicePreference {
	return typeof value === "string" && (VOICE_PREFERENCES as readonly string[]).includes(value);
}

/** Type guard for valid `VoiceLanguage` values. */
export function isVoiceLanguage(value: unknown): value is VoiceLanguage {
	return typeof value === "string" && (VOICE_LANGUAGES as readonly string[]).includes(value);
}

/**
 * Sniff an audio container from its leading magic bytes (D5).
 * Returns undefined for empty or non-audio payloads so arbitrary files are refused.
 */
export function sniffAudioFormat(bytes: Buffer): AudioFormat | undefined {
	if (bytes.length < 4) return undefined;
	// EBML / WebM / Matroska: 1A 45 DF A3
	if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
		return { ext: "webm", mime: "audio/webm" };
	}
	// Ogg container (Opus/Vorbis): "OggS"
	if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
		return { ext: "ogg", mime: "audio/ogg" };
	}
	// RIFF WAVE: "RIFF" .... "WAVE"
	if (
		bytes.length >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x41 &&
		bytes[10] === 0x56 &&
		bytes[11] === 0x45
	) {
		return { ext: "wav", mime: "audio/wav" };
	}
	// ISO Base Media / MP4 / M4A: bytes 4..7 == "ftyp"
	if (
		bytes.length >= 8 &&
		bytes[4] === 0x66 &&
		bytes[5] === 0x74 &&
		bytes[6] === 0x79 &&
		bytes[7] === 0x70
	) {
		return { ext: "m4a", mime: "audio/mp4" };
	}
	// FLAC: "fLaC"
	if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
		return { ext: "flac", mime: "audio/flac" };
	}
	// MP3: "ID3" tag or MPEG frame sync (FF FB / FF F3 / FF F2 / FF FA)
	if (
		(bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
		(bytes[0] === 0xff &&
			(bytes[1] === 0xfb || bytes[1] === 0xf3 || bytes[1] === 0xf2 || bytes[1] === 0xfa))
	) {
		return { ext: "mp3", mime: "audio/mpeg" };
	}
	return undefined;
}

/** Injectable dependencies for local binary lookup, command execution, and HTTP fetches (tests). */
export type VoiceDeps = {
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
	platform?: NodeJS.Platform;
	exists?: (filePath: string) => boolean;
	readFile?: (filePath: string) => string;
	which?: (bin: string) => string | undefined;
	execFile?: (
		file: string,
		args: string[],
		options: { timeout: number; maxBuffer: number },
	) => Promise<{ stdout: string; stderr: string }>;
	fetch?: typeof globalThis.fetch;
	now?: () => number;
};

const WHISPER_MODEL_CANDIDATES = [
	"ggml-large-v3-turbo.bin",
	"ggml-large-v3-turbo-q5_0.bin",
	"ggml-medium.bin",
	"ggml-small.bin",
	"ggml-base.bin",
] as const;

const LOCAL_TIMEOUT_MS = 120_000;
const LOCAL_MAX_BUFFER = 4 * 1024 * 1024;

function defaultWhich(bin: string, env: NodeJS.ProcessEnv): string | undefined {
	const pathValue = env.PATH ?? "";
	for (const dir of pathValue.split(path.delimiter)) {
		if (!dir) continue;
		const full = path.join(dir, bin);
		if (existsSync(full)) return full;
	}
	return undefined;
}

/** Detect an installed `whisper-cli` (`whisper.cpp`) binary and a usable GGML model file on the host. */
export function detectLocalWhisper(
	deps: VoiceDeps = {},
): { binPath: string; modelPath: string; modelName: string } | undefined {
	const env = deps.env ?? process.env;
	const exists = deps.exists ?? existsSync;
	const which = deps.which ?? ((bin: string) => defaultWhich(bin, env));
	const explicitBin = env.PI_BOT_WHISPER_PATH?.trim();
	const binPath = explicitBin
		? exists(explicitBin)
			? explicitBin
			: undefined
		: which("whisper-cli");
	if (!binPath) return undefined;

	const explicitModel = env.PI_BOT_WHISPER_MODEL?.trim();
	if (explicitModel) {
		if (!exists(explicitModel)) return undefined;
		return {
			binPath,
			modelPath: explicitModel,
			modelName: path.basename(explicitModel, ".bin"),
		};
	}

	const home = deps.homeDir ?? os.homedir();
	const cacheDir = path.join(home, ".cache", "whisper");
	for (const candidate of WHISPER_MODEL_CANDIDATES) {
		const full = path.join(cacheDir, candidate);
		if (exists(full)) {
			return {
				binPath,
				modelPath: full,
				modelName: candidate.replace(/^ggml-/, "").replace(/\.bin$/, ""),
			};
		}
	}
	return undefined;
}

/** Detect an installed `anomalyco/hex` CLI binary (`hex`) on the host. */
export function detectLocalHex(deps: VoiceDeps = {}): { binPath: string } | undefined {
	const env = deps.env ?? process.env;
	const exists = deps.exists ?? existsSync;
	const which = deps.which ?? ((bin: string) => defaultWhich(bin, env));
	const explicitBin = env.PI_BOT_HEX_PATH?.trim();
	const binPath = explicitBin ? (exists(explicitBin) ? explicitBin : undefined) : which("hex");
	return binPath ? { binPath } : undefined;
}

function formatHandyModelName(modelId: string): string {
	const base = path
		.basename(modelId.trim())
		.replace(/\.(gguf|bin)$/i, "")
		.replace(/-[qQ][0-9A-Za-z_]+$/, "")
		.trim();
	return base || "handy";
}

function readHandySelectedModel(
	deps: VoiceDeps,
	home: string,
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
): string | undefined {
	const exists = deps.exists ?? existsSync;
	const readFile = deps.readFile ?? ((filePath: string) => readFileSync(filePath, "utf8"));
	const xdgDataHome = env.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share");
	const settingsPath =
		platform === "darwin"
			? path.join(home, "Library", "Application Support", "com.pais.handy", "settings_store.json")
			: path.join(xdgDataHome, "com.pais.handy", "settings_store.json");
	if (!exists(settingsPath)) return undefined;
	try {
		const raw = JSON.parse(readFile(settingsPath)) as {
			selected_model?: unknown;
			settings?: { selected_model?: unknown };
		};
		const candidate = raw.settings?.selected_model ?? raw.selected_model;
		return typeof candidate === "string" && candidate.trim() !== "" ? candidate.trim() : undefined;
	} catch {
		return undefined;
	}
}

/** Detect an installed Handy desktop CLI binary (`handy` / `/Applications/Handy.app`) with an active model. */
export function detectLocalHandy(
	deps: VoiceDeps = {},
): { binPath: string; modelId?: string; modelName: string } | undefined {
	const env = deps.env ?? process.env;
	const exists = deps.exists ?? existsSync;
	const which = deps.which ?? ((bin: string) => defaultWhich(bin, env));
	const home = deps.homeDir ?? os.homedir();
	const platform = deps.platform ?? process.platform;
	const explicitBin = env.PI_BOT_HANDY_PATH?.trim();
	let binPath: string | undefined;
	if (explicitBin) {
		binPath = exists(explicitBin) ? explicitBin : undefined;
	} else {
		binPath = which("handy");
		if (!binPath && platform === "darwin") {
			for (const candidate of [
				"/Applications/Handy.app/Contents/MacOS/handy",
				path.join(home, "Applications", "Handy.app", "Contents", "MacOS", "handy"),
			]) {
				if (exists(candidate)) {
					binPath = candidate;
					break;
				}
			}
		}
	}
	if (!binPath) return undefined;

	const explicitModel = env.PI_BOT_HANDY_MODEL?.trim();
	if (explicitModel) {
		return {
			binPath,
			modelId: explicitModel,
			modelName: formatHandyModelName(explicitModel),
		};
	}

	const selectedModel = readHandySelectedModel(deps, home, platform, env);
	if (!selectedModel) return undefined;
	return {
		binPath,
		modelName: formatHandyModelName(selectedModel),
	};
}

async function readCloudApiKey(
	stateDir: string,
	provider: "groq" | "openai" | "google",
): Promise<string | undefined> {
	try {
		const store = fileCredentialStore(modelAuthPath(stateDir));
		const cred = await store.read(provider);
		if (cred && cred.type === "api_key" && typeof cred.key === "string" && cred.key.trim() !== "") {
			return cred.key.trim();
		}
	} catch {
		// Unreadable or absent credential file: treat provider as unavailable here.
	}
	return undefined;
}

/** List all available server-side STT engines in priority order (local-first, then fast cloud). */
export async function listAvailableVoiceEngines(
	stateDir: string,
	deps: VoiceDeps = {},
): Promise<VoiceEngineInfo[]> {
	const out: VoiceEngineInfo[] = [];
	const whisper = detectLocalWhisper(deps);
	if (whisper) {
		out.push({
			id: "whisper-cli",
			label: `Whisper local (${whisper.modelName})`,
			kind: "local",
			model: whisper.modelName,
		});
	}
	const hex = detectLocalHex(deps);
	if (hex) {
		out.push({
			id: "hex",
			label: "Hex local",
			kind: "local",
			model: "hex",
		});
	}
	const handy = detectLocalHandy(deps);
	if (handy) {
		out.push({
			id: "handy",
			label: handy.modelName === "handy" ? "Handy local" : `Handy local (${handy.modelName})`,
			kind: "local",
			model: handy.modelName,
		});
	}
	const [groqKey, openaiKey, googleKey] = await Promise.all([
		readCloudApiKey(stateDir, "groq"),
		readCloudApiKey(stateDir, "openai"),
		readCloudApiKey(stateDir, "google"),
	]);
	if (groqKey) {
		out.push({
			id: "groq",
			label: "Groq (Whisper Turbo)",
			kind: "cloud",
			model: "whisper-large-v3-turbo",
		});
	}
	if (openaiKey) {
		out.push({
			id: "openai",
			label: "OpenAI (GPT-4o mini Transcribe)",
			kind: "cloud",
			model: "gpt-4o-mini-transcribe",
		});
	}
	if (googleKey) {
		out.push({
			id: "google",
			label: "Google Gemini (2.5 Flash)",
			kind: "cloud",
			model: "gemini-2.5-flash",
		});
	}
	return out;
}

/** Pick the recommended engine from `available`, or `"browser"` when no server engine is configured. */
export function recommendedVoiceEngine(
	available: readonly VoiceEngineInfo[],
): VoiceEngineId | "browser" {
	return available[0]?.id ?? "browser";
}

function sanitizeError(message: string, secret?: string): string {
	const cleaned = secret ? message.replaceAll(secret, "[redacted]") : message;
	return cleaned.replace(/\s+/g, " ").trim().slice(0, 240);
}

async function runExec(
	file: string,
	args: string[],
	deps: VoiceDeps,
): Promise<{ stdout: string; stderr: string }> {
	const runner =
		deps.execFile ??
		(async (cmd: string, argv: string[], opts: { timeout: number; maxBuffer: number }) => {
			const res = await execFileAsync(cmd, argv, {
				encoding: "utf8",
				timeout: opts.timeout,
				maxBuffer: opts.maxBuffer,
			});
			return { stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
		});
	return runner(file, args, { timeout: LOCAL_TIMEOUT_MS, maxBuffer: LOCAL_MAX_BUFFER });
}

async function transcribeWithOpenAiCompat(options: {
	url: string;
	apiKey: string;
	model: string;
	engine: "groq" | "openai";
	bytes: Buffer;
	format: AudioFormat;
	language: VoiceLanguage;
	fetchFn: typeof globalThis.fetch;
}): Promise<string> {
	const form = new FormData();
	const blob = new Blob([new Uint8Array(options.bytes)], { type: options.format.mime });
	form.append("file", blob, `voice.${options.format.ext}`);
	form.append("model", options.model);
	if (options.language !== "auto") form.append("language", options.language);
	let response: Response;
	try {
		response = await options.fetchFn(options.url, {
			method: "POST",
			headers: { Authorization: `Bearer ${options.apiKey}` },
			body: form,
		});
	} catch (error) {
		throw new VoiceError(
			"upstream",
			`Could not reach ${options.engine} transcription service: ${sanitizeError(error instanceof Error ? error.message : String(error), options.apiKey)}`,
		);
	}
	if (!response.ok) {
		const bodyText = await response.text().catch(() => "");
		throw new VoiceError(
			"upstream",
			`Transcription failed (${options.engine} HTTP ${response.status}): ${sanitizeError(bodyText, options.apiKey) || "provider error"}`,
		);
	}
	const data = (await response.json().catch(() => undefined)) as { text?: unknown } | undefined;
	if (!data || typeof data.text !== "string") {
		throw new VoiceError("upstream", `Unexpected response from ${options.engine} transcription.`);
	}
	return data.text.trim();
}

async function transcribeWithGemini(options: {
	apiKey: string;
	bytes: Buffer;
	format: AudioFormat;
	language: VoiceLanguage;
	fetchFn: typeof globalThis.fetch;
}): Promise<string> {
	const langHint =
		options.language === "vi"
			? " The speaker is speaking Vietnamese (possibly with English terms)."
			: options.language === "en"
				? " The speaker is speaking English."
				: "";
	const prompt = `Transcribe this audio accurately in its spoken language (preserve Vietnamese diacritics and any English words verbatim).${langHint} Return only the transcript text, with no extra commentary.`;
	let response: Response;
	try {
		response = await options.fetchFn(
			"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					// Pass key in header only — never in URL query string.
					"x-goog-api-key": options.apiKey,
				},
				body: JSON.stringify({
					contents: [
						{
							parts: [
								{ text: prompt },
								{
									inline_data: {
										mime_type: options.format.mime,
										data: options.bytes.toString("base64"),
									},
								},
							],
						},
					],
				}),
			},
		);
	} catch (error) {
		throw new VoiceError(
			"upstream",
			`Could not reach Google Gemini transcription service: ${sanitizeError(error instanceof Error ? error.message : String(error), options.apiKey)}`,
		);
	}
	if (!response.ok) {
		const bodyText = await response.text().catch(() => "");
		throw new VoiceError(
			"upstream",
			`Transcription failed (Google Gemini HTTP ${response.status}): ${sanitizeError(bodyText, options.apiKey) || "provider error"}`,
		);
	}
	const payload = (await response.json().catch(() => undefined)) as
		| { candidates?: { content?: { parts?: { text?: unknown }[] } }[] }
		| undefined;
	const parts = payload?.candidates?.[0]?.content?.parts ?? [];
	const text = parts
		.map((part) => (typeof part.text === "string" ? part.text : ""))
		.join("")
		.trim();
	return text;
}

function isWav16kMonoPcm(bytes: Buffer): boolean {
	if (
		bytes.length < 36 ||
		bytes.toString("latin1", 0, 4) !== "RIFF" ||
		bytes.toString("latin1", 8, 12) !== "WAVE"
	) {
		return false;
	}
	let offset = 12;
	while (offset + 8 <= bytes.length) {
		const chunkId = bytes.toString("latin1", offset, offset + 4);
		const chunkSize = bytes.readUInt32LE(offset + 4);
		if (chunkId === "fmt ") {
			if (chunkSize < 16 || offset + 8 + 16 > bytes.length) return false;
			const audioFormat = bytes.readUInt16LE(offset + 8);
			const channels = bytes.readUInt16LE(offset + 10);
			const sampleRate = bytes.readUInt32LE(offset + 12);
			const bitsPerSample = bytes.readUInt16LE(offset + 22);
			return audioFormat === 1 && channels === 1 && sampleRate === 16_000 && bitsPerSample === 16;
		}
		offset += 8 + chunkSize + (chunkSize % 2);
	}
	return false;
}

function parseHandyOutput(stdout: string, fallbackModel: string): { text: string; model: string } {
	const trimmed = stdout.trim();
	const lines = trimmed
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.startsWith("{"));
	const candidates = [trimmed, ...lines.reverse()];

	for (const candidate of candidates) {
		if (!candidate) continue;
		try {
			const parsed = JSON.parse(candidate) as { text?: unknown; model?: unknown };
			if (parsed && typeof parsed.text === "string") {
				const model =
					typeof parsed.model === "string" && parsed.model.trim() !== ""
						? formatHandyModelName(parsed.model)
						: fallbackModel;
				return { text: parsed.text.trim(), model };
			}
		} catch {
			// Try fallback candidate if available.
		}
	}
	throw new VoiceError("upstream", "Unexpected response from Handy transcription.");
}

async function convertToWav16kMono(
	rawFile: string,
	bytes: Buffer,
	format: AudioFormat,
	tempDir: string,
	deps: VoiceDeps,
	requireWav: boolean,
): Promise<string> {
	if (format.ext === "wav" && isWav16kMonoPcm(bytes)) return rawFile;
	const env = deps.env ?? process.env;
	const exists = deps.exists ?? existsSync;
	const which = deps.which ?? ((bin: string) => defaultWhich(bin, env));
	const platform = deps.platform ?? process.platform;
	const wavFile = path.join(tempDir, "converted.wav");

	const ffmpeg = which("ffmpeg");
	if (ffmpeg) {
		await runExec(
			ffmpeg,
			["-y", "-i", rawFile, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavFile],
			deps,
		);
		chmodSync(wavFile, 0o600);
		return wavFile;
	}

	if (
		format.ext === "wav" ||
		format.ext === "m4a" ||
		format.ext === "mp3" ||
		format.ext === "flac"
	) {
		const afconvert =
			which("afconvert") ??
			(platform === "darwin" && exists("/usr/bin/afconvert") ? "/usr/bin/afconvert" : undefined);
		if (afconvert) {
			try {
				await runExec(
					afconvert,
					["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", rawFile, wavFile],
					deps,
				);
				chmodSync(wavFile, 0o600);
				return wavFile;
			} catch {
				if (requireWav) {
					throw new VoiceError(
						"unavailable",
						"Could not convert audio for Handy with afconvert. Install ffmpeg (for example `brew install ffmpeg`) or send 16 kHz mono WAV.",
					);
				}
				return rawFile;
			}
		}
	}

	if (requireWav) {
		throw new VoiceError(
			"unavailable",
			`Handy requires 16 kHz mono WAV audio. Install ffmpeg (for example \`brew install ffmpeg\`) to transcribe ${format.ext.toUpperCase()} recordings.`,
		);
	}
	return rawFile;
}

async function transcribeWithLocalBinary(options: {
	engine: "whisper-cli" | "hex" | "handy";
	bytes: Buffer;
	format: AudioFormat;
	language: VoiceLanguage;
	deps: VoiceDeps;
}): Promise<{ text: string; model: string }> {
	const tempDir = mkdtempSync(path.join(os.tmpdir(), "pibot-voice-"));
	chmodSync(tempDir, 0o700);
	try {
		const rawFile = path.join(tempDir, `input.${options.format.ext}`);
		writeFileSync(rawFile, options.bytes, { mode: 0o600 });
		chmodSync(rawFile, 0o600);

		if (options.engine === "whisper-cli") {
			const whisper = detectLocalWhisper(options.deps);
			if (!whisper) {
				throw new VoiceError(
					"unavailable",
					"whisper-cli or its model file is not installed on this host.",
				);
			}
			const targetFile = await convertToWav16kMono(
				rawFile,
				options.bytes,
				options.format,
				tempDir,
				options.deps,
				false,
			);
			const args = [
				"-m",
				whisper.modelPath,
				"-f",
				targetFile,
				"-nt",
				"-np",
				"-l",
				options.language === "auto" ? "auto" : options.language,
			];
			const { stdout } = await runExec(whisper.binPath, args, options.deps);
			return { text: stdout.trim(), model: whisper.modelName };
		}

		if (options.engine === "handy") {
			const handy = detectLocalHandy(options.deps);
			if (!handy) {
				throw new VoiceError("unavailable", "Handy is not installed on this host.");
			}
			const targetFile = await convertToWav16kMono(
				rawFile,
				options.bytes,
				options.format,
				tempDir,
				options.deps,
				true,
			);
			const args = ["--transcribe-file", targetFile, "--json"];
			if (handy.modelId) args.push("--model", handy.modelId);
			const { stdout } = await runExec(handy.binPath, args, options.deps);
			return parseHandyOutput(stdout, handy.modelName);
		}

		const hex = detectLocalHex(options.deps);
		if (!hex) {
			throw new VoiceError("unavailable", "Hex CLI is not installed on this host.");
		}
		const args = ["transcribe", rawFile];
		if (options.language !== "auto") args.push("--language", options.language);
		const { stdout } = await runExec(hex.binPath, args, options.deps);
		return { text: stdout.trim(), model: "hex" };
	} catch (error) {
		if (error instanceof VoiceError) throw error;
		const stderr =
			typeof error === "object" &&
			error !== null &&
			"stderr" in error &&
			typeof (error as { stderr?: unknown }).stderr === "string"
				? (error as { stderr: string }).stderr.trim()
				: "";
		const detail = stderr || (error instanceof Error ? error.message : String(error));
		throw new VoiceError(
			"upstream",
			`Local transcription (${options.engine}) failed: ${sanitizeError(detail)}`,
		);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
}

/**
 * Transcribe raw audio bytes using the chosen or auto-detected server STT engine.
 * Validates size + magic bytes, checks API spend limits for cloud engines, and cleans up local temp files.
 */
export async function transcribeAudio(options: {
	stateDir: string;
	bytes: Buffer;
	language?: VoiceLanguage;
	preference?: VoicePreference;
	usage?: Pick<Usage, "blocksProvider">;
	deps?: VoiceDeps;
}): Promise<VoiceResult> {
	const deps = options.deps ?? {};
	const now = deps.now ?? Date.now;
	const startedAt = now();
	if (options.bytes.length === 0 || options.bytes.length > VOICE_MAX_BYTES) {
		throw new VoiceError("invalid", "Audio recording is empty or larger than 25 MB.");
	}
	const format = sniffAudioFormat(options.bytes);
	if (!format) {
		throw new VoiceError("invalid", "Unsupported audio format.");
	}
	const language = options.language ?? "auto";
	const preference = options.preference ?? "auto";
	if (preference === "browser") {
		throw new VoiceError(
			"unavailable",
			"Server transcription is turned off (Browser dictation only is selected).",
		);
	}
	const available = await listAvailableVoiceEngines(options.stateDir, deps);
	const chosen =
		preference === "auto" ? available[0] : available.find((item) => item.id === preference);
	if (!chosen) {
		throw new VoiceError(
			"unavailable",
			preference === "auto"
				? "No server transcription engine is set up. Connect Groq, OpenAI, or Google Gemini in Settings › AI accounts, or install whisper-cli / hex / Handy."
				: `Voice engine "${preference}" is not available on this server.`,
		);
	}

	if (chosen.kind === "local") {
		const local = await transcribeWithLocalBinary({
			engine: chosen.id as "whisper-cli" | "hex" | "handy",
			bytes: options.bytes,
			format,
			language,
			deps,
		});
		return {
			text: local.text,
			engine: chosen.id,
			model: local.model,
			durationMs: Math.max(0, now() - startedAt),
		};
	}

	const cloudProvider = chosen.id as "groq" | "openai" | "google";
	if (options.usage && (await options.usage.blocksProvider(cloudProvider))) {
		throw new VoiceError(
			"limit",
			"Your monthly API key spend limit has been reached. Raise it in Settings › Usage to transcribe voice memos.",
		);
	}
	const apiKey = await readCloudApiKey(options.stateDir, cloudProvider);
	if (!apiKey) {
		throw new VoiceError("unavailable", `No API key saved for ${chosen.label}.`);
	}
	const fetchFn = deps.fetch ?? globalThis.fetch;
	let text: string;
	if (cloudProvider === "groq") {
		text = await transcribeWithOpenAiCompat({
			url: "https://api.groq.com/openai/v1/audio/transcriptions",
			apiKey,
			model: chosen.model,
			engine: "groq",
			bytes: options.bytes,
			format,
			language,
			fetchFn,
		});
	} else if (cloudProvider === "openai") {
		text = await transcribeWithOpenAiCompat({
			url: "https://api.openai.com/v1/audio/transcriptions",
			apiKey,
			model: chosen.model,
			engine: "openai",
			bytes: options.bytes,
			format,
			language,
			fetchFn,
		});
	} else {
		text = await transcribeWithGemini({
			apiKey,
			bytes: options.bytes,
			format,
			language,
			fetchFn,
		});
	}
	return {
		text,
		engine: chosen.id,
		model: chosen.model,
		durationMs: Math.max(0, now() - startedAt),
	};
}
