// Settings → AI accounts: default model picker, connected accounts list, popular provider tiles, searchable "More providers"
// modal, and focused Connect modal preserving all OAuth/device-code/API-key flows. No credential is ever shown: a key goes
// in a masked field and is cleared once sent.
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import {
	ApiError,
	api,
	type CustomProviderView,
	type LoginState,
	type PiAuthImportItem,
	type PiAuthImportPreview,
	UnauthorizedError,
} from "./api.ts";
import { CustomProviderModal } from "./CustomProviderModal.tsx";
import { tr, trPlural } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { Modal } from "./Modal.tsx";
import { DefaultModel } from "./ModelSelect.tsx";
import {
	filterProviders,
	groupModelProviders,
	type ModelProvider,
	mergeModelProviders,
	providerHelperCopy,
	providerStatusText,
	subscriptionChoiceLabel,
} from "./model-providers.ts";
import { useLoad } from "./Panels.tsx";
import { ProviderMark } from "./ProviderMark.tsx";
import { WebSearchGroup } from "./WebSearchRow.tsx";

export const POLL_MS = 1500;

export { mergeModelProviders as mergeProviders };

/** An error to show: on the provider it came from (`id`), else at the top of the page. */
export type ProviderError = { id?: string; message: string };

type ConnectMode = "choose" | "login" | "key";
type ConnectTarget = {
	provider: ModelProvider;
	mode: ConnectMode;
	isUpdate: boolean;
	opener?: HTMLElement;
};

/** What the sign-in shows for one state (pure: the live panel and the tests both draw it). */
export function LoginView(props: {
	state: LoginState;
	label: string;
	onSubmit: (value: string) => void;
	onRetry: () => void;
	busy?: boolean;
}) {
	const { state, label } = props;
	const [value, setValue] = useState("");
	const [copied, setCopied] = useState(false);
	const [copyFailed, setCopyFailed] = useState(false);
	const prompt = state.prompt;
	const inputId = `login-${state.providerId}-input`;
	return (
		<div className="login-view">
			{state.status === "failed" ? (
				<>
					<p className="login-error" role="alert">
						{state.error ?? "Sign-in didn't work."}
					</p>
					<button type="button" onClick={props.onRetry}>
						Try again
					</button>
				</>
			) : null}
			{state.status === "done" ? <p role="status">Signed in to {label}.</p> : null}
			{state.status !== "failed" && state.status !== "done" ? (
				<>
					{state.url ? (
						<p>
							<a href={state.url} target="_blank" rel="noopener noreferrer" className="login-link">
								Open sign-in page
							</a>
						</p>
					) : null}
					{state.userCode ? (
						<div className="login-code-row">
							<code className="login-code">{state.userCode}</code>
							<button
								type="button"
								onClick={() => {
									setCopyFailed(false);
									if (!navigator.clipboard?.writeText) {
										setCopyFailed(true);
										return;
									}
									void navigator.clipboard.writeText(state.userCode ?? "").then(
										() => setCopied(true),
										() => setCopyFailed(true),
									);
								}}
							>
								{copied ? "Copied" : "Copy code"}
							</button>
							{copyFailed ? <span className="hint">Select the code above to copy it.</span> : null}
						</div>
					) : null}
					{state.verificationUri ? (
						<p>
							<a
								href={state.verificationUri}
								target="_blank"
								rel="noopener noreferrer"
								className="login-link"
							>
								Open sign-in page
							</a>
						</p>
					) : null}
					{state.instructions ? <p className="hint">{state.instructions}</p> : null}
					{state.message ? (
						<p className="hint" role="status">
							{state.message}
						</p>
					) : null}
					{prompt && prompt.type !== "select" ? (
						<form
							onSubmit={(event: FormEvent) => {
								event.preventDefault();
								props.onSubmit(value);
								setValue("");
							}}
						>
							<label htmlFor={inputId}>{prompt.message}</label>
							<input
								id={inputId}
								type={prompt.type === "secret" ? "password" : "text"}
								autoComplete="off"
								placeholder={prompt.placeholder}
								value={value}
								onChange={(event) => setValue(event.target.value)}
							/>
							{/* A text prompt may be left blank (Copilot: "blank for github.com"); the flow decides. */}
							<button
								type="submit"
								className="primary"
								disabled={(value === "" && prompt.type !== "text") || props.busy}
							>
								Submit
							</button>
						</form>
					) : null}
					{prompt?.type === "select" ? (
						<form
							onSubmit={(event: FormEvent) => {
								event.preventDefault();
								props.onSubmit(value);
							}}
						>
							<fieldset className="login-options">
								<legend>{prompt.message}</legend>
								{(prompt.options ?? []).map((option) => (
									<label key={option.id} className="login-option">
										<input
											type="radio"
											name={`login-${state.providerId}-choice`}
											value={option.id}
											checked={value === option.id}
											onChange={() => setValue(option.id)}
										/>
										<span>
											{option.label}
											{option.description ? (
												<span className="hint"> {option.description}</span>
											) : null}
										</span>
									</label>
								))}
							</fieldset>
							<button type="submit" className="primary" disabled={value === "" || props.busy}>
								Submit
							</button>
						</form>
					) : null}
					{!prompt && !state.url && !state.userCode && !state.verificationUri ? (
						<p className="hint" role="status">
							Starting sign-in…
						</p>
					) : null}
				</>
			) : null}
		</div>
	);
}

