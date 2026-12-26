// Custom server detail view: accounts, credentials, per-bot tools card, and removal.
import { type FormEvent, useEffect, useReducer, useRef, useState } from "react";
import { Alert } from "../Alert.tsx";
import {
	type BotConnectorPatch,
	type ConnectorServerInfo,
	type ConnectorStatusInfo,
	type ConnectorToolInfo,
	type ConnectorToolMode,
	UnauthorizedError,
} from "../api.ts";
import { appLabel } from "../cards.ts";
import {
	accountLabel,
	accountProblem,
	type ConnectorCatalog,
	CREDENTIAL_START,
	type CredentialAction,
	canRemoveKey,
	checkKey,
	connectorAccount,
	credentialReducer,
	credentialSubmit,
	DEFAULT_ACCOUNT,
	failureText,
	formatToolCount,
	keyRefused,
	type ServerCheck,
	toolGroups,
	UNREACHABLE_PI_BOT,
} from "../connectors.ts";
import { ToolPermissionsGroups } from "../ToolPermissions.tsx";
import { shownToolName } from "../tool-labels.ts";
import { type HeadingRef, InfoRow, InformationCard, ServerStateLine } from "./shared.tsx";
import { useFocusAfterCommit } from "./useFocusAfterCommit.ts";

/**
 * The key form of one account. The input is a password field that starts empty and is only ever set by a key press; the
 * reducer's `saved` step empties it, so the value is gone from this component's state once the server has it.
 *
 * Remove is offered whenever there is a key to revoke: one this dialog stored, or a server that arrives already answering
 * (a key saved before this dialog was opened is exactly that — `canRemoveKey`, in the detail below).
 */
export function CredentialForm(props: {
	server: string;
	account: string;
	/** Whether a key is stored: one this dialog saved, or a server that answers while it takes a key. */
	stored: boolean;
	onSave: (secret: string) => Promise<void>;
	onRemove: () => Promise<void>;
	onUnauthorized: () => void;
}) {
	const { server, account, stored, onSave, onRemove, onUnauthorized } = props;
	const [state, dispatch] = useReducer(credentialReducer, { ...CREDENTIAL_START, stored });
	// The reducer's `stored` is about a save this form watched; the prop's is everything else that proves a key exists.
	const hasKey = state.stored || stored;
	const fieldId = `credential-field-${server}-${account}`;
	const hintId = `credential-hint-${server}-${account}`;
	const attempt = async (work: () => Promise<void>, after: CredentialAction): Promise<void> => {
		try {
			await work();
			dispatch(after);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			dispatch({ type: "failed", message: failureText(cause).message });
		}
	};
	const submit = (event: FormEvent): void => {
		event.preventDefault();
		const { send } = credentialSubmit(state);
		if (send === undefined) return;
		// The value's only copy is `send`, handed to the request: the state this renders next never holds it.
		dispatch({ type: "save" });
		void attempt(() => onSave(send), { type: "saved" });
	};
	return (
		<form className="connect-card" onSubmit={submit}>
			<h4>{account === DEFAULT_ACCOUNT ? "Key" : `Key for ${account}`}</h4>
			<p className="quiet" id={hintId}>
				The key this app gave you. It is kept on this computer, in Pot's own file, and it is never
				shown to bots.
			</p>
			<div className="field">
				<label htmlFor={fieldId}>{hasKey ? "Replace the key" : "API key"}</label>
				<input
					id={fieldId}
					name="connector-key"
					type="password"
					value={state.secret}
					onChange={(event) => dispatch({ type: "type", value: event.target.value })}
					autoComplete="new-password"
					autoCapitalize="none"
					spellCheck={false}
					aria-describedby={hintId}
				/>
			</div>
			{/* The status region is always here, and only its text changes: a region that is added to the page with its
			    sentence already in it is not announced by every screen reader. */}
			<p className="connect-stored" role="status">
				{hasKey ? "A key is saved. It stays on this computer and is never shown to bots." : ""}
			</p>
			{state.problem ? <Alert message={state.problem} live /> : null}
			<div className="card-actions">
				<button
					type="submit"
					className="primary"
					disabled={state.busy || state.secret.trim() === ""}
				>
					Save
				</button>
				{hasKey ? (
					<button
						type="button"
						className="ghost"
						disabled={state.busy}
						onClick={() => {
							dispatch({ type: "remove" });
							void attempt(onRemove, { type: "removed" });
						}}
					>
						Remove
					</button>
				) : null}
			</div>
		</form>
	);
}

