// The Autonomy dial's rules (docs/autonomy-design.md), pure: which of three stops a stored (mode, computer) pair reads as,
// what saving a stop writes, and the two live lists of what runs and what asks. No React, no DOM. Only the lazy
// Permissions page imports this file, so it stays out of the first-load JS.
import type {
	ApprovalMode,
	BotInfo,
	ComputerRule,
	ConnectorToolMode,
	PermissionsInfo,
} from "./api.ts";
import { appLabel } from "./cards.ts";
import { tr, trPlural } from "./i18n.ts";

/** The three stops, from asking about everything to working on their own. */
export type Stop = 1 | 2 | 3;

/** What a stored pair reads as: a stop, or "custom" when commands are turned off (Computer: Never allow). */
export type Reading = Stop | "custom";

/** The stops in order, with their label and the sentence under it (owner-approved wording). */
export const STOPS: ReadonlyArray<{ stop: Stop; label: string; description: string }> = [
	{
		stop: 1,
		label: "Ask me first",
		description: "Your bots ask before they run commands, change files or use your apps.",
	},
	{
		stop: 2,
		label: "Ask before changes",
		description:
			"Your bots use the app actions you allowed. They ask before running commands or changing files.",
	},
	{
		stop: 3,
		label: "Work on their own",
		description: "Your bots run commands and change files without asking. Some things still ask.",
	},
];

/** The dial's title and the line under it. */
export const DIAL_TITLE = "How much your bots do on their own";
/** The line under the title. */
export const DIAL_LINE = "This applies to all your bots. Some things always ask you first.";
/** Printed under the lists at every stop. */
export const FIXED_LINE =
	"Reading files never asks. Reading a web page you or a search gave never asks.";
/** Shown instead of a checked stop while commands are turned off. */
export const CUSTOM_LINE =
	"Commands and file changes are turned off. Change this under More options.";
/** Asked before a stop is saved over Custom. */
export const CUSTOM_CONFIRM = "This turns commands and file changes back on.";

/** The label of a stop. */
export function stopLabel(stop: Stop): string {
	return tr((STOPS.find((one) => one.stop === stop) as (typeof STOPS)[number]).label);
}

/** Reads a stored pair onto the dial: the nine mode × computer combinations. Never allow is Custom at any mode. */
export function readStop(permissions: Pick<PermissionsInfo, "mode" | "computer">): Reading {
	if (permissions.computer === "never") return "custom";
	if (permissions.mode === "ask") return 1;
	if (permissions.mode === "allow-all") return 3;
	return permissions.computer === "ask" ? 2 : 3;
}

/**
 * What saving a stop writes. Stop 1 leaves `computer` alone, except over a stored Never: there it writes Ask every time
 * too, so the stop the owner picked is the one the dial then shows. No stop ever writes allow-all.
 */
export function savePatch(
	stop: Stop,
	stored?: ComputerRule,
): { mode: ApprovalMode; computer?: ComputerRule } {
	if (stop === 1) return stored === "never" ? { mode: "ask", computer: "ask" } : { mode: "ask" };
	return { mode: "auto", computer: stop === 2 ? "ask" : "allow" };
}

/** The two live lists, the lines under them, and the caveats that apply. */
export type Preview = {
	runsOnItsOwn: string[];
	asksFirst: string[];
	alwaysAsks: string[];
	turnedOff: string[];
	caveats: string[];
};

type AppUse = { actions: Set<string>; bots: Set<string> };
type Level = "always" | "review" | "ask" | "never";

function levelOf(mode: ConnectorToolMode): Level {
	if (mode === "read" || mode === "allow") return "always";
	if (mode === "review") return "review";
	return mode === "write" ? "ask" : "never";
}

/** App actions per level, grouped by app across bots: "Todoist: 5 actions · 2 bots". */
function appLines(bots: readonly BotInfo[]): Record<Level, string[]> {
	const byLevel: Record<Level, Map<string, AppUse>> = {
		always: new Map(),
		review: new Map(),
		ask: new Map(),
		never: new Map(),
	};
	for (const bot of bots)
		for (const connector of bot.connectors ?? [])
			for (const [tool, mode] of Object.entries(connector.tools)) {
				const groups = byLevel[levelOf(mode)];
				const use = groups.get(connector.server) ?? { actions: new Set(), bots: new Set() };
				use.actions.add(tool);
				use.bots.add(bot.slug);
				groups.set(connector.server, use);
			}
	const lines = (groups: Map<string, AppUse>): string[] =>
		[...groups]
			.map(
				([server, use]) =>
					`${appLabel(server.replace(/^app-/, ""))}: ${trPlural(use.actions.size, "{n} action", "{n} actions")} · ${trPlural(use.bots.size, "{n} bot", "{n} bots")}`,
			)
			.sort();
	return {
		always: lines(byLevel.always),
		review: lines(byLevel.review),
		ask: lines(byLevel.ask),
		never: lines(byLevel.never),
	};
}

