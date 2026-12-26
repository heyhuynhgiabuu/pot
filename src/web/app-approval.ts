// Connected-app approval presentation (PR2): plain words and safe details from stored argument previews.

import {
	connectorAppLabel,
	connectorSubject,
	knownConnectorAction,
} from "../core/connector-words.ts";
import {
	argsOutboundSensitive,
	detectOutboundSensitive,
	redactOutboundArgs,
} from "../core/outbound-pii.ts";
import { argsLookLikeSecret, looksLikeSecret, redactSecretArgs } from "../core/secret-guard.ts";
import { presetByServerName } from "../shared/connector-presets.ts";

/** The server's approval copy: the phrase after "Allow <bot> to", and an optional safe description. */
export type AppApproval = {
	action: string;
	summary?: string;
};

/** Project a tool card without reading raw calls, untruncating previews, or changing stored approvals. */
export function appApproval(
	server: string,
	tool: string,
	preview: string,
	surface: "card" | "history" = "card",
): { appApproval: AppApproval; pathPreview: string } {
	const { args, text, complete } = previewForCard(preview, surface);
	const app = presetByServerName(server) ? connectorAppLabel(server) : undefined;
	const action =
		app === undefined ? undefined : knownConnectorAction(server, tool, complete ? args : undefined);
	if (app === undefined || action === undefined) {
		return {
			appApproval: { action: app === undefined ? "use a connected app" : `use ${app}` },
			pathPreview: text,
		};
	}
	const { verb, object, batch } = action;
	const target = batch?.singular ?? object;
	const words =
		verb === "read"
			? `look up ${object} information`
			: batch === undefined || batch.count === 1
				? `${verb} ${/^[aeiou]/i.test(target) ? "an" : "a"} ${target}`
				: `${verb} ${batch.count === undefined ? "" : `${batch.count} `}${batch.plural}`;
	const summary = requestSummary(server, tool, args, batch?.count === 1, complete);
	return {
		appApproval: { action: `${words} in ${app}`, ...(summary ? { summary } : {}) },
		pathPreview: text,
	};
}

function previewForCard(
	text: string,
	surface: "card" | "history",
): { args?: unknown; text: string; complete?: true } {
	if (/^\[redacted: arguments look like [^\]]+\]$/.test(text)) return { text };
	try {
		const args: unknown = JSON.parse(text);
		if (argsLookLikeSecret(args) || looksLikeSecret(text) || hasCredentialField(args))
			return { args: redactSecretArgs(args), text: "", complete: true };
		if (argsOutboundSensitive(args) || detectOutboundSensitive(text))
			return { args: redactOutboundArgs(args), text: "", complete: true };
		return { args, text: surface === "history" ? text : "", complete: true };
	} catch {
		return { args: completeFields(text), text: "" };
	}
}

function completeFields(text: string): unknown {
	if (!text.startsWith("{ ") || !text.endsWith(" }")) return undefined;
	// argsPreview separates top-level fields with a space after both punctuation marks; nested JSON is compact.
	const pairs = text.slice(2, -2).split(/, (?="(?:[^"\\]|\\.)*": )/);
	const complete: Record<string, unknown> = Object.create(null);
	for (const pair of pairs) {
		try {
			Object.assign(complete, JSON.parse(`{${pair}}`));
		} catch {
			if (!/… \(\d+ more characters?\)$/.test(pair)) return undefined;
		}
	}
	return redactOutboundArgs(redactSecretArgs(complete));
}

function hasCredentialField(value: unknown): boolean {
	if (typeof value === "string") {
		return /[?&#](?:[^\s?&#=]*(?:token|secret|password|signature|api[_-]?key|credential)[^\s?&#=]*)=/i.test(
			value,
		);
	}
	if (value === null || typeof value !== "object") return false;
	return Object.entries(value).some(
		([key, child]) =>
			(/^(?:authorization|password|passwd|passcode|secret|credentials?|(?:api|private)[_-]?key|(?:access|auth|refresh)[_-]?token|token)$/i.test(
				key,
			) &&
				child !== "[redacted]") ||
			hasCredentialField(child),
	);
}

function requestSummary(
	server: string,
	tool: string,
	args: unknown,
	single: boolean,
	complete: true | undefined,
): string | undefined {
	if (server === "app-notion" && tool === "notion-create-pages") {
		const title = single ? safeSubject(server, tool, { pages: field(args, "pages") }) : undefined;
		const parent = field(args, "parent");
		const destination =
			parent === "memory"
				? "your personal memory"
				: typeof field(parent, "page_id") === "string"
					? "inside another Notion page"
					: typeof field(parent, "database_id") === "string"
						? "a Notion database"
						: typeof field(parent, "data_source_id") === "string"
							? "a Notion data source"
							: typeof field(parent, "teamspace_id") === "string"
								? "a Notion teamspace"
								: complete && parent === undefined && field(args, "creation_mode") === "draft"
									? "a private draft"
									: undefined;
		return [title && `Page title: “${title}”.`, destination && `Destination: ${destination}.`]
			.filter(Boolean)
			.join(" ");
	}
	if (single && server === "app-todoist" && (tool === "add-tasks" || tool === "update-tasks")) {
		const name = safeSubject(server, tool, { tasks: field(args, "tasks") });
		if (name) return `${tool === "update-tasks" ? "New task name" : "Task name"}: “${name}”.`;
	}
	if (tool === "notion-search" || tool === "search_issues" || tool === "search") {
		const query = safeSubject(server, tool, args);
		if (query) return `Search: “${query}”.`;
	}
}

function safeSubject(server: string, tool: string, args: unknown): string | undefined {
	const subject = connectorSubject(server, tool, args);
	return subject &&
		!looksLikeSecret(subject) &&
		!hasCredentialField(subject) &&
		!detectOutboundSensitive(subject)
		? subject
		: undefined;
}

function field(value: unknown, key: string): unknown {
	return value !== null && typeof value === "object"
		? Object.getOwnPropertyDescriptor(value, key)?.value
		: undefined;
}