/** The Accounts block: the default account, any other id added here, and the field that adds one more. */
export function Accounts(props: {
	server: string;
	accounts: readonly string[];
	active: string;
	onPick: (account: string) => void;
	onAdd: (account: string) => void;
	hint?: string;
	headingId?: string;
}) {
	const { server, accounts, active, onPick, onAdd, hint, headingId } = props;
	const titleId = headingId ?? `accounts-${server}`;
	const [adding, setAdding] = useState(false);
	const [id, setId] = useState("");
	const [problem, setProblem] = useState<string | undefined>();
	const field = useRef<HTMLInputElement>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const focusAfterCommit = useFocusAfterCommit();
	useEffect(() => {
		if (adding) field.current?.focus();
	}, [adding]);
	const cancel = (): void => {
		setAdding(false);
		setId("");
		setProblem(undefined);
		// Back to the control that opened the field, not the top of the dialog.
		focusAfterCommit(() => trigger.current);
	};
	const submit = (event: FormEvent): void => {
		event.preventDefault();
		const why = accountProblem(id, accounts);
		setProblem(why);
		if (why) return;
		onAdd(id.trim());
		cancel();
	};
	return (
		<section className="connect-card" aria-labelledby={titleId}>
			<h4 id={titleId}>Accounts</h4>
			<ul className="account-list" aria-labelledby={titleId}>
				{accounts.map((account) => (
					<li key={account}>
						<button
							type="button"
							className={account === active ? "account-row active" : "account-row"}
							aria-current={account === active ? "true" : undefined}
							onClick={() => onPick(account)}
						>
							<span>{accountLabel(account)}</span>
						</button>
					</li>
				))}
			</ul>
			{adding ? (
				<form className="add-field" onSubmit={submit}>
					<label className="sr-only" htmlFor={`another-account-${server}`}>
						Another account
					</label>
					<input
						id={`another-account-${server}`}
						name="another-account"
						ref={field}
						value={id}
						onChange={(event) => {
							setId(event.target.value);
							setProblem(undefined);
						}}
						placeholder="work"
						autoComplete="off"
						autoCapitalize="none"
						spellCheck={false}
					/>
					<button type="submit" className="ghost">
						Add
					</button>
					<button type="button" className="ghost" onClick={cancel}>
						Cancel
					</button>
				</form>
			) : (
				<button type="button" className="link" ref={trigger} onClick={() => setAdding(true)}>
					Add another account
				</button>
			)}
			{problem ? <span className="field-error">{problem}</span> : null}
			<p className="hint">{hint ?? "Each account has its own key and its own tools."}</p>
		</section>
	);
}

/** One tool: its title (or humanized name) and its own description, both as text and nothing else. */
function Tool(props: { tool: ConnectorToolInfo; appPrefix?: string }) {
	const description = props.tool.description?.trim();
	return (
		<li className="tool-row">
			<span className="tool-name">{shownToolName(props.tool, props.appPrefix)}</span>
			{description !== undefined && description !== "" ? (
				<span className="tool-text">{description}</span>
			) : null}
		</li>
	);
}

/** The tools a server offers, grouped Reads then Writes: the read-only list (no bot to choose for). */
function ToolList(props: {
	server: string;
	catalog: { read: ConnectorToolInfo[]; write: ConnectorToolInfo[] };
}) {
	const groups = toolGroups(props.catalog);
	if (groups.length === 0) return <p className="quiet">This app offers no tools right now.</p>;
	return (
		<>
			{groups.map((group) => (
				<div className="tool-group" key={group.id}>
					<h5 id={`tools-${props.server}-${group.id}`}>
						{`${group.title} · ${group.tools.length}`}
					</h5>
					<ul className="tool-list" aria-labelledby={`tools-${props.server}-${group.id}`}>
						{group.tools.map((tool) => (
							<Tool key={tool.name} tool={tool} appPrefix={props.server} />
						))}
					</ul>
				</div>
			))}
			<p className="hint">Each bot chooses which of these it may use.</p>
		</>
	);
}

/**
 * What the app page needs to know about the bot that was open as the dialog opened, to offer that bot's per-tool
 * level menus (the same record and the same PATCH as `BotConnectors.tsx`, so the two pages always agree).
 */
export type ToolsBot = {
	name: string;
	/** The bot's connector for this server. Absent when the bot does not use the app: no level menus then. */
	entry: BotConnectorPatch | undefined;
	/** The bot's own state for this server (`statuses`): `needs-credential` and `reconnect` have no level menus either. */
	status: ConnectorStatusInfo | undefined;
	saving: boolean;
	/** Why the server refused the last change. The menus stay where the server has them: nothing changed locally. */
	problem: string | undefined;
	onSetToolMode: (toolName: string, mode: ConnectorToolMode) => void;
	onSetGroupMode: (tools: readonly ConnectorToolInfo[], mode: ConnectorToolMode) => void;
};