/** The live sign-in: starts the login, polls every 1.5 s until it is done or failed, stops when it unmounts. */
function LoginPanel(props: {
	tile: { id: string; label: string };
	onDone: () => void;
	onClose: () => void;
	onError: (cause: unknown) => void;
}) {
	const { tile, onDone, onClose, onError } = props;
	const [state, setState] = useState<LoginState | undefined>();
	const [attempt, setAttempt] = useState(0);
	const [busy, setBusy] = useState(false);
	const loginId = useRef<string | undefined>(undefined);
	const done = useRef(false);
	const root = useRef<HTMLElement>(null);

	const completeOnce = (): void => {
		if (done.current) return;
		done.current = true;
		loginId.current = undefined;
		onDone();
	};

	// biome-ignore lint/correctness/useExhaustiveDependencies: restarts only on "Try again"; the callbacks are the page's
	useEffect(() => {
		let live = true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const apply = (next: LoginState): boolean => {
			if (!live) return false;
			loginId.current = next.id;
			setState(next);
			if (next.status === "done") {
				completeOnce();
				return false;
			}
			return next.status !== "failed";
		};
		const poll = (id: string): void => {
			timer = setTimeout(() => {
				api.loginState(tile.id, id).then(
					(next) => {
						if (apply(next)) poll(id);
					},
					(cause: unknown) => {
						if (live) onError(cause);
					},
				);
			}, POLL_MS);
		};
		setState(undefined);
		api.startLogin(tile.id, "subscription").then(
			(first) => {
				// Cancelled or left before the first answer came: end that login on the server too.
				if (!live) return void api.cancelLogin(tile.id, first.id).catch(() => {});
				if (apply(first)) poll(first.id);
			},
			(cause: unknown) => {
				if (live) onError(cause);
			},
		);
		return () => {
			live = false;
			if (timer) clearTimeout(timer);
			// Leaving while a sign-in runs ends it on the server too.
			if (loginId.current) void api.cancelLogin(tile.id, loginId.current).catch(() => {});
			loginId.current = undefined;
		};
	}, [tile.id, attempt]);

	useEffect(() => {
		root.current?.focus();
	}, []);

	const submit = (value: string): void => {
		if (!state) return;
		setBusy(true);
		api.loginInput(tile.id, state.id, value).then(
			(next) => {
				setBusy(false);
				setState(next);
				if (next.status === "done") completeOnce();
			},
			(cause: unknown) => {
				setBusy(false);
				onError(cause);
			},
		);
	};
	const cancel = (): void => {
		if (loginId.current) void api.cancelLogin(tile.id, loginId.current).catch(() => {});
		loginId.current = undefined;
		onClose();
	};
	return (
		<section
			className="tile-panel"
			ref={root}
			tabIndex={-1}
			aria-label={`Sign in to ${tile.label}`}
		>
			{state ? (
				<LoginView
					state={state}
					label={tile.label}
					busy={busy}
					onSubmit={submit}
					onRetry={() => setAttempt((n) => n + 1)}
				/>
			) : (
				<p className="hint" role="status">
					Starting sign-in…
				</p>
			)}
			<div className="tile-actions">
				<button type="button" onClick={cancel}>
					Cancel
				</button>
			</div>
		</section>
	);
}