/** What runs, asks and is off if `stop` were saved over `permissions`, read from the bots' connectors. */
export function previewLists(
	permissions: PermissionsInfo,
	bots: readonly BotInfo[],
	stop: Stop,
): Preview {
	const computer = savePatch(stop, permissions.computer).computer ?? permissions.computer;
	const apps = appLines(bots);
	const runsOnItsOwn: string[] = [];
	const asksFirst: string[] = [];
	const alwaysAsks: string[] = [];
	const turnedOff: string[] = [];
	const caveats: string[] = [];

	const commands = tr("Commands and file changes");
	// A bot's own rule only tightens the global one; it is named when some bot's rule differs from the global line.
	const tightened = (bot: BotInfo): "never" | "ask" | undefined =>
		computer === "never"
			? undefined
			: bot.computer === "never"
				? "never"
				: bot.computer === "ask" && computer === "allow" && stop === 3
					? "ask"
					: undefined;
	const everyBot = (rule: "never" | "ask"): boolean =>
		bots.length > 0 && bots.every((bot) => tightened(bot) === rule);
	const everyBotHeld = bots.length > 0 && bots.every((bot) => tightened(bot) !== undefined);
	// When every bot is held back by its own rule (all Never, all Ask, or a mix), no bot runs commands on its own, so the
	// general line must not say they do.
	if (computer === "never" || everyBot("never")) turnedOff.push(commands);
	else if (stop !== 3 || everyBotHeld) asksFirst.push(commands);
	else runsOnItsOwn.push(commands);
	for (const bot of bots) {
		const own = tr("Commands and file changes for {name}", { name: bot.name });
		const held = tightened(bot);
		if (held === "never" && !everyBot("never")) turnedOff.push(own);
		else if (held === "ask" && !everyBot("ask"))
			asksFirst.push(tr("{own} (set to Ask every time)", { own }));
	}

	if (stop === 1)
		asksFirst.push(...apps.always.map((line) => tr("{line} (always allowed)", { line })));
	else runsOnItsOwn.push(...apps.always);
	asksFirst.push(
		...apps.review.map((line) =>
			stop === 1
				? tr("{line} (Auto-review)", { line })
				: tr("{line} (Auto-review, unless one of your rules allows it)", { line }),
		),
	);
	alwaysAsks.push(...apps.ask.map((line) => tr("{line} (needs approval)", { line })));
	turnedOff.push(...apps.never);

	alwaysAsks.push(tr("First use of a saved login"), tr("Saving a skill"), tr("Making a new bot"));
	if (bots.length > 0 && bots.every((bot) => bot.sandboxed !== false))
		alwaysAsks.push(tr("Sending data to a website"));
	if (stop !== 3 && permissions.allowRules.length > 0)
		caveats.push(tr("Your Allow without asking rules can let some of these run without asking."));
	if (permissions.askRules.length > 0)
		caveats.push(tr("Your Always ask rules can still make a bot ask."));
	if (bots.some((bot) => bot.sandboxed === false))
		caveats.push(
			tr(
				"Bots work directly on this computer. At the last stop their commands run on your own machine without asking, and website sends are not checked.",
			),
		);
	caveats.push(
		stop === 1
			? tr("Web pages that a routine you pre-approved reads never ask.")
			: tr("Commands and web pages in routines you pre-approved run without asking."),
	);
	if (stop === 1)
		caveats.push(tr("At Ask me first, apps do not check for updates in the background."));
	return { runsOnItsOwn, asksFirst, alwaysAsks, turnedOff, caveats };
}

/** The one status line after a save: "Saved: Ask before changes. 3 things ask you first." */
export function savedLine(stop: Stop, preview: Preview): string {
	const n = preview.asksFirst.length + preview.alwaysAsks.length;
	return trPlural(
		n,
		"Saved: {label}. {n} thing asks you first.",
		"Saved: {label}. {n} things ask you first.",
		{ label: stopLabel(stop) },
	);
}
