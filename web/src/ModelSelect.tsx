// Model pickers (M2/M3): one select grouped by provider, used for the default model (Settings › AI accounts) and for a bot's own
// model (its page). The list is what the connected subscriptions and keys allow (`GET /api/settings/models/available`).
import { type ReactNode, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { api, type BotInfo, type ModelGroup, type ModelRef, UnauthorizedError } from "./api.ts";
import { Card } from "./Card.tsx";
import { tr } from "./i18n.ts";
import { useLoad } from "./Panels.tsx";
import { formatPlace } from "./settings.ts";

/** `provider/modelId` (a provider id has no slash; a model id may). */
export const encodeModel = (model: ModelRef): string => `${model.provider}/${model.modelId}`;
export function decodeModel(value: string): ModelRef | undefined {
	const slash = value.indexOf("/");
	return slash <= 0
		? undefined
		: { provider: value.slice(0, slash), modelId: value.slice(slash + 1) };
}

/** The select (pure: the live sections and the tests both draw it). `empty` shows when no provider is connected. */
export function ModelSelect(props: {
	id: string;
	label: string;
	groups: readonly ModelGroup[];
	value: ModelRef | null | undefined;
	empty: ReactNode;
	unset?: string;
	disabled?: boolean;
	onPick: (model: ModelRef) => void;
}) {
	const { id, label, groups, value, empty, unset, disabled, onPick } = props;
	if (groups.length === 0 && !value)
		return (
			<p className="quiet" id={id}>
				{empty}
			</p>
		);
	const current = value ? encodeModel(value) : "";
	const listed = groups.some((g) =>
		g.models.some((m) => encodeModel({ provider: g.provider, modelId: m.id }) === current),
	);
	return (
		<label className="model-select">
			<span>{label}</span>
			<select
				id={id}
				value={current}
				disabled={disabled}
				onChange={(event) => {
					const picked = decodeModel(event.target.value);
					if (picked) onPick(picked);
				}}
			>
				{value ? null : <option value="">{unset ?? tr("Choose a model")}</option>}
				{value && !listed ? (
					<option value={current}>{tr("{model} (not connected)", { model: current })}</option>
				) : null}
				{groups.map((group) => (
					<optgroup key={group.provider} label={group.providerLabel}>
						{group.models.map((model) => (
							<option
								key={model.id}
								value={encodeModel({ provider: group.provider, modelId: model.id })}
							>
								{model.name}
							</option>
						))}
					</optgroup>
				))}
			</select>
		</label>
	);
}

/** The "Default model" picker at the top of Settings › AI accounts. */
export function DefaultModel(props: { groups: readonly ModelGroup[]; onUnauthorized: () => void }) {
	const { groups, onUnauthorized } = props;
	const saved = useLoad(async () => (await api.defaultModel()).model, onUnauthorized);
	const [error, setError] = useState<string | undefined>();
	return (
		<div className="default-model">
			{error ? <Alert message={tr("Couldn't save the default model.")} details={error} /> : null}
			<ModelSelect
				id="default-model"
				label={tr("Default model")}
				groups={groups}
				value={saved.data}
				empty={tr("Connect an account below.")}
				unset={tr("Choose a model")}
				onPick={(model) => {
					setError(undefined);
					api.setDefaultModel(model).then(saved.reload, (cause) => {
						if (cause instanceof UnauthorizedError) onUnauthorized();
						else setError(cause instanceof Error ? cause.message : String(cause));
					});
				}}
			/>
			<p className="quiet">{tr("Used by new bots.")}</p>
		</div>
	);
}

/** The "Model" section of a bot's page. */
export function BotModelSection(props: {
	bot: BotInfo;
	botName: string;
	busy: boolean;
	groups?: readonly ModelGroup[];
	onChanged: (bot: BotInfo) => void;
	onUnauthorized: () => void;
}) {
	const { bot, botName, busy, onChanged, onUnauthorized } = props;
	const loaded = useLoad(async () => (await api.availableModels()).groups, onUnauthorized);
	const [error, setError] = useState<string | undefined>();
	// Not disabled while saving: arrow keys on a focused select fire `change` per step, and disabling it would drop the
	// keyboard focus. The select shows the newest pick until its save answers (else the next step would start from the
	// saved model again); saves go one after another, and only the newest pick updates the card.
	const [pending, setPending] = useState<ModelRef | undefined>();
	const queue = useRef<Promise<unknown>>(Promise.resolve());
	const latest = useRef(0);
	const groups = props.groups ?? loaded.data ?? [];
	// No account connected: only once the list has answered or failed (not while it loads), so the link never flashes.
	const noAccount = groups.length === 0 && (props.groups !== undefined || !loaded.loading);
	const connect = <a href={formatPlace({ page: "models" })}>{tr("Connect an AI account")}</a>;
	return (
		<Card id="model" title={tr("Model")}>
			{error ? <Alert message={tr("Couldn't change the model.")} details={error} /> : null}
			<ModelSelect
				id="bot-model"
				label={tr("Model for {name}", { name: botName })}
				groups={groups}
				value={pending ?? bot.model}
				empty={noAccount ? connect : tr("Loading…")}
				unset={tr("Choose a model")}
				disabled={busy}
				onPick={(model) => {
					const pick = ++latest.current;
					setError(undefined);
					setPending(model);
					queue.current = queue.current.then(() =>
						api.setBotModel(bot.slug, model).then(
							({ bot: updated }) => {
								if (pick !== latest.current) return;
								onChanged(updated);
								setPending(undefined);
							},
							(cause) => {
								if (cause instanceof UnauthorizedError) return onUnauthorized();
								if (pick !== latest.current) return;
								setPending(undefined);
								setError(cause instanceof Error ? cause.message : String(cause));
							},
						),
					);
				}}
			/>
			{noAccount && bot.model ? <p className="quiet">{connect}</p> : null}
			{busy ? (
				<p className="quiet">
					{tr("{name} is busy. Change this when it's done.", { name: botName })}
				</p>
			) : null}
		</Card>
	);
}
