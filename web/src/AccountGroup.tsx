// Settings › General › Account (M11): "Sign out everywhere" ends this browser's session and every other phone's or
// computer's, and (when `onUnauthorized` is supplied) lists signed-in devices so a single lost phone can be revoked
// without signing out the desktop. The confirm follows DeleteBot.tsx: Modal, focus on Cancel, Esc cancels.
import { useEffect, useId, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { ApiError, api, type SessionInfo, UnauthorizedError } from "./api.ts";
import { tr } from "./i18n.ts";
import { Modal } from "./Modal.tsx";
import { fullDate, whenWords } from "./permission-words.ts";
import { SettingGroup, SettingRow } from "./SettingRows.tsx";

function deviceLabel(raw: string): string {
	switch (raw) {
		case "Pot for macOS":
			return tr("Pot for macOS");
		case "Safari on iPhone":
			return tr("Safari on iPhone");
		case "Safari on iPad":
			return tr("Safari on iPad");
		case "Safari on macOS":
			return tr("Safari on macOS");
		case "Safari":
			return tr("Safari");
		case "Chrome on iPhone":
			return tr("Chrome on iPhone");
		case "Chrome on iPad":
			return tr("Chrome on iPad");
		case "Chrome on Android":
			return tr("Chrome on Android");
		case "Chrome on macOS":
			return tr("Chrome on macOS");
		case "Chrome on Windows":
			return tr("Chrome on Windows");
		case "Chrome on Linux":
			return tr("Chrome on Linux");
		case "Chrome":
			return tr("Chrome");
		case "Edge on iPhone":
			return tr("Edge on iPhone");
		case "Edge on iPad":
			return tr("Edge on iPad");
		case "Edge on Android":
			return tr("Edge on Android");
		case "Edge on macOS":
			return tr("Edge on macOS");
		case "Edge on Windows":
			return tr("Edge on Windows");
		case "Edge on Linux":
			return tr("Edge on Linux");
		case "Edge":
			return tr("Edge");
		case "Firefox on iPhone":
			return tr("Firefox on iPhone");
		case "Firefox on iPad":
			return tr("Firefox on iPad");
		case "Firefox on Android":
			return tr("Firefox on Android");
		case "Firefox on macOS":
			return tr("Firefox on macOS");
		case "Firefox on Windows":
			return tr("Firefox on Windows");
		case "Firefox on Linux":
			return tr("Firefox on Linux");
		case "Firefox":
			return tr("Firefox");
		case "Android Browser":
			return tr("Android Browser");
		default:
			return tr("Browser");
	}
}

/** The Account group: Sign out everywhere (with confirm dialog) plus per-device session revocation when connected. */
export function AccountGroup({
	onSignOutEverywhere,
	onUnauthorized,
}: {
	/** Resolves to an error message when the sign-out failed and this browser is still signed in. */
	onSignOutEverywhere: () => Promise<string | undefined>;
	/** When supplied, loads and manages individual signed-in devices. */
	onUnauthorized?: () => void;
}) {
	const [confirming, setConfirming] = useState(false);
	return (
		<SettingGroup id="account" title={tr("Account")}>
			<SettingRow label={tr("Sign out everywhere")}>
				<button type="button" className="ghost small" onClick={() => setConfirming(true)}>
					{tr("Sign out")}
				</button>
			</SettingRow>
			<p className="hint">{tr("Signs out this browser and every other phone or computer.")}</p>
			{onUnauthorized !== undefined ? <SignedInDevices onUnauthorized={onUnauthorized} /> : null}
			{confirming ? (
				<SignOutEverywhereDialog
					onSignOutEverywhere={onSignOutEverywhere}
					onCancel={() => setConfirming(false)}
				/>
			) : null}
		</SettingGroup>
	);
}

function SignedInDevices({ onUnauthorized }: { onUnauthorized: () => void }) {
	const [sessions, setSessions] = useState<SessionInfo[] | undefined>();
	const [loadError, setLoadError] = useState(false);
	const [revokeError, setRevokeError] = useState(false);
	const [revokingId, setRevokingId] = useState<string | undefined>();
	const [reloadToken, setReloadToken] = useState(0);
	const unauthorizedRef = useRef(onUnauthorized);
	unauthorizedRef.current = onUnauthorized;
	const mountedRef = useRef(true);
	const revokingRef = useRef(false);
	const idPrefix = useId();

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		let active = true;
		setLoadError(false);
		void reloadToken;
		void api.listSessions().then(
			(data) => {
				if (active) setSessions(data.sessions);
			},
			(error) => {
				if (!active) return;
				if (error instanceof UnauthorizedError) {
					unauthorizedRef.current();
					return;
				}
				setLoadError(true);
			},
		);
		return () => {
			active = false;
		};
	}, [reloadToken]);

	const revoke = (id: string): void => {
		if (revokingRef.current) return;
		revokingRef.current = true;
		setRevokingId(id);
		setRevokeError(false);
		void api.revokeSession(id).then(
			(result) => {
				if (result.signedOut) {
					revokingRef.current = false;
					unauthorizedRef.current();
					return;
				}
				revokingRef.current = false;
				if (!mountedRef.current) return;
				setRevokingId(undefined);
				setSessions((prev) => prev?.filter((item) => item.id !== id));
			},
			(error) => {
				if (error instanceof UnauthorizedError) {
					revokingRef.current = false;
					unauthorizedRef.current();
					return;
				}
				revokingRef.current = false;
				if (!mountedRef.current) return;
				setRevokingId(undefined);
				if (error instanceof ApiError && error.status === 404) {
					setSessions((prev) => prev?.filter((item) => item.id !== id));
					return;
				}
				setRevokeError(true);
			},
		);
	};

	const now = Date.now();
	return (
		<div className="account-devices">
			<h3 className="account-devices-title">{tr("Signed-in devices")}</h3>
			{loadError ? (
				<Alert
					message={tr("Could not load signed-in devices.")}
					action={{ label: tr("Retry"), onClick: () => setReloadToken((n) => n + 1) }}
					live
				/>
			) : null}
			{revokeError ? (
				<Alert message={tr("Could not sign out that device. Try again.")} live />
			) : null}
			{sessions === undefined && !loadError ? (
				<p className="hint">{tr("Checking…")}</p>
			) : sessions && sessions.length === 0 ? (
				<p className="hint">{tr("No active devices found.")}</p>
			) : sessions ? (
				<ul className="account-device-list">
					{sessions.map((session, index) => {
						const subId = `${idPrefix}-sub-${index}`;
						return (
							<li key={session.id} className="account-device-row">
								<div className="account-device-meta">
									<span className="account-device-name">{deviceLabel(session.label)}</span>
									<span
										id={subId}
										className="account-device-sub"
										title={fullDate(session.lastSeenAt)}
									>
										{tr("Last active: {when}", { when: whenWords(session.lastSeenAt, now) })}
									</span>
								</div>
								<div className="setting-control">
									{session.current ? (
										<span className="session-current-badge">{tr("This device")}</span>
									) : (
										<button
											type="button"
											className="ghost small"
											aria-label={tr("Sign out {device}", { device: deviceLabel(session.label) })}
											aria-describedby={subId}
											disabled={revokingId !== undefined}
											onClick={() => revoke(session.id)}
										>
											{tr("Sign out")}
										</button>
									)}
								</div>
							</li>
						);
					})}
				</ul>
			) : null}
		</div>
	);
}

