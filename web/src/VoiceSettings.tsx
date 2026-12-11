// Voice input preferences in Settings › General › Appearance (M8, docs/m8-design.md D2 & D4):
// browser voice language (`pibot.voiceLang`) and server transcription engine (`GET/PUT /api/voice`).
import { useEffect, useState } from "react";
import {
	DEFAULT_LIVE_VOICE,
	DEFAULT_OPENAI_LIVE_VOICE,
	type LiveProviderId,
	type LiveProviderPreference,
	liveVoicesForProvider,
} from "../../src/shared/voice-live.ts";
import { api, UnauthorizedError, type VoiceStatusInfo } from "./api.ts";
import { tr } from "./i18n.ts";
import { SettingRow } from "./SettingRows.tsx";
import { loadVoiceLang, saveVoiceLang, type VoiceLang } from "./voice.ts";

export function VoiceSettingsRows(props: { onUnauthorized: () => void }) {
	const { onUnauthorized } = props;
	const [lang, setLang] = useState<VoiceLang>(loadVoiceLang);
	const [status, setStatus] = useState<VoiceStatusInfo | undefined>();
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | undefined>();

	useEffect(() => {
		let cancelled = false;
		void api
			.voiceStatus()
			.then((info) => {
				if (!cancelled) setStatus(info);
			})
			.catch((cause) => {
				if (cancelled) return;
				if (cause instanceof UnauthorizedError) onUnauthorized();
			});
		return () => {
			cancelled = true;
		};
	}, [onUnauthorized]);

	const handleEngineChange = async (next: VoiceStatusInfo["engine"]) => {
		setSaving(true);
		setError(undefined);
		try {
			setStatus(await api.setVoiceEngine(next));
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSaving(false);
		}
	};

	const handleLiveProviderChange = async (next: LiveProviderPreference) => {
		setSaving(true);
		setError(undefined);
		try {
			setStatus(await api.setLiveProvider(next));
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSaving(false);
		}
	};

	const handleLiveVoiceChange = async (next: string, provider: LiveProviderId) => {
		setSaving(true);
		setError(undefined);
		try {
			setStatus(await api.setLiveVoice(next, undefined, provider));
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSaving(false);
		}
	};

	const livePref: LiveProviderPreference = status?.live?.provider ?? "google";
	const shownLiveProvider: LiveProviderId = livePref;
	const shownLiveVoices = liveVoicesForProvider(shownLiveProvider);
	const shownLiveVoiceValue =
		shownLiveProvider === "openai"
			? (status?.live?.openaiVoice ?? DEFAULT_OPENAI_LIVE_VOICE)
			: (status?.live?.voice ?? DEFAULT_LIVE_VOICE);

	const activeSummary = (() => {
		if (!status)
			return tr(
				"Live dictation works in Chrome and Safari. Add a Groq, OpenAI, or Google Gemini API key in AI accounts — or install whisper-cli / hex / Handy — for server transcription.",
			);
		if (status.engine === "browser")
			return tr(
				"Using browser dictation only (audio stays in your browser and is not sent to the server).",
			);
		if (status.engine === "auto") {
			const fallback = status.available[0];
			if (fallback) {
				const where =
					fallback.kind === "local" ? tr("offline on this computer") : tr("via your saved API key");
				return tr(
					"Live dictation in Chrome and Safari; automatic fallback to {label} ({where}) when browser dictation isn't available. Pick {label} above to use it always.",
					{ label: fallback.label, where },
				);
			}
			return tr(
				"Using live browser dictation. To enable server transcription (or Firefox support), add a Groq, OpenAI, or Google Gemini API key in Settings › AI accounts, or install whisper-cli (model in ~/.cache/whisper) / hex / Handy.",
			);
		}
		const chosen = status.available.find((item) => item.id === status.engine);
		if (chosen)
			return tr("Recording voice memos with {label} ({where}).", {
				label: chosen.label,
				where:
					chosen.kind === "local" ? tr("offline on this computer") : tr("via your saved API key"),
			});
		return tr(
			"Selected engine is unavailable; falling back to browser dictation. Check Settings › AI accounts (API key) or whisper-cli / hex / Handy.",
		);
	})();

	return (
		<>
			<SettingRow label={tr("Voice language")}>
				<select
					aria-label={tr("Voice language")}
					value={lang}
					onChange={(event) => {
						const next = event.target.value as VoiceLang;
						setLang(next);
						saveVoiceLang(next);
					}}
				>
					<option value="auto">{tr("Auto")}</option>
					<option value="vi">Tiếng Việt</option>
					<option value="en">English</option>
				</select>
			</SettingRow>
			<SettingRow label={tr("Voice transcription")}>
				<select
					aria-label={tr("Voice transcription")}
					disabled={saving || !status}
					value={status?.engine ?? "auto"}
					onChange={(event) =>
						void handleEngineChange(event.target.value as VoiceStatusInfo["engine"])
					}
				>
					<option value="auto">{tr("Automatic")}</option>
					{(status?.available ?? []).map((item) => (
						<option key={item.id} value={item.id}>
							{item.label}
						</option>
					))}
					<option value="browser">{tr("Browser dictation only")}</option>
				</select>
			</SettingRow>
			<SettingRow label={tr("Live voice provider")}>
				<select
					aria-label={tr("Live voice provider")}
					disabled={saving || !status}
					value={livePref}
					onChange={(event) =>
						void handleLiveProviderChange(event.target.value as LiveProviderPreference)
					}
				>
					<option value="openai">OpenAI Realtime</option>
					<option value="google">Google Gemini Live</option>
				</select>
			</SettingRow>
			<SettingRow label={tr("Live voice")}>
				<select
					aria-label={tr("Live voice")}
					disabled={saving || !status}
					value={shownLiveVoiceValue}
					onChange={(event) => void handleLiveVoiceChange(event.target.value, shownLiveProvider)}
				>
					{shownLiveVoices.map((item) => (
						<option key={item.id} value={item.id}>
							{item.label} — {tr(item.trait)}
						</option>
					))}
				</select>
			</SettingRow>
			<p className="hint">{error ?? activeSummary}</p>
		</>
	);
}
