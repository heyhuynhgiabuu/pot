// Pure browser voice input helpers (M8, docs/m8-design.md D3–D4): language preference in localStorage,
// BCP-47 speech recognition mapping, cursor-safe transcript insertion (never auto-submits), and duration formatting.
import type { VoiceStatusInfo } from "./api.ts";

export type VoiceLang = "auto" | "vi" | "en";

export const VOICE_LANG_KEY = "pibot.voiceLang";

/** Read the saved voice language preference (`"auto"` when unset or invalid). */
export function loadVoiceLang(storage?: Pick<Storage, "getItem">): VoiceLang {
	try {
		const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
		const raw = store?.getItem(VOICE_LANG_KEY);
		if (raw === "vi" || raw === "en" || raw === "auto") return raw;
	} catch {
		// Private browsing or blocked storage: fall back to auto.
	}
	return "auto";
}

/** Save the browser's voice language preference. */
export function saveVoiceLang(lang: VoiceLang, storage?: Pick<Storage, "setItem">): void {
	try {
		const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
		store?.setItem(VOICE_LANG_KEY, lang);
	} catch {
		// Ignore storage quota or private-mode errors.
	}
}

/** Map `VoiceLang` to a BCP-47 tag for browser Web Speech API (`SpeechRecognition.lang`). */
export function speechRecognitionLang(lang: VoiceLang, navigatorLang?: string): string {
	if (lang === "vi") return "vi-VN";
	if (lang === "en") return "en-US";
	const nav = (
		navigatorLang ?? (typeof navigator !== "undefined" ? navigator.language : "")
	).toLowerCase();
	return nav.startsWith("vi") ? "vi-VN" : "en-US";
}

/**
 * Insert dictated or transcribed text at `caret` in `draft` with smart spacing, returning the updated text
 * and next caret position. Never submits the composer automatically (D3).
 */
export function insertTranscript(
	draft: string,
	caret: number,
	spoken: string,
): { text: string; caret: number } {
	const cleaned = spoken.trim();
	const pos = Math.max(0, Math.min(caret, draft.length));
	if (!cleaned) return { text: draft, caret: pos };
	const before = draft.slice(0, pos);
	const after = draft.slice(pos);
	const needLeadingSpace = before.length > 0 && !/\s$/.test(before);
	const needTrailingSpace = after.length > 0 && !/^\s/.test(after);
	const inserted = `${needLeadingSpace ? " " : ""}${cleaned}${needTrailingSpace ? " " : ""}`;
	const text = `${before}${inserted}${after}`;
	const nextCaret = before.length + (needLeadingSpace ? 1 : 0) + cleaned.length;
	return { text, caret: nextCaret };
}

/** Format recording duration in whole seconds as `m:ss` (e.g. `0:08`, `1:25`). */
export function formatVoiceDuration(seconds: number): string {
	const total = Math.max(0, Math.floor(seconds));
	const mins = Math.floor(total / 60);
	const secs = total % 60;
	return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

/**
 * True on macOS Safari, iOS Safari, and iOS Home Screen PWA webviews, where `webkitSpeechRecognition`
 * is unreliable with `continuous = true` and mic permissions require synchronous click activation.
 */
export function isSafariUserAgent(userAgent?: string): boolean {
	const ua = userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
	if (!ua || !/AppleWebKit/i.test(ua)) return false;
	if (/Chrome|Chromium|CriOS|Edg|EdgiOS|OPR|OPiOS|FxiOS|Firefox|Android/i.test(ua)) return false;
	return /Safari/i.test(ua) || /iPhone|iPad|iPod/i.test(ua);
}

/** Decide whether to record a server voice memo, use browser Web Speech, or report unsupported. */
export function selectVoiceMode(options: {
	status?: Pick<VoiceStatusInfo, "engine" | "available">;
	hasSpeechRecognition: boolean;
	hasMediaRecorder: boolean;
	isSafari: boolean;
}): "server" | "browser" | "unsupported" {
	const { status, hasSpeechRecognition, hasMediaRecorder, isSafari } = options;
	const explicitServerEngine =
		status !== undefined &&
		status.engine !== "auto" &&
		status.engine !== "browser" &&
		status.available.some((item) => item.id === status.engine);
	// Safari's webkitSpeechRecognition often stalls or drops audio (especially in iOS PWA / over Tailscale),
	// so prefer MediaRecorder + server STT whenever any backend is configured under `auto`.
	const safariAutoServerEngine =
		isSafari && status !== undefined && status.engine === "auto" && status.available.length > 0;
	const fallbackServerEngine =
		!hasSpeechRecognition &&
		status !== undefined &&
		status.engine !== "browser" &&
		status.available.length > 0;
	if (
		hasMediaRecorder &&
		(explicitServerEngine || safariAutoServerEngine || fallbackServerEngine)
	) {
		return "server";
	}
	if (hasSpeechRecognition) return "browser";
	return "unsupported";
}

const LIVE_READY_KEY = "pibot.liveReady";

/** Read whether the user has previously configured Live Voice on this origin (avoids mic prompt before picker). */
export function loadLiveReadyHint(): boolean {
	try {
		return typeof localStorage !== "undefined" && localStorage.getItem(LIVE_READY_KEY) === "1";
	} catch {
		return false;
	}
}

/** Persist or clear the Live Voice ready hint on this origin. */
export function saveLiveReadyHint(ready: boolean): void {
	try {
		if (typeof localStorage === "undefined") return;
		if (ready) localStorage.setItem(LIVE_READY_KEY, "1");
		else localStorage.removeItem(LIVE_READY_KEY);
	} catch {
		// Ignore restricted storage / private-mode errors.
	}
}
