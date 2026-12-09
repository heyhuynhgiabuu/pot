// Manage view: installed catalog apps and custom servers as card triggers.
import type { ConnectorPresetInfo, ConnectorServerInfo, ConnectorStatusInfo } from "../api.ts";
import { ServerIcon } from "../ConnectedIcons.tsx";
import {
	checkKey,
	DEFAULT_ACCOUNT,
	presetProblem,
	presetView,
	type ServerCheck,
} from "../connectors.ts";
import { type HeadingRef, isPlainRowState, ServerRow } from "./shared.tsx";

/** Manage: what is installed, one row each (Grok Bot's "Installed"). Private skills do not exist on this side yet. */
export function ManageView(
	props: {
		servers: readonly ConnectorServerInfo[];
		checks: Record<string, ServerCheck>;
		presets?: readonly ConnectorPresetInfo[];
		statuses?: Record<string, readonly ConnectorStatusInfo[]>;
		onOpen: (server: string) => void;
		onOpenApp?: (id: string) => void;
	} & HeadingRef,
) {
	const { servers, checks, presets = [], statuses = {}, onOpen, onOpenApp, headingRef } = props;
	const installedPresets = presets.filter((preset) => preset.connected);
	return (
		<>
			<h3 className="connect-subtitle" id="connect-manage-title" ref={headingRef} tabIndex={-1}>
				Manage plugins and skills
			</h3>
			<h4 className="connect-section" id="connect-installed">
				Installed
			</h4>
			{installedPresets.length === 0 && servers.length === 0 ? (
				<p className="quiet">Nothing installed yet.</p>
			) : (
				<ul className="connect-rows manage" aria-labelledby="connect-installed">
					{installedPresets.map((preset) => {
						const shown = presetView(preset, { problem: presetProblem(statuses, preset.id) });
						const plain = isPlainRowState(shown.text);
						return (
							<li
								className={plain ? "connect-row preset" : "connect-row preset has-state"}
								data-app-id={preset.id}
								key={preset.id}
							>
								<ServerIcon icon={preset.icon} size="big" />
								<span className="connect-row-text">
									<button
										type="button"
										className="connect-row-card"
										aria-label={`${preset.label}, ${shown.text}`}
										onClick={() => onOpenApp?.(preset.id)}
									>
										<span className="connect-row-name">{preset.label}</span>
									</button>
								</span>
								<span className="connect-row-end">
									<span className={`connect-state ${shown.tone}`}>{shown.text}</span>
								</span>
							</li>
						);
					})}
					{servers.map((server) => (
						<ServerRow
							key={server.name}
							server={server}
							check={checks[checkKey(server.name, DEFAULT_ACCOUNT)]}
							subline="Added by you"
							big
							card
							onOpen={() => onOpen(server.name)}
						/>
					))}
				</ul>
			)}
		</>
	);
}
