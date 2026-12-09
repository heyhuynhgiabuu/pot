// Saved-value permission selects shared by Approvals and Computer (permissions wave 4).
import { useId, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import {
	type ApprovalMode,
	api,
	type ComputerRule,
	type PermissionsInfo,
	UnauthorizedError,
} from "./api.ts";
import { tr } from "./i18n.ts";
import { useLoad } from "./Panels.tsx";
import { APPROVAL_CHOICES, COMPUTER_CHOICES } from "./permission-words.ts";

/** A native labelled select that shows only the server's saved value and locks during a save. */
export function PermissionControl(props: {
	field: "mode" | "computer";
	label: string;
	hint: string;
	onUnauthorized: () => void;
	initial?: PermissionsInfo;
	/** What the server saved, so the page's dial follows a change made here. */
	onSaved?: (saved: PermissionsInfo) => void;
}) {
	const { field, label, hint, onUnauthorized } = props;
	const id = useId();
	const state = useLoad(api.permissions, onUnauthorized);
	const [saved, setSaved] = useState<PermissionsInfo>();
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string>();
	const locked = useRef(false);
	const value = saved ?? state.data ?? props.initial;
	const choices = field === "mode" ? APPROVAL_CHOICES : COMPUTER_CHOICES;
	const save = async (next: string) => {
		if (locked.current) return;
		locked.current = true;
		setSaving(true);
		setError(undefined);
		try {
			const after = await api.setPermissions(
				field === "mode" ? { mode: next as ApprovalMode } : { computer: next as ComputerRule },
			);
			setSaved(after);
			props.onSaved?.(after);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			locked.current = false;
			setSaving(false);
		}
	};
	return (
		<>
			<div className="setting-row permission-choice">
				<div className="bot-connector-info permission-grow">
					<label className="setting-label" htmlFor={id}>
						{label}
					</label>
					<p className="hint" id={`${id}-hint`}>
						{hint}
					</p>
				</div>
				<div className="setting-control">
					<select
						id={id}
						aria-describedby={`${id}-hint`}
						value={value?.[field] ?? ""}
						disabled={!value || saving}
						aria-busy={saving}
						onChange={(event) => void save(event.target.value)}
					>
						{!value ? <option value="">{tr("Loading…")}</option> : null}
						{choices.map((choice) => (
							<option key={choice.value} value={choice.value}>
								{tr(choice.label)}
							</option>
						))}
					</select>
				</div>
			</div>
			{state.error ? (
				<Alert message={state.error} action={{ label: tr("Retry"), onClick: state.reload }} />
			) : null}
			{error ? <Alert message={error} live /> : null}
		</>
	);
}
