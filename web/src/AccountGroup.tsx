// Settings › General › Account (M11): "Sign out everywhere" ends this browser's session and every other phone's or
// computer's. Grok Bot's Account group has "Sign Out" for one device; pi-bot is reached from several, hence "everywhere".
// It asks first (owner 2026-12-03): one press ends every device's session and voids unused sign-in links; the owner
// can run `pot login` on the host for a fresh link without restarting. The confirm follows DeleteBot.tsx: Modal, focus on Cancel, Esc cancels.
import { useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { tr } from "./i18n.ts";
import { Modal } from "./Modal.tsx";
import { SettingGroup, SettingRow } from "./SettingRows.tsx";

/** The Account group: one row, Sign out everywhere, whose button opens a confirm dialog. */
export function AccountGroup({
	onSignOutEverywhere,
}: {
	/** Resolves to an error message when the sign-out failed and this browser is still signed in. */
	onSignOutEverywhere: () => Promise<string | undefined>;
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
			{confirming ? (
				<SignOutEverywhereDialog
					onSignOutEverywhere={onSignOutEverywhere}
					onCancel={() => setConfirming(false)}
				/>
			) : null}
		</SettingGroup>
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
