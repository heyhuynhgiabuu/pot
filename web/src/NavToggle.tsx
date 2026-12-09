// The phone's "Bots" menu button, shared by every header that has one, with a dot when the drawer holds something to look at.
import { createContext, useContext } from "react";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";

/** True while the sidebar has a Needs you item or unseen finished work; App provides it, the narrow headers read it. */
export const NavDotContext = createContext(false);

/** The menu button that opens the sidebar drawer; the dot is decoration, the extra words reach screen readers. */
export function NavToggle(props: { onClick: () => void; size?: 16 | 20 }) {
	const dot = useContext(NavDotContext);
	return (
		<button type="button" className="ghost icon-btn nav-toggle" onClick={props.onClick}>
			<Icon name="menu" size={props.size} />
			<span className="sr-only">{dot ? tr("Bots, something needs a look") : tr("Bots")}</span>
			{dot ? <span className="nav-dot" aria-hidden="true" /> : null}
		</button>
	);
}
