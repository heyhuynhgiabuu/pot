// The Autonomy dial on Settings › Permissions (docs/autonomy-design.md): three stops over the saved Approvals and Computer
// rules, a live preview of what runs and what asks, and one Save. Choosing a stop changes only the preview; arrow keys
// move a native radio, so nothing is written until Save.
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { api, type BotInfo, type PermissionsInfo, UnauthorizedError } from "./api.ts";
import {
	CUSTOM_CONFIRM,
	CUSTOM_LINE,
	DIAL_LINE,
	DIAL_TITLE,
	FIXED_LINE,
	type Preview,
	previewLists,
	readStop,
	STOPS,
	type Stop,
	savedLine,
	savePatch,
} from "./autonomy.ts";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";

/** The dial for the saved permissions; `onSaved` hands back what the server saved so the rest of the page can follow. */
export function AutonomyDial(props: {
	permissions: PermissionsInfo | undefined;
	bots: readonly BotInfo[] | undefined;
	onSaved: (saved: PermissionsInfo) => void;
	onUnauthorized: () => void;
}) {
	const { permissions, bots, onSaved, onUnauthorized } = props;
	const id = useId();
	const [picked, setPicked] = useState<Stop | undefined>();
	const [confirming, setConfirming] = useState(false);
	const [saving, setSaving] = useState(false);
	const [problem, setProblem] = useState<string | undefined>();
	const [status, setStatus] = useState<{ text: string; stop: Stop }>();
	const locked = useRef(false);
	const stops = useRef<HTMLFieldSetElement>(null);
	const refocus = useRef(false);
	// Save unmounts the pressed button and the fieldset is disabled until the commit that ends saving, so focus can
	// only move back after that commit.
	useEffect(() => {
		if (saving || !refocus.current) return;
		refocus.current = false;
		stops.current?.querySelector<HTMLInputElement>("input:checked")?.focus();
	});

	if (!permissions) return null;
	const reading = readStop(permissions);
	const selected = picked ?? (reading === "custom" ? undefined : reading);
	const dirty = picked !== undefined && picked !== reading;
	// A confirm belongs to a stored Never; if the page changed that under us, it no longer applies.
	const confirmShown = confirming && reading === "custom";
	// Not before the bots are known: the lists name what each bot can do.
	const preview = selected && bots ? previewLists(permissions, bots, selected) : undefined;

	const revert = (): void => {
		setPicked(undefined);
		setConfirming(false);
		setProblem(undefined);
	};

	// Esc anywhere in the card goes back to the saved stop; with nothing pending it is left for the dialog to close.
	const onEscape = (event: KeyboardEvent<HTMLElement>): void => {
		if (event.key === "Escape" && (dirty || confirmShown)) {
			event.stopPropagation();
			revert();
		}
	};

	const save = async (): Promise<void> => {
		if (picked === undefined || locked.current) return;
		if (reading === "custom" && !confirmShown) {
			setConfirming(true);
			return;
		}
		locked.current = true;
		setSaving(true);
		setProblem(undefined);
		try {
			const saved = await api.setPermissions(savePatch(picked, permissions.computer));
			setPicked(undefined);
			setConfirming(false);
			refocus.current = true;
			const after = readStop(saved);
			setStatus(
				after === "custom"
					? undefined
					: { text: savedLine(after, previewLists(saved, bots ?? [], after)), stop: after },
			);
			onSaved(saved);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setProblem(cause instanceof Error ? cause.message : String(cause));
		} finally {
			locked.current = false;
			setSaving(false);
		}
	};

	return (
		<section className="setting-group autonomy" aria-labelledby={`${id}-title`}>
			{/* biome-ignore lint/a11y/noStaticElementInteractions: Esc bubbles up from the card's own radios and buttons; the card itself is not a control */}
			<div className="setting-card autonomy-card" onKeyDown={onEscape}>
				<h2 id={`${id}-title`} className="perm-card-title">
					{tr(DIAL_TITLE)}
				</h2>
				<p className="hint">{tr(DIAL_LINE)}</p>
				<fieldset className="autonomy-stops" disabled={saving} ref={stops}>
					<legend className="sr-only">{tr(DIAL_TITLE)}</legend>
					{STOPS.map((one) => (
						<label
							key={one.stop}
							className={selected === one.stop ? "autonomy-stop chosen" : "autonomy-stop"}
						>
							<input
								type="radio"
								name={`${id}-stop`}
								checked={selected === one.stop}
								aria-labelledby={`${id}-l${one.stop}`}
								aria-describedby={`${id}-d${one.stop}`}
								onChange={() => {
									setPicked(one.stop);
									setConfirming(false);
									setStatus(undefined);
								}}
							/>
							<span className="autonomy-stop-text">
								<span className="autonomy-stop-label" id={`${id}-l${one.stop}`}>
									{tr(one.label)}
								</span>
								<span className="hint" id={`${id}-d${one.stop}`}>
									{tr(one.description)}
								</span>
							</span>
						</label>
					))}
				</fieldset>
				{reading === "custom" && picked === undefined ? (
					<p className="hint autonomy-custom">{tr(CUSTOM_LINE)}</p>
				) : null}
				{confirmShown ? <p className="autonomy-confirm">{tr(CUSTOM_CONFIRM)}</p> : null}
				{dirty ? (
					<div className="autonomy-actions">
						<button type="button" className="primary" disabled={saving} onClick={() => void save()}>
							{confirmShown ? tr("Turn on and save") : tr("Save")}
						</button>
						<button type="button" disabled={saving} onClick={revert}>
							{tr("Cancel")}
						</button>
					</div>
				) : null}
				{problem ? <Alert message={problem} live /> : null}
				{/* Always in the page, so the words are announced when they arrive. */}
				<p className="hint autonomy-status" role="status" aria-live="polite">
					{status?.stop === reading ? status.text : ""}
				</p>
				{preview ? <PreviewLists preview={preview} /> : null}
			</div>
		</section>
	);
}

/** The lists under the dial, as plain text; they are not live regions. */
function PreviewLists(props: { preview: Preview }) {
	const { preview } = props;
	const groups: ReadonlyArray<{ title: string; items: string[]; locked?: boolean }> = [
		{ title: tr("Does on its own"), items: preview.runsOnItsOwn },
		{ title: tr("Asks you first"), items: preview.asksFirst },
		{
			title: tr("Always asks (can't be changed here)"),
			items: preview.alwaysAsks,
			locked: true,
		},
		{ title: tr("Turned off"), items: preview.turnedOff },
	];
	return (
		<div className="autonomy-lists">
			{groups
				.filter((group) => group.items.length > 0)
				.map((group) => (
					<div key={group.title} className="autonomy-list">
						<h3 className="autonomy-list-title">
							{group.locked ? <Icon name="lock" size={14} /> : null}
							{group.title} ({group.items.length})
						</h3>
						<ul>
							{group.items.map((item) => (
								<li key={item}>{item}</li>
							))}
						</ul>
					</div>
				))}
			<p className="hint">{tr(FIXED_LINE)}</p>
			{preview.caveats.map((line) => (
				<p key={line} className="hint autonomy-caveat">
					{line}
				</p>
			))}
		</div>
	);
}