/** The API key panel. A 409 means the key would replace a subscription sign-in: ask, then resend with replace. */
export function KeyPanel(props: {
	tile: { id: string; label: string };
	onSaved: () => void;
	onClose: () => void;
	onError: (cause: unknown) => void;
	/** Clears this tile's error: a new attempt or the replace question makes the old one stale. */
	onClearError?: () => void;
	/** Drawn open on the replace question (the server render in the tests). */
	confirmReplace?: boolean;
}) {
	const { tile, onSaved, onClose, onError } = props;
	const [key, setKey] = useState("");
	const [confirm, setConfirm] = useState(props.confirmReplace === true);
	const [busy, setBusy] = useState(false);
	const field = useRef<HTMLInputElement>(null);
	const inputId = `key-${tile.id}`;
	useEffect(() => {
		field.current?.focus();
	}, []);
	const save = (replace: boolean): void => {
		setBusy(true);
		props.onClearError?.();
		api.saveProviderKey(tile.id, key, replace).then(
			() => {
				setKey("");
				setBusy(false);
				onSaved();
			},
			(cause: unknown) => {
				setBusy(false);
				if (cause instanceof ApiError && cause.status === 409 && !replace) {
					setConfirm(true);
					// The Save button gave way to "Replace and save": keep the keyboard in the field, Enter confirms.
					field.current?.focus();
				} else onError(cause);
			},
		);
	};
	return (
		<form
			className="tile-panel"
			aria-label={`API key for ${tile.label}`}
			onSubmit={(event: FormEvent) => {
				event.preventDefault();
				if (key.trim() !== "" && !busy) save(confirm);
			}}
		>
			<label htmlFor={inputId}>{`${tile.label} API key`}</label>
			<input
				id={inputId}
				ref={field}
				type="password"
				autoComplete="off"
				value={key}
				onChange={(event) => setKey(event.target.value)}
				// A held Enter repeats: its repeats must not answer the replace question the first press raised.
				onKeyDown={(event) => {
					if (event.key === "Enter" && event.repeat) event.preventDefault();
				}}
			/>
			<p className="hint">Bots use the key; it is never shown again.</p>
			{confirm ? (
				<p className="login-error" role="alert">
					This replaces your subscription sign-in for {tile.label}.
				</p>
			) : null}
			<div className="tile-actions">
				<button type="button" onClick={onClose}>
					Cancel
				</button>
				{confirm ? (
					<button type="submit" className="primary" disabled={key.trim() === "" || busy}>
						Replace and save
					</button>
				) : (
					<button type="submit" className="primary" disabled={key.trim() === "" || busy}>
						Save
					</button>
				)}
			</div>
		</form>
	);
}

/** Semantic list of currently connected AI providers with status and inline account actions. */
export function ConnectedAccounts(props: {
	providers: readonly ModelProvider[];
	hideEmptyNote?: boolean;
	error?: ProviderError;
	busyId?: string;
	onAction: (provider: ModelProvider, mode: ConnectMode, isUpdate: boolean) => void;
	onSignOut: (id: string) => void;
}) {
	const { providers, hideEmptyNote, error, busyId, onAction, onSignOut } = props;
	if (providers.length === 0) {
		return hideEmptyNote ? null : (
			<p className="quiet">{tr("No accounts connected yet. Choose a provider below to start.")}</p>
		);
	}
	return (
		<section className="models-section" aria-labelledby="connected-accounts-title">
			<h2 id="connected-accounts-title" className="models-section-head">
				{tr("Connected accounts")}
			</h2>
			<ul className="model-account-list">
				{providers.map((provider) => {
					const isUpdate = provider.saved;
					const actionLabel = !provider.saved
						? tr("Set up")
						: provider.activeMethod === "API key"
							? tr("Update key")
							: tr("Reconnect");
					const actionMode: ConnectMode = !provider.saved
						? provider.supportsBoth
							? "choose"
							: provider.subscription
								? "login"
								: "key"
						: provider.activeMethod === "API key"
							? "key"
							: "login";
					return (
						<li key={provider.id} className="model-account-row">
							<div className="model-account-main">
								<span className="provider-mark" aria-hidden="true">
									<ProviderMark id={provider.id} name={provider.displayName} size={16} />
								</span>
								<span className="model-account-name">{provider.displayName}</span>
								{provider.activeMethod ? (
									<span className="model-account-type">{provider.activeMethod}</span>
								) : null}
								<span
									className={provider.saved ? "model-account-status on" : "model-account-status"}
								>
									{providerStatusText(provider)}
								</span>
							</div>
							<div className="model-account-actions">
								<button
									type="button"
									className="ghost small"
									onClick={() => onAction(provider, actionMode, isUpdate)}
								>
									{actionLabel}
								</button>
								{provider.saved ? (
									<button
										type="button"
										className="ghost small"
										aria-busy={busyId === provider.id}
										onClick={() => {
											if (busyId !== provider.id) onSignOut(provider.id);
										}}
									>
										{tr("Sign out")}
									</button>
								) : null}
							</div>
							{error?.id === provider.id ? (
								<div className="model-account-error">
									<Alert
										message={tr("Couldn't update {name}.", { name: provider.displayName })}
										details={error.message}
									/>
								</div>
							) : null}
						</li>
					);
				})}
			</ul>
		</section>
	);
}

/** Two-column grid of unconnected popular providers plus the "More providers…" button. */
export function AddAccountSection(props: {
	popular: readonly ModelProvider[];
	moreCount: number;
	onPick: (provider: ModelProvider) => void;
	onMore: () => void;
	onImportPi?: () => void;
}) {
	const { popular, moreCount, onPick, onMore, onImportPi } = props;
	if (popular.length === 0 && moreCount === 0 && !onImportPi) return null;
	return (
		<section className="models-section" aria-labelledby="add-account-title">
			<div className="models-section-row">
				<h2 id="add-account-title" className="models-section-head">
					{tr("Add an account")}
				</h2>
				{onImportPi ? (
					<button type="button" className="ghost" onClick={onImportPi}>
						{tr("Import from pi")}
					</button>
				) : null}
			</div>
			{popular.length > 0 ? (
				<ul className="provider-grid" aria-label={tr("Popular providers")}>
					{popular.map((provider) => (
						<li key={provider.id} className="provider-tile-item">
							<button type="button" className="provider-tile" onClick={() => onPick(provider)}>
								<span className="provider-mark" aria-hidden="true">
									<ProviderMark id={provider.id} name={provider.displayName} size={20} />
								</span>
								<span className="provider-tile-text">
									<span className="provider-tile-name">{provider.displayName}</span>
									<span className="provider-tile-sub">{provider.subtitle}</span>
								</span>
								<span className="provider-tile-add" aria-hidden="true">
									<Icon name="plus" size={16} />
								</span>
							</button>
						</li>
					))}
				</ul>
			) : null}
			{moreCount > 0 ? (
				<button type="button" className="provider-tile provider-tile--more" onClick={onMore}>
					<span>{tr("More providers…")}</span>
					<span className="provider-more-count tnum">
						{trPlural(moreCount, "{n} provider", "{n} providers")}
					</span>
				</button>
			) : null}
		</section>
	);
}

