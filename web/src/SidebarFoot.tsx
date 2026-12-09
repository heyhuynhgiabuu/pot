// The bottom of the sidebar (docs/design.md §3, docs/grok-parity-plan.md §4 decisions 4 and 5, §5 P1c; Grok Bot S33, S37):
// expanded, one horizontal row — the account avatar (which opens the account menu, drawn by Sidebar.tsx) and the "Connect
// apps" pill with its icon and its words. In the rail, the vertical stack of three icon buttons: Add new bot (+), Connect
// apps and the account avatar (the top of the rail has no room for the "+"). An icon-only button carries its name as
// screen-reader text and as a tooltip on hover and keyboard focus (as Copy).
import type { Ref } from "react";
import { ConnectedIconStack } from "./ConnectedIcons.tsx";
import type { ConnectedAppIcon } from "./connected-app-icons.ts";
import { tr } from "./i18n.ts";
import { Icon, type IconName } from "./icons.tsx";

function SideButton(props: { icon: IconName; label: string; onClick: () => void }) {
	return (
		<button type="button" className="ghost side-btn" onClick={props.onClick}>
			<Icon name={props.icon} size={20} />
			<span className="sr-only">{props.label}</span>
			<span className="side-tip" aria-hidden="true">
				{props.label}
			</span>
		</button>
	);
}

export function SidebarFoot(props: {
	/** The compact rail: the vertical stack, the "+" included. */
	rail: boolean;
	/** Up to 3 icons of apps currently reading Connected (catalog logos first, then globe). */
	connectedApps?: readonly ConnectedAppIcon[];
	onAddBot: () => void;
	onConnectApps: () => void;
	/** The account menu is open. */
	accountOpen: boolean;
	accountRef: Ref<HTMLButtonElement>;
	onAccount: () => void;
}) {
	const account = (
		<button
			type="button"
			ref={props.accountRef}
			className={
				props.accountOpen ? "ghost side-btn account-button open" : "ghost side-btn account-button"
			}
			aria-haspopup="menu"
			aria-expanded={props.accountOpen}
			onClick={props.onAccount}
		>
			<span className="account-disc" aria-hidden="true">
				<Icon name="user" />
			</span>
			<span className="sr-only">{tr("Account")}</span>
			<span className="side-tip" aria-hidden="true">
				{tr("Account")}
			</span>
		</button>
	);
	if (props.rail)
		return (
			<div className="sidebar-foot rail">
				<SideButton icon="plus" label={tr("Add new bot")} onClick={props.onAddBot} />
				<SideButton icon="apps-plus" label={tr("Connect apps")} onClick={props.onConnectApps} />
				{account}
			</div>
		);
	return (
		<div className="sidebar-foot">
			{account}
			<button type="button" className="ghost connect-pill" onClick={props.onConnectApps}>
				{props.connectedApps && props.connectedApps.length > 0 ? (
					<>
						<span>{tr("Connect apps")}</span>
						<ConnectedIconStack icons={props.connectedApps} />
					</>
				) : (
					tr("Connect apps")
				)}
			</button>
		</div>
	);
}
