// `POST /api/templates/import` (docs/share-plan.md D5, D12, D13, slice S1): one template file becomes one bot. The file's
// text, look and notes are all the bot gets — `allowHosts: []` (no websites of its own: the file's sites are only named
// in the notes, and the owner turns them on in the bot's Websites settings), a per-bot "ask" floor on computer access,
// no routines, no chat history, and a fresh address. Nothing here trusts the client: the server re-parses the template
// the way the dialog did, and any hostile input is a 4xx, never a 500.
//
// Body: `{ template: <the file's JSON>, name?: string, source?, origin? }` — the template itself under `template`, plus
// an optional new name for the bot (the dialog's "Name your bot" field; absent = the template's own name). 413 over
// 64 KiB, 400 with `{ error, reason }` for a file that is not a usable template, 409 for a name or address already
// taken. Connectors are resolved BEFORE the bot exists — a bad one is dropped with a note, never a 502 + orphan bot.
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { type BotTemplate, parseTemplate } from "../core/bot-template.ts";
import {
	BotNameTakenError,
	type BotProvenance,
	botBySlug,
	createBot,
	LeftoverFilesError,
} from "../core/bots.ts";
import { DEFAULT_ACCOUNT } from "../core/connector-vault.ts";
import { ConnectorNeedsCredentialError, ConnectorNeedsReconnectError } from "../core/connectors.ts";
import { type ConnectorRecord, validateConnectorList } from "../core/connectors-store.ts";
import type { BotHarness } from "../core/harness.ts";
import { BotMemoryDoc } from "../core/memory.ts";
import { readPermissions } from "../core/permissions-store.ts";
import { tightenTemplate } from "../core/template-tighten.ts";
import { type ApiResult, botDto, MAX_NAME_CHARS } from "./api.ts";
import { applyBotConnectors } from "./connectors-api.ts";
import { HttpError } from "./http.ts";

/** The `name` field: trimmed, 1–`MAX_NAME_CHARS` (the same words as creating a bot). */
function wantedName(body: Record<string, unknown>): string | undefined {
	const value = body.name;
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw new HttpError(400, '"name" must be a string');
	const trimmed = value.trim();
	if (trimmed === "") throw new HttpError(400, '"name" must not be empty');
	if (trimmed.length > MAX_NAME_CHARS)
		throw new HttpError(400, `"name" is longer than ${MAX_NAME_CHARS} characters`);
	return trimmed;
}

/**
 * Inside the creating commit: the bot's notes are exactly the template's memories, in order, ids `b1…` and `task: 0`
 * (no `memory` tool task made them), so a crash leaves either the whole bot or nothing.
 */
async function seedNotes(
	template: BotTemplate,
	at: number,
	tx: Tx,
	conversationId: ConversationId,
): Promise<void> {
	const doc = await tx.doc(BotMemoryDoc, conversationId);
	doc.notes = template.memories.map((memory, index) => ({
		id: `b${index + 1}`,
		text: memory.text,
		at,
		task: 0,
	}));
	doc.next = template.memories.length + 1;
}

/** An `origin` has a home only behind it: 256 characters at most. */
const PROVENANCE_ORIGIN_MAX = 256;

/**
 * Where the import came from, recorded on the bot (`BotRecord.provenance`): `source` is "link" or "file" (anything
 * else becomes "file"), `origin` — only ever for a link — the http(s) origin the browser sent when a link page handed
 * the file over (anything else, including `javascript:`, is dropped), and `verified` always `false` — the server sets
 * it, a request can never supply it.
 */
function importProvenance(body: Record<string, unknown>, at: number): BotProvenance {
	const source = body.source === "link" ? "link" : "file";
	let origin: string | undefined;
	if (
		source === "link" &&
		typeof body.origin === "string" &&
		body.origin.length <= PROVENANCE_ORIGIN_MAX
	) {
		try {
			const url = new URL(body.origin);
			if (url.protocol === "http:" || url.protocol === "https:") origin = url.origin;
		} catch {
			// Not a URL: dropped, never a refusal.
		}
	}
	return { source, ...(origin ? { origin } : {}), importedAt: at, verified: false };
}

/**
 * The clamped connector list made real BEFORE the bot exists: each entry's tools are kept only when the server
 * actually lists them, name collisions (`a-b`/`a_b` normalize to one tool; two servers sharing an MCP namespace) drop
 * the later connector, and a server that cannot be reached drops its connector — every drop with a note, never a
 * failed import or an orphan bot. A missing credential keeps the record (the owner fills the vault entry afterwards;
 * install fails closed until then).
 */
