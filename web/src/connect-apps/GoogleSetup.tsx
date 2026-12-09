// The Google setup page inside Connect apps (docs/google-design.md §3 D2/D5/D6, §4 "What the owner does once", §5, M10
// Google slice C): the address pre-check, Google's own quick-setup link, the four sign-in addresses to copy, the secret
// warning, the downloaded client file or the two fields, Test connection, and Remove Google setup.
//
// It is presentational on purpose (the dialog asks the routes and hands the answers in), so every state — no client, saved,
// a failed pre-check, a refused file, each check step — is a server render in test/web/google-setup-ui.test.ts. The rules
// live in web/src/google-setup.ts; nothing here reads the network or storage, and every sentence is pi-bot's own.
//
// The one place this page could have repeated Google's text is "Some requested APIs could not be auto-enabled" (§4 step 1):
// the design gives the two `flows/enableapi` links in prose only, with no exact URL (§8), so the guide says to turn the
// service on from Google's own page and leaves the real link to the check's "Turn on <app> in Google" step (Google's own
// `activationUrl`, §5). Pinned in the test, so a made-up console link can never appear.
import { type DragEvent, type FormEvent, useEffect, useRef, useState } from "react";
import { Alert } from "../Alert.tsx";
import type { GoogleClientInfo, GoogleSetupCheck, GoogleSetupStep } from "../api.ts";
import {
	copyGoogleText,
	GOOGLE_AGENT_TICK,
	GOOGLE_COPIED,
	GOOGLE_COPY_FALLBACK,
	GOOGLE_FILE_UNREADABLE,
	GOOGLE_FORM_START,
	GOOGLE_PERSONAL_MODE_HINT,
	GOOGLE_REMOVE_QUESTION,
	GOOGLE_REMOVED_TEXT,
	GOOGLE_SECRET_WARNING,
	GOOGLE_SETUP_URL,
	type GoogleFileBody,
	type GoogleFormState,
	googleAddressOk,
	googleFileBody,
	googleFormReducer,
	googleFormSubmit,
	googleRedirects,
	googleStep,
	googleVaultErrorText,
	savedClientText,
} from "../google-setup.ts";
import { Icon } from "../icons.tsx";
import { type HeadingRef, LoadFailure } from "./shared.tsx";
import { useFocusAfterCommit } from "./useFocusAfterCommit.ts";

/** The body a save sends: the two fields, or Google's downloaded file as parsed JSON (`{ web: { … } }`). */
export type GoogleSaveBody = { clientId: string; clientSecret: string } | GoogleFileBody;

/** What the address step means in the guide's own words: the server's sentence, or that the address looks right. */
function addressLine(step: GoogleSetupStep | undefined): { ok: boolean; text: string } {
	if (step === undefined) return { ok: false, text: "Checking this address…" };
	if (step.ok)
		return {
			ok: true,
			text: "This address looks right for Google.",
		};
	return { ok: false, text: step.fix ?? "This address doesn't look right for Google." };
}

/**
 * One redirect address with its Copy button. The address is a `<code>` a person can select and copy by hand, so a browser
 * without clipboard access (an insecure page, a denied permission) loses nothing but the shortcut; the sentence beside the
 * list says so only after a copy failed.
 */
function RedirectRow(props: { label: string; address: string; onCopy: () => Promise<boolean> }) {
	const { label, address, onCopy } = props;
	const [said, setSaid] = useState("");
	return (
		<li className="google-redirect">
			<span className="google-redirect-app">{label}</span>
			<code className="google-redirect-address">{address}</code>
			<button
				type="button"
				className="ghost small google-copy"
				aria-label={`Copy the sign-in address for ${label}`}
				onClick={() => {
					void onCopy().then((ok) => setSaid(ok ? GOOGLE_COPIED : GOOGLE_COPY_FALLBACK));
				}}
				// The words leave with the focus, so nothing stale is left for a screen reader's browse mode (there is no
				// timer here: this dialog keeps none, web/src/connect-apps/useFocusAfterCommit.ts says why).
				onBlur={() => setSaid("")}
			>
				<Icon name="copy" size={14} />
				<span>Copy</span>
			</button>
			{/* Outside the button (a button's children are presentational): the copied/failed words are announced. Green only
			    when it worked — "Select it and copy it." is not a success, and a status colour must not say it is. */}
			<span
				className={
					said === "" || said === GOOGLE_COPIED
						? "google-copy-said"
						: "google-copy-said google-copy-unsaid"
				}
				role="status"
			>
				{said}
			</span>
		</li>
	);
}

