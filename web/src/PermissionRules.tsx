// Settings Permissions P2: owner-written rule lists and the native Add rule dialog.
import { useId, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { api, type PermissionsInfo, UnauthorizedError } from "./api.ts";
import { tr } from "./i18n.ts";
import { Modal } from "./Modal.tsx";
import { useLoad } from "./Panels.tsx";

/** Rule lists always display the saved server value. */
export function PermissionRules({
	onUnauthorized,
	initial,
	onSaved,
}: {
	onUnauthorized: () => void;
	initial?: PermissionsInfo;
	/** What the server saved, so the page's dial follows a rule added or removed here. */
	onSaved?: (saved: PermissionsInfo) => void;
}) {
	const state = useLoad(api.permissions, onUnauthorized);
	const [saved, setSaved] = useState<PermissionsInfo>();
	const [adding, setAdding] = useState<"ask" | "allow">();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const locked = useRef(false);
	const value = saved ?? state.data ?? initial;
	const remove = async (id: string) => {
		if (locked.current) return;
		locked.current = true;
		setBusy(true);
		setError(undefined);
		try {
			const after = await api.removePermissionRule(id);
			setSaved(after);
			onSaved?.(after);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			locked.current = false;
			setBusy(false);
		}
	};
	return (
		<>
			{(["ask", "allow"] as const).map((list) => {
				const rules = value?.[list === "ask" ? "askRules" : "allowRules"] ?? [];
				const title = list === "ask" ? tr("Always ask") : tr("Allow without asking");
				const hint =
					list === "ask"
						? tr("Stop and ask when an action matches these rules")
						: tr("Continue automatically when an action matches these rules");
				return (
					<section
						key={list}
						id={`perm-${list}-rules`}
						className="perm-rule-section"
						aria-labelledby={`perm-${list}-rules-title`}
					>
						<div className="perm-rule-head">
							<div className="perm-rule-copy">
								<h2 id={`perm-${list}-rules-title`} className="perm-rule-title">
									{title}
								</h2>
								<p className="hint">{hint}</p>
							</div>
							<button
								type="button"
								className="ghost perm-add-btn"
								disabled={!value || busy}
								onClick={() => setAdding(list)}
							>
								{tr("Add rule")}
							</button>
						</div>
						{list === "allow" ? (
							<p className="hint perm-rule-caveat">
								{tr(
									"These rules never skip sending data to a website, first use of a saved login, saving a skill, opening an address from untrusted text, or app tools set to Needs approval.",
								)}
							</p>
						) : null}
						{rules.length > 0 ? (
							<ul className="perm-list perm-rule-list">
								{rules.map((rule) => (
									<li className="perm-row" key={rule.id}>
										<span className="perm-main">{rule.text}</span>
										<button
											type="button"
											className="ghost small"
											disabled={busy}
											onClick={() => void remove(rule.id)}
										>
											{tr("Remove")}
										</button>
									</li>
								))}
							</ul>
						) : null}
					</section>
				);
			})}
			{state.error ? (
				<Alert message={state.error} action={{ label: tr("Retry"), onClick: state.reload }} />
			) : null}
			{error ? <Alert message={error} /> : null}
			{adding ? (
				<AddRule
					list={adding}
					onUnauthorized={onUnauthorized}
					onClose={() => setAdding(undefined)}
					onSaved={(next) => {
						setSaved(next);
						onSaved?.(next);
						setAdding(undefined);
					}}
				/>
			) : null}
		</>
	);
}

function AddRule(props: {
	list: "ask" | "allow";
	onUnauthorized: () => void;
	onClose: () => void;
	onSaved: (value: PermissionsInfo) => void;
}) {
	const id = useId();
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const locked = useRef(false);
	const save = async () => {
		if (locked.current) return;
		locked.current = true;
		setBusy(true);
		setError(undefined);
		try {
			props.onSaved(await api.addPermissionRule(props.list, text));
		} catch (cause) {
			if (cause instanceof UnauthorizedError) props.onUnauthorized();
			else setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			locked.current = false;
			setBusy(false);
		}
	};
	return (
		<Modal labelledBy={`${id}-title`} onClose={props.onClose} canClose={!busy}>
			<form
				onSubmit={(event) => {
					event.preventDefault();
					void save();
				}}
			>
				<div className="modal-head">
					<h2 id={`${id}-title`}>{tr("Add rule")}</h2>
				</div>
				<p className="field hint">
					{props.list === "ask" ? tr("Always ask") : tr("Allow without asking")}
				</p>
				<div className="field">
					<label htmlFor={`${id}-text`}>{tr("Applies to")}</label>
					<textarea
						id={`${id}-text`}
						rows={4}
						maxLength={1000}
						required
						value={text}
						disabled={busy}
						onChange={(event) => setText(event.target.value)}
					/>
				</div>
				<div className="field">
					<p className="hint">{tr("Examples")}</p>
					<div className="chips">
						{[tr("Purchases over $50"), tr("Emails to my team at acme.com")].map((example) => (
							<button
								type="button"
								className="chip-button small"
								key={example}
								disabled={busy}
								onClick={() => setText(example)}
							>
								{example}
							</button>
						))}
					</div>
				</div>
				{error ? <Alert message={error} live /> : null}
				<div className="modal-actions">
					<button type="button" disabled={busy} onClick={props.onClose}>
						{tr("Cancel")}
					</button>
					<button type="submit" className="primary" disabled={busy || !text.trim()}>
						{tr("Save")}
					</button>
				</div>
			</form>
		</Modal>
	);
}