async function importableConnectors(
	bot: BotHarness,
	connectors: readonly ConnectorRecord[],
): Promise<{ records: ConnectorRecord[]; notes: string[] }> {
	const records: ConnectorRecord[] = [];
	const notes: string[] = [];
	for (const connector of connectors) {
		try {
			// `validateConnectorList` refuses the pair when `connector` collides with an accepted one (or inside itself).
			validateConnectorList([...records, connector]);
		} catch {
			notes.push(
				`${connector.server}: its name or a tool's name collides with another connector — dropped.`,
			);
			continue;
		}
		let listed: readonly { name: string }[];
		try {
			listed = await bot.connectors.catalog(connector.server, DEFAULT_ACCOUNT);
		} catch (error) {
			// An app nobody is signed in to (never, or since a Disconnect) is never pre-wired by a file: the record is dropped, so
			// a later Connect lights no imported bot up (docs/app-catalog-design.md §2: connecting enables nothing for a bot).
			// Checked first: it is a `ConnectorNeedsCredentialError` too.
			if (error instanceof ConnectorNeedsReconnectError) {
				notes.push(
					`${connector.server} is not signed in — dropped. Connect the app first, then add it to this bot.`,
				);
				continue;
			}
			if (error instanceof ConnectorNeedsCredentialError) {
				// Tools cannot be listed without the credential, so names are taken as the file gave them: a tool the
				// server does not have is simply never callable, and it is gated "ask each time" anyway.
				records.push(connector);
				continue;
			}
			notes.push(`${connector.server} could not be reached — dropped.`);
			continue;
		}
		const names = new Set(listed.map((tool) => tool.name));
		const tools = Object.fromEntries(
			Object.entries(connector.tools).filter(([tool]) => names.has(tool)),
		);
		const gone = Object.keys(connector.tools).filter((tool) => !names.has(tool));
		if (gone.length > 0)
			notes.push(`${connector.server} has no tools named ${gone.join(", ")} — dropped.`);
		if (Object.keys(tools).length > 0) records.push({ server: connector.server, tools });
	}
	return { records, notes };
}

/**
 * `POST /api/templates/import { template, name?, source?, origin? }`: create a bot from a template file
 * (docs/share-plan.md D12, D13, tighten-only import). The role is the file's instructions (the card rule is added by
 * `createBot`), the avatar its look, the notes its memories (`task: 0`), the websites NONE of the file's — the bot
 * starts with `allowHosts: []` and the notes say what the file asked for — and the connectors clamped to "ask each
 * time", resolved before the bot exists (`template-tighten.ts`). The bot's `computer` rule starts at "ask" — the
 * per-bot floor an unverified import carries, lifted only by the owner loosening that bot in its settings — and the
 * record's `provenance` says where the file came from, `verified: false`. `mode` asks never apply: only Settings >
 * Permissions changes those. Returns `{ bot }` (201) with `permissionNotes` — the plain lines the dialog lists.
 */
export async function importTemplateApi(
	bot: BotHarness,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	// A body without `template` is simply not a template: the same 400 with its reason, never a 500.
	const parsed = parseTemplate(body.template);
	if (!parsed.ok) return { status: 400, json: { error: parsed.message, reason: parsed.reason } };
	const template = parsed.template;
	const name = wantedName(body) ?? template.name;
	const at = bot.now();
	// Tighten-only: the file's permission-bearing fields are clamped against the owner's own settings
	// (`template-tighten.ts`), so the import can never widen what the new bot may do.
	const saved = await readPermissions(bot.harness);
	const tightened = tightenTemplate(template.permissions, {
		mode: saved.mode,
		computer: saved.computer,
		servers: bot.connectors.servers().map((server) => server.name),
	});
	// Resolve connectors BEFORE the bot exists, and keep the connector queue held through the install: a server removed
	// mid-import can never leave `connectorRecords` naming it after the bot is created — a bad connector is a dropped
	// record and a note, never a 502 + orphan bot.
	let notes: string[] = [];
	try {
		const created = await bot.connectors.exclusive(async () => {
			let records: ConnectorRecord[] = [];
			const droppedNotes: string[] = [];
			if (tightened.connectors !== undefined) {
				const resolved = await importableConnectors(bot, tightened.connectors);
				records = resolved.records;
				droppedNotes.push(...resolved.notes);
			}
			const { bot: created } = await createBot(bot.harness, {
				name,
				role: template.instructions,
				dataDir: bot.dataDir,
				// An imported bot starts with no websites of its own: the file's list lives only in the notes.
				allowHosts: [],
				// The unverified floor: computer access asks each time until the owner loosens THIS bot in its settings.
				computer: "ask",
				...(template.avatar ? { avatar: template.avatar } : {}),
				...(tightened.responsibility ? { responsibility: tightened.responsibility } : {}),
				provenance: importProvenance(body, at),
				seed: (tx, conversationId) => seedNotes(template, at, tx, conversationId),
			});
			// Install one record at a time, accumulating the survivors: a connector that cannot be set up is dropped with
			// a note — never a 502 over a bot that already exists.
			const applied: ConnectorRecord[] = [];
			for (const record of records) {
				try {
					await applyBotConnectors(bot, created.slug, [...applied, record]);
					applied.push(record);
				} catch {
					droppedNotes.push(`${record.server} could not be set up — dropped.`);
				}
			}
			// A connector that never made it loses its "Can use your …" lines: the notes never contradict a "dropped".
			const deadLines = new Set(
				(tightened.connectors ?? [])
					.filter((candidate) => !applied.some((kept) => kept.server === candidate.server))
					.flatMap((candidate) => tightened.connectorNotes?.[candidate.server] ?? []),
			);
			notes = [...tightened.notes.filter((line) => !deadLines.has(line)), ...droppedNotes];
			return created;
		});
		// `created` predates the connector install: the DTO is built from the record as stored now.
		const current = (await botBySlug(bot.harness, created.slug)) ?? created;
		const record = (await botDto(bot, current)) as Record<string, unknown>;
		if (notes.length > 0) record.permissionNotes = notes;
		return { status: 201, json: { bot: record } };
	} catch (error) {
		// The same refusals as creating a bot by hand: a name another bot shows, or files of an earlier one in the way.
		if (error instanceof BotNameTakenError || error instanceof LeftoverFilesError)
			throw new HttpError(409, error.message);
		throw error;
	}
}