/** Searchable modal listing all remaining unconnected providers. */
export function MoreProvidersModal(props: {
	providers: readonly ModelProvider[];
	onPick: (provider: ModelProvider) => void;
	onClose: () => void;
	initialQuery?: string;
}) {
	const { providers, onPick, onClose } = props;
	const [query, setQuery] = useState(props.initialQuery ?? "");
	const searchRef = useRef<HTMLInputElement>(null);
	const filtered = filterProviders(providers, query);

	useEffect(() => {
		searchRef.current?.focus();
	}, []);

	return (
		<Modal
			className="modal more-providers-modal"
			labelledBy="more-providers-title"
			onClose={onClose}
			dismissOnBackdrop
		>
			<div className="modal-head">
				<h2 id="more-providers-title">{tr("More providers")}</h2>
				<button type="button" className="ghost icon-btn" aria-label={tr("Close")} onClick={onClose}>
					<Icon name="x" />
				</button>
			</div>
			<search className="more-providers-search-form">
				<div className="more-providers-search">
					<label htmlFor="more-providers-search" className="sr-only">
						{tr("Search providers")}
					</label>
					<Icon name="search" size={14} />
					<input
						id="more-providers-search"
						ref={searchRef}
						type="search"
						name="provider-query"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
						placeholder={tr("Search providers (e.g. Claude, Gemini, AWS)…")}
						autoComplete="off"
						autoCorrect="off"
						autoCapitalize="none"
						spellCheck={false}
					/>
					{query ? (
						<button
							type="button"
							className="ghost icon-btn"
							aria-label={tr("Clear search")}
							onClick={() => {
								setQuery("");
								searchRef.current?.focus();
							}}
						>
							<Icon name="x" size={14} />
						</button>
					) : null}
				</div>
			</search>
			{filtered.length === 0 ? (
				<p className="quiet more-providers-empty" role="status">
					{tr("No matching providers.")}
				</p>
			) : (
				<ul className="more-providers-list" aria-label={tr("All other providers")}>
					{filtered.map((provider) => (
						<li key={provider.id}>
							<button type="button" className="more-provider-row" onClick={() => onPick(provider)}>
								<span className="provider-mark" aria-hidden="true">
									<ProviderMark id={provider.id} name={provider.displayName} size={16} />
								</span>
								<span className="provider-tile-text">
									<span className="provider-tile-name">{provider.displayName}</span>
									<span className="provider-tile-sub">{provider.subtitle}</span>
								</span>
								<span className="provider-tile-add" aria-hidden="true">
									<Icon name="plus" size={16} />
								</span>
							</button>
						</li>
					))}
				</ul>
			)}
		</Modal>
	);
}

