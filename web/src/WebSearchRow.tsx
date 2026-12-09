// Settings Wave 1: configure the existing web search service without ever reading a saved API key. The words of its
// built-in choice are in settings-words.ts (plain, for a non-technical owner: no model vendor's name on screen).
import { useState } from "react";
import { Alert } from "./Alert.tsx";
import { api, UnauthorizedError, type WebSearchInfo } from "./api.ts";
import { tr } from "./i18n.ts";
import { useLoad } from "./Panels.tsx";
import { SettingGroup, SettingRow } from "./SettingRows.tsx";
import { BUILT_IN_HINT, BUILT_IN_LABEL, BUILT_IN_OPTION } from "./settings-words.ts";

const names = { searxng: "SearXNG", brave: "Brave Search", tavily: "Tavily" } as const;
type Provider = keyof typeof names;

/** Show the current web search provider and the controls to change it. */
export function WebSearchGroup({ onUnauthorized }: { onUnauthorized: () => void }) {
	const search = useLoad(api.webSearch, onUnauthorized);
	return (
		<SettingGroup id="web-search" title={tr("Web search")}>
			{search.data ? <WebSearchRow initial={search.data} onUnauthorized={onUnauthorized} /> : null}
			{search.error ? (
				<Alert
					message={tr("Couldn't load web search.")}
					action={{ label: tr("Retry"), onClick: search.reload }}
				/>
			) : null}
			{!search.data && !search.error ? <div className="skeleton line" /> : null}
		</SettingGroup>
	);
}

function WebSearchRow({
	initial,
	onUnauthorized,
}: {
	initial: WebSearchInfo;
	onUnauthorized: () => void;
}) {
	const [config, setConfig] = useState(initial);
	const [editing, setEditing] = useState(false);
	const [provider, setProvider] = useState<Provider | "built-in">(initial.provider ?? "built-in");
	const [url, setUrl] = useState(initial.searxngUrl ?? "");
	const [key, setKey] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const same = config.provider === provider;
	const needsKey = !same || !config.hasKey;
	const close = () => {
		setEditing(false);
		setKey("");
		setError(undefined);
	};
	async function save() {
		setBusy(true);
		setError(undefined);
		try {
			const next =
				provider === "built-in"
					? await api.clearWebSearch()
					: await api.setWebSearch({
							provider,
							...(provider === "searxng"
								? { searxngUrl: url.trim() }
								: key.trim()
									? { apiKey: key.trim() }
									: {}),
						});
			setConfig(next);
			close();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setError(cause instanceof Error ? cause.message : tr("Couldn't save web search."));
		} finally {
			setBusy(false);
		}
	}
	return (
		<>
			<SettingRow label={config.provider ? names[config.provider] : tr(BUILT_IN_LABEL)}>
				<button
					type="button"
					className="ghost small"
					disabled={editing}
					onClick={() => {
						setProvider(config.provider ?? "built-in");
						setUrl(config.searxngUrl ?? "");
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
						void save();
					}}
				>
					<label>
						{tr("Search provider")}
						<select
							value={provider}
							disabled={busy}
							onChange={(event) => {
								setProvider(event.target.value as Provider | "built-in");
								setKey("");
								setError(undefined);
							}}
						>
							<option value="built-in">{tr(BUILT_IN_OPTION)}</option>
							{Object.entries(names).map(([id, name]) => (
								<option key={id} value={id}>
									{name}
								</option>
							))}
						</select>
					</label>
					{provider === "searxng" ? (
						<label>
							{tr("SearXNG address")}
							<input
								type="url"
								value={url}
								required
								disabled={busy}
								onChange={(event) => setUrl(event.target.value)}
							/>
						</label>
					) : provider !== "built-in" ? (
						<label>
							{needsKey ? tr("API key") : tr("New API key (optional)")}
							<input
								type="password"
								autoComplete="off"
								value={key}
								required={needsKey}
								disabled={busy}
								onChange={(event) => setKey(event.target.value)}
							/>
						</label>
					) : (
						<p className="hint">{tr(BUILT_IN_HINT)}</p>
					)}
					{error ? <Alert message={error} live /> : null}
					<div className="card-actions">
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
