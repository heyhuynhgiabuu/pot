// Modal form to add or edit a custom AI provider (Ollama, LM Studio, or OpenAI/Anthropic-compatible endpoints).
// Optional API keys are masked and cleared from state after submission; fetched models are sanitized server-side.
import { type FormEvent, useEffect, useRef, useState } from "react";
import {
	type CustomProviderApi,
	type CustomProviderModel,
	type CustomProviderView,
	slugifyProviderName,
} from "../../src/shared/custom-providers.ts";
import { Alert } from "./Alert.tsx";
import { api, UnauthorizedError } from "./api.ts";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { Modal } from "./Modal.tsx";

type CustomPreset = {
	label: string;
	id: string;
	name: string;
	api: CustomProviderApi;
	baseUrl: string;
};

const CUSTOM_PRESETS: readonly CustomPreset[] = [
	{
		label: "Ollama",
		id: "ollama",
		name: "Ollama",
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:11434/v1",
	},
	{
		label: "LM Studio",
		id: "lm-studio",
		name: "LM Studio",
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:1234/v1",
	},
];

/** Add or edit modal for custom AI providers. */
export function CustomProviderModal(props: {
	existing?: CustomProviderView;
	opener?: HTMLElement;
	onSaved: () => void;
	onClose: () => void;
	onUnauthorized: () => void;
}) {
	const { existing, opener, onSaved, onClose, onUnauthorized } = props;
	const isEdit = existing !== undefined;
	const [name, setName] = useState(existing?.name ?? "");
	const [id, setId] = useState(existing?.id ?? "");
	const [idTouched, setIdTouched] = useState(isEdit);
	const [apiFormat, setApiFormat] = useState<CustomProviderApi>(
		existing?.api ?? "openai-completions",
	);
	const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? "");
	const [apiKey, setApiKey] = useState("");
	const [clearKey, setClearKey] = useState(false);
	const [models, setModels] = useState<CustomProviderModel[]>(existing?.models ?? []);
	const [draftModel, setDraftModel] = useState("");
	const [discovering, setDiscovering] = useState(false);
	const [discoverNote, setDiscoverNote] = useState<string | undefined>();
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | undefined>();
	const nameRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		nameRef.current?.focus();
	}, []);

	const applyPreset = (preset: CustomPreset | undefined) => {
		setError(undefined);
		setDiscoverNote(undefined);
		if (!preset) {
			setName("");
			setId("");
			setIdTouched(false);
			setApiFormat("openai-completions");
			setBaseUrl("");
			return;
		}
		setName(preset.name);
		setId(preset.id);
		setIdTouched(true);
		setApiFormat(preset.api);
		setBaseUrl(preset.baseUrl);
	};

	const onNameChange = (value: string) => {
		setName(value);
		if (!isEdit && !idTouched) setId(slugifyProviderName(value));
	};

	const parseDraftModels = (): CustomProviderModel[] => {
		const parts = draftModel
			.split(/[\n,]+/)
			.map((item) => item.trim())
			.filter(Boolean);
		if (parts.length === 0) return [];
		const existingIds = new Set(models.map((item) => item.id));
		const added: CustomProviderModel[] = [];
		for (const modelId of parts) {
			if (!existingIds.has(modelId)) {
				existingIds.add(modelId);
				added.push({ id: modelId });
			}
		}
		return added;
	};

	const addDraftModels = () => {
		const added = parseDraftModels();
		if (added.length > 0) setModels((prev) => [...prev, ...added]);
		setDraftModel("");
	};

	const removeModel = (modelId: string) => {
		setModels((prev) => prev.filter((item) => item.id !== modelId));
	};

	const toggleReasoning = (modelId: string) => {
		setModels((prev) =>
			prev.map((item) => (item.id === modelId ? { ...item, reasoning: !item.reasoning } : item)),
		);
	};

	const fetchModels = () => {
		setError(undefined);
		setDiscoverNote(undefined);
		setDiscovering(true);
		api
			.discoverCustomProviderModels({
				api: apiFormat,
				baseUrl: baseUrl.trim(),
				...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
				...(existing && !clearKey ? { providerId: existing.id } : {}),
			})
			.then(
				(res) => {
					setDiscovering(false);
					if (res.models.length === 0) {
						setDiscoverNote(tr("No models returned by the endpoint."));
						return;
					}
					setModels((prev) => {
						const byId = new Map(prev.map((item) => [item.id, item]));
						for (const item of res.models) {
							if (!byId.has(item.id)) byId.set(item.id, item);
						}
						return [...byId.values()];
					});
					setDiscoverNote(tr("Found {n} models.", { n: res.models.length }));
				},
				(cause: unknown) => {
					setDiscovering(false);
					if (cause instanceof UnauthorizedError) onUnauthorized();
					else setError(cause instanceof Error ? cause.message : String(cause));
				},
			);
	};

	const submit = (event: FormEvent) => {
		event.preventDefault();
		setError(undefined);
		const finalModels = [...models, ...parseDraftModels()];
		if (finalModels.length === 0) {
			setError(tr("Add at least one model ID."));
			return;
		}
		setModels(finalModels);
		setDraftModel("");
		setSaving(true);
		const trimmedKey = apiKey.trim();
		const request = isEdit
			? api.updateCustomProvider(existing.id, {
					name: name.trim(),
					api: apiFormat,
					baseUrl: baseUrl.trim(),
					...(trimmedKey ? { apiKey: trimmedKey } : {}),
					...(clearKey ? { clearKey: true } : {}),
					models: finalModels,
				})
			: api.createCustomProvider({
					...(id.trim() ? { id: id.trim() } : {}),
					name: name.trim(),
					api: apiFormat,
					baseUrl: baseUrl.trim(),
					...(trimmedKey ? { apiKey: trimmedKey } : {}),
					models: finalModels,
				});
		request.then(
			() => {
				setApiKey("");
				setSaving(false);
				onSaved();
			},
			(cause: unknown) => {
				setSaving(false);
				if (cause instanceof UnauthorizedError) onUnauthorized();
				else setError(cause instanceof Error ? cause.message : String(cause));
			},
		);
	};

	const urlPlaceholder =
		apiFormat === "anthropic-messages" ? "http://127.0.0.1:11434" : "http://127.0.0.1:11434/v1";

	return (
		<Modal
			className="modal custom-provider-modal"
			labelledBy="custom-provider-modal-title"
			opener={opener}
			onClose={onClose}
			canClose={!saving && !discovering}
			dismissOnBackdrop={!saving && !discovering}
		>
			<div className="modal-head">
				<h2 id="custom-provider-modal-title">
					{isEdit ? tr("Edit custom provider") : tr("Add custom provider")}
				</h2>
				<button
					type="button"
					className="ghost icon-btn"
					aria-label={tr("Close")}
					onClick={onClose}
					disabled={saving || discovering}
				>
					<Icon name="x" />
				</button>
			</div>
			<form className="custom-provider-form" onSubmit={submit}>
				{!isEdit ? (
					<fieldset className="custom-provider-presets">
						<legend className="sr-only">{tr("Quick presets")}</legend>
						{CUSTOM_PRESETS.map((preset) => (
							<button
								key={preset.id}
								type="button"
								className={id === preset.id ? "ghost active" : "ghost"}
								onClick={() => applyPreset(preset)}
							>
								{preset.label}
							</button>
						))}
						<button
							type="button"
							className={!CUSTOM_PRESETS.some((p) => p.id === id) ? "ghost active" : "ghost"}
							onClick={() => applyPreset(undefined)}
						>
							{tr("Custom")}
						</button>
					</fieldset>
				) : null}
				{error ? <Alert message={tr("Couldn't save custom provider.")} details={error} /> : null}
				<div className="custom-provider-fields">
					<div className="custom-provider-field">
						<label htmlFor="custom-provider-name">{tr("Name")}</label>
						<input
							id="custom-provider-name"
							ref={nameRef}
							type="text"
							required
							maxLength={80}
							placeholder={tr("e.g. Ollama")}
							value={name}
							onChange={(event) => onNameChange(event.target.value)}
						/>
					</div>
					<div className="custom-provider-field">
						<label htmlFor="custom-provider-id">{tr("Provider ID")}</label>
						<input
							id="custom-provider-id"
							type="text"
							required
							readOnly={isEdit}
							pattern="[a-z][a-z0-9\-]{0,31}"
							maxLength={32}
							placeholder="ollama"
							value={id}
							onChange={(event) => {
								setIdTouched(true);
								setId(event.target.value.toLowerCase());
							}}
						/>
						<span className="hint">{tr("Lowercase letters, digits, and hyphens only.")}</span>
					</div>
				</div>
				<div className="custom-provider-fields">
					<div className="custom-provider-field">
						<label htmlFor="custom-provider-api">{tr("API format")}</label>
						<select
							id="custom-provider-api"
							value={apiFormat}
							onChange={(event) => setApiFormat(event.target.value as CustomProviderApi)}
						>
							<option value="openai-completions">{tr("OpenAI-compatible")}</option>
							<option value="anthropic-messages">{tr("Anthropic-compatible")}</option>
						</select>
					</div>
					<div className="custom-provider-field">
						<label htmlFor="custom-provider-url">{tr("Endpoint URL")}</label>
						<input
							id="custom-provider-url"
							type="url"
							required
							placeholder={urlPlaceholder}
							value={baseUrl}
							onChange={(event) => setBaseUrl(event.target.value)}
						/>
					</div>
				</div>
				<div className="custom-provider-field">
					<label htmlFor="custom-provider-key">{tr("API key (optional)")}</label>
					<input
						id="custom-provider-key"
						type="password"
						autoComplete="off"
						placeholder={
							existing?.hasKey && !clearKey
								? tr("Saved (leave blank to keep)")
								: tr("Leave empty for local servers without auth")
						}
						value={apiKey}
						onChange={(event) => {
							setApiKey(event.target.value);
							if (event.target.value.trim()) setClearKey(false);
						}}
					/>
					{existing?.hasKey ? (
						<label className="custom-provider-check">
							<input
								type="checkbox"
								checked={clearKey}
								onChange={(event) => {
									setClearKey(event.target.checked);
									if (event.target.checked) setApiKey("");
								}}
							/>
							<span>{tr("Remove saved key")}</span>
						</label>
					) : null}
				</div>
				<div className="custom-provider-models-block">
					<div className="custom-provider-models-head">
						<label htmlFor="custom-provider-model-input">{tr("Models")}</label>
						<button
							type="button"
							className="ghost small"
							disabled={discovering || baseUrl.trim() === ""}
							onClick={fetchModels}
						>
							{discovering ? tr("Fetching…") : tr("Fetch models")}
						</button>
					</div>
					<div className="custom-provider-model-add">
						<input
							id="custom-provider-model-input"
							className="custom-provider-model-input"
							type="text"
							placeholder={tr("Model IDs, e.g. llama3.2, qwen2.5-coder")}
							value={draftModel}
							onChange={(event) => setDraftModel(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === "Enter" && draftModel.trim() !== "") {
									event.preventDefault();
									addDraftModels();
								}
							}}
						/>
						<button
							type="button"
							className="ghost"
							disabled={draftModel.trim() === ""}
							onClick={addDraftModels}
						>
							{tr("Add")}
						</button>
					</div>
					{discoverNote ? (
						<p className="hint" role="status">
							{discoverNote}
						</p>
					) : null}
					{models.length > 0 ? (
						<ul className="custom-provider-model-list" aria-label={tr("Configured models")}>
							{models.map((item) => (
								<li key={item.id} className="custom-provider-model-row">
									<span className="custom-provider-model-id">{item.id}</span>
									<label className="custom-provider-reasoning">
										<input
											type="checkbox"
											checked={Boolean(item.reasoning)}
											onChange={() => toggleReasoning(item.id)}
										/>
										<span>{tr("Reasoning")}</span>
									</label>
									<button
										type="button"
										className="ghost icon-btn"
										aria-label={tr("Remove model")}
										onClick={() => removeModel(item.id)}
									>
										<Icon name="x" size={14} />
									</button>
								</li>
							))}
						</ul>
					) : (
						<p className="hint">{tr("Fetch models from the endpoint or enter model IDs above.")}</p>
					)}
				</div>
				<div className="tile-actions">
					<button type="button" onClick={onClose} disabled={saving || discovering}>
						{tr("Cancel")}
					</button>
					<button
						type="submit"
						className="primary"
						disabled={saving || name.trim() === "" || baseUrl.trim() === ""}
					>
						{saving ? tr("Saving…") : tr("Save")}
					</button>
				</div>
			</form>
		</Modal>
	);
}
