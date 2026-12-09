// Small shared app-icon stack used by both SidebarFoot and ConnectApps (split out so ConnectApps stays lazy).
import type { ConnectorPresetIcon } from "../../src/shared/connector-presets.ts";
import { APP_LOGOS, GOOGLE_SETUP_MARK } from "./app-logos.ts";
import type { ConnectedAppIcon } from "./connected-app-icons.ts";
import { Icon } from "./icons.tsx";

/**
 * The mark beside an app's name, on the tinted square: a catalog app's own logo (app-logos.ts: inline SVG, nothing
 * fetched), the shared Google "G" of the one Google setup row, or the globe of a custom server. Decorative either way —
 * the row names the app — so the tile is `aria-hidden`.
 */
export function ServerIcon(props: {
	icon: "globe" | "google-shared" | ConnectorPresetIcon;
	size?: "big";
}) {
	const size = props.size === "big" ? 20 : 14;
	const logo =
		props.icon === "globe"
			? undefined
			: props.icon === "google-shared"
				? GOOGLE_SETUP_MARK
				: APP_LOGOS[props.icon];
	return (
		<span
			className={props.size === "big" ? "connector-icon big" : "connector-icon"}
			aria-hidden="true"
		>
			{logo ? (
				<svg
					className="app-logo"
					viewBox="0 0 24 24"
					width={size}
					height={size}
					fill={"parts" in logo ? "none" : logo.fill}
					aria-hidden="true"
				>
					{"parts" in logo ? (
						logo.parts.map((part) => <path key={part.path} d={part.path} fill={part.fill} />)
					) : (
						<path d={logo.path} />
					)}
				</svg>
			) : (
				<Icon name="globe" size={size} />
			)}
		</span>
	);
}

/** Up to 3 overlapping app icons (catalog logos first, then globe for custom servers), decorative for screen readers. */
export function ConnectedIconStack(props: { icons: readonly ConnectedAppIcon[] }) {
	if (props.icons.length === 0) return null;
	return (
		<span className="icon-stack" aria-hidden="true">
			{props.icons.slice(0, 3).map((item) => (
				<ServerIcon key={item.key} icon={item.icon} />
			))}
		</span>
	);
}