/** Focused Connect modal for a single provider: chooses method when both exist, then runs sign-in or API key. */
export function ConnectProviderModal(props: {
	provider: ModelProvider;
	initialMode: ConnectMode;
	isUpdate: boolean;
	error?: string;
	opener?: HTMLElement;
	confirmReplace?: boolean;
	onDone: () => void;
	onClose: () => void;
	onError: (cause: unknown) => void;
	onClearError: () => void;
}) {
	const {
		provider,
		initialMode,
		isUpdate,
		error,
		opener,
		confirmReplace,
		onDone,
		onClose,
		onError,
		onClearError,
	} = props;
	const [mode, setMode] = useState<ConnectMode>(initialMode);
	const firstChoice = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		if (mode === "choose") firstChoice.current?.focus();
	}, [mode]);

	const title = `${isUpdate ? "Update" : "Connect"} ${provider.displayName}`;
	return (
		<Modal
			className="modal connect-provider-modal"
			labelledBy="connect-provider-title"
			opener={opener}
			onClose={onClose}
		>
			<div className="modal-head">
				<h2 id="connect-provider-title">{title}</h2>
				<button type="button" className="ghost icon-btn" aria-label="Close" onClick={onClose}>
					<Icon name="x" />
				</button>
			</div>
			{error ? (
				<Alert message={`Couldn't update ${provider.displayName}.`} details={error} />
			) : null}
			{mode === "choose" && provider.supportsBoth ? (
				<div className="connect-method-step">
					<p className="hint">{providerHelperCopy(provider)}</p>
					<div className="connect-method-choices">
						<button
							ref={firstChoice}
							type="button"
							className="connect-method-choice"
							onClick={() => {
								onClearError();
								setMode("login");
							}}
						>
							<span className="connect-method-text">
								<span className="connect-method-title">{subscriptionChoiceLabel(provider)}</span>
								<span className="connect-method-sub">
									{provider.usesSubscription
										? "Use your existing subscription plan."
										: "Sign in with your provider account."}
								</span>
							</span>
							<Icon name="chevron-right" size={16} />
						</button>
						<button
							type="button"
							className="connect-method-choice"
							onClick={() => {
								onClearError();
								setMode("key");
							}}
						>
							<span className="connect-method-text">
								<span className="connect-method-title">Use an API key</span>
								<span className="connect-method-sub">Pay as you go with your own key.</span>
							</span>
							<Icon name="chevron-right" size={16} />
						</button>
					</div>
				</div>
			) : null}
			{mode === "login" ? (
				<>
					{provider.id === "openai-codex" ? (
						<p className="hint">{providerHelperCopy(provider)}</p>
					) : null}
					<LoginPanel
						key={provider.id}
						tile={provider}
						onDone={onDone}
						onClose={onClose}
						onError={onError}
					/>
					{provider.supportsBoth ? (
						<button
							type="button"
							className="ghost"
							onClick={() => {
								onClearError();
								setMode("key");
							}}
						>
							Use an API key instead
						</button>
					) : null}
				</>
			) : null}
			{mode === "key" ? (
				<>
					<KeyPanel
						key={provider.id}
						tile={provider}
						onSaved={onDone}
						onClose={onClose}
						onError={onError}
						onClearError={onClearError}
						confirmReplace={confirmReplace}
					/>
					{provider.supportsBoth ? (
						<button
							type="button"
							className="ghost"
							onClick={() => {
								onClearError();
								setMode("login");
							}}
						>
							{`${subscriptionChoiceLabel(provider)} instead`}
						</button>
					) : null}
				</>
			) : null}
		</Modal>
	);
}

function importStatusLabel(status: PiAuthImportItem["status"]): string {
	switch (status) {
		case "already_connected":
			return tr("Already connected");
		case "skipped_dynamic":
			return tr("Uses a command or env var");
		case "unsupported":
			return tr("Not supported");
		case "invalid":
			return tr("Invalid entry");
		default:
			return "";
	}
}

