// HTTP & WebSocket API handlers for M8 Voice (docs/m8-design.md): status, engine & live-voice preferences,
// raw audio transcription, voice preview, OpenAI Realtime WebRTC SDP/bridge/transcript endpoints, and Gemini Live WS.
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { BotHarness } from "../core/harness.ts";
import {
	getVoicePreference,
	getVoiceSettings,
	isVoiceLanguage,
	isVoicePreference,
	listAvailableVoiceEngines,
	readGoogleVoiceKey,
	readOpenAiVoiceKey,
	recommendedVoiceEngine,
	resolveActiveLiveProvider,
	resolveLiveVoice,
	resolveOpenAiLiveVoice,
	setLiveProvider,
	setLiveVoice,
	setOpenAiLiveVoice,
	setVoicePreference,
	transcribeAudio,
	VOICE_MAX_BYTES,
	type VoiceDeps,
	VoiceError,
	type VoiceLanguage,
	type VoicePreference,
} from "../core/voice.ts";
import {
	createOpenAiRealtimeCall,
	geminiLiveModel,
	type LiveVoiceBridgeHandle,
	type LiveVoiceDeps,
	openaiRealtimeModel,
	persistLiveTurn,
	runBotHarnessBridge,
	startLiveVoiceBridge,
	synthesizeVoicePreview,
} from "../core/voice-live.ts";
import {
	isLiveProviderId,
	isLiveProviderPreference,
	isLiveVoiceId,
	isOpenAiLiveVoiceId,
	type LiveProviderId,
	type LiveVoiceId,
	type OpenAiLiveVoiceId,
} from "../shared/voice-live.ts";
import { type ApiResult, resolveBot } from "./api.ts";
import { HttpError } from "./http.ts";
import { acceptWebSocket, rejectWebSocketUpgrade } from "./ws-frame.ts";

function voiceErrorToHttp(error: VoiceError): HttpError {
	const status =
		error.code === "invalid"
			? 400
			: error.code === "limit"
				? 409
				: error.code === "unavailable"
					? 503
					: 502;
	return new HttpError(status, error.message);
}