/**
 * The Tools card of a connected app: the per-bot 3-level menus when a bot was open as the dialog opened, the read-only
 * list otherwise. Four cases have no menus, and each says why in one line: no bot open, a bot that does not use the
 * app yet, a bot whose own state for it is needs-credential or reconnect (the rules of BotConnectors.tsx), and the page
 * of an account that is not the one the bot's connector uses.
 */
export function ToolsCard(props: {
	server: string;
	catalog: ConnectorCatalog;
	bot?: ToolsBot;
	account: string;
	headingId?: string;
	initialOpenGroups?: { read?: boolean; write?: boolean };
}) {
	const { server, catalog, bot, account, headingId = `tools-${server}`, initialOpenGroups } = props;
	if (bot === undefined)
		return (
			<>
				<h4 id={headingId}>Tools</h4>
				<ToolList server={server} catalog={catalog} />
				<p className="quiet">Open a bot to choose its tools.</p>
			</>
		);
	const other =
		bot.entry !== undefined && connectorAccount(bot.entry) !== account
			? connectorAccount(bot.entry)
			: undefined;
	const reason =
		other !== undefined
			? `${bot.name} uses ${appLabel(server)} with ${other === DEFAULT_ACCOUNT ? "the Default account" : `the ${other} account`}. Choose that account above to change its tools.`
			: bot.entry === undefined
				? `${bot.name} doesn't use ${appLabel(server)} yet. Turn it on for ${bot.name} in Settings to choose its tools.`
				: bot.status?.state === "needs-credential"
					? keyRefused(bot.status.detail)
						? "Replace its key above to choose individual tools."
						: "Add its key above to choose individual tools."
					: bot.status?.state === "reconnect"
						? "Sign in again in Connect apps to choose individual tools."
						: undefined;
	if (reason !== undefined)
		return (
			<>
				<h4 id={headingId}>Tools</h4>
				<ToolList server={server} catalog={catalog} />
				<p className="quiet">{reason}</p>
			</>
		);
	const groups = toolGroups(catalog);
	return (
		<>
			<div className="card-title">
				<h4 id={headingId}>Tool permissions</h4>
				<span className="card-count">{`for ${bot.name}`}</span>
			</div>
			{bot.problem ? <Alert message={bot.problem} live /> : null}
			{groups.length === 0 ? (
				<p className="quiet">This app offers no tools right now.</p>
			) : (
				<ToolPermissionsGroups
					idPrefix={`tools-${server}`}
					appPrefix={server}
					groups={groups}
					entry={bot.entry}
					busy={bot.saving}
					initialOpenGroups={initialOpenGroups}
					onSetToolMode={(toolName, _group, mode) => bot.onSetToolMode(toolName, mode)}
					onSetGroupMode={(tools, _group, mode) => bot.onSetGroupMode(tools, mode)}
				/>
			)}
		</>
	);
}

/**
 * Remove, behind a confirm. The confirm takes the focus (on its Cancel, the safe choice), Esc closes IT and not the
 * dialog, and Cancel puts the focus back on the button that asked.
 */
function RemoveServer(props: {
	name: string;
	onRemove: () => Promise<void>;
	onUnauthorized: () => void;
}) {
	const { name, onRemove, onUnauthorized } = props;
	const [confirming, setConfirming] = useState(false);
	const [removing, setRemoving] = useState(false);
	const [problem, setProblem] = useState<string | undefined>();
	const trigger = useRef<HTMLButtonElement>(null);
	const cancelButton = useRef<HTMLButtonElement>(null);
	const focusAfterCommit = useFocusAfterCommit();
	useEffect(() => {
		if (confirming) cancelButton.current?.focus();
	}, [confirming]);
	const close = (): void => {
		setConfirming(false);
		focusAfterCommit(() => trigger.current);
	};
	const remove = async (): Promise<void> => {
		setRemoving(true);
		setProblem(undefined);
		try {
			await onRemove();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			// The reason in the owner's own words, not behind a "Details" disclosure: a 409 here says a bot still uses
			// the app, which is something to act on.
			else setProblem(failureText(cause).message);
			setRemoving(false);
			setConfirming(false);
		}
	};
	return (
		<div className="connect-card">
			<h4>Remove</h4>
			{confirming ? (
				<div
					className="confirm"
					role="alertdialog"
					aria-label={`Remove ${appLabel(name)}?`}
					onKeyDown={(event) => {
						// Esc belongs to the confirm while it is open: it closes this, not the whole dialog.
						if (event.key !== "Escape") return;
						event.preventDefault();
						event.stopPropagation();
						if (!removing) close();
					}}
				>
					<p>{`Remove ${name}? Its key is forgotten and every bot stops using it.`}</p>
					<div className="card-actions">
						<button
							type="button"
							className="danger"
							disabled={removing}
							onClick={() => void remove()}
						>
							Remove
						</button>
						<button
							type="button"
							className="ghost"
							ref={cancelButton}
							disabled={removing}
							onClick={close}
						>
							Cancel
						</button>
					</div>
				</div>
			) : (
				<button
					type="button"
					className="danger-ghost"
					ref={trigger}
					onClick={() => setConfirming(true)}
				>
					Remove this app…
				</button>
			)}
			{problem ? <Alert message={problem} live /> : null}
		</div>
	);
}