/** Read-only modal to import literal API keys from ~/.pi/agent/auth.json without copying OAuth tokens. */
export function ImportPiAuthModal(props: {
	allProviders: readonly ModelProvider[];
	opener?: HTMLElement;
	initialPreview?: PiAuthImportPreview;
	onImported: () => void;
	onSignInProvider: (provider: ModelProvider) => void;
	onClose: () => void;
	onUnauthorized: () => void;
}) {
	const {
		allProviders,
		opener,
		initialPreview,
		onImported,
		onSignInProvider,
		onClose,
		onUnauthorized,
	} = props;
	const [preview, setPreview] = useState<PiAuthImportPreview | undefined>(initialPreview);
	const [loadError, setLoadError] = useState<string | undefined>();
	const [selected, setSelected] = useState<string[]>(() =>
		(initialPreview?.items ?? [])
			.filter((item) => item.status === "ready")
			.map((item) => item.providerId),
	);
	const [importing, setImporting] = useState(false);
	const [submitError, setSubmitError] = useState<string | undefined>();

	useEffect(() => {
		if (initialPreview !== undefined) return;
		let live = true;
		api.previewPiAuthImport().then(
			(data) => {
				if (!live) return;
				setPreview(data);
				setSelected(
					data.items.filter((item) => item.status === "ready").map((item) => item.providerId),
				);
			},
			(cause: unknown) => {
				if (!live) return;
				if (cause instanceof UnauthorizedError) onUnauthorized();
				else setLoadError(cause instanceof Error ? cause.message : String(cause));
			},
		);
		return () => {
			live = false;
		};
	}, [initialPreview, onUnauthorized]);

	const items = preview?.items ?? [];
	const ready = items.filter((item) => item.status === "ready");
	const oauth = items.filter((item) => item.status === "oauth_signin_required");
	const other = items.filter(
		(item) => item.status !== "ready" && item.status !== "oauth_signin_required",
	);
	const byId = new Map(allProviders.map((provider) => [provider.id, provider]));

	const toggle = (providerId: string): void => {
		setSelected((current) =>
			current.includes(providerId)
				? current.filter((id) => id !== providerId)
				: [...current, providerId],
		);
	};

	const submit = (event: FormEvent): void => {
		event.preventDefault();
		if (selected.length === 0 || importing) return;
		setImporting(true);
		setSubmitError(undefined);
		api.importPiAuth(selected).then(
			() => {
				setImporting(false);
				onImported();
			},
			(cause: unknown) => {
				setImporting(false);
				if (cause instanceof UnauthorizedError) onUnauthorized();
				else setSubmitError(cause instanceof Error ? cause.message : String(cause));
			},
		);
	};

	return (
		<Modal
			className="modal import-pi-modal"
			labelledBy="import-pi-title"
			opener={opener}
			onClose={onClose}
			dismissOnBackdrop={!importing}
		>
			<div className="modal-head">
				<h2 id="import-pi-title">{tr("Import from pi CLI")}</h2>
				<button
					type="button"
					className="ghost icon-btn"
					aria-label={tr("Close")}
					onClick={onClose}
					disabled={importing}
				>
					<Icon name="x" />
				</button>
			</div>
			<div className="import-pi-body">
				{loadError ? (
					<Alert message={tr("Couldn't read pi CLI accounts.")} details={loadError} />
				) : null}
				{preview?.error ? (
					<Alert message={tr("Couldn't read pi CLI accounts.")} details={preview.error} />
				) : null}
				{submitError ? (
					<Alert message={tr("Couldn't import selected accounts.")} details={submitError} />
				) : null}
				{preview === undefined && !loadError ? <div className="skeleton line" /> : null}
				{preview && !preview.found ? (
					<p className="import-pi-note" role="status">
						{tr("No pi CLI accounts found at ~/.pi/agent/auth.json.")}
					</p>
				) : null}
				{preview?.found && !preview.error && items.length === 0 ? (
					<p className="import-pi-note" role="status">
						{tr("No accounts found in ~/.pi/agent/auth.json.")}
					</p>
				) : null}
				{ready.length > 0 ? (
					<form className="import-pi-body" onSubmit={submit}>
						<div className="import-pi-group">
							<h3 className="import-pi-group-head">{tr("Ready to import")}</h3>
							<ul className="import-pi-list" aria-label={tr("Ready to import")}>
								{ready.map((item) => (
									<li key={item.providerId} className="import-pi-row">
										<label className="import-pi-check">
											<input
												type="checkbox"
												checked={selected.includes(item.providerId)}
												onChange={() => toggle(item.providerId)}
												disabled={importing}
											/>
											<span className="provider-mark" aria-hidden="true">
												<ProviderMark id={item.providerId} name={item.providerLabel} size={16} />
											</span>
											<span className="import-pi-name">{item.providerLabel}</span>
										</label>
										<span className="model-account-type">{tr("API key")}</span>
									</li>
								))}
							</ul>
						</div>
						<div className="import-pi-actions">
							<p className="import-pi-note">
								{tr("Read-only: ~/.pi/agent/auth.json is never modified.")}
							</p>
							<div className="import-pi-buttons">
								<button type="button" className="ghost" onClick={onClose} disabled={importing}>
									{tr("Cancel")}
								</button>
								<button
									type="submit"
									className="primary"
									disabled={selected.length === 0 || importing}
								>
									{importing ? tr("Importing…") : tr("Import selected")}
								</button>
							</div>
						</div>
					</form>
				) : null}
				{oauth.length > 0 ? (
					<div className="import-pi-group">
						<h3 className="import-pi-group-head">{tr("Sign in separately (OAuth)")}</h3>
						<p className="import-pi-note">
							{tr(
								"OAuth logins use rotating refresh tokens. Sign in directly in Pot so your pi CLI stays signed in.",
							)}
						</p>
						<ul className="import-pi-list" aria-label={tr("Sign in separately (OAuth)")}>
							{oauth.map((item) => {
								const provider = byId.get(item.providerId);
								return (
									<li key={item.providerId} className="import-pi-row">
										<span className="import-pi-main">
											<span className="provider-mark" aria-hidden="true">
												<ProviderMark id={item.providerId} name={item.providerLabel} size={16} />
											</span>
											<span className="import-pi-name">{item.providerLabel}</span>
										</span>
										{provider?.subscription ? (
											<button
												type="button"
												className="ghost"
												onClick={() => onSignInProvider(provider)}
												disabled={importing}
											>
												{tr("Sign in")}
											</button>
										) : (
											<span className="import-pi-status">{tr("OAuth")}</span>
										)}
									</li>
								);
							})}
						</ul>
					</div>
				) : null}
				{other.length > 0 ? (
					<div className="import-pi-group">
						<h3 className="import-pi-group-head">{tr("Skipped")}</h3>
						<ul className="import-pi-list" aria-label={tr("Skipped")}>
							{other.map((item) => (
								<li key={item.providerId} className="import-pi-row">
									<span className="import-pi-main">
										<span className="provider-mark" aria-hidden="true">
											<ProviderMark id={item.providerId} name={item.providerLabel} size={16} />
										</span>
										<span className="import-pi-name">{item.providerLabel}</span>
									</span>
									<span className="import-pi-status">{importStatusLabel(item.status)}</span>
								</li>
							))}
						</ul>
					</div>
				) : null}
				{ready.length === 0 && preview ? (
					<div className="import-pi-actions">
						<p className="import-pi-note">
							{tr("Read-only: ~/.pi/agent/auth.json is never modified.")}
						</p>
						<div className="import-pi-buttons">
							<button type="button" className="ghost" onClick={onClose}>
								{tr("Close")}
							</button>
						</div>
					</div>
				) : null}
			</div>
		</Modal>
	);
}

