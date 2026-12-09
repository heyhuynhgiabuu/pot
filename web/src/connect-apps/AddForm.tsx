// "Add your own app" expandable form in the Connect apps list view.
import { type FormEvent, useEffect, useReducer, useRef, useState } from "react";
import { Alert } from "../Alert.tsx";
import { UnauthorizedError } from "../api.ts";
import { ADD_START, addBody, addReducer, failureText, ipLiteralRefused } from "../connectors.ts";
import { tr } from "../i18n.ts";
import { Icon } from "../icons.tsx";
import type { AddBody } from "./shared.tsx";
import { useFocusAfterCommit } from "./useFocusAfterCommit.ts";

/**
 * "Add your own app": a name, an address (https, or http on this computer), how the key is sent, and — only after an
 * IP-literal address was refused — the tick that accepts a private one, with what accepting it means.
 *
 * Cancel and a successful Add both put the focus back on the button that opened the form: the row it came from stays in
 * the same place, and the list is where the person was.
 */
export function AddForm(props: {
	onAdded: (body: AddBody) => Promise<void>;
	onUnauthorized: () => void;
}) {
	const { onAdded, onUnauthorized } = props;
	const [open, setOpen] = useState(false);
	const [state, dispatch] = useReducer(addReducer, ADD_START);
	const first = useRef<HTMLInputElement>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const focusAfterCommit = useFocusAfterCommit();
	useEffect(() => {
		if (!open) return;
		first.current?.focus();
		first.current?.closest("form")?.scrollIntoView({ block: "nearest" });
	}, [open]);

	const close = (): void => {
		dispatch({ type: "done" });
		setOpen(false);
		focusAfterCommit(() => trigger.current);
	};

	const submit = async (event: FormEvent): Promise<void> => {
		event.preventDefault();
		// The reducer decides whether the fields are enough (and a second press while one is in flight returns the very
		// same state): only a step that said "busy, just now" sends anything.
		const next = addReducer(state, { type: "submit" });
		if (!next.busy || next === state) return;
		dispatch({ type: "submit" });
		try {
			await onAdded(addBody(state));
			close();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) {
				onUnauthorized();
				return;
			}
			const { message } = failureText(cause);
			dispatch({ type: "refused", message, ipLiteral: ipLiteralRefused(message) });
		}
	};

	if (!open)
		return (
			<div className="connect-add">
				<button type="button" className="ghost" ref={trigger} onClick={() => setOpen(true)}>
					<Icon name="plus" size={14} />
					<span>{tr("Add your own app")}</span>
				</button>
			</div>
		);

	return (
		<form className="connect-card add-connector" onSubmit={(event) => void submit(event)}>
			<h4>{tr("Add your own app")}</h4>
			<p className="quiet">An app that answers at an address. Its key goes in after it is added.</p>
			<div className="field">
				<label htmlFor="add-connector-name">Name</label>
				<input
					id="add-connector-name"
					name="connector-name"
					ref={first}
					value={state.name}
					onChange={(event) =>
						dispatch({ type: "field", field: "name", value: event.target.value })
					}
					placeholder="docs"
					autoComplete="off"
					autoCapitalize="none"
					spellCheck={false}
					maxLength={32}
					aria-invalid={state.problem?.field === "name" ? true : undefined}
				/>
				{state.problem?.field === "name" ? (
					<span className="field-error">{state.problem.message}</span>
				) : null}
				<span className="hint">
					Lowercase letters, digits and dashes. Bots name this app by it.
				</span>
			</div>
			<div className="field">
				<label htmlFor="add-connector-url">Address</label>
				<input
					id="add-connector-url"
					name="connector-url"
					value={state.url}
					onChange={(event) => dispatch({ type: "field", field: "url", value: event.target.value })}
					placeholder="https://example.com/apps/notes"
					autoComplete="off"
					autoCapitalize="none"
					spellCheck={false}
					inputMode="url"
					aria-invalid={state.problem?.field === "url" ? true : undefined}
				/>
				{state.problem?.field === "url" ? (
					<span className="field-error">{state.problem.message}</span>
				) : null}
				<span className="hint">https, or http on this computer.</span>
			</div>
			<fieldset className="field">
				<legend>How it takes the key</legend>
				<div className="radios">
					<label className="radio">
						<input
							type="radio"
							name="add-connector-kind"
							checked={state.kind === "bearer"}
							onChange={() => dispatch({ type: "field", field: "kind", value: "bearer" })}
						/>
						<span>A sign-in key from the app</span>
					</label>
					<label className="radio">
						<input
							type="radio"
							name="add-connector-kind"
							checked={state.kind === "api-key"}
							onChange={() => dispatch({ type: "field", field: "kind", value: "api-key" })}
						/>
						<span>A key sent with each request</span>
					</label>
				</div>
			</fieldset>
			{state.kind === "api-key" ? (
				<div className="field">
					<label htmlFor="add-connector-header">Name of the key field (optional)</label>
					<input
						id="add-connector-header"
						name="connector-header"
						value={state.header}
						onChange={(event) =>
							dispatch({ type: "field", field: "header", value: event.target.value })
						}
						placeholder="x-api-key"
						autoComplete="off"
						autoCapitalize="none"
						spellCheck={false}
					/>
					<span className="hint">
						Leave it empty unless the app tells you a name. Most use x-api-key.
					</span>
				</div>
			) : null}
			{state.askPrivate ? (
				<div className="field connect-private">
					<label className="radio">
						<input
							type="checkbox"
							checked={state.allowPrivate}
							onChange={(event) =>
								dispatch({
									type: "field",
									field: "allowPrivate",
									value: event.target.checked ? "true" : "false",
								})
							}
						/>
						<span>It's on this computer or my own network</span>
					</label>
					<span className="field-error">
						Only for an address you own. Bots may not reach a private one.
					</span>
				</div>
			) : null}
			{state.problem && state.problem.field === undefined ? (
				<Alert message={state.problem.message} live />
			) : null}
			<div className="modal-actions">
				<button type="button" className="ghost" onClick={close}>
					Cancel
				</button>
				<button type="submit" className="primary" disabled={state.busy}>
					Add
				</button>
			</div>
		</form>
	);
}
