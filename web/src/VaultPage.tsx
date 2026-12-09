// Settings › Vault (Grok Bot S18–S23): counted filters, masked item views, and editors.
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import {
	api,
	type LoginDraft,
	UnauthorizedError,
	type VaultImportResult,
	type VaultItem,
} from "./api.ts";
import { Card } from "./Card.tsx";
import { tr, trPlural } from "./i18n.ts";
import { Icon, type IconName } from "./icons.tsx";
import { useLoad } from "./Panels.tsx";
import { VaultImportForm } from "./VaultImportForm.tsx";
import { VaultPrivateForm } from "./VaultPrivateForm.tsx";

type Tab = "all" | VaultItem["kind"];
type NewItem = VaultItem["kind"] | "import";
type Editor =
	| { kind: "closed" }
	| { kind: "login"; id?: string }
	| { kind: Exclude<NewItem, "login"> };

const TABS: readonly { tab: Tab; label: string }[] = [
	{ tab: "all", label: "All" },
	{ tab: "login", label: "Logins" },
	{ tab: "card", label: "Payments" },
];
const MORE = [
	{ value: "contact", label: "Contact info" },
	{ value: "secret", label: "Other" },
] as const;
const NEW_ITEMS = [
	{ value: "login", label: "Login" },
	{ value: "card", label: "Card" },
	{ value: "contact", label: "Contact info" },
	{ value: "secret", label: "Secret" },
	{ value: "import", label: "Import" },
] as const;
const ITEM_ICONS: Record<VaultItem["kind"], IconName> = {
	login: "globe",
	card: "credit-card",
	contact: "user",
	secret: "note",
};

/** Items on `tab` that match `query` (website, username, hints or name; case-insensitive). */
export function shownItems(items: readonly VaultItem[], tab: Tab, query: string): VaultItem[] {
	const q = query.trim().toLowerCase();
	return items.filter((item) => {
		if (tab !== "all" && item.kind !== tab) return false;
		if (q === "") return true;
		const words =
			item.kind === "login"
				? [...item.websites, item.username, item.hints]
				: item.kind === "card"
					? [item.name, item.last4]
					: [item.name];
		return words.some((word) => word.toLowerCase().includes(q));
	});
}

