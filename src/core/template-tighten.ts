// Tighten-only template import (docs/share-plan.md D12/D13; the idea reimplemented from w01fb0ss/PiBot's
// tightenOverrides/permissionNotes, Apache-2.0): a template's permission-bearing fields are clamped against the
// owner's own settings, so importing can only TIGHTEN, never widen, what the new bot may do.
//
// The rules, applied at import time (`src/web/template-api.ts`):
//
// - Connector tools: "read"/"allow" (always allowed) become "write" (ask each time); "write" and "off" keep. A
//   connector naming a server this install does not have is dropped — there is no credential behind it — and one
//   whose tools are all "off" is dropped too. Every surviving connector gets a note naming the app.
// - allowHosts: never copied onto the bot — an imported bot starts with NO websites of its own (`[]`). The file's
//   list is validated like any owner input (`validateAllowHosts`: trimmed, lowercased, deduped, ≤ 64) and only
//   named in the notes as "asked for", so the owner turns sites on afterwards in the bot's Websites settings.
// - mode/computer: clamped for the notes only — "allow-all"/"allow" become "ask", anything looser than the owner's
//   current setting becomes that setting. The bot gets a per-bot "ask" floor (`BotRecord.computer`), cleared only
//   when the owner loosens that bot in its settings; global loosening never clears it.
// - responsibility: prompt text only; `mayDo` stays text and is stored verbatim (the gates still apply, as the
//   responsibility section itself tells the model).
//
// `notes` are the plain lines the import dialog lists ("what was tightened"), one per kind; the dialog and the server
// compute the same lines (web/src/bot-template.ts mirrors this module; a test keeps them in step).

import { validateAllowHosts } from "../sandbox/env.ts";
import type { TemplatePermissions } from "./bot-template.ts";
import type { ConnectorRecord, ConnectorToolMode } from "./connectors-store.ts";
import type { ApprovalMode, ComputerRule } from "./permissions-store.ts";
import type { BotResponsibility } from "./responsibility.ts";

/** The owner's settings a template's asks are clamped against. */
export type ImportDefaults = {
	/** The saved approval mode (Settings > Permissions; default "auto"). */
	mode: ApprovalMode;
	/** The saved Computer rule (default "allow"). */
	computer: ComputerRule;
	/** The names of the MCP servers this install has configured. */
	servers: readonly string[];
};

/** What the import applies to the new bot, plus the lines the dialog lists. */
export type TightenedTemplate = {
	/** The connector records to store (clamped); absent = the file named none that survive. */
	connectors?: ConnectorRecord[];
	/** The note lines each surviving connector earned, keyed by server — the import drops them when the connector does
	 *  not survive resolution or install, so a note never contradicts a "dropped". */
	connectorNotes?: Record<string, string[]>;
	/** The stored responsibility (prompt text only), verbatim. */
	responsibility?: BotResponsibility;
	/** One plain line per thing the import tightened or dropped (the "permissionNotes"). */
	notes: string[];
};

/** Ranked tightness: a lower number is a stricter setting (tighter). */
const APPROVAL_RANK: Record<ApprovalMode, number> = { ask: 0, auto: 1, "allow-all": 2 };
const COMPUTER_RANK: Record<ComputerRule, number> = { never: 0, ask: 1, allow: 2 };

/** The file's `mode` clamped: "allow-all" (always) asks, and nothing lands looser than the owner's own setting. */
export function tightenMode(asked: ApprovalMode, local: ApprovalMode): ApprovalMode {
	const clamped = asked === "allow-all" ? "ask" : asked;
	return APPROVAL_RANK[clamped] < APPROVAL_RANK[local] ? clamped : local;
}

/** The file's `computer` clamped: "allow" (always) asks, and nothing lands looser than the owner's own setting. */
export function tightenComputer(asked: ComputerRule, local: ComputerRule): ComputerRule {
	const clamped = asked === "allow" ? "ask" : asked;
	return COMPUTER_RANK[clamped] < COMPUTER_RANK[local] ? clamped : local;
}