/** The confirm dialog: Cancel has the focus; a failure keeps it open with the reason. On success the app leaves for the signed-out screen. */
export function SignOutEverywhereDialog(props: {
	onSignOutEverywhere: () => Promise<string | undefined>;
	onCancel: () => void;
}) {
	const { onSignOutEverywhere, onCancel } = props;
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState(false);
	const cancel = useRef<HTMLButtonElement>(null);

	// Disabled buttons drop the focus, so it goes back to Cancel once the dialog works again after a failure.
	useEffect(() => {
		if (!busy) cancel.current?.focus();
	}, [busy]);

	const run = (): void => {
		setBusy(true);
		setFailed(false);
		void onSignOutEverywhere().then((message) => {
			setBusy(false);
			setFailed(message !== undefined);
		});
	};
	return (
		<Modal
			labelledBy="sign-out-all-title"
			describedBy="sign-out-all-text"
			onClose={onCancel}
			canClose={!busy}
		>
			<div className="modal-head">
				<h2 id="sign-out-all-title">{tr("Sign out on every device?")}</h2>
			</div>
			<p id="sign-out-all-text">
				{tr(
					"This browser and every other phone or computer are signed out. To get back in, run pot login on the computer that runs Pot to get a new sign-in link.",
				)}
			</p>
			{failed ? <Alert message={tr("Could not sign out everywhere. Try again.")} live /> : null}
			<div className="modal-actions">
				<button type="button" className="ghost" ref={cancel} disabled={busy} onClick={onCancel}>
					{tr("Cancel")}
				</button>
				<button type="button" className="danger" disabled={busy} onClick={run}>
					{tr("Sign out everywhere")}
				</button>
			</div>
		</Modal>
	);
}
