// "Websites it may open" (a part of the bot page's Safety card, docs/settings-design.md; docs/design.md §12): the bot's egress allowlist as removable chips plus an add
// field. The server's PUT /api/bots/:slug/hosts does the real work and validation; a refusal is shown inline.
import { type FormEvent, type Ref, useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { api, type BotInfo, UnauthorizedError } from "./api.ts";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { parseSites, siteLabel } from "./newbot.ts";

function Chips(props: {
	sites: readonly string[];
	onRemove?: (site: string) => void;
	disabled?: boolean;
}) {
	if (props.sites.length === 0) return <p className="quiet">{tr("None yet.")}</p>;
	return (
		<ul className="chips">
			{props.sites.map((site) => (
				<li className="chip" key={site}>
					<span>{siteLabel(site)}</span>
					{props.onRemove ? (
						<button
							type="button"
							className="chip-x"
							disabled={props.disabled}
							aria-label={tr("Remove {site}", { site: siteLabel(site) })}
							onClick={() => props.onRemove?.(site)}
						>
							<Icon name="x" size={14} />
						</button>
					) : null}
				</li>
			))}
		</ul>
	);
}

function AddField(props: {
	label: string;
	disabled?: boolean;
	inputRef?: Ref<HTMLInputElement>;
	onAdd: (sites: string[]) => Promise<boolean>;
}) {
	const [value, setValue] = useState("");
	const submit = async (event: FormEvent): Promise<void> => {
		event.preventDefault();
		const sites = parseSites(value);
		if (sites.length === 0) return;
		if (await props.onAdd(sites)) setValue(""); // a refused list keeps what was typed
	};
	return (
		<form className="add-field" onSubmit={(event) => void submit(event)}>
			<input
				ref={props.inputRef}
				value={value}
				onChange={(event) => setValue(event.target.value)}
				placeholder={tr("example.com or *.example.com")}
				aria-label={props.label}
				disabled={props.disabled}
				autoCapitalize="none"
				autoCorrect="off"
				spellCheck={false}
			/>
			<button type="submit" className="ghost" disabled={props.disabled || value.trim() === ""}>
				{tr("Add")}
			</button>
		</form>
	);
}

/**
 * The Websites part of a bot's Safety card. `focusRequest` is non-zero when something outside (an error action, the slash
 * note) asks to add a website right now; the section takes it (focus on the add field) and calls `onFocused`, which
 * resets it, so coming back to the page later does not focus again.
 */
export function SitesSection(props: {
	bot: BotInfo;
	botName: string;
	busy: boolean;
	onChanged: (bot: BotInfo) => void;
	onUnauthorized: () => void;
	focusRequest?: number;
	onFocused?: () => void;
}) {
	const { bot, botName, busy, onChanged, onUnauthorized, focusRequest = 0, onFocused } = props;
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | undefined>();
	const input = useRef<HTMLInputElement>(null);
	const own = bot.hostsSource === "bot";

	// biome-ignore lint/correctness/useExhaustiveDependencies: `onFocused` only resets the request; it must not re-run this
	useEffect(() => {
		if (focusRequest === 0) return;
		input.current?.scrollIntoView?.({ block: "center" });
		input.current?.focus();
		onFocused?.();
	}, [focusRequest]);

	const save = async (hosts: string[] | null): Promise<boolean> => {
		setSaving(true);
		setError(undefined);
		try {
			const { bot: updated } = await api.setHosts(bot.slug, hosts);
			onChanged(updated);
			return true;
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setError(cause instanceof Error ? cause.message : String(cause));
			return false;
		} finally {
			setSaving(false);
		}
	};
	const disabled = saving || busy;
	const any = bot.hosts.includes("*");
	const policyNote = any
		? tr("Scripts and commands may reach any website.")
		: bot.hosts.length === 0
			? tr("No direct network access for commands yet (web search and browser still work).")
			: tr("Other websites are blocked for commands (web search and browser still work).");
	// One status line: what the list lets through, whose list it is, and when it is not enforced.
	const status = [
		policyNote,
		own ? "" : tr("Uses the default list."),
		bot.sandboxed ? "" : tr("The sandbox is off, so this list isn't enforced right now."),
	]
		.filter(Boolean)
		.join(" ");

	return (
		<div className="role-row" id="sites">
			<h4>{tr("Websites scripts & commands may reach")}</h4>
			<Chips
				sites={bot.hosts}
				disabled={disabled}
				onRemove={
					own ? (site) => void save(bot.hosts.filter((other) => other !== site)) : undefined
				}
			/>
			<p className="quiet">{status}</p>
			<AddField
				label={tr("Add a website for {name}", { name: botName })}
				inputRef={input}
				disabled={disabled}
				onAdd={(sites) =>
					save([...bot.hosts, ...sites.filter((site) => !bot.hosts.includes(site))])
				}
			/>
			<div className="card-actions">
				{own ? (
					<button
						type="button"
						className="link"
						disabled={disabled}
						onClick={() => void save(null)}
					>
						{tr("Use the default list")}
					</button>
				) : (
					<button
						type="button"
						className="link"
						disabled={disabled}
						onClick={() => void save([...bot.hosts])}
					>
						{tr("Use its own list")}
					</button>
				)}
			</div>
			{busy ? (
				<p className="quiet">
					{tr("{name} is busy. Change this when it's done.", { name: botName })}
				</p>
			) : null}
			{error ? <Alert message={tr("Couldn't save the list.")} details={error} live /> : null}
		</div>
	);
}

export type SiteChoice = { mode: "default" | "none" | "these"; sites: string[] };

/** The new-bot form's choice: the default list, no websites, or a list of its own. */
export function SitePicker(props: { value: SiteChoice; onChange: (value: SiteChoice) => void }) {
	const { value, onChange } = props;
	return (
		<fieldset className="field">
			<legend>{tr("Websites scripts & commands may reach")}</legend>
			<div className="radios">
				{(
					[
						["default", "Default"],
						["none", "None"],
						["these", "These"],
					] as const
				).map(([mode, label]) => (
					<label key={mode} className="radio">
						<input
							type="radio"
							name="sites-mode"
							checked={value.mode === mode}
							onChange={() => onChange({ ...value, mode })}
						/>
						<span>{tr(label)}</span>
					</label>
				))}
			</div>
			{value.mode === "these" ? (
				<>
					<Chips
						sites={value.sites}
						onRemove={(site) =>
							onChange({ ...value, sites: value.sites.filter((other) => other !== site) })
						}
					/>
					<AddField
						label={tr("Add a website")}
						onAdd={async (sites) => {
							onChange({
								...value,
								sites: [...value.sites, ...sites.filter((site) => !value.sites.includes(site))],
							});
							return true;
						}}
					/>
				</>
			) : null}
		</fieldset>
	);
}
