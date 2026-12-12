// Settings -> General -> Bots -> Location: optional city + ISO country selector loaded lazily inside Settings.
import { useMemo, useState } from "react";
import { countryLabel, formatOwnerLocation, ISO_COUNTRY_CODES } from "../../src/shared/location.ts";
import { Alert } from "./Alert.tsx";
import { api, type LocationInfo, UnauthorizedError } from "./api.ts";
import { locale, tr } from "./i18n.ts";
import { useLoad } from "./Panels.tsx";
import { SettingRow } from "./SettingRows.tsx";

function sortedCountryOptions(lang: string): { code: string; label: string }[] {
	return ISO_COUNTRY_CODES.map((code) => ({ code, label: countryLabel(code, lang) })).sort((a, b) =>
		a.label.localeCompare(b.label, lang === "vi" ? "vi" : "en"),
	);
}

/** Approximate location row under Settings -> General -> Bots (right beneath Timezone). */
export function LocationRow({ onUnauthorized }: { onUnauthorized: () => void }) {
	const state = useLoad<LocationInfo>(api.location, onUnauthorized);
	const data = state.data;
	return (
		<>
			{state.error ? (
				<SettingRow label={tr("Location")}>
					<Alert
						message={tr("Couldn't load location.")}
						details={state.error}
						action={{ label: tr("Retry"), onClick: state.reload }}
					/>
				</SettingRow>
			) : null}
			{!data && !state.error ? (
				<SettingRow label={tr("Location")}>
					<div className="skeleton line" />
				</SettingRow>
			) : null}
			{data ? (
				<LocationControl
					key={`${data.country ?? ""}:${data.city ?? ""}`}
					initial={data}
					onSaved={() => state.reload()}
					onUnauthorized={onUnauthorized}
				/>
			) : null}
		</>
	);
}

/** Interactive toggle-to-edit control for `LocationRow` (exported for SSR testing). */
export function LocationControl(props: {
	initial: LocationInfo;
	onSaved: (next: LocationInfo) => void;
	onUnauthorized: () => void;
	defaultOpen?: boolean;
}) {
	const { initial, onSaved, onUnauthorized } = props;
	const lang = locale();
	const options = useMemo(() => sortedCountryOptions(lang), [lang]);
	const [editing, setEditing] = useState(props.defaultOpen === true);
	const [country, setCountry] = useState(initial.country ?? "");
	const [city, setCity] = useState(initial.city ?? "");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	const currentLabel =
		formatOwnerLocation(
			{
				...(initial.city ? { city: initial.city } : {}),
				...(initial.country ? { country: initial.country } : {}),
			},
			lang,
		) ?? tr("Not set");

	const close = () => {
		setEditing(false);
		setCountry(initial.country ?? "");
		setCity(initial.city ?? "");
		setError(undefined);
	};

	const save = async (next: { city: string | null; country: string | null }) => {
		setBusy(true);
		setError(undefined);
		try {
			const saved = await api.setLocation(next);
			setEditing(false);
			onSaved(saved);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setError(cause instanceof Error ? cause.message : tr("Couldn't save location."));
		} finally {
			setBusy(false);
		}
	};

	return (
		<>
			<SettingRow label={tr("Location")}>
				<span className="setting-value">{currentLabel}</span>
				<button
					type="button"
					className="ghost small"
					disabled={editing}
					onClick={() => {
						setCountry(initial.country ?? "");
						setCity(initial.city ?? "");
						setError(undefined);
						setEditing(true);
					}}
				>
					{tr("Change")}
				</button>
			</SettingRow>
			{editing ? (
				<form
					className="settings-wave-form"
					onSubmit={(event) => {
						event.preventDefault();
						const cleanCountry = country.trim() || null;
						const cleanCity = city.trim() || null;
						void save({ city: cleanCity, country: cleanCountry });
					}}
				>
					<p className="hint">
						{tr(
							"Used to answer local questions and improve web search. Never shared automatically.",
						)}
					</p>
					<label>
						{tr("Country")}
						<select
							value={country}
							disabled={busy}
							onChange={(event) => {
								setCountry(event.target.value);
								setError(undefined);
							}}
						>
							<option value="">{tr("Not set")}</option>
							{options.map((opt) => (
								<option key={opt.code} value={opt.code}>
									{opt.label}
								</option>
							))}
						</select>
					</label>
					<label>
						{tr("City (optional)")}
						<input
							type="text"
							maxLength={80}
							value={city}
							disabled={busy}
							placeholder={tr("e.g. Ho Chi Minh City")}
							onChange={(event) => {
								setCity(event.target.value);
								setError(undefined);
							}}
						/>
					</label>
					{error ? <Alert message={error} live /> : null}
					<div className="card-actions">
						{initial.city || initial.country ? (
							<button
								type="button"
								className="ghost"
								disabled={busy}
								onClick={() => void save({ city: null, country: null })}
							>
								{tr("Clear")}
							</button>
						) : null}
						<button type="button" className="ghost" disabled={busy} onClick={close}>
							{tr("Cancel")}
						</button>
						<button type="submit" className="primary" disabled={busy}>
							{busy ? tr("Saving…") : tr("Save")}
						</button>
					</div>
				</form>
			) : null}
		</>
	);
}
