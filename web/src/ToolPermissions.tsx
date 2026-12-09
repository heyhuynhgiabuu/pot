// Shared Grok-style 4-level tool permission groups (Always allow / Auto-review / Needs approval / Blocked) used by catalog app
// pages, hand-added server detail (`ConnectApps.tsx`) and bot Settings › Connected apps (`BotConnectors.tsx`).
import { useId, useState } from "react";
import type { BotConnectorPatch, ConnectorToolInfo, ConnectorToolMode } from "./api.ts";
import type { ToolGroup } from "./connectors.ts";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { OptionMenu } from "./OptionMenu.tsx";
import {
	appPermission,
	appToolMode,
	groupLevelOptions,
	groupPermissionLevel,
	TOOL_LEVEL_HINT,
	toolLevelOptions,
} from "./permission-modes.ts";
import { shownToolName } from "./tool-labels.ts";

function ToolPermissionRow(props: {
	tool: ConnectorToolInfo;
	appPrefix?: string;
	group: "read" | "write";
	storedMode: ConnectorToolMode | undefined;
	disabled: boolean;
	busy: boolean;
	readOnly: boolean;
	onSelectMode: (mode: ConnectorToolMode) => void;
}) {
	const { tool, appPrefix, group, storedMode, disabled, busy, readOnly, onSelectMode } = props;
	const title = shownToolName(tool, appPrefix);
	const description = tool.description?.trim();
	const hasDescription = description !== undefined && description !== "";
	const nameId = useId();
	const currentLevel = appPermission(storedMode);
	const options = toolLevelOptions(readOnly, storedMode, group);

	return (
		<li className="bot-tool-row">
			<div className="bot-tool-text">
				<span id={nameId} className="tool-name">
					{title}
				</span>
				{hasDescription ? <span className="tool-text">{description}</span> : null}
			</div>
			<OptionMenu
				label={tr("{title} permission level", { title })}
				labelledBy={nameId}
				options={options.map((o) => ({ ...o, label: tr(o.label) }))}
				value={currentLevel}
				disabled={disabled}
				busy={busy}
				variant="quiet"
				onSelect={(choice) => {
					if (choice === currentLevel) return;
					onSelectMode(appToolMode(choice, group));
				}}
			/>
		</li>
	);
}

/**
 * Collapsible `Reads N` / `Writes N` tool permission groups with a group-level menu on each header row, per-tool level
 * menus inside each expanded group, full tool descriptions, and the single hint line underneath.
 */
export function ToolPermissionsGroups(props: {
	idPrefix: string;
	appPrefix?: string;
	groups: readonly ToolGroup[];
	entry: Pick<BotConnectorPatch, "tools"> | undefined;
	disabled?: boolean;
	busy?: boolean;
	readOnly?: boolean;
	initialOpenGroups?: { read?: boolean; write?: boolean };
	onSetToolMode: (toolName: string, group: "read" | "write", mode: ConnectorToolMode) => void;
	onSetGroupMode: (
		tools: readonly ConnectorToolInfo[],
		group: "read" | "write",
		mode: ConnectorToolMode,
	) => void;
}) {
	const {
		idPrefix,
		appPrefix,
		groups,
		entry,
		disabled = false,
		busy = false,
		readOnly = false,
		initialOpenGroups,
		onSetToolMode,
		onSetGroupMode,
	} = props;
	const [openGroups, setOpenGroups] = useState<{ read: boolean; write: boolean }>(() => ({
		read: initialOpenGroups?.read === true,
		write: initialOpenGroups?.write === true,
	}));

	if (groups.length === 0) return null;

	return (
		<>
			{groups.map((group) => {
				const isOpen = openGroups[group.id];
				const groupId = `${idPrefix}-${group.id}`;
				const disclosureId = `${groupId}-toggle`;
				const listId = `${groupId}-list`;
				const groupLevel = groupPermissionLevel(group.tools, entry);
				const groupOptions = groupLevelOptions(readOnly, groupLevel, group.id);

				return (
					<div className="tool-group" key={group.id}>
						<div className="card-title tool-group-head">
							<button
								type="button"
								id={disclosureId}
								className="tool-disclosure"
								aria-expanded={isOpen}
								aria-controls={isOpen ? listId : undefined}
								onClick={() =>
									setOpenGroups((current) => ({ ...current, [group.id]: !current[group.id] }))
								}
							>
								<Icon name={isOpen ? "chevron-down" : "chevron-right"} size={14} />
								{`${tr(group.title)} ${group.tools.length}`}
							</button>
							<OptionMenu
								label={tr("{title} permission level", { title: tr(group.title) })}
								labelledBy={disclosureId}
								options={groupOptions.map((o) => ({ ...o, label: tr(o.label) }))}
								value={groupLevel}
								placeholder={tr("Mixed")}
								disabled={disabled}
								busy={busy}
								variant="quiet"
								onSelect={(choice) => {
									if (choice === groupLevel) return;
									onSetGroupMode(group.tools, group.id, appToolMode(choice, group.id));
								}}
							/>
						</div>
						{isOpen ? (
							<ul className="tool-list" id={listId} aria-label={tr(group.title)}>
								{group.tools.map((tool) => (
									<ToolPermissionRow
										key={tool.name}
										tool={tool}
										appPrefix={appPrefix}
										group={group.id}
										storedMode={entry?.tools?.[tool.name]}
										disabled={disabled}
										busy={busy}
										readOnly={readOnly}
										onSelectMode={(mode) => onSetToolMode(tool.name, group.id, mode)}
									/>
								))}
							</ul>
						) : null}
					</div>
				);
			})}
			<p className="hint tool-level-hint">{tr(TOOL_LEVEL_HINT)}</p>
		</>
	);
}
