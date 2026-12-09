// A bot's "Notify me" switch on its Settings page (M7c, docs/m7-design.md): the M7b1 `notify` flag, written with
// `PATCH /api/bots/:slug { notify }`. Optimistic like the routines' switch: the knob and its word move at once, the click
// is ignored while the request runs (the switch stays focusable), and a refusal puts the old state back with the reason
// under it. A device with notifications off gets a gentle hint: the switch alone changes nothing there.
import { useState } from "react";
import { Alert } from "./Alert.tsx";
import { api, type BotInfo, UnauthorizedError } from "./api.ts";
import { tr } from "./i18n.ts";
import { deviceHint, NOTIFY_HELP, ROOM_NOTE } from "./notify-words.ts";
import type { PushStatus } from "./push.ts";

/** The switch's own words: the state in text, never colour alone (`aria-checked` carries it for a screen reader). */
function switchText(on: boolean): string {
	return on ? tr("On") : tr("Off");
}

/**
 * The Notify row of a bot's page. `deviceStatus` is what App.tsx read from `getStatus()` (undefined while unknown: the
 * hint waits for it); `groupChats` draws the line about rooms, for a bot that is in one.
 */
export function BotNotify(props: {
	bot: BotInfo;
	deviceStatus: PushStatus | undefined;
	inGroupChat?: boolean;
	onChanged: (bot: BotInfo) => void;
	onUnauthorized: () => void;
}) {
	const { bot, deviceStatus, inGroupChat, onChanged, onUnauthorized } = props;
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | undefined>();
	// The switch shows the click before the server confirms it; the bot's own field is the truth that survives a reload.
	const [shown, setShown] = useState<boolean | undefined>();
	const on = shown ?? bot.notify === true;
	const hint = deviceHint(deviceStatus);

	const toggle = (): void => {
		if (saving) return; // busy, not disabled: the switch keeps the focus, a second click waits for the first
		const next = !on;
		setSaving(true);
		setError(undefined);
		setShown(next);
		void api
			.patchBot(bot.slug, { notify: next })
			.then(
				(saved) => {
					onChanged(saved.bot);
					setShown(undefined); // the server's bot says it now
				},
				(cause: unknown) => {
					if (cause instanceof UnauthorizedError) onUnauthorized();
					else setError(cause instanceof Error ? cause.message : String(cause));
					setShown(undefined); // back to what the server still has
				},
			)
			.finally(() => setSaving(false));
	};

	return (
		<>
			<div className="setting-row">
				<span className="setting-label">{tr("Notify me")}</span>
				<div className="setting-control">
					<button
						type="button"
						role="switch"
						className={on ? "switch on" : "switch"}
						aria-checked={on}
						aria-label={tr("Notify me when {name} answers", { name: bot.name || bot.slug })}
						aria-busy={saving}
						onClick={toggle}
					>
						<span className="switch-track" aria-hidden="true">
							<span className="switch-knob" />
						</span>
						<span className="switch-text">{switchText(on)}</span>
					</button>
				</div>
			</div>
			<p className="hint">{tr(NOTIFY_HELP)}</p>
			{inGroupChat ? <p className="hint">{tr(ROOM_NOTE)}</p> : null}
			{hint ? <p className="hint notify-device-hint">{hint}</p> : null}
			{error ? (
				<Alert message={tr("Couldn't change this bot's notifications.")} details={error} live />
			) : null}
		</>
	);
}