/** Saved user-configured custom providers with add, edit, and remove controls. */
export function CustomProvidersSection(props: {
	providers: readonly CustomProviderView[];
	busyId?: string;
	error?: ProviderError;
	onAdd: () => void;
	onEdit: (provider: CustomProviderView) => void;
	onDelete: (id: string) => void;
}) {
	const { providers, busyId, error, onAdd, onEdit, onDelete } = props;
	const [confirmId, setConfirmId] = useState<string | undefined>();
	return (
		<section className="models-section" aria-labelledby="custom-providers-title">
			<div className="models-section-row">
				<h2 id="custom-providers-title" className="models-section-head">
					{tr("Custom providers")}
				</h2>
				<button type="button" className="ghost" onClick={onAdd}>
					{tr("Add custom provider")}
				</button>
			</div>
			{providers.length === 0 ? (
				<p className="quiet">
					{tr("Connect local or self-hosted endpoints (such as Ollama or LM Studio).")}
				</p>
			) : (
				<ul className="model-account-list">
					{providers.map((provider) => {
						const confirming = confirmId === provider.id;
						const apiLabel = provider.api === "anthropic-messages" ? tr("Anthropic") : tr("OpenAI");
						const count = trPlural(provider.models.length, "{n} model", "{n} models");
						return (
							<li key={provider.id} className="model-account-row">
								<div className="model-account-main">
									<span className="provider-mark" aria-hidden="true">
										<ProviderMark id={provider.id} name={provider.name} size={16} />
									</span>
									<span className="model-account-name">{provider.name}</span>
									<span className="model-account-type">{apiLabel}</span>
									{provider.hasKey ? (
										<span className="model-account-type">{tr("API key")}</span>
									) : null}
									<span className="model-account-status">
										{provider.baseUrl} · {count}
									</span>
								</div>
								<div className="model-account-actions">
									<button type="button" className="ghost small" onClick={() => onEdit(provider)}>
										{tr("Edit")}
									</button>
									{confirming ? (
										<>
											<button
												type="button"
												className="ghost small"
												onClick={() => setConfirmId(undefined)}
											>
												{tr("Cancel")}
											</button>
											<button
												type="button"
												className="danger small"
												disabled={busyId === provider.id}
												onClick={() => {
													setConfirmId(undefined);
													onDelete(provider.id);
												}}
											>
												{tr("Remove")}
											</button>
										</>
									) : (
										<button
											type="button"
											className="ghost small"
											aria-busy={busyId === provider.id}
											onClick={() => setConfirmId(provider.id)}
										>
											{tr("Remove")}
										</button>
									)}
								</div>
								{confirming ? (
									<p className="hint custom-provider-confirm">
										{tr("Removing clears any assistant or default model using this provider.")}
									</p>
								) : null}
								{error?.id === provider.id ? (
									<div className="model-account-error">
										<Alert
											message={tr("Couldn't update {name}.", { name: provider.name })}
											details={error.message}
										/>
									</div>
								) : null}
							</li>
						);
					})}
				</ul>
			)}
		</section>
	);
}