/** The Vault page body (its h1 is drawn by the Settings shell). */
export function VaultPage(props: { onUnauthorized: () => void }) {
	const { onUnauthorized } = props;
	const list = useLoad(api.vault, onUnauthorized);
	const [tab, setTab] = useState<Tab>("all");
	const [query, setQuery] = useState("");
	const [editor, setEditor] = useState<Editor>({ kind: "closed" });
	const [error, setError] = useState<string | undefined>();
	const [importResult, setImportResult] = useState<VaultImportResult>();
	const items = list.data?.items ?? [];
	const count = (which: Tab) =>
		which === "all" ? items.length : items.filter((item) => item.kind === which).length;
	const moreSelection = MORE.find(({ value }) => value === tab);
	const shown = shownItems(items, tab, query);
	const fail = (cause: unknown) => {
		if (cause instanceof UnauthorizedError) onUnauthorized();
		else setError(cause instanceof Error ? cause.message : String(cause));
	};
	const cancel = () => setEditor({ kind: "closed" });
	const saved = () => {
		cancel();
		list.reload();
	};
	const remove = (id: string) => {
		setError(undefined);
		api.deleteVaultItem(id).then(list.reload, fail);
	};
	const editing =
		editor.kind === "login" && editor.id !== undefined
			? items.find((item) => item.id === editor.id)
			: undefined;
	return (
		<Card
			id="vault"
			title={tr("Vault")}
			extra={
				<VaultMenu
					label={tr("New item")}
					buttonClass="primary"
					buttonText={
						<>
							<Icon name="plus" size={14} /> {tr("New item")}
						</>
					}
					entries={NEW_ITEMS.map((entry) => ({ ...entry, label: tr(entry.label) }))}
					onPick={(kind) => {
						setImportResult(undefined);
						setEditor({ kind });
					}}
				/>
			}
		>
			<p className="hint">
				{tr(
					"Keep logins, cards, contact info and secrets in your Vault. A bot can sign in with a saved login after you allow it once.",
				)}
			</p>
			<div className="vault-tools">
				<fieldset className="vault-chips" aria-label={tr("Show")}>
					{TABS.map(({ tab: which, label }) => (
						<button
							key={which}
							type="button"
							className="vault-chip"
							aria-pressed={tab === which}
							onClick={() => setTab(which)}
						>
							{tr(label)} <span className="vault-count">{count(which)}</span>
						</button>
					))}
					<VaultMenu
						label={tr("More Vault filters")}
						buttonClass="vault-chip"
						buttonText={
							<>
								{tr("More")}{" "}
								{moreSelection ? (
									<>
										<Icon name="chevron-right" size={14} /> {tr(moreSelection.label)}
									</>
								) : null}
								<span className="vault-count">
									{moreSelection ? count(moreSelection.value) : count("contact") + count("secret")}
								</span>
							</>
						}
						entries={MORE.map((entry) => ({
							...entry,
							label: tr(entry.label),
							count: count(entry.value),
							selected: tab === entry.value,
						}))}
						onPick={setTab}
						pressed={moreSelection !== undefined}
					/>
				</fieldset>
				<label className="vault-search">
					<Icon name="search" size={14} />
					<input
						type="search"
						aria-label={tr("Search Vault")}
						placeholder={tr("Search Vault")}
						value={query}
						onChange={(event) => setQuery(event.target.value)}
					/>
				</label>
			</div>
			{error ? <Alert message={tr("Couldn't update the Vault.")} details={error} /> : null}
			{list.error ? <Alert message={tr("Couldn't load the Vault.")} details={list.error} /> : null}
			{importResult ? (
				<p className="vault-import-result" role="status">
					<Icon name="check" size={14} />{" "}
					{trPlural(importResult.imported, "Imported {n} login.", "Imported {n} logins.")}
					{importResult.duplicates > 0
						? ` ${tr("Skipped {count} already saved.", { count: importResult.duplicates })}`
						: ""}
				</p>
			) : null}
			{list.data === undefined && !list.error ? <div className="skeleton line" /> : null}
			{editor.kind === "login" ? (
				<LoginForm
					key={editor.id ?? "new"}
					existing={editing?.kind === "login" ? editing : undefined}
					onSaved={saved}
					onCancel={cancel}
					onUnauthorized={onUnauthorized}
				/>
			) : null}
			{editor.kind === "secret" ? (
				<SecretForm onSaved={saved} onCancel={cancel} onUnauthorized={onUnauthorized} />
			) : null}
			{editor.kind === "card" || editor.kind === "contact" ? (
				<VaultPrivateForm
					key={editor.kind}
					kind={editor.kind}
					onSaved={saved}
					onCancel={cancel}
					onUnauthorized={onUnauthorized}
				/>
			) : null}
			{editor.kind === "import" ? (
				<VaultImportForm
					items={items}
					onSaved={(result) => {
						setImportResult(result);
						setTab("login");
						setQuery("");
						saved();
					}}
					onCancel={cancel}
					onUnauthorized={onUnauthorized}
				/>
			) : null}
			{list.data && items.length === 0 && editor.kind === "closed" ? (
				<p className="quiet">
					Nothing saved yet. Add a login, card, contact info or secret with New item.
				</p>
			) : null}
			{list.data && items.length > 0 && shown.length === 0 ? (
				<p className="quiet">Nothing matches.</p>
			) : null}
			{shown.length > 0 ? (
				<ul className="vault-list">
					{shown.map((item) => (
						<li key={item.id} className="vault-item">
							<span className="vault-item-icon" aria-hidden="true">
								<Icon name={ITEM_ICONS[item.kind]} size={14} />
							</span>
							<span className="vault-item-text">
								<span className="vault-item-name">{item.name}</span>
								<span className="vault-item-detail">{itemDetail(item)}</span>
								{item.kind === "login" && item.hints ? (
									<span className="vault-item-detail">{item.hints}</span>
								) : null}
							</span>
							{item.kind === "login" ? (
								<button
									type="button"
									aria-label={`Edit ${item.name}`}
									onClick={() => setEditor({ kind: "login", id: item.id })}
								>
									Edit
								</button>
							) : null}
							<button
								type="button"
								aria-label={`Remove ${item.name}`}
								onClick={() => remove(item.id)}
							>
								Remove
							</button>
						</li>
					))}
				</ul>
			) : null}
		</Card>
	);
}

function itemDetail(item: VaultItem): string {
	switch (item.kind) {
		case "login":
			return [item.username || "No username", ...item.websites.slice(1)].join(" · ");
		case "card":
			return `•••• ${item.last4}`;
		case "contact":
			return "Contact details hidden";
		case "secret":
			return "Secret";
	}
}

