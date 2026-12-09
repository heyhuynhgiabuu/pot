// Jobs S4 B1: owner-only safe routine grants, revalidated at both gate consumers.
import { isIP } from "node:net";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, DocumentReader } from "@earendil-works/pi-durable";
import { JobMetaDoc } from "./job-store.ts";
import { readRoutine } from "./routine-store.ts";

/** The only actions an owner can allow a routine in advance. */
export type Preauth = { kind: "computer"; command: string } | { kind: "web-get"; host: string };
const forbidden = new Set(";&|><`$()\\{}#~?[]*'\"");
const flags: Record<string, { short: string; long: readonly string[] }> = {
	ls: {
		short: "aAbBcCdFghHilLnpqQrRstUuvx1",
		long: [
			"--all",
			"--almost-all",
			"--directory",
			"--human-readable",
			"--recursive",
			"--size",
			"--color",
			"--classify",
		],
	},
	cat: {
		short: "AbEnstTuv",
		long: [
			"--number",
			"--number-nonblank",
			"--show-all",
			"--show-ends",
			"--show-tabs",
			"--squeeze-blank",
		],
	},
	head: { short: "cnqv", long: ["--bytes", "--lines", "--quiet", "--silent", "--verbose"] },
	tail: { short: "cnqv", long: ["--bytes", "--lines", "--quiet", "--silent", "--verbose"] },
	grep: {
		short: "EFGivwnHhcoqsxrlLbefmABCR",
		long: [
			"--extended-regexp",
			"--fixed-strings",
			"--ignore-case",
			"--line-number",
			"--with-filename",
			"--no-filename",
			"--count",
			"--only-matching",
			"--quiet",
			"--recursive",
			"--regexp",
			"--file",
			"--max-count",
			"--before-context",
			"--after-context",
			"--context",
		],
	},
	wc: { short: "clmwL", long: ["--bytes", "--chars", "--lines", "--words", "--max-line-length"] },
	stat: {
		short: "cftL",
		long: ["--format", "--file-system", "--terse", "--dereference", "--printf"],
	},
	du: {
		short: "ahskmcdLx",
		long: [
			"--all",
			"--human-readable",
			"--summarize",
			"--max-depth",
			"--total",
			"--one-file-system",
		],
	},
	df: {
		short: "ahikmPT",
		long: ["--all", "--human-readable", "--inodes", "--print-type", "--total"],
	},
	pwd: { short: "LP", long: ["--logical", "--physical"] },
	date: { short: "uRId", long: ["--utc", "--universal", "--rfc-email", "--iso-8601", "--date"] },
	file: {
		short: "bikLNh",
		long: [
			"--brief",
			"--mime",
			"--mime-type",
			"--mime-encoding",
			"--keep-going",
			"--dereference",
			"--no-dereference",
			"--no-pad",
		],
	},
	diff: {
		short: "uqrsywaibB",
		long: [
			"--unified",
			"--brief",
			"--recursive",
			"--report-identical-files",
			"--side-by-side",
			"--ignore-all-space",
			"--ignore-space-change",
			"--ignore-case",
			"--ignore-blank-lines",
			"--text",
		],
	},
	"git status": {
		short: "sbz",
		long: ["--short", "--branch", "--porcelain", "--untracked-files", "--ignored", "--long"],
	},
	"git log": {
		short: "pn",
		long: [
			"--oneline",
			"--stat",
			"--name-only",
			"--name-status",
			"--max-count",
			"--since",
			"--until",
			"--date",
			"--format",
			"--pretty",
			"--no-decorate",
			"--decorate",
			"--all",
			"--no-merges",
			"--reverse",
			"--no-ext-diff",
			"--no-textconv",
		],
	},
	"git diff": {
		short: "pUwb",
		long: [
			"--stat",
			"--name-only",
			"--name-status",
			"--numstat",
			"--shortstat",
			"--summary",
			"--check",
			"--cached",
			"--staged",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
		],
	},
	"git show": {
		short: "pn",
		long: [
			"--stat",
			"--name-only",
			"--name-status",
			"--format",
			"--pretty",
			"--no-patch",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
		],
	},
};