/** `GET /api/voice`: current preference, available server STT engines, Live Voice status, and byte limit. */
export async function getVoiceApi(
	bot: BotHarness,
	deps?: VoiceDeps,
	liveDeps?: LiveVoiceDeps,
): Promise<ApiResult> {
	const [settings, available, googleKey, openaiKey] = await Promise.all([
		getVoiceSettings(bot.harness),
		listAvailableVoiceEngines(bot.stateDir, deps),
		readGoogleVoiceKey(bot.stateDir),
		readOpenAiVoiceKey(bot.stateDir),
	]);
	const providers = {
		openai: openaiKey !== undefined,
		google: googleKey !== undefined,
	};
	const activeProvider = resolveActiveLiveProvider(settings.liveProvider, providers);
	return {
		status: 200,
		json: {
			engine: settings.engine,
			available,
			recommended: recommendedVoiceEngine(available),
			maxBytes: VOICE_MAX_BYTES,
			live: {
				available: providers.openai || providers.google,
				provider: settings.liveProvider,
				activeProvider,
				providers,
				voice: settings.liveVoice,
				chosen: settings.liveVoiceChosen,
				voicesByBot: settings.liveVoicesByBot,
				model: geminiLiveModel(liveDeps).replace(/^models\//, ""),
				openaiVoice: settings.openaiLiveVoice,
				openaiChosen: settings.openaiLiveVoiceChosen,
				openaiVoicesByBot: settings.openaiLiveVoicesByBot,
				openaiModel: openaiRealtimeModel(liveDeps),
			},
		},
	};
}

/**
 * `PUT /api/voice { engine?, liveProvider?, liveVoice?, openaiLiveVoice?, botSlug? }`: save the owner's
 * preferred STT engine, Live Voice provider, and/or Live Voice selection (global + optional per-bot override).
 */
export async function putVoiceApi(
	bot: BotHarness,
	body: Record<string, unknown>,
	deps?: VoiceDeps,
	liveDeps?: LiveVoiceDeps,
): Promise<ApiResult> {
	const hasEngine = body.engine !== undefined;
	const hasLiveProvider = body.liveProvider !== undefined;
	const hasLiveVoice = body.liveVoice !== undefined;
	const hasOpenAiVoice = body.openaiLiveVoice !== undefined;
	if (!hasEngine && !hasLiveProvider && !hasLiveVoice && !hasOpenAiVoice) {
		throw new HttpError(
			400,
			'provide "engine", "liveProvider", "liveVoice", and/or "openaiLiveVoice"',
		);
	}
	if (hasEngine) {
		if (!isVoicePreference(body.engine)) {
			throw new HttpError(400, '"engine" must be a valid voice engine preference');
		}
		await setVoicePreference(bot.harness, body.engine);
	}
	if (hasLiveProvider) {
		if (!isLiveProviderPreference(body.liveProvider)) {
			throw new HttpError(400, '"liveProvider" must be "openai" or "google"');
		}
		await setLiveProvider(bot.harness, body.liveProvider);
	}
	let botSlug: string | undefined;
	if ((hasLiveVoice || hasOpenAiVoice) && body.botSlug !== undefined) {
		if (typeof body.botSlug !== "string" || body.botSlug.trim() === "") {
			throw new HttpError(400, '"botSlug" must be a non-empty string');
		}
		await resolveBot(bot, body.botSlug.trim());
		botSlug = body.botSlug.trim();
	}
	if (hasLiveVoice) {
		if (!isLiveVoiceId(body.liveVoice)) {
			throw new HttpError(400, '"liveVoice" must be a supported Gemini Live voice');
		}
		await setLiveVoice(bot.harness, body.liveVoice, botSlug);
	}
	if (hasOpenAiVoice) {
		if (!isOpenAiLiveVoiceId(body.openaiLiveVoice)) {
			throw new HttpError(400, '"openaiLiveVoice" must be a supported OpenAI Realtime voice');
		}
		await setOpenAiLiveVoice(bot.harness, body.openaiLiveVoice, botSlug);
	}
	return getVoiceApi(bot, deps, liveDeps);
}

/**
 * `POST /api/voice/transcribe?lang=auto|vi|en&engine=...` (raw audio body, at most 25 MiB):
 * validates audio magic bytes and transcribes via the selected server STT engine.
 */
export async function transcribeVoiceApi(
	bot: BotHarness,
	url: URL,
	readBody: () => Promise<Buffer>,
	deps?: VoiceDeps,
): Promise<ApiResult> {
	const langParam = url.searchParams.get("lang") ?? "auto";
	if (!isVoiceLanguage(langParam)) {
		throw new HttpError(400, '"lang" must be "auto", "vi", or "en"');
	}
	const engineParam = url.searchParams.get("engine");
	let preference: VoicePreference;
	if (engineParam !== null && engineParam !== "") {
		if (!isVoicePreference(engineParam)) {
			throw new HttpError(400, '"engine" must be a valid voice engine preference');
		}
		preference = engineParam;
	} else {
		preference = await getVoicePreference(bot.harness);
	}
	const bytes = await readBody();
	try {
		const result = await transcribeAudio({
			stateDir: bot.stateDir,
			bytes,
			language: langParam as VoiceLanguage,
			preference,
			usage: bot.usage,
			deps: { now: () => bot.now(), ...deps },
		});
		return { status: 200, json: result };
	} catch (error) {
		if (error instanceof VoiceError) throw voiceErrorToHttp(error);
		throw error;
	}
}

/** `POST /api/voice/live/preview { voice, provider?, lang? }`: synthesize a short sample of one prebuilt Live voice. */
export async function previewLiveVoiceApi(
	bot: BotHarness,
	body: Record<string, unknown>,
	liveDeps?: LiveVoiceDeps,
): Promise<ApiResult> {
	const providerRaw = body.provider ?? "google";
	if (!isLiveProviderId(providerRaw)) {
		throw new HttpError(400, '"provider" must be "openai" or "google"');
	}
	const provider: LiveProviderId = providerRaw;
	if (provider === "openai") {
		if (!isOpenAiLiveVoiceId(body.voice)) {
			throw new HttpError(400, '"voice" must be a supported OpenAI Realtime voice');
		}
	} else if (!isLiveVoiceId(body.voice)) {
		throw new HttpError(400, '"voice" must be a supported Gemini Live voice');
	}
	const langRaw = body.lang ?? "auto";
	if (!isVoiceLanguage(langRaw)) {
		throw new HttpError(400, '"lang" must be "auto", "vi", or "en"');
	}
	try {
		const result = await synthesizeVoicePreview({
			stateDir: bot.stateDir,
			voice: body.voice as LiveVoiceId | OpenAiLiveVoiceId,
			provider,
			lang: langRaw,
			usage: bot.usage,
			deps: liveDeps,
		});
		return { status: 200, json: result };
	} catch (error) {
		if (error instanceof VoiceError) throw voiceErrorToHttp(error);
		throw error;
	}
}

/** `POST /api/voice/live/openai/sdp { bot, sdp, voice?, lang? }`: exchange a browser WebRTC SDP offer with OpenAI Realtime. */
export async function openaiLiveSdpApi(
	bot: BotHarness,
	body: Record<string, unknown>,
	liveDeps?: LiveVoiceDeps,
): Promise<ApiResult> {
	const slug = typeof body.bot === "string" ? body.bot.trim() : "";
	if (!slug) throw new HttpError(400, '"bot" is required');
	await resolveBot(bot, slug);
	if (typeof body.sdp !== "string" || body.sdp.trim() === "") {
		throw new HttpError(400, '"sdp" must be a non-empty SDP offer');
	}
	const langRaw = body.lang ?? "auto";
	if (!isVoiceLanguage(langRaw)) {
		throw new HttpError(400, '"lang" must be "auto", "vi", or "en"');
	}
	const settings = await getVoiceSettings(bot.harness);
	let voice: OpenAiLiveVoiceId;
	if (body.voice !== undefined) {
		if (!isOpenAiLiveVoiceId(body.voice)) {
			throw new HttpError(400, '"voice" must be a supported OpenAI Realtime voice');
		}
		voice = body.voice;
	} else {
		voice = resolveOpenAiLiveVoice(settings, slug);
	}
	try {
		const result = await createOpenAiRealtimeCall({
			bot,
			slug,
			sdpOffer: body.sdp,
			voice,
			lang: langRaw,
			deps: liveDeps,
		});
		return { status: 200, json: result };
	} catch (error) {
		if (error instanceof VoiceError) throw voiceErrorToHttp(error);
		throw error;
	}
}

/** `POST /api/voice/live/bridge { bot, request }`: execute `ask_bot_harness` from an OpenAI Realtime WebRTC session. */
export async function liveVoiceBridgeApi(
	bot: BotHarness,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const slug = typeof body.bot === "string" ? body.bot.trim() : "";
	if (!slug) throw new HttpError(400, '"bot" is required');
	await resolveBot(bot, slug);
	if (
		typeof body.request !== "string" ||
		body.request.trim() === "" ||
		body.request.length > 4000
	) {
		throw new HttpError(400, '"request" must be a non-empty string (at most 4000 chars)');
	}
	const readOptionalId = (key: "sessionId" | "turnId" | "callId"): string | undefined => {
		const raw = body[key];
		if (raw === undefined) return undefined;
		if (typeof raw !== "string" || raw.length > 256) {
			throw new HttpError(400, `"${key}" must be a string (at most 256 chars)`);
		}
		const trimmed = raw.trim();
		return trimmed === "" ? undefined : trimmed;
	};
	const sessionId = readOptionalId("sessionId");
	const turnId = readOptionalId("turnId");
	const callId = readOptionalId("callId");
	const result = await runBotHarnessBridge(bot, slug, body.request, {
		...(sessionId ? { sessionId } : {}),
		...(turnId ? { turnId } : {}),
		...(callId ? { callId } : {}),
	});
	return { status: 200, json: result };
}

/** `POST /api/voice/live/transcript { bot, userText?, assistantText?, model, provider? }`: persist one spoken turn. */
export async function liveVoiceTranscriptApi(
	bot: BotHarness,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const slug = typeof body.bot === "string" ? body.bot.trim() : "";
	if (!slug) throw new HttpError(400, '"bot" is required');
	const { record } = await resolveBot(bot, slug);
	const userText = body.userText === undefined ? "" : body.userText;
	const assistantText = body.assistantText === undefined ? "" : body.assistantText;
	if (typeof userText !== "string" || userText.length > 16_000) {
		throw new HttpError(400, '"userText" must be a string (at most 16000 chars)');
	}
	if (typeof assistantText !== "string" || assistantText.length > 16_000) {
		throw new HttpError(400, '"assistantText" must be a string (at most 16000 chars)');
	}
	if (typeof body.model !== "string" || body.model.trim() === "" || body.model.length > 120) {
		throw new HttpError(400, '"model" must be a non-empty string');
	}
	const providerRaw = body.provider ?? "openai";
	if (!isLiveProviderId(providerRaw)) {
		throw new HttpError(400, '"provider" must be "openai" or "google"');
	}
	await persistLiveTurn(bot, record.conversationId, {
		userText,
		assistantText,
		model: body.model.trim(),
		provider: providerRaw,
		at: bot.now(),
	});
	return { status: 200, json: { ok: true } };
}

/**
 * Upgrade an authenticated same-origin HTTP request on `/api/voice/live/ws` to a Gemini Live bridge.
 * Enforces bot lookup, voice/lang validation, spend limit, and Google API key presence before sending `101`.
 */
export async function handleLiveVoiceUpgrade(options: {
	bot: BotHarness;
	req: IncomingMessage;
	socket: Duplex;
	head: Buffer;
	url: URL;
	activeBridges: Map<LiveVoiceBridgeHandle, string | undefined>;
	deviceTokenId?: string;
	deviceTokenExpiresAt?: number;
	isStillAuthorized?: () => boolean;
	liveDeps?: LiveVoiceDeps;
}): Promise<void> {
	const {
		bot,
		req,
		socket,
		head,
		url,
		activeBridges,
		deviceTokenId,
		deviceTokenExpiresAt,
		isStillAuthorized,
		liveDeps,
	} = options;
	const slug = url.searchParams.get("bot")?.trim() ?? "";
	if (!slug) {
		rejectWebSocketUpgrade(socket, 400, '"bot" query parameter is required');
		return;
	}
	try {
		await resolveBot(bot, slug);
	} catch (error) {
		const status = error instanceof HttpError ? error.status : 404;
		const message = error instanceof Error ? error.message : "unknown bot";
		rejectWebSocketUpgrade(socket, status, message);
		return;
	}
	const langParam = url.searchParams.get("lang") ?? "auto";
	if (!isVoiceLanguage(langParam)) {
		rejectWebSocketUpgrade(socket, 400, '"lang" must be "auto", "vi", or "en"');
		return;
	}
	const settings = await getVoiceSettings(bot.harness);
	const voiceParam = url.searchParams.get("voice");
	let voice: LiveVoiceId;
	if (voiceParam !== null && voiceParam !== "") {
		if (!isLiveVoiceId(voiceParam)) {
			rejectWebSocketUpgrade(socket, 400, '"voice" must be a supported Gemini Live voice');
			return;
		}
		voice = voiceParam;
	} else {
		voice = resolveLiveVoice(settings, slug);
	}
	if (await bot.usage.blocksProvider("google")) {
		rejectWebSocketUpgrade(
			socket,
			409,
			"Your monthly API key spend limit has been reached. Raise it in Settings › Usage.",
		);
		return;
	}
	const apiKey = await readGoogleVoiceKey(bot.stateDir);
	if (!apiKey) {
		rejectWebSocketUpgrade(
			socket,
			503,
			"Connect a Google Gemini API key in Settings › AI accounts to use Live voice.",
		);
		return;
	}

	if (socket.destroyed) return;
	if (isStillAuthorized && !isStillAuthorized()) {
		rejectWebSocketUpgrade(
			socket,
			401,
			deviceTokenId !== undefined ? "invalid or revoked device token" : "sign in required",
			deviceTokenId !== undefined ? { "WWW-Authenticate": "Bearer" } : {},
		);
		return;
	}
	const ws = acceptWebSocket(req, socket, head);
	if (!ws || ws.closed) return;

	let bridge: LiveVoiceBridgeHandle | undefined;
	try {
		bridge = await startLiveVoiceBridge({
			bot,
			slug,
			voice,
			lang: langParam,
			client: {
				sendJson: (msg) => ws.sendJson(msg),
				onMessage: (cb) =>
					ws.onMessage((data) => {
						// Check immutable expiry in memory per frame; the 15s timer checks devices.json for edits/idle expiry.
						if (deviceTokenExpiresAt !== undefined && bot.now() >= deviceTokenExpiresAt) {
							if (bridge) bridge.close("token expired");
							else ws.close(1008, "token expired");
							return;
						}
						cb(data);
					}),
				onClose: (cb) => ws.onClose(() => cb()),
				close: (code, reason) => ws.close(code, reason),
			},
			deps: { now: () => bot.now(), ...liveDeps },
		});
	} catch {
		ws.close(1011, "live voice unavailable");
		return;
	}
	const activeBridge = bridge;
	if (ws.closed) {
		activeBridge.close("client disconnected");
		return;
	}
	if (isStillAuthorized && !isStillAuthorized()) {
		activeBridge.close("revoked");
		return;
	}
	const authTimer = isStillAuthorized
		? setInterval(() => {
				if (!isStillAuthorized()) {
					clearInterval(authTimer);
					activeBridge.close("token expired");
				}
			}, 15_000)
		: undefined;
	authTimer?.unref();
	activeBridges.set(activeBridge, deviceTokenId);
	ws.onClose(() => {
		if (authTimer) clearInterval(authTimer);
		activeBridges.delete(activeBridge);
	});
}