function VaultMenu<T extends string>(props: {
	label: string;
	buttonClass: string;
	buttonText: ReactNode;
	entries: readonly { value: T; label: string; count?: number; selected?: boolean }[];
	pressed?: boolean;
	onPick: (value: T) => void;
}) {
	const [open, setOpen] = useState(false);
	const button = useRef<HTMLButtonElement>(null);
	const menu = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!open) return;
		const first = menu.current?.querySelector<HTMLButtonElement>("button");
		const selected = menu.current?.querySelector<HTMLButtonElement>('[aria-current="true"]');
		(selected ?? first)?.focus();
		const away = (event: Event) => {
			const target = event.target as Node;
			if (!menu.current?.contains(target) && !button.current?.contains(target)) setOpen(false);
		};
		document.addEventListener("pointerdown", away);
		document.addEventListener("focusin", away);
		return () => {
			document.removeEventListener("pointerdown", away);
			document.removeEventListener("focusin", away);
		};
	}, [open]);
	const keys = (event: KeyboardEvent<HTMLDivElement>) => {
		const entries = [...(menu.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
		const at = entries.indexOf(document.activeElement as HTMLButtonElement);
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			setOpen(false);
			button.current?.focus();
		} else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const step = event.key === "ArrowDown" ? 1 : -1;
			entries[(at + step + entries.length) % entries.length]?.focus();
		} else if (event.key === "Home" || event.key === "End") {
			event.preventDefault();
			entries[event.key === "Home" ? 0 : entries.length - 1]?.focus();
		}
	};
	return (
		<div className="vault-new">
			<button
				ref={button}
				type="button"
				className={props.buttonClass}
				aria-label={props.pressed !== undefined && !props.pressed ? props.label : undefined}
				aria-haspopup="menu"
				aria-expanded={open}
				aria-pressed={props.pressed}
				onClick={() => setOpen(!open)}
				onKeyDown={(event) => {
					if (event.key === "ArrowDown") {
						event.preventDefault();
						setOpen(true);
					}
				}}
			>
				{props.buttonText} <Icon name="chevron-down" size={14} />
			</button>
			{open ? (
				<div
					ref={menu}
					className="vault-menu"
					role="menu"
					aria-label={props.label}
					onKeyDown={keys}
				>
					{props.entries.map(({ value, label, count, selected }) => (
						<button
							key={value}
							type="button"
							tabIndex={-1}
							role="menuitem"
							aria-current={selected || undefined}
							onClick={() => {
								button.current?.focus();
								setOpen(false);
								props.onPick(value);
							}}
						>
							{label} {count !== undefined ? <span className="vault-count">{count}</span> : null}
						</button>
					))}
				</div>
			) : null}
		</div>
	);
}