/** One tick and a line: what the guide's step list says is done, and what is left (always derived, never stored). */
function StepLine(props: { done: boolean; title: string; detail?: string }) {
	const { done, title, detail } = props;
	return (
		<li className={done ? "google-step done" : "google-step"}>
			<span className="google-step-mark" aria-hidden="true">
				{done ? <Icon name="check" size={14} /> : null}
			</span>
			<span className="google-step-text">
				<span className="google-step-title">{title}</span>
				{done ? <span className="sr-only"> Done</span> : null}
				{detail === undefined ? null : <span className="quiet">{detail}</span>}
			</span>
		</li>
	);
}

/**
 * The setup page. Order (§4): the address pre-check (and a stop when it fails), Google's own page, the four sign-in
 * addresses, the secret warning, the client (file or fields), Test connection, Remove.
 */
export function GoogleSetup(
	props: {
		/** The address pi-bot is open on (`window.location.origin`): the four sign-in addresses are built from it. */
		origin: string;
		/** `GET /api/connectors/google-client`: undefined until the page has asked. */
		client?: GoogleClientInfo;
		/** `POST …/google-client/check`: undefined until the page has asked. */
		check?: GoogleSetupCheck;
		/** The check request itself failed (`check` stays undefined): the reason, in pi-bot's words. */
		checkError?: string;
		/** Asking the check. */
		checking?: boolean;
		/** Saving a client (fields or file). */
		saving?: boolean;
		/** The server's refusal of the last save, in its own words (a bad file, a missing redirect URI). */
		problem?: string;
		/** A save landed: the page says so once, in a live region. */
		justSaved?: boolean;
		/** The client and the four grants were removed: the live region says what that disconnected. */
		justRemoved?: boolean;
		onSave: (body: GoogleSaveBody) => Promise<void>;
		onRemove: () => Promise<void>;
		onTest: () => Promise<void>;
	} & HeadingRef,
) {
	const {
		origin,
		client,
		check,
		checkError,
		checking = false,
		saving = false,
		problem,
		justSaved = false,
		justRemoved = false,
		onSave,
		onRemove,
		onTest,
		headingRef,
	} = props;
	const [form, setForm] = useState<GoogleFormState>(GOOGLE_FORM_START);
	const [fileProblem, setFileProblem] = useState<string | undefined>();
	const [confirming, setConfirming] = useState(false);
	const [removing, setRemoving] = useState(false);
	const [removeProblem, setRemoveProblem] = useState<string | undefined>();
	const input = useRef<HTMLInputElement>(null);
	const cancelButton = useRef<HTMLButtonElement>(null);
	const removeButton = useRef<HTMLButtonElement>(null);
	const localHeading = useRef<HTMLHeadingElement | null>(null);
	const focusAfterCommit = useFocusAfterCommit();
	useEffect(() => {
		if (confirming) cancelButton.current?.focus();
	}, [confirming]);
	/** Leave the Remove confirm: restore focus to Remove if still active, or to the heading when the client is gone. */
	const closeConfirm = (): void => {
		setConfirming(false);
		focusAfterCommit(() =>
			removeButton.current && !removeButton.current.disabled
				? removeButton.current
				: localHeading.current,
		);
	};

	const address = addressLine(check ? googleStep(check, "address") : undefined);
	const clientStep = check ? googleStep(check, "client") : undefined;
	const clientSaved = client?.state === "present" && (clientStep?.ok ?? true);
	const clientError = client?.state === "error";
	const vaultError = clientError ? googleVaultErrorText(check) : undefined;
	const oneAppOk = check?.steps.some((step) => step.id === "app" && step.ok) === true;
	const redirects = googleRedirects(check, origin);
	const saved = savedClientText(client);
	// The guide's stop rule is `googleAddressOk` (one place, tested, and the same one the server's step answers): the
	// sentence in the address card only says it in words.
	const ready = googleAddressOk(check);

	const save = async (body: GoogleSaveBody): Promise<void> => {
		setFileProblem(undefined);
		setRemoveProblem(undefined);
		await onSave(body).then(
			() => {
				if ("clientId" in body) setForm((current) => googleFormReducer(current, { type: "done" }));
			},
			() => {
				if ("clientId" in body)
					setForm((current) => googleFormReducer(current, { type: "failed" }));
			},
		);
	};

	const submit = (event: FormEvent): void => {
		event.preventDefault();
		const { send, next } = googleFormSubmit(form);
		if (send === undefined) return;
		// The value's only copy is `send`, handed to the request: the state this renders next never holds it.
		setForm(next);
		void save(send);
	};

	const takeFile = async (file: File): Promise<void> => {
		let text: string;
		try {
			text = await file.text();
		} catch {
			setFileProblem(GOOGLE_FILE_UNREADABLE);
			return;
		}
		const read = googleFileBody(text);
		if (!read.ok) {
			setFileProblem(read.message);
			return;
		}
		await save(read.body);
	};

	const drop = (event: DragEvent<HTMLDivElement>): void => {
		event.preventDefault();
		const file = event.dataTransfer?.files?.[0];
		if (file) void takeFile(file);
	};

	const removeSection = (
		<section className="connect-card google-remove" aria-labelledby="google-remove-title">
			<h4 id="google-remove-title">Remove Google setup</h4>
			{confirming ? (
				<div
					className="confirm"
					role="alertdialog"
					aria-label="Remove Google setup?"
					onKeyDown={(event) => {
						// Esc belongs to the confirm while it is open: it closes this, not the whole dialog.
						if (event.key !== "Escape") return;
						event.preventDefault();
						event.stopPropagation();
						if (!removing) closeConfirm();
					}}
				>
					<p>{GOOGLE_REMOVE_QUESTION}</p>
					<div className="card-actions">
						<button
							type="button"
							className="danger"
							disabled={removing}
							onClick={() => {
								setRemoving(true);
								setRemoveProblem(undefined);
								void onRemove().then(
									() => {
										setRemoving(false);
										closeConfirm();
									},
									(cause: unknown) => {
										setRemoving(false);
										closeConfirm();
										setRemoveProblem(
											cause instanceof Error && cause.message !== ""
												? cause.message
												: "Google setup could not be removed.",
										);
									},
								);
							}}
						>
							Remove
						</button>
						<button
							type="button"
							className="ghost"
							ref={cancelButton}
							disabled={removing}
							onClick={closeConfirm}
						>
							Cancel
						</button>
					</div>
				</div>
			) : (
				<button
					type="button"
					className="danger-ghost"
					ref={removeButton}
					disabled={client?.state !== "present"}
					onClick={() => setConfirming(true)}
				>
					Remove Google setup…
				</button>
			)}
			{removeProblem === undefined ? null : <Alert message={removeProblem} live />}
			{/* Always mounted, so what a removal disconnected is announced (D3: all four apps). */}
			<p className="connect-stored" role="status">
				{justRemoved && client?.state !== "present" ? GOOGLE_REMOVED_TEXT : ""}
			</p>
			<p className="hint">
				Disconnecting forgets the sign-in here. To remove Pot's access at Google too, use your
				Google Account's third-party access page.
			</p>
		</section>
	);

	return (
		<>
			<h3
				className="connect-app-name"
				ref={(element) => {
					localHeading.current = element;
					if (headingRef) headingRef.current = element;
				}}
				tabIndex={-1}
			>
				Google setup
			</h3>
			<p className="app-about">
				One Google client for Gmail, Google Calendar, Google Drive and Google Sheets. You make it in
				Google Cloud once, and Pot keeps it on this computer.
			</p>

			{/* §4 step 0: the pre-check first, and the guide STOPS when it fails, in the server's own sentence. */}
			<section className="connect-card google-address" aria-labelledby="google-address-title">
				<h4 id="google-address-title">Your address</h4>
				<p className={address.ok ? "google-address-ok" : "google-address-bad"}>{address.text}</p>
				{ready ? null : (
					<p className="quiet">
						Open Pot on an https address with a public name (a tunnel is one way), then come back
						here.
					</p>
				)}
				<div className="card-actions">
					<button type="button" className="ghost" disabled={checking} onClick={() => void onTest()}>
						{checking ? "Checking…" : "Check again"}
					</button>
				</div>
			</section>
			{checkError === undefined ? null : (
				<Alert message="Couldn't check Google setup." details={checkError} live />
			)}
			{!ready && vaultError !== undefined ? <Alert message={vaultError} live /> : null}
			{!ready && (saved !== undefined || justRemoved || removeProblem !== undefined) ? (
				<>
					{saved === undefined ? null : (
						<section className="connect-card" aria-labelledby="google-saved-client-title">
							<h4 id="google-saved-client-title">Your Google client</h4>
							<p className="quiet">{saved}</p>
						</section>
					)}
					{removeSection}
				</>
			) : null}

			{ready ? (
				<>
					<ol className="google-steps" aria-label="Google setup progress">
						<StepLine
							done={clientSaved}
							title="Your Google client"
							detail={clientSaved ? undefined : (vaultError ?? "Not saved yet.")}
						/>
						<StepLine
							done={oneAppOk}
							title="One Google app signed in"
							detail={oneAppOk ? undefined : "Sign in to an app in Connect apps, then test again."}
						/>
					</ol>

					{/* §4 step 1: Google's own quick-setup page, in a new tab. */}
					<section className="connect-card" aria-labelledby="google-open-title">
						<h4 id="google-open-title">Make the client in Google</h4>
						<p className="quiet">
							Google then makes a project, turns on the Google Workspace apps, and creates an OAuth
							client for you. Keep this page open.
						</p>
						<div className="card-actions">
							<a
								className="primary google-open"
								href={GOOGLE_SETUP_URL}
								target="_blank"
								rel="noopener noreferrer"
							>
								Open Google setup
							</a>
						</div>
						<p className="hint">{GOOGLE_PERSONAL_MODE_HINT}</p>
						<p className="hint">{GOOGLE_AGENT_TICK}</p>
					</section>

					{/* §4 step 2: the four sign-in addresses, each copyable. */}
					<section className="connect-card" aria-labelledby="google-redirects-title">
						<h4 id="google-redirects-title">Add these sign-in addresses in Google</h4>
						<p className="quiet">
							In the client's details, under “Authorized redirect URIs”, add all four before you
							create the client. Each app signs in on its own address.
						</p>
						{redirects.length === 0 ? (
							<div className="skeleton line" />
						) : (
							<ul className="google-redirects" aria-labelledby="google-redirects-title">
								{redirects.map((one) => (
									<RedirectRow
										key={one.app}
										label={one.label}
										address={one.address}
										onCopy={() =>
											copyGoogleText(
												typeof navigator === "undefined" ? undefined : navigator.clipboard,
												one.address,
											)
										}
									/>
								))}
							</ul>
						)}
					</section>

					{/* §4 step 3: the secret, and the file Google downloads once. */}
					<section className="connect-card" aria-labelledby="google-client-title">
						<h4 id="google-client-title">Save your client</h4>
						<p className="hint">{GOOGLE_SECRET_WARNING}</p>
						<section
							className="google-drop"
							aria-labelledby="google-drop-hint"
							onDragOver={(event) => event.preventDefault()}
							onDrop={drop}
						>
							<p className="quiet" id="google-drop-hint">
								Drop the file Google gives you here (Download JSON), or choose it.
							</p>
							<input
								ref={input}
								id="google-client-file"
								name="google-client-file"
								type="file"
								accept=".json,application/json"
								hidden
								aria-describedby="google-drop-hint"
								onChange={(event) => {
									const file = event.currentTarget.files?.[0];
									event.currentTarget.value = "";
									if (file) void takeFile(file);
								}}
							/>
							<div className="card-actions">
								<button
									type="button"
									className="ghost"
									disabled={saving}
									onClick={() => input.current?.click()}
								>
									Choose the file
								</button>
							</div>
						</section>
						{fileProblem === undefined ? null : <Alert message={fileProblem} live />}
						<form className="google-fields" onSubmit={submit} aria-labelledby="google-client-title">
							<p className="quiet">Or type the two values Google shows.</p>
							<div className="field">
								<label htmlFor="google-client-id">Client ID</label>
								<input
									id="google-client-id"
									name="google-client-id"
									value={form.clientId}
									autoComplete="off"
									autoCapitalize="none"
									spellCheck={false}
									onChange={(event) =>
										setForm((current) =>
											googleFormReducer(current, { type: "clientId", value: event.target.value }),
										)
									}
								/>
							</div>
							<div className="field">
								<label htmlFor="google-client-secret">Client secret</label>
								<input
									id="google-client-secret"
									name="google-client-secret"
									type="password"
									value={form.clientSecret}
									autoComplete="off"
									autoCapitalize="none"
									spellCheck={false}
									onChange={(event) =>
										setForm((current) =>
											googleFormReducer(current, {
												type: "clientSecret",
												value: event.target.value,
											}),
										)
									}
								/>
							</div>
							<div className="card-actions">
								<button type="submit" className="primary" disabled={saving || form.busy}>
									Save
								</button>
							</div>
						</form>
						{problem === undefined ? null : <Alert message={problem} live />}
						{/* Always mounted, so the sentence is announced when it arrives (D6: "Saved" and the last 4 only). */}
						<p className="connect-stored" role="status">
							{saved !== undefined && justSaved ? saved : ""}
						</p>
						{saved !== undefined && !justSaved ? <p className="quiet">{saved}</p> : null}
					</section>

					{/* Test connection: the one check behind this button and scripts/google-doctor.ts (§5). */}
					<section className="connect-card" aria-labelledby="google-test-title">
						<h4 id="google-test-title">Test connection</h4>
						<p className="quiet">
							Checks the address, your client, and each app's last sign-in. Nothing is sent to
							Google.
						</p>
						<div className="card-actions">
							<button
								type="button"
								className="ghost"
								disabled={checking}
								onClick={() => void onTest()}
							>
								{checking ? "Testing…" : "Test connection"}
							</button>
						</div>
						{check === undefined ? (
							<div className="skeleton line" />
						) : (
							<ul className="google-check" aria-label="Test connection result">
								{check.steps.map((step) => (
									<li
										key={`${step.id}-${step.app ?? step.title}`}
										className={step.ok ? "google-check-step ok" : "google-check-step needs-fix"}
									>
										<span className="google-step-mark" aria-hidden="true">
											{step.ok ? <Icon name="check" size={14} /> : <Icon name="alert" size={14} />}
										</span>
										<span className="google-check-text">
											<span className="google-check-title">{step.title}</span>
											<span className="sr-only">{step.ok ? " done" : " needs a fix"}</span>
											{step.ok ? null : <span className="quiet">{step.fix}</span>}
										</span>
									</li>
								))}
							</ul>
						)}
						{check === undefined ? null : (
							<p className="quiet">
								{check.ok
									? "Google is set up. All Google apps are connected."
									: "Fix the lines above, then test again."}
							</p>
						)}
					</section>

					{/* Remove, in the same confirm pattern as every removal in this dialog (D3: all four apps go). */}
					{removeSection}
				</>
			) : null}
		</>
	);
}

/** The page while the two answers are on their way: one skeleton, never a half-filled guide. */
export function GoogleSetupLoading(props: HeadingRef) {
	return (
		<>
			<h3 className="connect-app-name" ref={props.headingRef} tabIndex={-1}>
				Google setup
			</h3>
			<div className="skeleton line" />
		</>
	);
}

export { LoadFailure };