/** Validate untrusted owner input without accepting grants for protected operations. */
export function validatePreauth(
	list: unknown,
): { ok: true; preauth: Preauth[] } | { ok: false; error: string } {
	if (!Array.isArray(list) || list.length > 10)
		return { ok: false, error: "Allow at most 10 actions in advance." };
	const preauth: Preauth[] = [];
	for (const value of list as unknown[]) {
		if (!value || typeof value !== "object")
			return { ok: false, error: "Unknown action to allow in advance." };
		const item = value as Record<string, unknown>;
		const { kind } = item;
		if (kind === "egress" || kind === "send")
			return {
				ok: false,
				error:
					"Sending data to a website always needs your approval; it cannot be allowed in advance.",
			};
		if (kind === "login" || kind === "vault")
			return {
				ok: false,
				error:
					"A bot's first use of a saved login always needs your approval; it cannot be allowed in advance.",
			};
		if (kind === "skill")
			return {
				ok: false,
				error: "Saving a skill always needs your approval; it cannot be allowed in advance.",
			};
		if (kind === "tool" || kind === "connector")
			return {
				ok: false,
				error:
					"Connected app actions that are set to Ask always need your approval; they cannot be allowed in advance.",
			};
		if (kind === "computer") {
			const command: unknown = item.command;
			if (typeof command !== "string" || !commandTokens(command))
				return {
					ok: false,
					error:
						"Allow only an exact read-only command, up to 200 characters, without shell metacharacters or parent-directory paths.",
				};
			preauth.push({ kind, command: command.trim() });
		} else if (kind === "web-get") {
			const host: unknown = item.host;
			if (
				typeof host !== "string" ||
				host.length > 253 ||
				host === "localhost" ||
				host.endsWith(".localhost") ||
				!host.includes(".") ||
				host.endsWith(".local") ||
				host.endsWith(".internal") ||
				isIP(host) ||
				!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(host) ||
				host.split(".").some((part) => part.length > 63)
			)
				return {
					ok: false,
					error: "Use a lowercase public website hostname, without a scheme, port or path.",
				};
			if (new URL(`https://${host}`).hostname !== host)
				return { ok: false, error: "Use a lowercase public website hostname, not an IP address." };
			preauth.push({ kind, host });
		} else return { ok: false, error: "Unknown action to allow in advance." };
	}
	return { ok: true, preauth };
}

/** Ignore invalid persisted grants rather than trusting the saved shape. */
export function safePreauths(stored: unknown): Preauth[] {
	if (!Array.isArray(stored) || stored.length > 10) return [];
	return stored.flatMap((item) => {
		const result = validatePreauth([item]);
		return result.ok ? result.preauth : [];
	});
}

/** Load safe owner grants only for an attributed routine job child. */
export async function routinePreauths(
	reader: DocumentReader,
	child: ConversationId,
): Promise<Preauth[]> {
	const meta = await reader.snapshot(JobMetaDoc, child, BACKGROUND_CONTEXT);
	if (!meta?.jobId || meta.kind !== "routine" || !meta.routineId) return [];
	return safePreauths(
		(await readRoutine(reader, meta.parentConversation as ConversationId, meta.routineId))?.preauth,
	);
}

/** Match identical safe token lists; no shell expansion or additional arguments are authorized. */
export function matchesCommand(pattern: string, command: string): boolean {
	const expected = commandTokens(pattern);
	const actual = commandTokens(command);
	return (
		!!expected &&
		!!actual &&
		expected.length === actual.length &&
		expected.every((word, i) => word === actual[i])
	);
}

function commandTokens(command: string): string[] | undefined {
	if (
		!command.trim() ||
		command.length > 200 ||
		/[^\x20-\x7e]/.test(command) ||
		[...command].some((char) => forbidden.has(char))
	)
		return undefined;
	const words = command.trim().split(/ +/);
	if (words.some((word) => word.split(/[=/]/).includes(".."))) return undefined;
	const git = words[0] === "git";
	const verb = git ? words.slice(0, 2).join(" ") : words[0];
	const allowed = verb && Object.hasOwn(flags, verb) ? flags[verb] : undefined;
	if (!allowed) return undefined;
	for (const word of words.slice(git ? 2 : 1)) {
		if (!word.startsWith("-") || word === "-" || word === "--") continue;
		if (word.startsWith("--")) {
			const eq = word.indexOf("=");
			const flag = eq === -1 ? word : word.slice(0, eq);
			if (!allowed.long.includes(flag)) return undefined;
		} else if (![...word.slice(1)].every((letter) => allowed.short.includes(letter)))
			return undefined;
	}
	return words;
}
