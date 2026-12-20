// Modal form to add or edit a custom AI provider (Ollama, LM Studio, or OpenAI/Anthropic-compatible endpoints).
// Optional API keys are masked and cleared from state after submission; fetched models are sanitized server-side.
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import {
	type CustomProviderApi,
	type CustomProviderModel,
	type CustomProviderView,
	DEFAULT_CUSTOM_CONTEXT_WINDOW,
	DEFAULT_CUSTOM_MAX_TOKENS,
	formatCompactTokenCount,
	formatTokenLimitInput,
	parseTokenLimitInput,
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

type ModelDraftRow = {
	key: string;
	id: string;
	nameInput: string;
	reasoning: boolean;
	contextInput: string;
	maxTokensInput: string;
};

type RowFieldError = {
	id?: string;
	context?: string;
	maxTokens?: string;
};

type RowEditableField = "id" | "context" | "maxTokens";

const MODEL_ID_MAX_CHARS = 160;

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

function hasControlChars(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

function toDraftRow(key: string, model: CustomProviderModel): ModelDraftRow {
	return {
		key,
		id: model.id,
		nameInput: model.name && model.name !== model.id ? model.name : "",
		reasoning: Boolean(model.reasoning),
		contextInput: formatTokenLimitInput(model.contextWindow),
		maxTokensInput: formatTokenLimitInput(model.maxTokens),
	};
}

function validateModelRow(
	row: ModelDraftRow,
	allRows: readonly ModelDraftRow[],
): {
	contextWindow?: number;
	maxTokens?: number;
	errors: RowFieldError;
} {
	const errors: RowFieldError = {};
	const trimmedId = row.id.trim();
	if (!trimmedId) {
		errors.id = tr("Enter a model ID.");
	} else if (trimmedId.length > MODEL_ID_MAX_CHARS || hasControlChars(trimmedId)) {
		errors.id = tr("Model ID must be 160 characters or fewer.");
	} else if (allRows.some((other) => other.key !== row.key && other.id.trim() === trimmedId)) {
		errors.id = tr("Duplicate model ID.");
	}
	const parsedContext = parseTokenLimitInput(row.contextInput);
	const parsedMax = parseTokenLimitInput(row.maxTokensInput);
	if (!parsedContext.ok) {
		errors.context = tr("Enter a valid token count (e.g. 128000 or 200k).");
	}
	if (!parsedMax.ok) {
		errors.maxTokens = tr("Enter a valid token count (e.g. 8192 or 16k).");
	}
	const contextWindow = parsedContext.ok ? parsedContext.value : undefined;
	const maxTokens = parsedMax.ok ? parsedMax.value : undefined;
	if (parsedContext.ok && parsedMax.ok && maxTokens !== undefined) {
		const effectiveContext = contextWindow ?? DEFAULT_CUSTOM_CONTEXT_WINDOW;
		if (maxTokens > effectiveContext) {
			errors.maxTokens = tr("Max output can't exceed context window.");
		}
	}
	return { contextWindow, maxTokens, errors };
}

function hasRowError(error: RowFieldError | undefined): boolean {
	return Boolean(error?.id || error?.context || error?.maxTokens);
}

function mergeDiscoveredModels(
	prev: readonly ModelDraftRow[],
	discovered: readonly CustomProviderModel[],
	makeKey: () => string,
): { nextModels: ModelDraftRow[]; backfilledKeys: Set<string> } {
	const next = [...prev];
	const backfilledKeys = new Set<string>();
	const indicesById = new Map<string, number[]>();
	for (let i = 0; i < next.length; i++) {
		const row = next[i];
		if (!row) continue;
		const key = row.id.trim();
		const bucket = indicesById.get(key);
		if (bucket) bucket.push(i);
		else indicesById.set(key, [i]);
	}
	for (const item of discovered) {
		const matches = indicesById.get(item.id);
		if (!matches || matches.length === 0) {
			const added = toDraftRow(makeKey(), item);
			indicesById.set(item.id, [next.length]);
			next.push(added);
			continue;
		}
		for (const idx of matches) {
			const current = next[idx];
			if (!current) continue;
			const fillName =
				current.nameInput.trim() === "" && item.name !== undefined && item.name !== item.id;
			const fillContext = current.contextInput.trim() === "" && item.contextWindow !== undefined;
			const fillMax = current.maxTokensInput.trim() === "" && item.maxTokens !== undefined;
			if (fillContext || fillMax) backfilledKeys.add(current.key);
			next[idx] = {
				...current,
				...(fillName ? { nameInput: item.name ?? "" } : {}),
				...(fillContext ? { contextInput: formatTokenLimitInput(item.contextWindow) } : {}),
				...(fillMax ? { maxTokensInput: formatTokenLimitInput(item.maxTokens) } : {}),
			};
		}
	}
	return { nextModels: next, backfilledKeys };
}

function summarizeRowLimits(row: ModelDraftRow): string {
	if (row.contextInput.trim() === "" && row.maxTokensInput.trim() === "") {
		return tr("Default (128K · 8K)");
	}
	const parsedContext = parseTokenLimitInput(row.contextInput);
	const parsedMax = parseTokenLimitInput(row.maxTokensInput);
	const effectiveContext = parsedContext.ok
		? (parsedContext.value ?? DEFAULT_CUSTOM_CONTEXT_WINDOW)
		: undefined;
	const effectiveMax = parsedMax.ok
		? (parsedMax.value ??
			Math.min(DEFAULT_CUSTOM_MAX_TOKENS, effectiveContext ?? DEFAULT_CUSTOM_CONTEXT_WINDOW))
		: undefined;
	const ctxLabel =
		effectiveContext !== undefined
			? formatCompactTokenCount(effectiveContext)
			: row.contextInput.trim();
	const outLabel =
		effectiveMax !== undefined ? formatCompactTokenCount(effectiveMax) : row.maxTokensInput.trim();
	return tr("{ctx} context · {out} output", { ctx: ctxLabel, out: outLabel });
}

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
	const rowIdPrefix = useId();
	const nextRowKeyRef = useRef(0);
	const makeRowKey = () => `r-${nextRowKeyRef.current++}`;
	const [name, setName] = useState(existing?.name ?? "");
	const [id, setId] = useState(existing?.id ?? "");
	const [idTouched, setIdTouched] = useState(isEdit);
	const [apiFormat, setApiFormat] = useState<CustomProviderApi>(
		existing?.api ?? "openai-completions",
	);
	const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? "");
	const [apiKey, setApiKey] = useState("");
	const [clearKey, setClearKey] = useState(false);
	const [models, setModels] = useState<ModelDraftRow[]>(() =>
		(existing?.models ?? []).map((model, index) => {
			nextRowKeyRef.current = Math.max(nextRowKeyRef.current, index + 1);
			return toDraftRow(`r-${index}`, model);
		}),
	);
	const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
	const [rowErrors, setRowErrors] = useState<Record<string, RowFieldError>>({});
	const [draftModel, setDraftModel] = useState("");
	const [discovering, setDiscovering] = useState(false);
	const [discoverNote, setDiscoverNote] = useState<string | undefined>();
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | undefined>();
	const nameRef = useRef<HTMLInputElement>(null);
	const modelInputRef = useRef<HTMLInputElement>(null);
	const formRef = useRef<HTMLFormElement>(null);
	const editedFieldsRef = useRef<Set<string>>(new Set());
	const modelsRef = useRef<ModelDraftRow[]>(models);
	modelsRef.current = models;

	const commitModels = (next: ModelDraftRow[]) => {
		modelsRef.current = next;
		setModels(next);
	};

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

	const parseDraftModels = (): ModelDraftRow[] => {
		const parts = draftModel
			.split(/[\n,]+/)
			.map((item) => item.trim())
			.filter(Boolean);
		if (parts.length === 0) return [];
		const existingIds = new Set(modelsRef.current.map((item) => item.id.trim()));
		const added: ModelDraftRow[] = [];
		for (const modelId of parts) {
			if (!existingIds.has(modelId)) {
				existingIds.add(modelId);
				added.push({
					key: makeRowKey(),
					id: modelId,
					nameInput: "",
					reasoning: false,
					contextInput: "",
					maxTokensInput: "",
				});
			}
		}
		return added;
	};

	const addDraftModels = () => {
		const added = parseDraftModels();
		if (added.length > 0) {
			commitModels([...modelsRef.current, ...added]);
			// Expand when adding a single model so limits and reasoning are immediately configurable.
			if (added.length === 1 && added[0]) {
				const addedKey = added[0].key;
				setExpandedKeys((prev) => new Set(prev).add(addedKey));
			}
		}
		setDraftModel("");
	};

	const toggleRowExpanded = (rowKey: string) => {
		setExpandedKeys((prev) => {
			const next = new Set(prev);
			if (next.has(rowKey)) next.delete(rowKey);
			else next.add(rowKey);
			return next;
		});
	};

	const removeModel = (rowKey: string) => {
		editedFieldsRef.current.delete(`${rowKey}:id`);
		editedFieldsRef.current.delete(`${rowKey}:context`);
		editedFieldsRef.current.delete(`${rowKey}:maxTokens`);
		const nextModels = modelsRef.current.filter((item) => item.key !== rowKey);
		commitModels(nextModels);
		setExpandedKeys((prev) => {
			if (!prev.has(rowKey)) return prev;
			const next = new Set(prev);
			next.delete(rowKey);
			return next;
		});
		setRowErrors((prev) => {
			const next: Record<string, RowFieldError> = {};
			for (const [key, current] of Object.entries(prev)) {
				if (key === rowKey) continue;
				const row = nextModels.find((item) => item.key === key);
				if (!row) continue;
				const updated: RowFieldError = { ...current };
				if (updated.id) {
					const rechecked = validateModelRow(row, nextModels).errors.id;
					if (rechecked) updated.id = rechecked;
					else delete updated.id;
				}
				if (hasRowError(updated)) next[key] = updated;
			}
			return next;
		});
	};

	const toggleReasoning = (rowKey: string) => {
		commitModels(
			modelsRef.current.map((item) =>
				item.key === rowKey ? { ...item, reasoning: !item.reasoning } : item,
			),
		);
	};

	const updateRowName = (rowKey: string, value: string) => {
		commitModels(
			modelsRef.current.map((item) => (item.key === rowKey ? { ...item, nameInput: value } : item)),
		);
	};

	const updateRowField = (rowKey: string, field: RowEditableField, value: string) => {
		editedFieldsRef.current.add(`${rowKey}:${field}`);
		const nextModels = modelsRef.current.map((item) => {
			if (item.key !== rowKey) return item;
			if (field === "id") return { ...item, id: value };
			if (field === "context") return { ...item, contextInput: value };
			return { ...item, maxTokensInput: value };
		});
		commitModels(nextModels);
		setRowErrors((prev) => {
			let changed = false;
			const next: Record<string, RowFieldError> = { ...prev };
			const existingError = prev[rowKey];
			const updatedRow = nextModels.find((item) => item.key === rowKey);
			if (updatedRow && hasRowError(existingError)) {
				const checked = validateModelRow(updatedRow, nextModels).errors;
				const nextError: RowFieldError = {};
				if (existingError?.id && checked.id) nextError.id = checked.id;
				if (existingError?.context && checked.context) nextError.context = checked.context;
				if (existingError?.maxTokens && checked.maxTokens) nextError.maxTokens = checked.maxTokens;
				if (hasRowError(nextError)) next[rowKey] = nextError;
				else delete next[rowKey];
				changed = true;
			}
			// Re-check any other row showing an ID error so resolving a duplicate clears both rows immediately.
			if (field === "id") {
				for (const other of nextModels) {
					if (other.key === rowKey) continue;
					const otherErr = next[other.key];
					if (!otherErr?.id) continue;
					const rechecked = validateModelRow(other, nextModels).errors.id;
					if (rechecked === otherErr.id) continue;
					changed = true;
					const updatedOther: RowFieldError = { ...otherErr };
					if (rechecked) updatedOther.id = rechecked;
					else delete updatedOther.id;
					if (hasRowError(updatedOther)) next[other.key] = updatedOther;
					else delete next[other.key];
				}
			}
			return changed ? next : prev;
		});
	};

	const validateRowOnBlur = (rowKey: string, field: RowEditableField) => {
		if (!editedFieldsRef.current.has(`${rowKey}:${field}`)) return;
		const row = modelsRef.current.find((item) => item.key === rowKey);
		if (!row) return;
		const checked = validateModelRow(row, modelsRef.current).errors;
		setRowErrors((prev) => {
			const current = prev[rowKey] ?? {};
			const nextError: RowFieldError = { ...current };
			if (checked[field]) nextError[field] = checked[field];
			else delete nextError[field];
			// Re-check pre-existing or fetched maxTokens when context is lowered or cleared.
			if (field === "context" && (current.maxTokens || row.maxTokensInput.trim() !== "")) {
				if (checked.maxTokens) nextError.maxTokens = checked.maxTokens;
				else delete nextError.maxTokens;
			}
			const next = { ...prev };
			if (hasRowError(nextError)) next[rowKey] = nextError;
			else delete next[rowKey];
			return next;
		});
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
					const { nextModels, backfilledKeys } = mergeDiscoveredModels(
						modelsRef.current,
						res.models,
						makeRowKey,
					);
					commitModels(nextModels);
					if (backfilledKeys.size > 0) {
						setRowErrors((prev) => {
							const next: Record<string, RowFieldError> = { ...prev };
							for (const rowKey of backfilledKeys) {
								const row = nextModels.find((item) => item.key === rowKey);
								if (!row) continue;
								const checked = validateModelRow(row, nextModels).errors;
								const updated: RowFieldError = { ...(prev[rowKey] ?? {}) };
								if (checked.context) updated.context = checked.context;
								else delete updated.context;
								if (checked.maxTokens) updated.maxTokens = checked.maxTokens;
								else delete updated.maxTokens;
								if (hasRowError(updated)) next[rowKey] = updated;
								else delete next[rowKey];
							}
							return next;
						});
					}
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
		const finalRows = [...modelsRef.current, ...parseDraftModels()];
		if (finalRows.length === 0) {
			setError(tr("Add at least one model ID."));
			modelInputRef.current?.focus();
			return;
		}
		commitModels(finalRows);
		setDraftModel("");

		const nextErrors: Record<string, RowFieldError> = {};
		const invalidKeys: string[] = [];
		const finalModels: CustomProviderModel[] = [];
		for (const row of finalRows) {
			const checked = validateModelRow(row, finalRows);
			if (hasRowError(checked.errors)) {
				nextErrors[row.key] = checked.errors;
				invalidKeys.push(row.key);
			}
			const cleanId = row.id.trim();
			const cleanName = row.nameInput.trim();
			finalModels.push({
				id: cleanId,
				...(cleanName && cleanName !== cleanId ? { name: cleanName } : {}),
				reasoning: row.reasoning,
				...(checked.contextWindow !== undefined ? { contextWindow: checked.contextWindow } : {}),
				...(checked.maxTokens !== undefined ? { maxTokens: checked.maxTokens } : {}),
			});
		}
		setRowErrors(nextErrors);
		if (invalidKeys.length > 0) {
			setExpandedKeys((prev) => {
				const next = new Set(prev);
				for (const key of invalidKeys) next.add(key);
				return next;
			});
			requestAnimationFrame(() => {
				formRef.current?.querySelector<HTMLInputElement>('[aria-invalid="true"]')?.focus();
			});
			return;
		}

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
			<form ref={formRef} className="custom-provider-form" onSubmit={submit}>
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
							autoComplete="off"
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
							// Escaped hyphen required by Chromium HTML5 pattern unicodeSets (/v) mode.
							pattern="[a-z][a-z0-9\-]{0,31}"
							maxLength={32}
							autoComplete="off"
							autoCapitalize="none"
							autoCorrect="off"
							spellCheck={false}
							aria-describedby="custom-provider-id-hint"
							placeholder="ollama"
							value={id}
							onChange={(event) => {
								setIdTouched(true);
								setId(event.target.value.toLowerCase());
							}}
						/>
						<span id="custom-provider-id-hint" className="hint">
							{isEdit
								? tr("Cannot be changed.")
								: tr("Lowercase letters, digits, and hyphens only.")}
						</span>
					</div>
				</div>
				<div className="custom-provider-fields custom-provider-connection">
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
							autoComplete="off"
							autoCapitalize="none"
							autoCorrect="off"
							spellCheck={false}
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
						<div className="custom-provider-check">
							<input
								id="custom-provider-clear-key"
								type="checkbox"
								checked={clearKey}
								onChange={(event) => {
									setClearKey(event.target.checked);
									if (event.target.checked) setApiKey("");
								}}
							/>
							<label htmlFor="custom-provider-clear-key">{tr("Remove saved key")}</label>
						</div>
					) : null}
				</div>
				<div className="custom-provider-models-block">
					<div className="custom-provider-models-head">
						<label className="custom-provider-models-label" htmlFor="custom-provider-model-input">
							<span>{tr("Models")}</span>
							{models.length > 0 ? (
								<span className="custom-provider-count tnum">{models.length}</span>
							) : null}
						</label>
						<button
							type="button"
							className="custom-provider-secondary small"
							disabled={discovering || baseUrl.trim() === ""}
							onClick={fetchModels}
						>
							{discovering ? tr("Fetching…") : tr("Fetch models")}
						</button>
					</div>
					<div className="custom-provider-model-add">
						<input
							id="custom-provider-model-input"
							ref={modelInputRef}
							className="custom-provider-model-input"
							type="text"
							autoComplete="off"
							autoCapitalize="none"
							autoCorrect="off"
							spellCheck={false}
							placeholder={tr("Model IDs, e.g. llama3.2, qwen2.5-coder")}
							value={draftModel}
							onChange={(event) => setDraftModel(event.target.value)}
							onKeyDown={(event) => {
								if (
									event.key === "Enter" &&
									!event.nativeEvent.isComposing &&
									draftModel.trim() !== ""
								) {
									event.preventDefault();
									addDraftModels();
								}
							}}
						/>
						<button
							type="button"
							className="custom-provider-secondary"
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
						<>
							<ul className="custom-provider-model-list" aria-label={tr("Configured models")}>
								{models.map((item) => {
									const isExpanded = expandedKeys.has(item.key);
									const rowError = rowErrors[item.key];
									const cleanId = item.id.trim();
									const displayId = cleanId || tr("Untitled model");
									const cleanLabel = item.nameInput.trim();
									const showLabel = cleanLabel !== "" && cleanLabel !== cleanId;
									const editorId = `${rowIdPrefix}-${item.key}-editor`;
									const idInputId = `${rowIdPrefix}-${item.key}-id`;
									const nameInputId = `${rowIdPrefix}-${item.key}-name`;
									const ctxId = `${rowIdPrefix}-${item.key}-ctx`;
									const outId = `${rowIdPrefix}-${item.key}-out`;
									const reasonId = `${rowIdPrefix}-${item.key}-reason`;
									const idErrId = `${rowIdPrefix}-${item.key}-id-err`;
									const ctxErrId = `${rowIdPrefix}-${item.key}-ctx-err`;
									const outErrId = `${rowIdPrefix}-${item.key}-out-err`;
									const firstError = rowError?.id ?? rowError?.context ?? rowError?.maxTokens;
									return (
										<li
											key={item.key}
											className={
												isExpanded
													? "custom-provider-model-row editing"
													: "custom-provider-model-row"
											}
										>
											<div className="custom-provider-model-top">
												<div className="custom-provider-model-info">
													<div className="custom-provider-model-headline">
														<span
															className={
																cleanId
																	? "custom-provider-model-id"
																	: "custom-provider-model-id untitled"
															}
														>
															{displayId}
														</span>
														{showLabel ? (
															<span className="custom-provider-model-label">{cleanLabel}</span>
														) : null}
													</div>
													{!isExpanded ? (
														<div className="custom-provider-model-meta">
															{firstError ? (
																<span className="field-error">{firstError}</span>
															) : (
																<span className="custom-provider-model-summary tnum">
																	{summarizeRowLimits(item)}
																</span>
															)}
															{item.reasoning ? (
																<span className="custom-provider-tag">{tr("Reasoning")}</span>
															) : null}
														</div>
													) : null}
												</div>
												<div className="custom-provider-model-actions">
													<button
														type="button"
														className="ghost small custom-provider-model-edit"
														aria-expanded={isExpanded}
														aria-controls={isExpanded ? editorId : undefined}
														aria-label={
															isExpanded
																? tr("Done editing {model}", { model: displayId })
																: tr("Edit {name}", { name: displayId })
														}
														onClick={() => toggleRowExpanded(item.key)}
													>
														{isExpanded ? tr("Done") : tr("Edit")}
													</button>
													<button
														type="button"
														className="ghost icon-btn custom-provider-model-remove"
														aria-label={tr("Remove {model}", { model: displayId })}
														onClick={() => removeModel(item.key)}
													>
														<Icon name="x" size={14} />
													</button>
												</div>
											</div>
											{isExpanded ? (
												<div id={editorId} className="custom-provider-model-editor">
													<div className="custom-provider-model-identity">
														<div className="custom-provider-spec">
															<label htmlFor={idInputId}>{tr("Model ID")}</label>
															<input
																id={idInputId}
																className="custom-provider-spec-input custom-provider-mono-input"
																type="text"
																aria-required="true"
																maxLength={MODEL_ID_MAX_CHARS}
																autoComplete="off"
																autoCapitalize="none"
																autoCorrect="off"
																spellCheck={false}
																value={item.id}
																aria-invalid={rowError?.id ? "true" : "false"}
																aria-describedby={rowError?.id ? idErrId : undefined}
																onChange={(event) =>
																	updateRowField(item.key, "id", event.target.value)
																}
																onBlur={() => validateRowOnBlur(item.key, "id")}
															/>
														</div>
														<div className="custom-provider-spec">
															<label htmlFor={nameInputId}>{tr("Display name (optional)")}</label>
															<input
																id={nameInputId}
																className="custom-provider-spec-input"
																type="text"
																maxLength={MODEL_ID_MAX_CHARS}
																autoComplete="off"
																placeholder={tr("Optional label")}
																value={item.nameInput}
																onChange={(event) => updateRowName(item.key, event.target.value)}
															/>
														</div>
													</div>
													<div className="custom-provider-model-specs">
														<div className="custom-provider-spec">
															<label htmlFor={ctxId}>{tr("Context limit")}</label>
															<input
																id={ctxId}
																className="custom-provider-spec-input tnum"
																type="text"
																autoComplete="off"
																autoCapitalize="none"
																autoCorrect="off"
																spellCheck={false}
																placeholder={String(DEFAULT_CUSTOM_CONTEXT_WINDOW)}
																value={item.contextInput}
																aria-invalid={rowError?.context ? "true" : "false"}
																aria-describedby={rowError?.context ? ctxErrId : undefined}
																onChange={(event) =>
																	updateRowField(item.key, "context", event.target.value)
																}
																onBlur={() => validateRowOnBlur(item.key, "context")}
															/>
														</div>
														<div className="custom-provider-spec">
															<label htmlFor={outId}>{tr("Max output")}</label>
															<input
																id={outId}
																className="custom-provider-spec-input tnum"
																type="text"
																autoComplete="off"
																autoCapitalize="none"
																autoCorrect="off"
																spellCheck={false}
																placeholder={String(DEFAULT_CUSTOM_MAX_TOKENS)}
																value={item.maxTokensInput}
																aria-invalid={rowError?.maxTokens ? "true" : "false"}
																aria-describedby={rowError?.maxTokens ? outErrId : undefined}
																onChange={(event) =>
																	updateRowField(item.key, "maxTokens", event.target.value)
																}
																onBlur={() => validateRowOnBlur(item.key, "maxTokens")}
															/>
														</div>
														<div className="custom-provider-reasoning">
															<input
																id={reasonId}
																type="checkbox"
																checked={item.reasoning}
																onChange={() => toggleReasoning(item.key)}
															/>
															<label htmlFor={reasonId}>{tr("Reasoning")}</label>
														</div>
													</div>
													{hasRowError(rowError) ? (
														<div className="custom-provider-model-errors">
															{rowError?.id ? (
																<span id={idErrId} className="field-error">
																	{rowError.id}
																</span>
															) : null}
															{rowError?.context ? (
																<span id={ctxErrId} className="field-error">
																	{rowError.context}
																</span>
															) : null}
															{rowError?.maxTokens ? (
																<span id={outErrId} className="field-error">
																	{rowError.maxTokens}
																</span>
															) : null}
														</div>
													) : null}
												</div>
											) : null}
										</li>
									);
								})}
							</ul>
							<p className="hint">
								{tr(
									"Blank limits use 128K context and 8K max output. Shorthand like 200k or 1m works.",
								)}
							</p>
						</>
					) : (
						<p className="hint">{tr("Fetch models from the endpoint or enter model IDs above.")}</p>
					)}
				</div>
				<div className="modal-foot custom-provider-foot">
					<div className="modal-actions custom-provider-actions">
						<button
							type="button"
							className="ghost"
							onClick={onClose}
							disabled={saving || discovering}
						>
							{tr("Cancel")}
						</button>
						<button type="submit" className="primary" disabled={saving || discovering}>
							{saving ? tr("Saving…") : tr("Save")}
						</button>
					</div>
				</div>
			</form>
		</Modal>
	);
}
