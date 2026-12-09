// Settings Wave 1: language, theme, chat accent and composer spelling controls.
import { useSyncExternalStore } from "react";
import {
	ACCENTS,
	type ContextRingMode,
	defaultAppearance,
	readAppearance,
	setAppearance,
	subscribeAppearance,
	THEMES,
} from "./appearance.ts";
import { type Locale, locale, saveLocalePref, tr } from "./i18n.ts";
import { SettingRow } from "./SettingRows.tsx";

const CONTEXT_RING_OPTIONS: readonly [ContextRingMode, string][] = [
	["off", "Off"],
	["auto", "Auto"],
	["on", "On"],
];

/** Draw the current browser's appearance controls. */
export function AppearanceRows() {
	const { theme, accent, spelling, reduceMotion, contextRing } = useSyncExternalStore(
		subscribeAppearance,
		readAppearance,
		defaultAppearance,
	);
	const currentLocale = locale();
	const languageLabel = tr("Language");
	const themeLabel = tr("Theme");
	const accentLabel = tr("Accent");
	const spellingLabel = tr("Check spelling while typing");
	const reduceMotionLabel = tr("Reduce animations");
	const contextRingLabel = tr("Context & quota indicator");
	return (
		<>
			<SettingRow label={languageLabel}>
				<select
					aria-label={languageLabel}
					value={currentLocale}
					onChange={(event) => {
						const next = event.target.value as Locale;
						if (next === currentLocale) return;
						saveLocalePref(next);
						window.location.reload();
					}}
				>
					<option value="en">English</option>
					<option value="vi" lang="vi">
						Tiếng Việt
					</option>
				</select>
			</SettingRow>
			<SettingRow label={themeLabel}>
				<select
					aria-label={themeLabel}
					value={theme}
					onChange={(event) => setAppearance({ theme: event.target.value as keyof typeof THEMES })}
				>
					{Object.entries(THEMES).map(([value, label]) => (
						<option key={value} value={value}>
							{tr(label)}
						</option>
					))}
				</select>
			</SettingRow>
			<SettingRow label={accentLabel}>
				<select
					aria-label={accentLabel}
					value={accent}
					onChange={(event) =>
						setAppearance({ accent: event.target.value as keyof typeof ACCENTS })
					}
				>
					<option value="bot">{tr(ACCENTS.bot)}</option>
					{Object.entries(ACCENTS)
						.filter(([value]) => value !== "bot")
						.map(([value, label]) => (
							<option key={value} value={value}>
								{tr(label)}
							</option>
						))}
				</select>
			</SettingRow>
			<SettingRow label={spellingLabel}>
				<button
					type="button"
					role="switch"
					className={spelling ? "switch on bare" : "switch bare"}
					aria-checked={spelling}
					aria-label={spellingLabel}
					onClick={() => setAppearance({ spelling: !spelling })}
				>
					<span className="switch-track" aria-hidden="true">
						<span className="switch-knob" />
					</span>
				</button>
			</SettingRow>
			<SettingRow label={reduceMotionLabel}>
				<button
					type="button"
					role="switch"
					className={reduceMotion ? "switch on bare" : "switch bare"}
					aria-checked={reduceMotion}
					aria-label={reduceMotionLabel}
					onClick={() => setAppearance({ reduceMotion: !reduceMotion })}
				>
					<span className="switch-track" aria-hidden="true">
						<span className="switch-knob" />
					</span>
				</button>
			</SettingRow>
			<SettingRow label={contextRingLabel}>
				<fieldset className="segmented">
					<legend className="sr-only">{contextRingLabel}</legend>
					{CONTEXT_RING_OPTIONS.map(([value, label]) => (
						<button
							key={value}
							type="button"
							className={contextRing === value ? "segmented-btn active" : "segmented-btn"}
							aria-pressed={contextRing === value}
							onClick={() => setAppearance({ contextRing: value })}
						>
							{tr(label)}
						</button>
					))}
				</fieldset>
			</SettingRow>
			<p className="hint">
				{tr("Auto shows the ring once chat length reaches 50% or usage reaches 70%.")}
			</p>
		</>
	);
}