/** The detail view: the app, its accounts, its key, its tools (with the open bot's switches), and Remove (behind a confirm). */
export function DetailView(
	props: {
		server: ConnectorServerInfo;
		account: string;
		accounts: readonly string[];
		check: ServerCheck | undefined;
		stored: boolean;
		/** The bot that was open as the dialog opened: its per-tool switches are the Tools card's. Absent: read-only. */
		bot?: ToolsBot;
		onPick: (account: string) => void;
		onAddAccount: (account: string) => void;
		onSave: (secret: string) => Promise<void>;
		onRemoveSecret: () => Promise<void>;
		onRemoveServer: () => Promise<void>;
		onUnauthorized: () => void;
	} & HeadingRef,
) {
	const {
		server,
		account,
		accounts,
		check,
		stored,
		bot,
		onPick,
		onAddAccount,
		onSave,
		onRemoveSecret,
		onRemoveServer,
		onUnauthorized,
		headingRef,
	} = props;
	// A key this dialog saved, or the proof that one is there: the server answers while it takes a key (see canRemoveKey).
	const hasKey = canRemoveKey({ stored, requiresCredential: server.requiresCredential, check });
	return (
		<>
			<div className="detail-block">
				<h3 className="connect-app-name" ref={headingRef} tabIndex={-1}>
					{appLabel(server.name)}
				</h3>
				<span className="connect-row-origin">{server.origin}</span>
				<ServerStateLine check={check} />
				{check !== undefined && "detail" in check && check.detail ? (
					<p className="hint">{check.detail}</p>
				) : null}
			</div>
			<Accounts
				server={server.name}
				accounts={accounts}
				active={account}
				onPick={onPick}
				onAdd={onAddAccount}
			/>
			{server.requiresCredential ? (
				<CredentialForm
					key={checkKey(server.name, account)}
					server={server.name}
					account={account}
					stored={hasKey}
					onSave={onSave}
					onRemove={onRemoveSecret}
					onUnauthorized={onUnauthorized}
				/>
			) : (
				<div className="connect-card">
					<h4>Key</h4>
					<p className="quiet">This app needs no key.</p>
				</div>
			)}
			<div className="connect-card">
				{check === undefined || check.state === "checking" ? (
					<>
						<h4 id={`tools-${server.name}`}>Tools</h4>
						<div className="skeleton line" />
					</>
				) : check.state === "connected" ? (
					<ToolsCard
						server={server.name}
						catalog={check.catalog}
						bot={bot}
						account={account}
						headingId={`tools-${server.name}`}
					/>
				) : (
					<>
						<h4 id={`tools-${server.name}`}>Tools</h4>
						<p className="quiet">
							{check.state === "needs-credential"
								? keyRefused(check.detail)
									? "Replace its key above to see the tools it offers."
									: "Add its key above to see the tools it offers."
								: check.reach === "pi-bot"
									? UNREACHABLE_PI_BOT
									: "This app didn't answer, so there are no tools to show."}
						</p>
					</>
				)}
			</div>
			<InformationCard id={`server-info-${server.name}`}>
				<InfoRow label="Source">Added by you</InfoRow>
				{check?.state === "connected" ? (
					<InfoRow label="Tools">{formatToolCount(check.catalog)}</InfoRow>
				) : null}
			</InformationCard>
			<RemoveServer name={server.name} onRemove={onRemoveServer} onUnauthorized={onUnauthorized} />
		</>
	);
}
