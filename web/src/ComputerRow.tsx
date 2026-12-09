// A bot's own Computer rule in its Settings page (tighten-only import, review 4): "ask" is the floor an imported
// (unverified) bot carries; the owner loosens — or tightens — it here, for this bot only. Empty = follow the global
// Settings › Permissions rule again (`PATCH { computer: null }`).
import { useId, useState } from "react";
import { api, type BotInfo, type ComputerRule, UnauthorizedError } from "./api.ts";
import { tr } from "./i18n.ts";
import { OptionMenu } from "./OptionMenu.tsx";
import { formatPlace } from "./settings.ts";

const CHOICES: readonly { value: "" | ComputerRule; label: string }[] = [
	{ value: "", label: "Same as your setting" },
	{ value: "ask", label: "Ask every time" },
	{ value: "allow", label: "Run on its own" },
	{ value: "never", label: "Never" },
];

/** The per-bot computer rule: the styled menu (OptionMenu) that PATCHes `computer` (`null` = inherit the global rule). */
export function ComputerRow(props: {
	bot: BotInfo;
	busy: boolean;
	onChanged: (bot: BotInfo) => void;
	onUnauthorized: () => void;
}) {
	const { bot, onChanged, onUnauthorized } = props;
	const titleId = useId();
	const hintId = useId();
	const [saving, setSaving] = useState(false);
	const [failure, setFailure] = useState<string>();
	const choose = async (value: "" | ComputerRule): Promise<void> => {
		setFailure(undefined);
		setSaving(true);
		try {
			const reply = await api.patchBot(bot.slug, { computer: value === "" ? null : value });
			onChanged(reply.bot);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setFailure(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSaving(false);
		}
	};
	return (
		<div className="role-row">
			<h4 id={titleId}>{tr("Computer access")}</h4>
			<p className="hint" id={hintId}>
				{tr(
					"What this bot may run on its own computer (commands and file changes; reading never asks)",
				)}
				{bot.provenance ? tr(" — an imported bot asks every time until you loosen it here.") : ""}
			</p>
			<p className="hint">
				{tr("Run on its own never goes further than Permissions allows; it can only be stricter.")}
			</p>
			<OptionMenu
				label={tr("Computer access")}
				labelledBy={titleId}
				describedBy={hintId}
				options={CHOICES.map((c) => ({ ...c, label: tr(c.label) }))}
				value={bot.computer ?? ""}
				align="left"
				disabled={props.busy}
				busy={saving}
				onSelect={(value) => {
					if (value !== (bot.computer ?? "")) void choose(value);
				}}
			/>
			<p className="hint">
				{tr('Same as your setting follows "Run commands and change files" in')}{" "}
				<a href={formatPlace({ page: "permissions" })}>{tr("Permissions")}</a>.
			</p>
			{bot.provenance !== undefined && bot.computer === undefined ? (
				<p className="hint">
					{tr("Same as your setting lifts the ask-first floor this import carries.")}
				</p>
			) : null}
			{failure ? <p className="field-error">{failure}</p> : null}
		</div>
	);
}