/** One connector record clamped: every "read"/"allow"/"review" tool becomes "write"; kept modes pass through. */
export function tightenConnector(connector: ConnectorRecord): {
	connector: ConnectorRecord;
	lowered: string[];
} {
	const tools: Record<string, ConnectorToolMode> = {};
	const lowered: string[] = [];
	for (const [tool, mode] of Object.entries(connector.tools)) {
		if (mode === "read" || mode === "allow" || mode === "review") {
			tools[tool] = "write";
			lowered.push(tool);
		} else tools[tool] = mode;
	}
	return { connector: { server: connector.server, tools }, lowered };
}

/** The file's `allowHosts` normalized the way `validateAllowHosts` does it; malformed entries drop, the rest dedupe. */
export function cleanAskedHosts(allowHosts: readonly unknown[]): string[] {
	const hosts: string[] = [];
	for (const entry of allowHosts) {
		try {
			for (const host of validateAllowHosts([entry])) if (!hosts.includes(host)) hosts.push(host);
		} catch {
			// A malformed entry is dropped, the rest stay (tighten-only: nothing bad is ever kept or named).
		}
	}
	return hosts;
}

/** The note's word for `*` (open egress): the note lists what the file asked for, never the pattern itself. */
function askedHost(host: string): string {
	return host === "*" ? "any website" : host;
}

/**
 * What `permissions` becomes on import: the applied fields plus the notes. Websites are never copied — the note says
 * what the file asked for and that the owner turns them on in the bot's Websites settings. A connector whose server is
 * not configured here, or whose tools are all "off", is dropped (its own note); a surviving connector gets a note
 * naming the app and saying every action asks first.
 */
export function tightenTemplate(
	permissions: TemplatePermissions | undefined,
	defaults: ImportDefaults,
): TightenedTemplate {
	const notes: string[] = [];
	const out: TightenedTemplate = { notes };
	if (permissions === undefined) return out;

	if (permissions.mode !== undefined || permissions.computer !== undefined) {
		// The file's ask is never applied as written: the new bot gets the per-bot "ask" floor (its computer rule), and
		// the owner loosens afterwards only in that bot's own settings — never through a file.
		if (permissions.mode !== undefined)
			notes.push(
				permissions.mode === defaults.mode
					? `Approvals: the file's "${permissions.mode}" is what you already use.`
					: `Approvals: the file asked for "${permissions.mode}"; your "${defaults.mode}" setting stays.`,
			);
		if (permissions.computer !== undefined)
			notes.push(
				permissions.computer === defaults.computer
					? `Computer access: the file's "${permissions.computer}" is what you already use.`
					: `Computer access: the file asked for "${permissions.computer}"; your "${defaults.computer}" setting stays.`,
			);
	}

	if (permissions.allowHosts !== undefined) {
		const hosts = cleanAskedHosts(permissions.allowHosts);
		if (hosts.length > 0)
			notes.push(
				`Websites it asked for: ${hosts.map(askedHost).join(", ")} — turn them on in the bot's Websites settings.`,
			);
	}

	if (permissions.connectors !== undefined) {
		const servers = new Set(defaults.servers);
		const connectors: ConnectorRecord[] = [];
		for (const entry of permissions.connectors) {
			// A file may repeat a server; the record list rejects duplicates, so the later entries drop.
			if (connectors.some((saved) => saved.server === entry.server)) continue;
			if (!servers.has(entry.server)) {
				notes.push(`${entry.server} isn't connected here — dropped.`);
				continue;
			}
			const { connector, lowered } = tightenConnector(entry);
			if (Object.values(connector.tools).every((mode) => mode === "off")) {
				notes.push(`${entry.server}: every tool was set to never — dropped.`);
				continue;
			}
			connectors.push(connector);
			const earned = [`Can use your ${entry.server}; every action asks first.`];
			if (lowered.length > 0)
				earned.push(`${entry.server}: tools that were always allowed now ask each time.`);
			notes.push(...earned);
			if (out.connectorNotes === undefined) out.connectorNotes = {};
			out.connectorNotes[entry.server] = earned;
		}
		if (connectors.length > 0) out.connectors = connectors;
	}

	if (permissions.responsibility !== undefined) out.responsibility = permissions.responsibility;
	return out;
}