/** Settings › AI accounts page: default model, connected accounts, popular providers, and modals. */
export function ModelsPage(props: { onUnauthorized: () => void; onModelsChanged?: () => void }) {
	const { onUnauthorized, onModelsChanged } = props;
	const list = useLoad(api.subscriptions, onUnauthorized);
	const models = useLoad(async () => (await api.availableModels()).groups, onUnauthorized);
	const customProviders = useLoad(
		async () => (await api.listCustomProviders()).providers,
		onUnauthorized,
	);
	const [connect, setConnect] = useState<ConnectTarget | undefined>();
	const [moreOpen, setMoreOpen] = useState(false);
	const [importOpen, setImportOpen] = useState(false);
	const [customModal, setCustomModal] = useState<
		{ mode: "create" | "edit"; provider?: CustomProviderView; opener?: HTMLElement } | undefined
	>();
	const [signingOut, setSigningOut] = useState<string | undefined>();
	const [deletingCustom, setDeletingCustom] = useState<string | undefined>();
	const [error, setError] = useState<ProviderError | undefined>();
	const [defaultRefresh, setDefaultRefresh] = useState(0);
	const moreOpener = useRef<HTMLElement | undefined>(undefined);
	const importOpener = useRef<HTMLElement | undefined>(undefined);

	const fail = (id?: string) => (cause: unknown) => {
		setSigningOut(undefined);
		setDeletingCustom(undefined);
		if (cause instanceof UnauthorizedError) onUnauthorized();
		else setError({ id, message: cause instanceof Error ? cause.message : String(cause) });
	};

	const finish = () => {
		setSigningOut(undefined);
		setDeletingCustom(undefined);
		setConnect(undefined);
		setMoreOpen(false);
		setImportOpen(false);
		setCustomModal(undefined);
		setError(undefined);
		setDefaultRefresh((n) => n + 1);
		list.reload();
		models.reload();
		customProviders.reload();
		onModelsChanged?.();
	};

	const activeOpener = (): HTMLElement | undefined => {
		const el = document.activeElement;
		return el instanceof HTMLElement && el !== document.body && el !== document.documentElement
			? el
			: undefined;
	};

	const openConnect = (
		provider: ModelProvider,
		mode?: ConnectMode,
		isUpdate = false,
		opener?: HTMLElement,
	) => {
		setError(undefined);
		const resolvedMode: ConnectMode =
			mode ?? (provider.supportsBoth ? "choose" : provider.subscription ? "login" : "key");
		setConnect({
			provider,
			mode: resolvedMode,
			isUpdate,
			opener: opener ?? activeOpener(),
		});
	};

	const grouped = list.data ? groupModelProviders(list.data.providers, models.data) : undefined;
	const savedCustom = customProviders.data ?? [];
	const errorHandledByChild =
		error?.id !== undefined &&
		(connect?.provider.id === error.id ||
			grouped?.connected.some((provider) => provider.id === error.id) ||
			savedCustom.some((provider) => provider.id === error.id));

	return (
		<section className="models-page" aria-labelledby="models-title">
			<h2 id="models-title" className="sr-only">
				{tr("AI accounts")}
			</h2>
			{models.data ? (
				<DefaultModel key={defaultRefresh} groups={models.data} onUnauthorized={onUnauthorized} />
			) : null}
			{error && !errorHandledByChild ? (
				<Alert message={tr("Couldn't update the providers.")} details={error.message} />
			) : null}
			{list.error ? (
				<Alert message={tr("Couldn't load the providers.")} details={list.error} />
			) : null}
			{list.data === undefined && !list.error ? <div className="skeleton line" /> : null}
			{grouped ? (
				<>
					<ConnectedAccounts
						providers={grouped.connected}
						hideEmptyNote={savedCustom.length > 0}
						error={error}
						busyId={signingOut}
						onAction={(provider, mode, isUpdate) => openConnect(provider, mode, isUpdate)}
						onSignOut={(id) => {
							setError(undefined);
							setSigningOut(id);
							api.signOutProvider(id).then(finish, fail(id));
						}}
					/>
					<AddAccountSection
						popular={grouped.popular}
						moreCount={grouped.more.length}
						onPick={(provider) => openConnect(provider)}
						onMore={() => {
							moreOpener.current = activeOpener();
							setMoreOpen(true);
						}}
						onImportPi={() => {
							importOpener.current = activeOpener();
							setImportOpen(true);
						}}
					/>
					{importOpen ? (
						<ImportPiAuthModal
							allProviders={[...grouped.connected, ...grouped.popular, ...grouped.more]}
							opener={importOpener.current}
							onImported={finish}
							onSignInProvider={(provider) => {
								setImportOpen(false);
								openConnect(provider, "login", false, importOpener.current);
							}}
							onClose={() => setImportOpen(false)}
							onUnauthorized={onUnauthorized}
						/>
					) : null}
					{moreOpen ? (
						<MoreProvidersModal
							providers={grouped.more}
							onClose={() => setMoreOpen(false)}
							onPick={(provider) => {
								setMoreOpen(false);
								openConnect(provider, undefined, false, moreOpener.current);
							}}
						/>
					) : null}
					{connect ? (
						<ConnectProviderModal
							key={`${connect.provider.id}:${connect.mode}:${connect.isUpdate}`}
							provider={connect.provider}
							initialMode={connect.mode}
							isUpdate={connect.isUpdate}
							opener={connect.opener}
							error={error?.id === connect.provider.id ? error.message : undefined}
							onDone={finish}
							onClose={() => {
								setError(undefined);
								setConnect(undefined);
							}}
							onError={fail(connect.provider.id)}
							onClearError={() => setError(undefined)}
						/>
					) : null}
				</>
			) : null}
			<CustomProvidersSection
				providers={savedCustom}
				busyId={deletingCustom}
				error={error}
				onAdd={() => setCustomModal({ mode: "create", opener: activeOpener() })}
				onEdit={(provider) => setCustomModal({ mode: "edit", provider, opener: activeOpener() })}
				onDelete={(id) => {
					setError(undefined);
					setDeletingCustom(id);
					api.deleteCustomProvider(id).then(finish, fail(id));
				}}
			/>
			{customModal ? (
				<CustomProviderModal
					key={customModal.provider?.id ?? "new"}
					existing={customModal.provider}
					opener={customModal.opener}
					onSaved={finish}
					onClose={() => setCustomModal(undefined)}
					onUnauthorized={onUnauthorized}
				/>
			) : null}
			<WebSearchGroup onUnauthorized={onUnauthorized} />
		</section>
	);
}