/** "New login" (S20): websites (+ Add website), username or email, password (masked), hints, and the note. */
function LoginForm(props: {
	existing?: Extract<VaultItem, { kind: "login" }>;
	onSaved: () => void;
	onCancel: () => void;
	onUnauthorized: () => void;
}) {
	const { existing } = props;
	const nextSiteKey = useRef(1);
	const [websites, setWebsites] = useState<{ key: number; value: string }[]>(() =>
		(existing ? existing.websites : [""]).map((value) => ({
			key: nextSiteKey.current++,
			value,
		})),
	);
	const [username, setUsername] = useState(existing?.username ?? "");
	const [password, setPassword] = useState("");
	const [hints, setHints] = useState(existing?.hints ?? "");
	const [error, setError] = useState<string | undefined>();
	const [sending, setSending] = useState(false);
	const form = useRef<HTMLFormElement>(null);
	const added = useRef(false);
	// "Add website" puts the cursor in the new field, so the owner can type right away.
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs when a website row is added
	useEffect(() => {
		if (!added.current) return;
		added.current = false;
		const inputs = form.current?.querySelectorAll<HTMLInputElement>(".vault-website input");
		inputs?.[inputs.length - 1]?.focus();
	}, [websites.length]);
	const filled = websites.map((site) => site.value.trim()).filter((site) => site !== "");
	const ready = filled.length > 0 && (existing !== undefined || password !== "");
	const save = () => {
		setError(undefined);
		setSending(true);
		const draft: LoginDraft = {
			websites: filled,
			username: username.trim(),
			password,
			hints: hints.trim(),
		};
		const request = existing ? api.updateLogin(existing.id, draft) : api.addLogin(draft);
		request.then(
			() => {
				setPassword("");
				props.onSaved();
			},
			(cause: unknown) => {
				setSending(false);
				if (cause instanceof UnauthorizedError) props.onUnauthorized();
				else setError(cause instanceof Error ? cause.message : String(cause));
			},
		);
	};
	return (
		<form
			ref={form}
			className="vault-form"
			aria-label={existing ? "Edit login" : "New login"}
			onSubmit={(event) => {
				event.preventDefault();
				if (ready && !sending) save();
			}}
		>
			<h3>{existing ? "Edit login" : "New login"}</h3>
			<span className="vault-field-label">Website</span>
			{websites.map((site, at) => (
				<div className="vault-website" key={site.key}>
					<input
						type="text"
						inputMode="url"
						aria-label={at === 0 ? "Website" : `Website ${at + 1}`}
						placeholder="example.com"
						autoComplete="off"
						value={site.value}
						onChange={(event) =>
							setWebsites(
								websites.map((old) =>
									old.key === site.key ? { ...old, value: event.target.value } : old,
								),
							)
						}
					/>
					{websites.length > 1 ? (
						<button
							type="button"
							aria-label={`Remove website ${at + 1}`}
							onClick={() => setWebsites(websites.filter((old) => old.key !== site.key))}
						>
							Remove
						</button>
					) : null}
				</div>
			))}
			<p className="vault-note">
				The bot fills this login only on these websites and their subdomains. If the site signs in
				on another address (for example mail.site.co.xx and site.co.xx), add each one.
			</p>
			<button
				type="button"
				className="vault-add-website"
				disabled={websites.length >= 10}
				onClick={() => {
					added.current = true;
					setWebsites([...websites, { key: nextSiteKey.current++, value: "" }]);
				}}
			>
				<Icon name="plus" size={14} /> Add website
			</button>
			<label className="vault-field">
				<span className="vault-field-label">
					Username or email <span className="quiet">(Optional)</span>
				</span>
				<input
					type="text"
					autoComplete="off"
					value={username}
					onChange={(event) => setUsername(event.target.value)}
				/>
			</label>
			<label className="vault-field">
				<span className="vault-field-label">Password</span>
				<input
					type="password"
					autoComplete="new-password"
					placeholder={existing ? "Leave empty to keep the saved one" : ""}
					value={password}
					onChange={(event) => setPassword(event.target.value)}
				/>
			</label>
			<label className="vault-field">
				<span className="vault-field-label">
					Hints <span className="quiet">(Optional)</span>
				</span>
				<input
					type="text"
					placeholder="Tell the bot when to use this entry"
					value={hints}
					onChange={(event) => setHints(event.target.value)}
				/>
			</label>
			<p className="vault-note">
				<Icon name="info" size={14} /> The bot can use this login to sign in for you. It never sees
				the password, and asks you before its first use.
			</p>
			{error ? <Alert message="Couldn't save the login." details={error} /> : null}
			<div className="vault-actions">
				<button type="button" onClick={props.onCancel}>
					Cancel
				</button>
				<button type="submit" className="primary" disabled={!ready || sending}>
					Save login
				</button>
			</div>
		</form>
	);
}

/** An "Other" item: a name and a value (the old Secrets page). No bot can read or use it. */
function SecretForm(props: {
	onSaved: () => void;
	onCancel: () => void;
	onUnauthorized: () => void;
}) {
	const [name, setName] = useState("");
	const [value, setValue] = useState("");
	const [error, setError] = useState<string | undefined>();
	const save = () => {
		setError(undefined);
		api.putSecret(name.trim(), value).then(
			() => {
				setValue("");
				props.onSaved();
			},
			(cause: unknown) => {
				if (cause instanceof UnauthorizedError) props.onUnauthorized();
				else setError(cause instanceof Error ? cause.message : String(cause));
			},
		);
	};
	return (
		<form
			className="vault-form"
			aria-label="New secret"
			onSubmit={(event) => {
				event.preventDefault();
				save();
			}}
		>
			<h3>New secret</h3>
			<label className="vault-field">
				<span className="vault-field-label">Name</span>
				<input
					type="text"
					placeholder="e.g. wifi"
					autoComplete="off"
					value={name}
					onChange={(event) => setName(event.target.value)}
				/>
			</label>
			<label className="vault-field">
				<span className="vault-field-label">Value</span>
				<input
					type="password"
					autoComplete="off"
					value={value}
					onChange={(event) => setValue(event.target.value)}
				/>
			</label>
			<p className="vault-note">
				<Icon name="info" size={14} /> Bots can't read secrets. Tell the bot only that it is saved.
			</p>
			{error ? <Alert message="Couldn't save the secret." details={error} /> : null}
			<div className="vault-actions">
				<button type="button" onClick={props.onCancel}>
					Cancel
				</button>
				<button type="submit" className="primary" disabled={name.trim() === "" || value === ""}>
					Save secret
				</button>
			</div>
		</form>
	);
}
