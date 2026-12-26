// Bot registry (M1a). A bot = one ownerless conversation.
//   - `pibot.bot`     session doc family keyed by slug: { slug, name, role, conversationId, createdAt, allowHosts }
//                     (v2 added `allowHosts`: the bot's own egress allowlist, null = inherit `PI_BOT_ALLOW_HOSTS`;
//                     M2.6 added the optional `pinnedAt` and `hidden` without a version bump: absent = not pinned / not hidden;
//                     the optional `avatar` { shape, color } likewise: absent = the browser derives it from the slug;
//                     the optional `avatarImage` (version of an uploaded picture, file `<dataDir>/avatars/<slug>.img`) likewise;
//                     the optional `roomConversations` { <room id>: conversation id } likewise: the bot's per-room conversations,
//                     absent = none, docs/room-conversations-plan.md; the optional `notify` (the bot's notification switch, M7b1,
//                     absent = off) likewise; the optional `pins` (workspace-relative library paths
//                     the user pinned, absent = none, docs/info-pane-plan.md slice 7a) likewise)
//   - `pibot.bots`    session doc, the family's index { slugs } (the public Session API cannot list family members)
//   - `pibot.primary` session doc { slug }: which bot holds the ROLE of primary bot (user decision 2026-11-19, "mỗi con
//                     bot có quyền được giữ vai trò là primary"). Its initial value is `pi`, so an install from before it
//                     is already right and needs no migration. The root conversation, the reserved address `pi` and the
//                     first-start seeding never move: pi-durable fixes a conversation's owner (bots.ts `ROOT_SLUG`).
//   - `pibot.binding` conversation doc { slug }: which bot a conversation belongs to
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
	Conversation,
	ConversationId,
	DocumentReader,
	Harness,
	ModelRef,
	Tx,
} from "@earendil-works/pi-durable";
import {
	AgentDoc,
	configure,
	defineDoc,
	defineDocFamily,
	LiveDoc,
} from "@earendil-works/pi-durable";
import { removeEgressDir } from "../sandbox/egress.ts";
import { validateAllowHosts } from "../sandbox/env.ts";
import { runStorage } from "../sandbox/run-folders.ts";
import { approvalIds, retireApprovals } from "./approval-store.ts";
import { AvatarImageError, type AvatarImageType, sniffAvatarImage } from "./avatar-image.ts";
import { CARD_RULE, ONBOARDING_ENTRY_KIND, ONBOARDING_INPUT, ONBOARDING_RULE } from "./cards.ts";
import { ConnectorNeedsCredentialError } from "./connectors.ts";
import {
	type ConnectorConversationChange,
	type ConnectorRecord,
	connectorChangePlans,
	connectorExtensionName,
	editConnectorsIn,
	parseConnectorRecord,
	validateConnectorList,
} from "./connectors-store.ts";
import type { BotHarness } from "./harness.ts";
import { hideJobTools, JobIndexDoc } from "./job-store.ts";
import { statLibraryFile } from "./library.ts";
import { type ComputerRule, isComputerRule, PermissionsDoc } from "./permissions-store.ts";
import { type BotResponsibility, parseResponsibility } from "./responsibility.ts";
import { removeFromRooms } from "./rooms-store.ts";
import { cancelRoutineTasks, OwnerDoc, RoutineIndexDoc, retireRoutines } from "./routine-store.ts";
import { removeShare } from "./share-store.ts";

const ctx = BACKGROUND_CONTEXT;

/** The reserved address of the first bot: the root conversation's owner, which never changes (user decision 2026-11-19). */
export const ROOT_SLUG = "pi";
/** The reserved address `pi` (the web's `RESERVED_ADDRESSES`, tests). The ROLE of primary bot is `primarySlug`, not this. */
export const PRIMARY_SLUG = ROOT_SLUG;
/** What a bot's role becomes when it hands the role of primary bot on untouched (`DEFAULT_PRIMARY_ROLE`). */
function demotedRole(name: string, slug: string): string {
	return `You are ${shownName(name, slug)}, a capable, concise AI teammate.`;
}
/** Longest "what it does" text a bot may have (the web API's create and patch share it). */
export const BOT_ROLE_MAX = 4_000;
/** What a bot created without a role does until the user says more: plain words, no "role" jargon. */
export function starterRole(name: string): string {
	return `You are ${name}, a new teammate. You help with anything until told otherwise.`;
}
/**
 * The conversation's standing instructions for a role: the role, then the card rule (every bot may offer choices, and
 * propose a new role), and for a bot created without a role the onboarding paragraph. The registry keeps the plain role.
 */
export function botInstructions(role: string, options: { onboarding?: boolean } = {}): string {
	return [role, CARD_RULE, ...(options.onboarding ? [ONBOARDING_RULE] : [])].join("\n\n");
}
/**
 * What a bot's conversation carries as `instructions` after a role change: the primary bot keeps the plain role (its
 * prompt is built in lead.ts); the others add the card rule. The 1:1 and the room conversations share this rule. The
 * pointer is read inside `tx`, in the same commit that writes the instructions: a swap that commits first is honoured.
 */
async function instructionsFor(tx: Tx, slug: string, role: string): Promise<string> {
	return (await primarySlugIn(tx)) === slug ? role : botInstructions(role);
}
export const DEFAULT_PRIMARY_ROLE =
	"You are Pi Bot, the user's primary AI teammate: a capable, concise general-purpose assistant.";
/** The first bot's name on a new install. */
const PRIMARY_NAME = "Pi Bot";
/** The first bot's look when it has none: a white circle (web/src/avatar.ts `PRIMARY_AVATAR`). */
const SEEDED_AVATAR: BotAvatar = { shape: "circle", color: 0 };
/** Name and role the primary bot had before the "Pi Bot" rename; `migratePrimaryBot` replaces exactly these. */
const OLD_PRIMARY_NAME = "Pi";
const OLD_PRIMARY_ROLE =
	"You are Pi, the user's primary AI teammate: a capable, concise general-purpose assistant.";
/** `/bot new`, `/bot hosts`, `/bot delete` and `/bot rename` are CLI subcommands: a bot with that slug could not be switched to. */
export const RESERVED_SLUGS = ["new", "hosts", "delete", "rename"];
const SLUG_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * Where a bot came from when a template import made it (docs/share-plan.md, tighten-only import): `source` is how the
 * file arrived (a published link or a chosen file), `origin` the http(s) origin the link came through when the
 * browser saw one, `importedAt` the time, `verified` always `false` — nothing verifies a template's claims. Written
 * once at create; nothing after an import may set it, and only the owner can loosen what the import tightened.
 */
export type BotProvenance = {
	source: "link" | "file";
	origin?: string;
	importedAt: number;
	verified: false;
};

export type BotRecord = {
	slug: string;
	name: string;
	role: string;
	/** Owner-set standing goal and boundaries; additive, never an approval grant. */
	responsibility?: BotResponsibility;
	conversationId: ConversationId;
	/** Epoch milliseconds. */
	createdAt: number;
	/** The bot's own egress allowlist (`[]` = no egress); undefined = inherit the global `PI_BOT_ALLOW_HOSTS`. */
	allowHosts: string[] | undefined;
	/**
	 * The bot's own Computer rule (bash/write/edit): the stricter of this and the owner's global rule applies, and a
	 * per-bot "ask" is a floor the global `allow-all` cannot lift — a card is raised every time. Absent = follow the
	 * global rule. Template imports set "ask": an unverified bot only loosens when the owner does it in that bot's
	 * settings (PATCH `computer`), never through the file or a global loosening.
	 */
	computer?: ComputerRule;
	/** Epoch ms when the user pinned the bot in the sidebar; absent = not pinned. Never set on the primary bot. */
	pinnedAt?: number;
	/** The user hid the bot from the sidebar's status sections (UI only: it still works); absent = shown. */
	hidden?: boolean;
	/**
	 * The avatar the user chose when creating the bot (New bot dialog): a blob shape and a colour. Absent = the browser
	 * derives the look from the slug as before (old bots, the primary bot, CLI-created bots); never migrated.
	 */
	avatar?: BotAvatar;
	/**
	 * Version of the picture the user uploaded as the avatar (the first 16 base64url characters of the SHA-256 of the
	 * stored bytes, `<dataDir>/avatars/<slug>.img`); it wins over `avatar` in the UI. Absent = no picture (old bots).
	 * The file is served only while this is set, so a leftover file is never shown. Cleared by a PATCH `avatar` and by delete.
	 */
	avatarImage?: string;
	/**
	 * The library files (`<dataDir>/workspace/<slug>`) the user pinned, workspace-relative with "/" separators, in the
	 * order they were pinned (info pane slice 7a). Additive: absent = no pins. A pin may name a file that is gone since
	 * (the bot deleted it): the library list simply does not show it, and it shows again if the file returns.
	 */
	pins?: string[];
	/** The bot's notification switch (M7b1, docs/m7-design.md): `true` = tell the owner when it needs them. Absent = off. */
	notify?: boolean;
	/**
	 * The conversations this bot runs group-chat turns in, by room id (one per room it was asked in; rooms.ts creates
	 * them lazily). Each is bound to the bot like its own conversation and carries a copy of its instructions and model,
	 * which `updateBot` and `setBotModel` keep in sync. Absent = none (old bots); never migrated.
	 */
	roomConversations?: Record<string, ConversationId>;
	/**
	 * The MCP connectors this bot may use, with the owner's per-tool setting (docs/connectors-design.md decision A, slice
	 * 2): `tools` maps a server's own tool name to "read" (no approval), "write" (one approval per distinct call) or
	 * "off" (not offered). Additive like `pins`/`avatar`: absent = none, and an old record needs no migration. What the
	 * conversations SELECT is in their `pi.agent`; this field is the record the gate trusts (decision D2/D4).
	 */
	connectors?: ConnectorRecord[];
	/**
	 * The role a bot had just before a role card was applied, keyed by the card's entry id (as a string): what the card
	 * shows as "What it did before" survives a reload and a later edit in About. Absent = none; at most `ROLE_BEFORE_MAX`.
	 */
	roleBefore?: Record<string, string>;
	/** Set at create when a template import made the bot; absent for every other bot, never migrated. */
	provenance?: BotProvenance;
	/** Optional default model for background jobs and routines started by this bot; absent = same as bot model. */
	jobModel?: { provider: string; modelId: string };
};

/** How many applied role cards keep their old role (the newest ones). */
// Each kept role can be up to BOT_ROLE_MAX characters and rides on every bot DTO, so keep only the last few cards.
// The card id is not checked against the transcript: only the owner can PATCH, the same power as editing the role.
const ROLE_BEFORE_MAX = 5;

/** A stored avatar: `shape` ∈ `AVATAR_SHAPES`, `color` = an index 0…`AVATAR_COLORS - 1` of the web palette. */
export type BotAvatar = { shape: string; color: number };

/** The blob shapes the New bot dialog offers, in its order. A copy of `AVATAR_SHAPES` in web/src/avatar.ts (a test keeps them equal). */
export const AVATAR_SHAPES: readonly string[] = [
	"circle",
	"blob",
	"diamond",
	"clover",
	"cloud",
	"heart",
	"flower",
	"egg",
	"jellyfish",
	"burst",
	"gear",
	"fluffy",
];
/** The size of the colour palette (web/src/avatar.ts `AVATAR_PALETTE`). */
export const AVATAR_COLORS = 12;

/** A stored avatar that names no shipped shape or colour. */
export class BotAvatarError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BotAvatarError";
	}
}

/** `value` as a `BotAvatar`, or a `BotAvatarError` (a shape not in `AVATAR_SHAPES`, a colour not an integer in 0…11). */
export function parseAvatar(value: unknown): BotAvatar {
	const avatar = value as Partial<BotAvatar> | null;
	if (typeof avatar !== "object" || avatar === null || Array.isArray(avatar))
		throw new BotAvatarError('"avatar" must be { shape, color }');
	const { shape, color } = avatar;
	if (typeof shape !== "string" || !AVATAR_SHAPES.includes(shape))
		throw new BotAvatarError(`invalid avatar shape: use one of ${AVATAR_SHAPES.join(", ")}`);
	if (typeof color !== "number" || !Number.isInteger(color) || color < 0 || color >= AVATAR_COLORS)
		throw new BotAvatarError(
			`invalid avatar color: use a whole number from 0 to ${AVATAR_COLORS - 1}`,
		);
	return { shape, color };
}

/** Longest bot name (characters); the same number as the web API's `MAX_NAME_CHARS` and the New bot form. */
export const BOT_NAME_MAX = 120;

/** What the registry stores: strict JSON has no `undefined`, so "inherit" is `null`. */
type BotDocValue = Omit<BotRecord, "allowHosts"> & { allowHosts: string[] | null };

/** Compile-time exhaustiveness table: every `BotDocValue` field must be explicitly kept, reset, or deleted in `deleteLocked`. */
const _BOT_DOC_DELETE_POLICY: Record<keyof BotDocValue, "keep" | "reset" | "delete"> = {
	slug: "keep",
	name: "reset",
	role: "reset",
	responsibility: "delete",
	conversationId: "reset",
	createdAt: "reset",
	allowHosts: "reset",
	computer: "delete",
	pinnedAt: "delete",
	hidden: "delete",
	avatar: "delete",
	avatarImage: "delete",
	pins: "delete",
	notify: "delete",
	roomConversations: "delete",
	connectors: "delete",
	roleBefore: "delete",
	provenance: "delete",
	jobModel: "delete",
};
void _BOT_DOC_DELETE_POLICY;

type Binding = { slug: string };
type BotIndex = { slugs: string[] };

/** Slugs of all registered bots, written in the same commit as each registry member. */
const BotIndexDoc = defineDoc<BotIndex>({
	kind: "pibot.bots",
	version: 1,
	scope: "session",
	initial: () => ({ slugs: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

type Primary = { slug: string };

/**
 * Which bot holds the role of primary bot. A session doc like `pibot.bots`; `initial` is `pi`, so an install written by
 * the code before this doc reads the same value it always behaved as (no migration).
 */
export const PrimaryDoc = defineDoc<Primary>({
	kind: "pibot.primary",
	version: 1,
	scope: "session",
	initial: () => ({ slug: ROOT_SLUG }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

/** Which bot holds the role of primary bot: the stored pointer, or `pi` when the doc was never written. */
export async function primarySlug(read: DocumentReader): Promise<string> {
	const stored = await read.snapshot(PrimaryDoc, ctx);
	return stored?.slug ?? ROOT_SLUG;
}

/** Inside `tx`: the pointer, read in the same commit as the write that depends on it (`agent.ts` header). */
export async function primarySlugIn(tx: Tx): Promise<string> {
	return (await tx.doc(PrimaryDoc)).slug || ROOT_SLUG;
}

type Order = { slugs: string[] };

/**
 * The sidebar's manual order (docs/grok-parity-plan.md §8): the full order of ALL non-primary bots, pinned and unpinned
 * together, as one array. Absent (or empty) = no manual order yet: `effectiveOrder` falls back to pins and creation time
 * and nothing is written on read. The first write (a move) stores the whole effective order, so a stored array is
 * complete; create and delete keep it so. The primary's slug never enters it. A session doc like `pibot.primary`.
 */
export const OrderDoc = defineDoc<Order>({
	kind: "pibot.order",
	version: 1,
	scope: "session",
	initial: () => ({ slugs: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

/** What the order needs to know about a bot (a `BotRecord` fits). */
export type OrderRecord = { slug: string; createdAt: number; pinnedAt?: number };

/**
 * The sidebar order, pure: the stored `orderSlugs` (live bots only, in array order), then the bots it does not name —
 * pinned by `pinnedAt` ascending, unpinned by `createdAt` descending (new bots on top). `primary` is dropped. A slug that
 * is not in `records` (deleted) or repeated is skipped. Hidden bots are ordinary members: hiding keeps the slot.
 *
 * Two bots made or pinned in the same millisecond tie on the clock; `records` (registry order = creation order, as
 * `listBots` and `orderMembers` return it) breaks the tie, so the order never depends on how fast the machine was.
 */
export function effectiveOrder(
	records: readonly OrderRecord[],
	orderSlugs: readonly string[],
	primary: string = ROOT_SLUG,
): string[] {
	const live = new Map<string, OrderRecord>();
	const registered = new Map<string, number>();
	records.forEach((record, at) => {
		if (record.slug === primary) return;
		live.set(record.slug, record);
		registered.set(record.slug, at);
	});
	const position = (record: OrderRecord): number => registered.get(record.slug) ?? 0;
	const out: string[] = [];
	const seen = new Set<string>();
	for (const slug of orderSlugs) {
		if (!live.has(slug) || seen.has(slug)) continue;
		seen.add(slug);
		out.push(slug);
	}
	const missing = [...live.values()].filter((record) => !seen.has(record.slug));
	const pinnedOf = (record: OrderRecord) =>
		typeof record.pinnedAt === "number" && record.pinnedAt > 0;
	const pinned = missing
		.filter(pinnedOf)
		.sort(
			(a, b) =>
				(a.pinnedAt ?? 0) - (b.pinnedAt ?? 0) ||
				a.createdAt - b.createdAt ||
				position(a) - position(b),
		);
	// Newest first; a tie on the clock (two bots made in one millisecond) is read from the registry: the later entry was
	// created later, so it goes on top — the same "new bots on top" rule, without depending on the clock's resolution.
	const rest = missing
		.filter((record) => !pinnedOf(record))
		.sort((a, b) => b.createdAt - a.createdAt || position(b) - position(a));
	for (const record of [...pinned, ...rest]) out.push(record.slug);
	return out;
}

/** The effective order of all registered bots now (a committed read; `effectiveOrder` over the registry and the doc). */
export async function botOrder(read: DocumentReader, records?: BotRecord[]): Promise<string[]> {
	const stored = await read.snapshot(OrderDoc, ctx);
	return effectiveOrder(
		records ?? (await listBots(read)),
		stored?.slugs ?? [],
		await primarySlug(read),
	);
}

/** A move the order refuses: the `before` slug is the primary, hidden, itself, or in the other group; or the mover is hidden. */
export class BotOrderError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BotOrderError";
	}
}

type Group = "pinned" | "unpinned" | "hidden";

/**
 * Pure placement (plan §8 item 2): `slug` moves inside `order` into `target` group. `before` = a bot of that group to sit
 * before; `null` = the end of the group; a `before` that is not a registered bot (vanished) = the end too; `top` = the top
 * of the group (what menu Unpin does). `groups` has every registered non-primary bot. Throws `BotOrderError` for the
 * primary, a hidden bot, the mover itself, or a bot of the other group as `before`.
 * "End of pinned" = just after the last pinned bot (no pinned bot: before the first unpinned one); "end of unpinned" =
 * the end of the array. Written against group membership, not array contiguity: an unhidden bot keeps its old slot, so
 * the groups may interleave a little.
 */
export function placeInOrder(
	order: readonly string[],
	groups: ReadonlyMap<string, Group>,
	slug: string,
	target: "pinned" | "unpinned",
	where: { before?: string | null; top?: boolean },
	primary: string,
): string[] {
	const rest = order.filter((other) => other !== slug);
	const end = (): number => {
		if (target === "unpinned") return rest.length;
		let last = -1;
		rest.forEach((other, at) => {
			if (groups.get(other) === "pinned") last = at;
		});
		if (last >= 0) return last + 1;
		const firstUnpinned = rest.findIndex((other) => groups.get(other) === "unpinned");
		return firstUnpinned >= 0 ? firstUnpinned : rest.length;
	};
	let at: number;
	if (typeof where.before === "string") {
		const before = where.before;
		if (before === slug) throw new BotOrderError("A bot cannot be placed before itself.");
		if (before === primary)
			throw new BotOrderError("Nothing can be placed before the primary bot.");
		const group = groups.get(before);
		if (group === undefined)
			at = end(); // vanished: the end of the group
		else if (group === "hidden") throw new BotOrderError("A hidden bot is not a drop target.");
		else if (group !== target) throw new BotOrderError(`"before" is not in the ${target} group.`);
		else at = rest.indexOf(before);
		if (at < 0) at = end();
	} else if (where.top) {
		const first = rest.findIndex((other) => groups.get(other) === target);
		at = first >= 0 ? first : end();
	} else at = end();
	rest.splice(at, 0, slug);
	return rest;
}

/** Inside `tx`: every registered bot as the order sees it, in registry order. */
async function orderMembers(tx: Tx): Promise<(OrderRecord & { hidden: boolean })[]> {
	const index = await tx.doc(BotIndexDoc);
	const members: (OrderRecord & { hidden: boolean })[] = [];
	for (const slug of index.slugs) {
		const entry = await tx.doc(BotDoc, slug, slug);
		if (entry.conversationId === 0) continue;
		members.push({
			slug,
			createdAt: entry.createdAt,
			...(typeof entry.pinnedAt === "number" ? { pinnedAt: entry.pinnedAt } : {}),
			hidden: entry.hidden === true,
		});
	}
	return members;
}

function groupOf(member: OrderRecord & { hidden: boolean }): Group {
	if (member.hidden) return "hidden";
	return typeof member.pinnedAt === "number" && member.pinnedAt > 0 ? "pinned" : "unpinned";
}

/** Replace the stored array's contents (a doc value is edited in place). */
function setOrder(order: Order, slugs: readonly string[]): void {
	order.slugs.splice(0, order.slugs.length, ...slugs);
}

/** The `pinnedAt` of every bot except `except`, inside `tx` (the sidebar's order, web/src/sidebar.ts). */
async function pinnedTimes(tx: Tx, except: string): Promise<number[]> {
	const index = await tx.doc(BotIndexDoc);
	const times: number[] = [];
	for (const slug of index.slugs) {
		if (slug === except) continue;
		const entry = await tx.doc(BotDoc, slug, slug);
		if (typeof entry.pinnedAt === "number" && entry.pinnedAt > 0) times.push(entry.pinnedAt);
	}
	return times;
}

/**
 * The `pinnedAt` that puts a bot first among the pinned ones: before the earliest other pin, and at least 1 (the
 * sidebar reads `pinnedAt ?? 0`, and a pin must stay > 0 to be a pin at all). `now` when nothing else is pinned.
 * Exported for `setPrimaryBot`'s order test (test/primary-bot.test.ts).
 */
export function firstPin(others: readonly number[], now = Date.now()): number {
	return others.length === 0 ? now : Math.max(1, Math.min(...others) - 1);
}

/** Registry: one session-scoped member per bot. `conversationId === 0` marks a member that was never written. */
const BotDoc = defineDocFamily<BotDocValue, string>({
	kind: "pibot.bot",
	// v2: `allowHosts`. defineDocFamily applies `migrate` when a stored member has an older version (pi-durable
	// documents.js materializeDocumentValue); a v1 member means "inherit the global allowlist".
	version: 2,
	migrate: (value, fromVersion) => {
		if (fromVersion === 1) return { ...value, allowHosts: null } as BotDocValue;
		throw new Error(`pibot.bot: cannot migrate from version ${fromVersion}`);
	},
	scope: "session",
	family: true,
	initial: (slug) => ({
		slug,
		name: "",
		role: "",
		conversationId: 0 as ConversationId,
		createdAt: 0,
		allowHosts: null,
	}),
	// Rarely written, tiny: a base every 16 deltas keeps replay short.
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

/** Conversation → bot. `slug === ""` = unbound. A fork inherits the binding (same bot, same sandbox). */
const BindingDoc = defineDoc<Binding>({
	kind: "pibot.binding",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({ slug: "" }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

export function isValidSlug(slug: string): boolean {
	return SLUG_PATTERN.test(slug);
}

export function assertValidSlug(slug: string): void {
	if (!isValidSlug(slug)) {
		throw new Error(
			`invalid bot slug ${JSON.stringify(slug)}: use a lowercase letter, then lowercase letters, digits or "-", at most 32 characters`,
		);
	}
}

/** The name a bot is shown under: its name, else its slug with a capital (as the web UI's `displayName`). */
function shownName(name: string, slug: string): string {
	const trimmed = name.trim();
	return trimmed || slug.charAt(0).toUpperCase() + slug.slice(1);
}

/** Inside `tx`: refuse (`BotNameTakenError`) a name another registered bot already shows (trimmed, any case). */
async function assertNameFree(tx: Tx, slug: string, name: string): Promise<void> {
	const index = await tx.doc(BotIndexDoc);
	const wanted = shownName(name, slug).toLowerCase();
	for (const other of index.slugs) {
		if (other === slug) continue;
		const otherEntry = await tx.doc(BotDoc, other, other);
		if (shownName(otherEntry.name, other).toLowerCase() === wanted) throw new BotNameTakenError();
	}
}

/** At most this many bots exist when a bot is made by `propose_bot` (a runaway guard: each bot is a VM). */
export const MAX_BOTS = 20;

/** `assertCanMakeBot`: the install already holds `MAX_BOTS` bots. */
export class BotLimitError extends Error {
	constructor() {
		super(`There are already ${MAX_BOTS} bots; delete one before making another.`);
		this.name = "BotLimitError";
	}
}

/** Inside `tx`: refuse (`BotNameTakenError`, `BotLimitError`) a new bot that would repeat a shown name or pass `MAX_BOTS`. */
export async function assertCanMakeBot(tx: Tx, name: string): Promise<void> {
	const index = await tx.doc(BotIndexDoc);
	if (index.slugs.length >= MAX_BOTS) throw new BotLimitError();
	await assertNameFree(tx, "", name);
}

/**
 * Write one registry member and the binding of its conversation, inside `tx`. Throws if the slug is taken. `allowHosts`
 * is the bot's own egress list (`[]` = no websites); absent = inherit the global one, as the primary bot does.
 */
async function registerBot(
	tx: Tx,
	record: Omit<BotRecord, "createdAt" | "allowHosts">,
	allowHosts?: readonly string[],
): Promise<void> {
	const entry = await tx.doc(BotDoc, record.slug, record.slug);
	if (entry.conversationId !== 0)
		throw new Error(`bot ${JSON.stringify(record.slug)} already exists`);
	// The first bot registers first (and on an old registry that may hold equal names): only later bots are checked.
	if (record.slug !== ROOT_SLUG) await assertNameFree(tx, record.slug, record.name);
	entry.name = record.name;
	entry.role = record.role;
	entry.conversationId = record.conversationId;
	entry.createdAt = Date.now();
	if (allowHosts) entry.allowHosts = [...allowHosts];
	if (record.avatar) entry.avatar = { shape: record.avatar.shape, color: record.avatar.color };
	if (record.computer) entry.computer = record.computer;
	if (record.responsibility) entry.responsibility = { ...record.responsibility };
	if (record.provenance) entry.provenance = { ...record.provenance };
	const index = await tx.doc(BotIndexDoc);
	if (!index.slugs.includes(record.slug)) index.slugs.push(record.slug);
	const binding = await tx.doc(BindingDoc, record.conversationId);
	binding.slug = record.slug;
	// A new bot is unpinned and on top of the unpinned ones (the fallback's "new bots on top"): with a stored order it
	// goes in front of the first unpinned bot. No stored order: nothing to do, the fallback already says the same.
	const order = await tx.doc(OrderDoc);
	const primary = await primarySlugIn(tx);
	if (order.slugs.length > 0 && record.slug !== primary && !order.slugs.includes(record.slug)) {
		const groups = new Map<string, Group>();
		for (const member of await orderMembers(tx)) groups.set(member.slug, groupOf(member));
		setOrder(
			order,
			placeInOrder(order.slugs, groups, record.slug, "unpinned", { top: true }, primary),
		);
	}
}

/**
 * The FIRST bot (slug `pi`, the `root()` conversation), seeded once: only while the bot list has never been written
 * (`pibot.bots` absent, which also covers an M0 root). It gets the name "Pi Bot", the role from `PI_BOT_PRIMARY_ROLE`
 * or `DEFAULT_PRIMARY_ROLE` (stored once: later changes of the variable do not rewrite a stored role) as the plain
 * `instructions`, the default white-circle look when no look is stored yet, and the pointer `pibot.primary` = `pi`.
 * `pi` is an ordinary bot since the role is swappable (user decision 2026-11-19): once the user deletes it, it never
 * comes back (a later start finds the index written and seeds nothing), and the root conversation stays behind,
 * unbound. On every start an install from before the "Pi Bot" rename is moved to the new defaults
 * (`migratePrimaryBot`), which needs `pi` on the root.
 */
export async function ensurePrimaryBot(
	harness: Harness,
): Promise<{ bot: BotRecord | undefined; conversation: Conversation }> {
	const conversation = await harness.root(ctx);
	const existing = await botBySlug(harness, ROOT_SLUG);
	if (existing) {
		if (existing.conversationId !== conversation.id) {
			throw new Error(
				`registry bot "${ROOT_SLUG}" points at conversation ${existing.conversationId}, not the root ${conversation.id}`,
			);
		}
		const binding = await harness.snapshot(BindingDoc, conversation.id, ctx);
		if (binding?.slug === ROOT_SLUG) {
			await migratePrimaryBot(harness, conversation);
			return { bot: (await botBySlug(harness, ROOT_SLUG)) ?? existing, conversation };
		}
	}
	if ((await harness.snapshot(BotIndexDoc, ctx)) !== undefined)
		return { bot: await botBySlug(harness, ROOT_SLUG), conversation }; // an install whose first bot was deleted
	const role = process.env.PI_BOT_PRIMARY_ROLE?.trim() || DEFAULT_PRIMARY_ROLE;
	await harness.commit(async (tx) => {
		const entry = await tx.doc(BotDoc, ROOT_SLUG, ROOT_SLUG);
		if (entry.conversationId === 0) {
			await registerBot(
				tx,
				// The default look, stored so the first bot keeps its white circle even after the role moves on
				// (web/src/avatar.ts `PRIMARY_AVATAR`: the 12-colour palette's index 0, white).
				{
					slug: ROOT_SLUG,
					name: PRIMARY_NAME,
					role,
					conversationId: conversation.id,
					avatar: SEEDED_AVATAR,
				},
			);
			await configure(tx, conversation.id, { instructions: role });
			(await tx.doc(PrimaryDoc)).slug = ROOT_SLUG;
		} else {
			// Registered but unbound (cannot happen through this module): repair the binding only.
			const binding = await tx.doc(BindingDoc, conversation.id);
			binding.slug = ROOT_SLUG;
		}
	}, ctx);
	return { bot: await botBySlug(harness, ROOT_SLUG), conversation };
}

/**
 * The "Pi Bot" rename for an existing install (user decision 2026-11-17): a primary name that is exactly "Pi" becomes
 * "Pi Bot", and a stored role / `instructions` that are exactly the old default text become the new one. A name the
 * user chose, or text the user edited, never matches and stays. With `PI_BOT_PRIMARY_ROLE` set the role is the user's
 * own words: only the name moves. One commit, and none at all when nothing matches (so a second start writes nothing).
 */
async function migratePrimaryBot(harness: Harness, conversation: Conversation): Promise<void> {
	const roleIsDefault = !process.env.PI_BOT_PRIMARY_ROLE?.trim();
	const bot = await botBySlug(harness, ROOT_SLUG);
	const instructions = (await conversation.agent(ctx)).instructions;
	const renameName = bot?.name === OLD_PRIMARY_NAME;
	const renameRole = roleIsDefault && bot?.role === OLD_PRIMARY_ROLE;
	const renameInstructions = roleIsDefault && instructions === OLD_PRIMARY_ROLE;
	if (!renameName && !renameRole && !renameInstructions) return;
	await harness.commit(async (tx) => {
		const entry = await tx.doc(BotDoc, ROOT_SLUG, ROOT_SLUG);
		if (entry.name === OLD_PRIMARY_NAME) {
			// Another bot may already show "Pi Bot" (the primary registers first, so only a rename can collide): keep "Pi".
			const taken = await assertNameFree(tx, ROOT_SLUG, PRIMARY_NAME).then(
				() => false,
				() => true,
			);
			if (!taken) entry.name = PRIMARY_NAME;
		}
		if (roleIsDefault && entry.role === OLD_PRIMARY_ROLE) entry.role = DEFAULT_PRIMARY_ROLE;
		const agent = await tx.doc(AgentDoc, conversation.id);
		if (roleIsDefault && agent.instructions === OLD_PRIMARY_ROLE)
			await configure(tx, conversation.id, { instructions: DEFAULT_PRIMARY_ROLE });
	}, ctx);
}

/** Per harness and slug: the tail of a queue of lifecycle operations (create, delete) on that slug. */
const slugLocks = new WeakMap<object, Map<string, Promise<void>>>();

/**
 * Run `fn` after every earlier lifecycle operation on `slug` (same harness) has finished, and hold the slug until it
 * is done: a bot cannot be created while it is being deleted (its fresh workspace would be moved to the trash with
 * the old one). In memory only: the process is the single writer of the storage. Not re-entrant.
 *
 * Exported as `withBotLock` for the share writes (share-publish.ts): publishing, updating and deleting a link serialize
 * against a bot deletion the same way an avatar change does, so a link can never be written for a bot that is going away.
 */
export async function withBotLock<T>(
	harness: object,
	slug: string,
	fn: () => Promise<T>,
): Promise<T> {
	let locks = slugLocks.get(harness);
	if (!locks) {
		locks = new Map();
		slugLocks.set(harness, locks);
	}
	const previous = locks.get(slug) ?? Promise.resolve();
	let release: () => void = () => {};
	const tail = previous.then(() => new Promise<void>((resolve) => (release = resolve)));
	locks.set(slug, tail);
	await previous; // never rejects: only `release` settles a queue entry
	try {
		return await fn();
	} finally {
		release();
		if (locks.get(slug) === tail) locks.delete(slug);
	}
}

/**
 * Where a bot keeps files on this computer: its workspace and its VM disk, and the uploaded avatar picture. The picture
 * is outside `workspace/` on purpose: that folder is mounted into the bot's VM, and the bot must not read or replace it.
 */
function botFilePaths(
	dataDir: string,
	slug: string,
): { workspace: string; disk: string; avatar: string; runs: string } {
	assertValidSlug(slug); // the only way a slug reaches a path
	const disk = path.join(dataDir, "state", "vm", `${slug}.raw`);
	return {
		workspace: path.join(dataDir, "workspace", slug),
		disk,
		runs: runStorage(disk),
		avatar: path.join(dataDir, "avatars", `${slug}.img`),
	};
}

/** A new bot is refused while files of an earlier bot with the same slug are still in its place. */
export class LeftoverFilesError extends Error {
	readonly paths: string[];
	constructor(slug: string, paths: string[]) {
		super(
			`Files from an earlier bot named ${slug} are still there; move them away first (${paths.join(", ")}).`,
		);
		this.name = "LeftoverFilesError";
		this.paths = paths;
	}
}

/**
 * Create a bot: a new ownerless conversation whose `instructions` are `botInstructions(role)` (role absent: `starterRole(name)`), registered and bound in the same
 * commit that creates it (a taken slug fails the whole commit, nothing is left behind). The new conversation gets
 * the primary bot's model (the root's when the primary has none; a conversation without a model cannot run). A name another bot already shows is refused
 * (`BotNameTakenError`, same rule as a rename: trimmed, any case, a nameless bot shows its slug), in the creating commit. Runs under the slug's lifecycle lock (never
 * during a delete of the same slug). With `dataDir` it refuses (`LeftoverFilesError`) while the workspace or VM disk
 * of an earlier bot with this slug is still on disk: a new bot must start clean. The API and the CLI always pass it.
 */
/** "Research Scout!" → "research-scout"; a lowercase letter first, then letters/digits/-, at most 32 characters;
 * "" when the name has nothing usable. The browser has the same function (web/src/newbot.ts) — a test keeps them equal. */
export function slugFromName(name: string): string {
	let slug = name
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (slug === "") return "";
	if (!/^[a-z]/.test(slug)) slug = `bot-${slug}`;
	return slug.slice(0, 32).replace(/-+$/, "");
}

/** The first free address for a derived slug (`skip`: addresses the caller found unusable): `advisor`, then `advisor-2`, `advisor-3`… The base is capped so the
 * suffix always fits the 32-character shape, and `pi`, the /bot words and existing bots are skipped. */
export async function freeSlug(
	harness: Harness,
	base: string,
	skip: ReadonlySet<string> = new Set(),
): Promise<string> {
	const stem = (base || "bot").slice(0, 28).replace(/-+$/, "");
	const taken = async (candidate: string): Promise<boolean> =>
		skip.has(candidate) ||
		candidate === ROOT_SLUG ||
		RESERVED_SLUGS.includes(candidate) ||
		(await botBySlug(harness, candidate)) !== undefined;
	if (!(await taken(stem))) return stem;
	for (let n = 2; ; n++) {
		const candidate = `${stem}-${n}`;
		if (!(await taken(candidate))) return candidate;
	}
}

export async function createBot(
	harness: Harness,
	options: {
		slug?: string;
		name?: string;
		role?: string;
		avatar?: BotAvatar;
		dataDir?: string;
		/**
		 * The bot's own egress allowlist, validated here (`[]` = no websites); absent = inherit the global one. An imported
		 * template passes `[]`: a file never widens what a bot may open (docs/share-plan.md D13).
		 */
		allowHosts?: readonly string[];
		/**
		 * Runs inside the creating commit, after the registry member is written: a caller's own state (an imported bot's
		 * notes) is committed with the bot or not at all, so a bot never exists with half of its seed.
		 */
		seed?: (tx: Tx, conversationId: ConversationId) => void | Promise<void>;
		/**
		 * Standing goal and boundaries (prompt text only): a template import can carry one, already validated by
		 * `parseTemplate` at the boundary; validated again here for any other caller.
		 */
		responsibility?: BotResponsibility;
		/**
		 * Set by `POST /api/templates/import`: where the template came from. The server builds it (a client never
		 * supplies `verified`); nothing else sets it.
		 */
		provenance?: BotProvenance;
		/**
		 * The bot's own Computer rule (`BotRecord.computer`): a template import sets "ask" — the unverified floor,
		 * which only the owner's per-bot loosening lifts.
		 */
		computer?: ComputerRule;
		/**
		 * Make a bot created WITHOUT a role speak first (the greeting + role proposal, cards.ts `ONBOARDING_INPUT`): one
		 * submission `onboarding:<slug>` into its conversation after the create commit. Ignored when a role is given.
		 * Off by default; the web API turns it on.
		 */
		onboard?: boolean;
	},
): Promise<{ bot: BotRecord; conversation: Conversation }> {
	// No address given: derived from the name and made free (the dialog no longer asks). A given one is used as is.
	const slug = options.slug ?? (await freeSlug(harness, slugFromName(options.name ?? "")));
	assertValidSlug(slug);
	if (slug === ROOT_SLUG)
		throw new Error(`bot slug "${ROOT_SLUG}" is reserved for the primary bot`);
	if (RESERVED_SLUGS.includes(slug))
		throw new Error(`bot slug "${slug}" is reserved (a /bot subcommand)`);
	const name = options.name?.trim() || slug;
	// No role given: the starter one. A role that is given must say something.
	const role = options.role === undefined ? starterRole(name) : options.role.trim();
	if (!role) throw new Error("a bot needs a role");
	const avatar = options.avatar === undefined ? undefined : parseAvatar(options.avatar);
	const allowHosts =
		options.allowHosts === undefined ? undefined : validateAllowHosts(options.allowHosts);
	const responsibility =
		options.responsibility === undefined ? undefined : parseResponsibility(options.responsibility);
	if (options.computer !== undefined && !isComputerRule(options.computer))
		throw new Error(`a bot's computer rule must be "allow", "ask" or "never"`);
	return withBotLock(harness, slug, async () => {
		if (await botBySlug(harness, slug))
			throw new Error(`bot ${JSON.stringify(slug)} already exists`);
		if (options.dataDir !== undefined) {
			const files = botFilePaths(options.dataDir, slug);
			const leftovers = [files.workspace, files.disk, files.runs].filter((file) =>
				existsSync(file),
			);
			if (leftovers.length > 0) throw new LeftoverFilesError(slug, leftovers);
			// A crash between a delete's commit and its cleanup can leave the old bot's egress channel (a blocked log, a
			// still-valid grant): the new bot never inherits it (M3b).
			removeEgressDir(options.dataDir, slug);
		}
		// The root's model is the fallback (a conversation without a model cannot run); the primary's, read in the creating
		// commit below, wins when it has one.
		const root = await harness.root(ctx);
		const model = (await root.agent(ctx)).model;
		const conversation = await harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: {
					instructions: botInstructions(role, { onboarding: options.role === undefined }),
					...(model ? { model } : {}),
				},
				// The uniqueness check lives here, in the creating commit: concurrent creators cannot both win.
				init: async (tx, conversationId) => {
					await registerBot(
						tx,
						{
							slug,
							name,
							role,
							conversationId,
							...(avatar ? { avatar } : {}),
							...(responsibility ? { responsibility } : {}),
							...(options.provenance ? { provenance: options.provenance } : {}),
							...(options.computer ? { computer: options.computer } : {}),
						},
						allowHosts,
					);
					// The default model follows the bot that holds the primary role NOW (the root is unbound once `pi` is
					// deleted and keeps a stale one): same commit as the create, so a model change cannot slip between.
					const primarySlugNow = await primarySlugIn(tx);
					const primary = await tx.doc(BotDoc, primarySlugNow, primarySlugNow);
					// The owner's saved default model (M2) wins over the primary's.
					const saved = (await tx.doc(OwnerDoc)).defaultModel;
					const inherited = saved ?? (await tx.doc(AgentDoc, primary.conversationId)).model;
					if (inherited)
						await configure(tx, conversationId, {
							model: { provider: inherited.provider, modelId: inherited.modelId },
						});
					if (options.seed) await options.seed(tx, conversationId);
					await syncAllBotToolsIn(tx, harness);
				},
			},
			ctx,
		);
		const bot = await botBySlug(harness, slug);
		if (!bot) throw new Error(`bot ${JSON.stringify(slug)} was not registered`);
		if (options.onboard && options.role === undefined) {
			// Idempotent by request id (the harness dedupes per conversation, also across a restart). A bot that cannot
			// be greeted still works, so a failure here must not fail the create that already committed.
			await conversation
				.submit(
					{
						type: "input",
						content: ONBOARDING_INPUT,
						entry: { kind: ONBOARDING_ENTRY_KIND, data: { slug } },
						requestId: `onboarding:${slug}`,
					},
					ctx,
				)
				.catch(() => undefined);
		}
		return { bot, conversation };
	});
}

/** Every registered bot, oldest first. */
export async function listBots(read: DocumentReader): Promise<BotRecord[]> {
	const index = await read.snapshot(BotIndexDoc, ctx);
	const bots: BotRecord[] = [];
	for (const slug of index?.slugs ?? []) {
		const bot = await botBySlug(read, slug);
		if (bot) bots.push(bot);
	}
	return bots; // index order = creation order
}

/** The registered bot with this slug, or undefined. */
export async function botBySlug(
	read: DocumentReader,
	slug: string,
): Promise<BotRecord | undefined> {
	if (!isValidSlug(slug)) return undefined;
	const bot = await read.snapshot(BotDoc, slug, ctx);
	if (!bot || bot.conversationId === 0) return undefined;
	return toBotRecord(bot);
}

function toBotRecord(bot: Readonly<BotDocValue>): BotRecord {
	const {
		allowHosts,
		pinnedAt,
		hidden,
		avatar,
		avatarImage,
		pins,
		notify,
		roomConversations,
		connectors,
		roleBefore,
		responsibility,
		provenance,
		...rest
	} = bot;
	return {
		...rest,
		...(responsibility ? { responsibility: { ...responsibility } } : {}),
		allowHosts: allowHosts === null ? undefined : [...allowHosts],
		// Old members have neither field: both read as "not pinned / not hidden" and stay absent.
		...(typeof pinnedAt === "number" && pinnedAt > 0 ? { pinnedAt } : {}),
		...(hidden === true ? { hidden } : {}),
		// Old members have no avatar: it stays absent and the browser derives the look from the slug.
		...(avatar && typeof avatar.shape === "string" && typeof avatar.color === "number"
			? { avatar: { shape: avatar.shape, color: avatar.color } }
			: {}),
		// Old members have no uploaded picture: the field stays absent.
		...(typeof avatarImage === "string" && avatarImage !== "" ? { avatarImage } : {}),
		// Old members have no pins: the field stays absent; an empty list is stored as absent too.
		...(Array.isArray(pins) && pins.length > 0 ? { pins: [...pins] } : {}),
		// Old members have no switch: it stays absent (= off).
		...(notify === true ? { notify } : {}),
		// Old members have no applied role cards: the field stays absent.
		...(roleBefore && Object.keys(roleBefore).length > 0 ? { roleBefore: { ...roleBefore } } : {}),
		// Old members have no room conversations: the field stays absent.
		...(roomConversations ? { roomConversations: { ...roomConversations } } : {}),
		// Old members have no connectors: the field stays absent (= none), and an empty list is stored as absent too.
		...(Array.isArray(connectors) && connectors.length > 0
			? {
					connectors: connectors.map((connector) => ({
						...connector,
						tools: { ...connector.tools },
					})),
				}
			: {}),
		// Old members have no provenance: the field stays absent (not imported).
		...(provenance ? { provenance: { ...provenance } } : {}),
	};
}

/**
 * Inside `tx`: the conversation `slug` runs room `roomId`'s turns in. Created here when the bot has none for that room:
 * a raw ownerless conversation (`Tx.createConversation` takes no agent: pi-durable types.d.ts), its `instructions` and
 * model set by `configure` in the same commit (the bot's current role, the model of its own conversation), bound to the
 * bot (so `botForConversation` resolves its VM, notes and team) and indexed on the bot's registry member. Idempotent:
 * an existing one is returned. Undefined when the bot is not registered.
 */
/** Coding tools hidden when Computer is "never" (`read` stays available for attached files). */
const COMPUTER_MUTATION_TOOLS = ["bash", "write", "edit"] as const;

/** Merge contextual tool removals/restorations into `AgentDoc.tools` without clobbering connectors or exact arrays. */
async function editGatedToolsIn(
	tx: Tx,
	conversationId: ConversationId,
	remove: readonly string[],
	restore: readonly string[],
): Promise<void> {
	const agent = await tx.doc(AgentDoc, conversationId);
	if (Array.isArray(agent.tools)) return;
	const current = agent.tools?.remove ?? [];
	const next = current.filter((name) => !restore.includes(name));
	for (const name of remove) if (!next.includes(name)) next.push(name);
	if (next.length === 0) delete agent.tools;
	else agent.tools = { remove: next };
}

const imageToolAvailability = new WeakMap<Harness, () => boolean>();

/** Register the cached image-provider availability reader used by `syncAllBotToolsIn`. */
export function registerImageToolAvailability(harness: Harness, available: () => boolean): void {
	imageToolAvailability.set(harness, available);
}

/**
 * Inside `tx`: synchronize contextual tool gating (`propose_bot`, `ask_bot`, `generate_image`, `bash`/`write`/`edit`)
 * across every registered bot's 1:1 and room conversations. Job children manage their own tool floor separately.
 */
export async function syncAllBotToolsIn(tx: Tx, harness?: Harness): Promise<void> {
	const index = await tx.doc(BotIndexDoc);
	const primary = await primarySlugIn(tx);
	const permissions = await tx.doc(PermissionsDoc);
	const multiBot = index.slugs.length >= 2;
	const globalNever = (permissions.computer ?? "allow") === "never";
	const imageAvailable = harness ? (imageToolAvailability.get(harness)?.() ?? false) : false;

	for (const slug of index.slugs) {
		const entry = await tx.doc(BotDoc, slug, slug);
		if (entry.conversationId === 0) continue;
		const computerNever = globalNever || entry.computer === "never";

		const ownRemove: string[] = [];
		const ownRestore: string[] = ["propose_app"];
		if (slug === primary) ownRestore.push("propose_bot");
		else ownRemove.push("propose_bot");
		if (multiBot) ownRestore.push("ask_bot");
		else ownRemove.push("ask_bot");
		if (imageAvailable && !computerNever) ownRestore.push("generate_image");
		else ownRemove.push("generate_image");
		if (computerNever) ownRemove.push(...COMPUTER_MUTATION_TOOLS);
		else ownRestore.push(...COMPUTER_MUTATION_TOOLS);
		await editGatedToolsIn(tx, entry.conversationId, ownRemove, ownRestore);

		const roomRemove: string[] = ["propose_bot", "propose_app", "generate_image"];
		const roomRestore: string[] = [];
		if (multiBot) roomRestore.push("ask_bot");
		else roomRemove.push("ask_bot");
		if (computerNever) roomRemove.push(...COMPUTER_MUTATION_TOOLS);
		else roomRestore.push(...COMPUTER_MUTATION_TOOLS);
		for (const id of Object.values(entry.roomConversations ?? {})) {
			await editGatedToolsIn(tx, id, roomRemove, roomRestore);
		}
	}
}

export async function ensureRoomConversation(
	tx: Tx,
	slug: string,
	roomId: string,
): Promise<ConversationId | undefined> {
	if (!isValidSlug(slug)) return undefined;
	const entry = await tx.doc(BotDoc, slug, slug);
	if (entry.conversationId === 0) return undefined;
	const index = await tx.doc(BotIndexDoc);
	const permissions = await tx.doc(PermissionsDoc);
	const multiBot = index.slugs.length >= 2;
	const computerNever = (permissions.computer ?? "allow") === "never" || entry.computer === "never";
	const roomRemove: string[] = ["propose_bot", "propose_app", "generate_image"];
	const roomRestore: string[] = [];
	if (multiBot) roomRestore.push("ask_bot");
	else roomRemove.push("ask_bot");
	if (computerNever) roomRemove.push(...COMPUTER_MUTATION_TOOLS);
	else roomRestore.push(...COMPUTER_MUTATION_TOOLS);

	const known = entry.roomConversations?.[roomId];
	if (known !== undefined) {
		await editGatedToolsIn(tx, known, roomRemove, roomRestore);
		await hideJobTools(tx, known);
		return known;
	}
	const record = await tx.createConversation({ ownership: { kind: "ownerless" } });
	const model = (await tx.doc(AgentDoc, entry.conversationId)).model;
	await configure(tx, record.id, {
		instructions: await instructionsFor(tx, slug, entry.role),
		...(model ? { model: { provider: model.provider, modelId: model.modelId } } : {}),
	});
	await editGatedToolsIn(tx, record.id, roomRemove, roomRestore);
	await hideJobTools(tx, record.id);
	// The bot's connectors reach a room conversation too (docs/connectors-design.md decision A: the same edit on the
	// bot's own conversation and on every room conversation it joins); a bot with none selects nothing.
	const connectorPlan = connectorChangePlans(slug, undefined, entry.connectors);
	if (connectorPlan.add.length > 0 || connectorPlan.removeTools.length > 0)
		await editConnectorsIn(tx, record.id, connectorPlan);
	const binding = await tx.doc(BindingDoc, record.id);
	binding.slug = slug;
	if (!entry.roomConversations) entry.roomConversations = {};
	entry.roomConversations[roomId] = record.id;
	return record.id;
}

/** Bind and configure a child with its bot's current role, model (or override), connectors and contextual tool gating. */
export async function configureBotChild(
	tx: Tx,
	conversationId: ConversationId,
	slug: string,
	options?: { modelOverride?: { provider: string; modelId: string } },
): Promise<void> {
	const bot = await tx.doc(BotDoc, slug, slug);
	if (!bot.conversationId) throw new Error(`unknown bot ${JSON.stringify(slug)}`);
	const permissions = await tx.doc(PermissionsDoc);
	const computerNever = (permissions.computer ?? "allow") === "never" || bot.computer === "never";
	const model = options?.modelOverride ?? (await tx.doc(AgentDoc, bot.conversationId)).model;
	await configure(tx, conversationId, {
		instructions: await instructionsFor(tx, slug, bot.role),
		...(model ? { model: { provider: model.provider, modelId: model.modelId } } : {}),
	});
	await editGatedToolsIn(
		tx,
		conversationId,
		computerNever
			? ["propose_bot", "propose_app", "generate_image", ...COMPUTER_MUTATION_TOOLS]
			: ["propose_bot", "propose_app", "generate_image"],
		computerNever ? [] : [...COMPUTER_MUTATION_TOOLS],
	);
	await hideJobTools(tx, conversationId);
	const plan = connectorChangePlans(slug, undefined, bot.connectors);
	if (plan.add.length > 0 || plan.removeTools.length > 0)
		await editConnectorsIn(tx, conversationId, plan);
	(await tx.doc(BindingDoc, conversationId)).slug = slug;
}

/** Inside `tx`: a conversation with a live run. A queued input never waits without one (an idle conversation places it at once). */
async function hasLiveRun(tx: Tx, conversationId: ConversationId): Promise<boolean> {
	return (await tx.doc(LiveDoc, conversationId)).run !== undefined;
}

/**
 * Inside `tx`: some conversation bound to bot `slug` has a live run: its own 1:1 or any of its room conversations,
 * except `except` (the room conversation a caller is about to use itself). False for an unregistered bot. Callers that
 * decide in the same commit (setBotAllowHosts, deleteBot) cannot be raced by a run starting in between; the room
 * runner's gate polls it (rooms.ts). Queued inputs are covered: they wait only behind a live run, and `afterFailedRun:
 * "keep"` leftovers of an idle conversation are placed by the next input, so counting them would block for ever.
 */
export async function botBusy(tx: Tx, slug: string, except?: ConversationId): Promise<boolean> {
	if (!isValidSlug(slug)) return false;
	const entry = await tx.doc(BotDoc, slug, slug);
	if (entry.conversationId === 0) return false;
	for (const id of [entry.conversationId, ...Object.values(entry.roomConversations ?? {})])
		if (id !== except && (await hasLiveRun(tx, id))) return true;
	return false;
}

/**
 * Inside `tx`: room `roomId` is gone, so unbind its conversations (`convs`: member slug → conversation, as the room
 * stored them) and take the room off each bot's index. A bot that no longer exists has nothing left to update.
 */
export async function releaseRoomConversations(
	tx: Tx,
	roomId: string,
	convs: Readonly<Record<string, number>>,
): Promise<void> {
	for (const [slug, id] of Object.entries(convs)) {
		const binding = await tx.doc(BindingDoc, id as unknown as ConversationId);
		if (binding.slug === slug) binding.slug = "";
		if (!isValidSlug(slug)) continue;
		const entry = await tx.doc(BotDoc, slug, slug);
		if (entry.roomConversations?.[roomId] !== undefined) delete entry.roomConversations[roomId];
	}
}

/**
 * Set the bot's model: its own conversation and every room conversation of it, in ONE commit (a room turn must not run
 * on the old model after the change). A run already in flight keeps the model it started with; `refuseWhenBusy` throws
 * `BotBusyError` instead (the web edit).
 */
export async function setBotModel(
	harness: Harness,
	slug: string,
	model: ModelRef,
	options: { refuseWhenBusy?: boolean } = {},
): Promise<void> {
	const record = await botBySlug(harness, slug);
	if (!record) throw new Error(`unknown bot ${JSON.stringify(slug)}`);
	await harness.commit(async (tx) => {
		// The web edit refuses while the bot works (busy check and write are one commit); the CLI /model does not.
		if (options.refuseWhenBusy && (await botBusy(tx, slug)))
			throw new BotBusyError(slug, "change its model");
		const entry = await tx.doc(BotDoc, slug, slug);
		if (entry.conversationId !== record.conversationId)
			throw new Error(`unknown bot ${JSON.stringify(slug)}`); // deleted by someone else meanwhile
		const change = { model: { provider: model.provider, modelId: model.modelId } };
		await configure(tx, entry.conversationId, change);
		for (const id of Object.values(entry.roomConversations ?? {})) await configure(tx, id, change);
	}, ctx);
}

/** Set or clear (`null`) a bot's default model for future background jobs and routines. In-flight jobs keep theirs. */
export async function setBotJobModel(
	harness: Harness,
	slug: string,
	model: ModelRef | null,
): Promise<void> {
	const record = await botBySlug(harness, slug);
	if (!record) throw new Error(`unknown bot ${JSON.stringify(slug)}`);
	await harness.commit(async (tx) => {
		const entry = await tx.doc(BotDoc, slug, slug);
		if (entry.conversationId !== record.conversationId)
			throw new Error(`unknown bot ${JSON.stringify(slug)}`);
		if (model === null) delete entry.jobModel;
		else entry.jobModel = { provider: model.provider, modelId: model.modelId };
	}, ctx);
}

/** Configure `model` on every idle bot (and `root` if unbound) whose conversation still has no model set. */
export async function configureUnsetModels(
	harness: Harness,
	root: Conversation,
	model: ModelRef,
): Promise<void> {
	const change = { model: { provider: model.provider, modelId: model.modelId } };
	await harness.commit(async (tx) => {
		const index = await tx.doc(BotIndexDoc);
		for (const slug of index.slugs) {
			const entry = await tx.doc(BotDoc, slug, slug);
			if (entry.conversationId === 0) continue;
			if (await botBusy(tx, slug)) continue;
			const agent = await tx.doc(AgentDoc, entry.conversationId);
			if (agent.model === undefined) await configure(tx, entry.conversationId, change);
			for (const id of Object.values(entry.roomConversations ?? {})) {
				const roomAgent = await tx.doc(AgentDoc, id);
				if (roomAgent.model === undefined) await configure(tx, id, change);
			}
		}
		const rootBinding = await tx.doc(BindingDoc, root.id);
		const rootAgent = await tx.doc(AgentDoc, root.id);
		if (
			rootBinding.slug === "" &&
			!(await hasLiveRun(tx, root.id)) &&
			rootAgent.model === undefined
		) {
			await configure(tx, root.id, change);
		}
	}, ctx);
}

/**
 * Clear stale references to a removed custom provider (or removed model IDs of it) across `OwnerDoc.defaultModel`,
 * every bot's chat + room conversations, and unbound `root` in one commit. Throws `BotBusyError` if an affected bot is busy.
 */
export async function clearDeletedProviderModels(
	harness: Harness,
	root: Conversation,
	providerId: string,
	keepModelIds?: ReadonlySet<string>,
): Promise<void> {
	const isRemoved = (model: { provider: string; modelId: string } | undefined): boolean =>
		model !== undefined &&
		model.provider === providerId &&
		(keepModelIds === undefined || !keepModelIds.has(model.modelId));

	await harness.commit(async (tx) => {
		const index = await tx.doc(BotIndexDoc);
		const conversationsToClear: ConversationId[] = [];
		for (const slug of index.slugs) {
			const entry = await tx.doc(BotDoc, slug, slug);
			if (entry.conversationId === 0) continue;
			const convIds = [entry.conversationId, ...Object.values(entry.roomConversations ?? {})];
			let affected = false;
			for (const id of convIds) {
				const agent = await tx.doc(AgentDoc, id);
				if (isRemoved(agent.model)) {
					affected = true;
					conversationsToClear.push(id);
				}
			}
			if (affected && (await botBusy(tx, slug))) {
				throw new BotBusyError(slug, "remove its model");
			}
			// Future jobs only: accepted jobs snapshot their model onto JobDoc at start().
			if (isRemoved(entry.jobModel)) {
				delete entry.jobModel;
			}
		}
		const rootBinding = await tx.doc(BindingDoc, root.id);
		const rootAgent = await tx.doc(AgentDoc, root.id);
		if (rootBinding.slug === "" && isRemoved(rootAgent.model)) {
			if (await hasLiveRun(tx, root.id)) {
				throw new BotBusyError("root", "remove its model");
			}
			conversationsToClear.push(root.id);
		}
		for (const id of conversationsToClear) {
			await configure(tx, id, { model: null });
		}
		const owner = await tx.doc(OwnerDoc);
		if (isRemoved(owner.defaultModel)) {
			delete owner.defaultModel;
		}
	}, ctx);
}

/**
 * Set the bot's MCP connectors (docs/connectors-design.md decision A, slice 2; slice 3 adds the account): the record
 * field, AND — in the same commit — the extensions its own conversation and every room conversation it joined select, so
 * it is the tool list it is on the next turn. Additions install their extension in the registry first (a selection of an
 * uninstalled name offers nothing), removals drop it after the commit (so nothing can still call a tool the record no
 * longer allows).
 *
 * `connectors` replaces the whole list, as `pins` does; `undefined` = none. Each entry is validated (`parseConnectorRecord`)
 * and its server must be one `connectors.catalog` listed, or the call throws before anything is written. The per-tool
 * "off" setting is a `tools: { remove }` on those conversations (decision A), so the tool is never offered; the record is
 * what the gate trusts, so a removed or downgraded tool is refused even by a conversation that still could call it.
 *
 * `account` (slice 3) names which vault entry authenticates the server: absent = "default". It is stored in the record
 * (an id, never a secret), so a bot that already uses one account is switched to another by this one change.
 *
 * Fail closed on the CREDENTIAL: an entry whose account has no usable secret in the vault is still SAVED (the owner's
 * intent, and the conversation selection is what the vault form fills later), but installs no tools and reports
 * "needs credential" (`connectors.status`). A server that cannot be REACHED still fails the whole change, as in slice 2:
 * a typo or a broken URL must be visible when it is entered, not silently become a status.
 */
export async function setBotConnectors(
	bot: BotHarness,
	slug: string,
	connectors: readonly ConnectorRecord[] | undefined,
): Promise<ConnectorRecord[]> {
	const next = (connectors ?? []).map(parseConnectorRecord);
	// Refused before anything is written or connected: two entries for one server, or two tools that would become ONE tool
	// name (`a-b` / `a_b`), or two servers that share a code mode namespace. One of each pair would silently replace the
	// other while the record promised both (review MINOR 1/2).
	validateConnectorList(next);
	// The same per-slug lock deletion takes: a delete and this change cannot interleave into a half-applied bot.
	return withBotLock(bot.harness, slug, async () => {
		const record = await botBySlug(bot.harness, slug);
		if (!record) throw new Error(`unknown bot ${JSON.stringify(slug)}`);
		const connectorsOf = bot.connectors;
		let change: { before: ConnectorRecord[]; plan: ConnectorConversationChange };
		try {
			// Connect and build BEFORE the commit: a server that cannot be reached must fail the change, not leave a record
			// that promises tools nobody installed. Inside the `try` too: whichever install fails, the ones before it are
			// rolled back with the rest (review MINOR 5). A missing CREDENTIAL is the one failure that does not stop here:
			// the entry is kept without tools and reports "needs credential" (slice 3, fail closed with a status).
			for (const connector of next)
				await connectorsOf.install(slug, connector).catch((error) => {
					if (!(error instanceof ConnectorNeedsCredentialError)) throw error;
				});
			change = await bot.harness.commit(async (tx) => {
				const entry = await tx.doc(BotDoc, slug, slug);
				if (entry.conversationId !== record.conversationId)
					throw new Error(`unknown bot ${JSON.stringify(slug)}`); // deleted by someone else meanwhile
				// A plain copy: the doc's array is a live draft that cannot be read once this commit settles.
				const before = (entry.connectors ?? []).map((connector) => ({
					server: connector.server,
					...(connector.account === undefined ? {} : { account: connector.account }),
					tools: { ...connector.tools },
				}));
				const plan = connectorChangePlans(slug, before, next);
				if (next.length === 0) delete entry.connectors;
				else
					entry.connectors = next.map((connector) => ({
						...connector,
						tools: { ...connector.tools },
					}));
				await editConnectorsIn(tx, entry.conversationId, plan);
				for (const id of Object.values(entry.roomConversations ?? {}))
					await editConnectorsIn(tx, id, plan);
				return { before, plan };
			}, ctx);
		} catch (error) {
			// Nothing was committed, so the registry goes back to what it was: the previous list is rebuilt (an entry that is
			// no longer allowed is replaced by its old build) and the servers it never had are dropped. A failure here only
			// costs a stale extension, so it is logged, never thrown over the real error.
			const was = new Set((record.connectors ?? []).map((connector) => connector.server));
			for (const connector of record.connectors ?? [])
				await connectorsOf.install(slug, connector).catch(async (failure) => {
					// The message may already be redacted (connectors.ts redacts before it rethrows); this is the belt to
					// that brace, since a diagnostic is the last place a token should appear (review MAJOR 2).
					const detail = await connectorsOf.redactError(connector, failure);
					process.stderr.write(
						`pi-bot connectors: could not restore ${slug}'s ${connector.server} after a failed change: ${detail}\n`,
					);
				});
			for (const connector of next)
				if (!was.has(connector.server))
					await connectorsOf.uninstall(slug, connector.server).catch(() => {});
			throw error;
		}
		// After the commit: a conversation can no longer select them, so their tools are gone before the extension is.
		for (const connector of change.before)
			if (change.plan.remove.includes(connectorExtensionName(connector.server, slug)))
				await connectorsOf.uninstall(slug, connector.server);
		return next;
	});
}

/** Refusal while the bot works (its VM may be mid-tool-call): `action` is what the caller wanted to do. */
export class BotBusyError extends Error {
	/** The busy bot (the caller may name it; `setPrimaryBot` can trip on either side of a swap). */
	readonly slug: string;
	constructor(slug: string, action = "change its hosts") {
		super(`bot ${slug} is busy; ${action} when it is idle (/abort stops the current run)`);
		this.name = "BotBusyError";
		this.slug = slug;
	}
}

/** The allowlist a bot's VM actually gets: its own when set, else the global one (`PI_BOT_ALLOW_HOSTS`). */
export function effectiveAllowHosts(
	record: Pick<BotRecord, "allowHosts">,
	global: readonly string[],
): { hosts: string[]; source: "bot" | "global" } {
	return record.allowHosts
		? { hosts: [...record.allowHosts], source: "bot" }
		: { hosts: [...global], source: "global" };
}

/**
 * Set (or, with `undefined`, clear = inherit) the bot's own egress allowlist. Entries are validated and normalized
 * first (`validateAllowHosts`). Refuses while the bot is busy: the busy check and the write are ONE commit, so a run
 * cannot slip in between. Then the bot's cached environment is closed (`invalidateEnv`, which waits until the old VM
 * launcher is gone), so the next tool call boots a VM with the new policy. Returns the stored list.
 */
export async function setBotAllowHosts(
	bot: BotHarness,
	slug: string,
	hosts: readonly string[] | undefined,
): Promise<string[] | undefined> {
	const clean = hosts === undefined ? undefined : validateAllowHosts(hosts);
	const record = await botBySlug(bot.harness, slug);
	if (!record) throw new Error(`unknown bot ${JSON.stringify(slug)}`);
	await bot.harness.commit(async (tx) => {
		const entry = await tx.doc(BotDoc, slug, slug);
		if (entry.conversationId !== record.conversationId)
			throw new Error(`unknown bot ${JSON.stringify(slug)}`);
		if ((await botBusy(tx, slug)) || (await hasActiveJob(tx, slug))) throw new BotBusyError(slug);
		entry.allowHosts = clean ? [...clean] : null;
	}, ctx);
	await bot.invalidateEnv(slug);
	return clean;
}

/** Whether the bot's current registry entry points to active jobs, inside the caller's transaction. */
async function hasActiveJob(tx: Tx, slug: string): Promise<boolean> {
	const entry = await tx.doc(BotDoc, slug, slug);
	return (
		entry.conversationId !== 0 &&
		(await tx.doc(JobIndexDoc, entry.conversationId)).activeIds.length > 0
	);
}

/**
 * The bot a conversation belongs to: its own conversation (bots, root) or another one bound to the bot (a fork;
 * a pre-M2.3 subagent child keeps the binding it was created with). Undefined when unbound or the slug is unknown.
 */
export async function botForConversation(
	read: DocumentReader,
	conversationId: ConversationId,
): Promise<BotRecord | undefined> {
	const binding = await read.snapshot(BindingDoc, conversationId, ctx);
	if (!binding || binding.slug === "") return undefined;
	return botBySlug(read, binding.slug);
}

/** Same as `botForConversation`, inside a `Tx` (used by `routines.ts` to validate poll triggers on create/update). */
export async function botForConversationInTx(
	tx: Tx,
	conversationId: ConversationId,
): Promise<BotRecord | undefined> {
	const binding = await tx.doc(BindingDoc, conversationId);
	if (!binding.slug) return undefined;
	const bot = await tx.doc(BotDoc, binding.slug, binding.slug);
	return bot.conversationId ? toBotRecord(bot) : undefined;
}

/**
 * The primary bot (`primarySlug`) is the user's way in: it is never deleted, hidden or pinned (it is always on top).
 * `message` is the caller's words when it has some (the web API's plain sentences).
 */
export class PrimaryBotError extends Error {
	constructor(action = "deleted", message?: string) {
		super(message ?? `the primary bot cannot be ${action}`);
		this.name = "PrimaryBotError";
	}
}

/** A swap of the primary role to a bot that is not registered (or is gone). */
export class UnknownBotError extends Error {
	constructor(slug: string) {
		super(`unknown bot ${JSON.stringify(slug)}`);
		this.name = "UnknownBotError";
	}
}

export type DeletedBot = {
	/** `<dataDir>/trash/<slug>-<timestamp>`; undefined when nothing went there. */
	trash: string | undefined;
	/** What was moved to the trash (`from` = the old path, `to` = the new one). */
	moved: { from: string; to: string }[];
	/** What could not go to the trash and was renamed next to its old place instead (`<slug>.deleted-<timestamp>`). */
	renamedInPlace: { from: string; to: string }[];
};

/** Thrown after the bot was removed when some of its files could not be moved away at all: they are still at `leftovers`. */
export class DeleteFilesError extends Error {
	readonly leftovers: string[];
	readonly result: DeletedBot;
	constructor(slug: string, name: string, leftovers: string[], result: DeletedBot) {
		super(
			`${name || slug} was removed, but its files could not be moved away and are still at: ${leftovers.join(", ")}. ` +
				"Move them away by hand before creating a bot with the same address.",
		);
		this.name = "DeleteFilesError";
		this.leftovers = leftovers;
		this.result = result;
	}
}

/** `20261116T093045Z`-style stamp for a trash folder name. */
function trashStamp(now: Date): string {
	return now
		.toISOString()
		.replace(/\.\d+Z$/, "Z")
		.replace(/[-:]/g, "");
}

/** `base` if free, else `base-1`, `base-2`… */
function freePath(base: string, suffix = ""): string {
	let candidate = `${base}${suffix}`;
	for (let n = 1; existsSync(candidate); n++) candidate = `${base}-${n}${suffix}`;
	return candidate;
}

/**
 * Move the bot's files — its workspace `<dataDir>/workspace/<slug>`, its VM disk `<dataDir>/state/vm/<slug>.raw` and its
 * uploaded avatar `<dataDir>/avatars/<slug>.img` — into a new `<dataDir>/trash/<slug>-<timestamp>/` (as `workspace/`,
 * `<slug>.raw` and `avatar.img`). Nothing is deleted: a mistake
 * is undone by moving them back by hand. Each item that cannot go to the trash (no trash folder, another file system,
 * no permission…) is renamed in place to `<same folder>/<slug>.deleted-<timestamp>` instead, so a later bot with this
 * slug never finds it. If even that fails, the paths still in the way are collected in a `DeleteFilesError`.
 */
function moveToTrash(bot: BotHarness, slug: string, name: string): DeletedBot {
	const files = botFilePaths(bot.dataDir, slug);
	const found = [
		{ from: files.workspace, name: "workspace" },
		{ from: files.disk, name: `${slug}.raw` },
		{ from: files.runs, name: "runs" },
		{ from: files.avatar, name: "avatar.img" },
	].filter((item) => existsSync(item.from));
	const result: DeletedBot = { trash: undefined, moved: [], renamedInPlace: [] };
	if (found.length === 0) return result;
	const stamp = trashStamp(new Date());
	let trash: string | undefined;
	try {
		const root = path.join(bot.dataDir, "trash");
		mkdirSync(root, { recursive: true, mode: 0o700 });
		trash = freePath(path.join(root, `${slug}-${stamp}`)); // two deletes in one second
		mkdirSync(trash, { mode: 0o700 });
	} catch {
		trash = undefined; // every item takes the in-place fallback below
	}
	const leftovers: string[] = [];
	for (const item of found) {
		try {
			if (!trash) throw new Error("no trash folder");
			const to = path.join(trash, item.name);
			renameSync(item.from, to);
			result.moved.push({ from: item.from, to });
			result.trash = trash;
			continue;
		} catch {
			// fall through to the in-place rename
		}
		try {
			const to = freePath(path.join(path.dirname(item.from), `${slug}.deleted-${stamp}`));
			renameSync(item.from, to);
			result.renamedInPlace.push({ from: item.from, to });
		} catch {
			leftovers.push(item.from);
		}
	}
	if (leftovers.length > 0) throw new DeleteFilesError(slug, name, leftovers, result);
	return result;
}

/**
 * Delete a bot (M2.5): unregister it, then move its files to the trash. pi-durable has no way to delete a
 * conversation, so the bot's conversation stays in the SQLite file as an orphan nothing points at (it is unbound, so it
 * can never run a tool again, and its notes and usage ledger are keyed by that conversation, not by the slug: a later
 * bot with the same slug gets a new conversation and starts clean). In ONE commit: refuse the bot that holds the primary
 * role (`PrimaryBotError`; every other bot, `pi` included, may go) and one that works in any conversation bound to it,
 * its own or a room's (`BotBusyError`), clear the registry member (name, role, own websites, avatar and picture, room
 * index), drop it from the index and unbind its conversation
 * and its room conversations (every room's `convs` forgets them too). Then its VM is stopped (`invalidateEnv`: the launcher
 * is gone when it resolves) and the files are moved (`moveToTrash`; `DeleteFilesError` when some could not be). Runs
 * under the slug's lifecycle lock. Shared user notes are untouched.
 */
export async function deleteBot(bot: BotHarness, slug: string): Promise<DeletedBot> {
	// `pi` is an ordinary bot since the role is swappable (user decision 2026-11-19): only the bot that holds the role
	// is protected, and the check sits in `deleteLocked`'s commit. The whole delete holds the slug: a bot with this slug
	// cannot be created until its files are out of the way.
	return withBotLock(bot.harness, slug, () => deleteLocked(bot, slug));
}

async function deleteLocked(bot: BotHarness, slug: string): Promise<DeletedBot> {
	const record = await botBySlug(bot.harness, slug);
	if (!record) throw new Error(`unknown bot ${JSON.stringify(slug)}`);
	const hadRoutines =
		((await bot.harness.snapshot(RoutineIndexDoc, record.conversationId, ctx))?.ids.length ?? 0) >
		0;
	// Read before the commit: the bot is not busy (checked below), so no card can appear meanwhile.
	// Its own chat and every room conversation have approvals of their own.
	const approvals: { conversation: ConversationId; ids: string[] }[] = [];
	for (const conversation of [
		record.conversationId,
		...Object.values(record.roomConversations ?? {}),
	])
		approvals.push({ conversation, ids: await approvalIds(bot.harness, conversation) });
	await bot.harness.commit(async (tx) => {
		// The pointer is read in this commit: a swap that committed first is honoured, one after it is refused.
		if ((await primarySlugIn(tx)) === slug) throw new PrimaryBotError();
		if ((await botBusy(tx, slug)) || (await hasActiveJob(tx, slug)))
			throw new BotBusyError(slug, "delete it");
		const entry = await tx.doc(BotDoc, slug, slug);
		if (entry.conversationId !== record.conversationId)
			throw new Error(`unknown bot ${JSON.stringify(slug)}`); // deleted by someone else meanwhile
		const roomConversations = Object.values(entry.roomConversations ?? {});
		// Back to the "never written" member (`conversationId === 0`): the slug is free again.
		entry.name = "";
		entry.role = "";
		entry.conversationId = 0 as ConversationId;
		entry.createdAt = 0;
		entry.allowHosts = null;
		// A bot created later with this slug starts with the derived look, not the old avatar or picture.
		delete entry.avatar;
		delete entry.avatarImage;
		delete entry.pinnedAt;
		delete entry.hidden;
		delete entry.pins;
		delete entry.notify;
		delete entry.roomConversations;
		delete entry.connectors;
		delete entry.responsibility;
		delete entry.computer;
		delete entry.provenance;
		delete entry.roleBefore;
		delete entry.jobModel;
		const index = await tx.doc(BotIndexDoc);
		const at = index.slugs.indexOf(slug);
		if (at >= 0) index.slugs.splice(at, 1);
		const order = await tx.doc(OrderDoc);
		const inOrder = order.slugs.indexOf(slug);
		if (inOrder >= 0) order.slugs.splice(inOrder, 1);
		const binding = await tx.doc(BindingDoc, record.conversationId);
		binding.slug = "";
		// Its room conversations are unbound like its own (and each room forgets them in `removeFromRooms` below): a
		// bot created later with this slug never reuses one.
		for (const id of roomConversations) (await tx.doc(BindingDoc, id)).slug = "";
		// Its routines go with it (M3a): the docs here, the pending tasks right after the commit.
		if (hadRoutines) await retireRoutines(tx, record.conversationId);
		// It leaves every group chat (G1): out of the member lists, a note in each log (rooms-store.ts).
		await removeFromRooms(tx, slug, record.name || slug, Date.now());
		// Its staged template and its public links go with it (M6, D4/D11): a later bot with this slug starts clean.
		await removeShare(tx, slug);
		// Its approval cards and logs go with it (M3b): the docs here, the egress channel files right after the commit.
		for (const { conversation, ids } of approvals) await retireApprovals(tx, conversation, ids);
		await syncAllBotToolsIn(tx, bot.harness);
	}, ctx);
	await cancelRoutineTasks(bot.harness, record.conversationId);
	// Its connectors go with it: the extension that holds their tools leaves the registry, so nothing can reach a server
	// on behalf of a slug that no longer exists (the gate refuses too: there is no record to read).
	for (const connector of record.connectors ?? [])
		await bot.connectors.uninstall(slug, connector.server);
	bot.notifications.forget(slug); // its seen marker and waiting notifications: a bot made later with this slug starts clean
	await bot.browser.clearData(slug).catch(() => {});
	await bot.invalidateEnv(slug); // unbound now: nothing can start a new environment for this slug
	removeEgressDir(bot.dataDir, slug); // after the VM is gone: no launcher is reading the channel any more
	return moveToTrash(bot, slug, record.name);
}

/** A new name the registry refuses: empty or longer than `BOT_NAME_MAX`. */
export class BotNameError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BotNameError";
	}
}

/** Another bot already shows this name (compared trimmed, any case, as the sidebar shows names). */
export class BotNameTakenError extends Error {
	constructor() {
		super("Another bot already uses this name.");
		this.name = "BotNameTakenError";
	}
}

/** A new role the registry refuses: empty or longer than `BOT_ROLE_MAX`. */
export class BotRoleError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BotRoleError";
	}
}

export type BotPatch = {
	responsibility?: BotResponsibility | null;
	name?: string;
	role?: string;
	/** With `role`: the entry id of the role card being applied; the role it replaces is kept for that card (`roleBefore`). */
	roleCard?: number;
	pinned?: boolean;
	hidden?: boolean;
	/**
	 * Move inside the sidebar order (plan §8), in the same commit as `pinned`/`hidden`: `before` = a bot of the target group
	 * to sit before, `null` = the end of the group (the target group is the one the bot is in after this patch). `top` =
	 * the top of the group (menu Unpin); skipped when the bot stays hidden. `before` on a bot that stays hidden is refused
	 * (`BotOrderError`).
	 */
	before?: string | null;
	top?: boolean;
	/**
	 * `{shape,color}` replaces the stored avatar (already parsed: `parseAvatar`); `null` deletes it (the browser derives the
	 * look again). Either one also drops an uploaded picture (`avatarImage`, and its file when `dataDir` is given).
	 */
	avatar?: BotAvatar | null;
	/** The notification switch; `false` is stored as absent. */
	notify?: boolean;
	/**
	 * The bot's own Computer rule (`BotRecord.computer`); `null` clears it so the global rule applies again. Setting
	 * a looser rule is the owner's explicit loosening — the only way an imported bot's "ask" floor lifts.
	 */
	computer?: ComputerRule | null;
};

/**
 * Change what the user may change in the sidebar (M2.6), in ONE commit under the slug's lifecycle lock (never while
 * it is being deleted). Slug, conversation and files never change.
 *   - `name`: trimmed, 1–`BOT_NAME_MAX` characters (`BotNameError`), not another bot's name (`BotNameTakenError`; the
 *     primary bot may be renamed). The identity and team prompt sections read the registry, so the next turn uses it.
 *   - `role`: trimmed, 1–`BOT_ROLE_MAX` characters (`BotRoleError`). Written to the registry (the team list) AND to the
 *     conversation's `instructions` (the system prompt: that is where a bot's run reads it, not the registry) and to every
 *     room conversation of the bot, in the same commit, so the bot's next turn follows it. A run already in flight keeps the prompt it started with.
 *   - `pinned`: `true` pins (keeps the old pin time when already pinned; un-hides), `false` unpins.
 *   - `hidden`: `true` hides (and unpins: a bot is in one group), `false` shows. Both `true` at once is refused.
 *   - `avatar`: stored as given (the caller validates with `parseAvatar`); `null` removes it. Any bot, the primary one too.
 *     It clears `avatarImage` in the same commit; the picture file (`options.dataDir`) is then removed best-effort.
 * The primary bot is always on top: it cannot be pinned or hidden (`PrimaryBotError`); un-pinning/un-hiding it is a no-op.
 * Responsibility changes require an idle bot (`BotBusyError`); other fields keep their existing busy behavior.
 * Returns the stored record.
 */
export async function updateBot(
	harness: Harness,
	slug: string,
	patch: BotPatch,
	options: { dataDir?: string } = {},
): Promise<BotRecord> {
	let name: string | undefined;
	if (patch.name !== undefined) {
		name = patch.name.trim();
		if (name === "") throw new BotNameError("A bot needs a name.");
		if (name.length > BOT_NAME_MAX)
			throw new BotNameError(`A bot's name is at most ${BOT_NAME_MAX} characters.`);
	}
	let role: string | undefined;
	if (patch.role !== undefined) {
		role = patch.role.trim();
		if (role === "") throw new BotRoleError("A bot needs to know what it does.");
		if (role.length > BOT_ROLE_MAX)
			throw new BotRoleError(`What a bot does is at most ${BOT_ROLE_MAX} characters.`);
	}
	if (patch.pinned === true && patch.hidden === true)
		throw new Error("a bot cannot be pinned and hidden at once");
	return withBotLock(harness, slug, async () => {
		const record = await botBySlug(harness, slug);
		if (!record) throw new Error(`unknown bot ${JSON.stringify(slug)}`);
		await harness.commit(async (tx) => {
			const entry = await tx.doc(BotDoc, slug, slug);
			if (entry.conversationId !== record.conversationId)
				throw new Error(`unknown bot ${JSON.stringify(slug)}`); // deleted by someone else meanwhile
			if (patch.responsibility !== undefined) {
				if ((await botBusy(tx, slug)) || (await hasActiveJob(tx, slug)))
					throw new BotBusyError(slug, "change responsibility");
				if (patch.responsibility === null) delete entry.responsibility;
				else entry.responsibility = parseResponsibility(patch.responsibility);
			}
			// The primary bot is always on top, so it can be neither pinned nor hidden. Read here, with the write: a swap
			// that committed first is honoured (the bot it moved to is refused, and pi may be pinned again).
			if ((await primarySlugIn(tx)) === slug) {
				if (patch.pinned === true) throw new PrimaryBotError("pinned");
				if (patch.hidden === true) throw new PrimaryBotError("hidden");
				if (patch.before !== undefined) throw new PrimaryBotError("moved");
			}
			if (name !== undefined) {
				await assertNameFree(tx, slug, name);
				entry.name = name;
			}
			if (role !== undefined) {
				// A card applied for real (the role changes) remembers what it replaced; a second press changes nothing.
				if (patch.roleCard !== undefined && entry.role !== role) {
					const kept = { ...(entry.roleBefore ?? {}), [String(patch.roleCard)]: entry.role };
					const ids = Object.keys(kept).sort((a, b) => Number(a) - Number(b));
					for (const old of ids.slice(0, Math.max(0, ids.length - ROLE_BEFORE_MAX)))
						delete kept[old];
					entry.roleBefore = kept;
				}
				entry.role = role;
				const instructions = await instructionsFor(tx, slug, role);
				await configure(tx, entry.conversationId, { instructions });
				// The bot's room conversations carry a copy: the next room turn follows the new role too.
				for (const id of Object.values(entry.roomConversations ?? {}))
					await configure(tx, id, { instructions });
			}
			if (patch.pinned === true) {
				if (typeof entry.pinnedAt !== "number" || entry.pinnedAt <= 0) entry.pinnedAt = Date.now();
				delete entry.hidden;
			} else if (patch.pinned === false) {
				delete entry.pinnedAt;
			}
			if (patch.hidden === true) {
				entry.hidden = true;
				delete entry.pinnedAt;
			} else if (patch.hidden === false) {
				delete entry.hidden;
			}
			if (patch.avatar === null) delete entry.avatar;
			else if (patch.avatar !== undefined)
				entry.avatar = { shape: patch.avatar.shape, color: patch.avatar.color };
			if (patch.avatar !== undefined) delete entry.avatarImage;
			if (patch.notify === true) entry.notify = true;
			else if (patch.notify === false) delete entry.notify;
			if (patch.computer === null) delete entry.computer;
			else if (patch.computer !== undefined) entry.computer = patch.computer;
			if (patch.computer !== undefined) await syncAllBotToolsIn(tx, harness);
			if (patch.before !== undefined || patch.top) {
				// The group is the one the bot is in NOW (after pinned/hidden above). A hidden bot keeps its slot and is not
				// movable: an implicit move (`top`) is skipped, an explicit `before` is refused.
				if (entry.hidden === true) {
					if (patch.before !== undefined)
						throw new BotOrderError("A hidden bot keeps its place: show it first.");
				} else {
					const primary = await primarySlugIn(tx);
					const members = await orderMembers(tx);
					const groups = new Map<string, Group>();
					for (const member of members)
						if (member.slug !== primary) groups.set(member.slug, groupOf(member));
					const order = await tx.doc(OrderDoc);
					const full = effectiveOrder(members, order.slugs, primary);
					const target =
						typeof entry.pinnedAt === "number" && entry.pinnedAt > 0 ? "pinned" : "unpinned";
					setOrder(
						order,
						placeInOrder(
							full,
							groups,
							slug,
							target,
							{
								...(patch.before !== undefined ? { before: patch.before } : {}),
								top: patch.top === true,
							},
							primary,
						),
					);
				}
			}
		}, ctx);
		if (patch.avatar !== undefined && options.dataDir !== undefined)
			rmAvatarFile(botFilePaths(options.dataDir, slug).avatar);
		const updated = await botBySlug(harness, slug);
		if (!updated) throw new Error(`unknown bot ${JSON.stringify(slug)}`);
		return updated;
	});
}

/** Remove a stored picture; a file that cannot be removed is harmless (it is never served without `avatarImage`). */
function rmAvatarFile(file: string): void {
	try {
		rmSync(file, { force: true });
	} catch {
		// best effort
	}
}

/**
 * Hand the role of primary bot to `slug` (user decision 2026-11-19: "mỗi con bot có quyền được giữ vai trò là primary").
 * ONE commit, under the target's lifecycle lock (never while that slug is being deleted), nothing outside it (no VM, no
 * file):
 *   1. already the primary: no write at all (`changed: false`), so a replayed request costs nothing.
 *   2. the target must be registered, else `UnknownBotError`.
 *   3. either side working (`botBusy`: a run, or an ask_bot turn about to start): `BotBusyError`, nothing written. The
 *      prompt of a run in flight must not change under it.
 *   4. `instructions` are rewritten from the pointer: the old primary gets `botInstructions(role)` on its own
 *      conversation and on every room conversation, the new one the plain role everywhere (lead.ts adds its section).
 *   5. a role byte-equal to `DEFAULT_PRIMARY_ROLE` is replaced by a neutral one (`demotedRole`), the exact-match rule of
 *      `migratePrimaryBot`: the team section must not show two bots as the primary.
 *   6. the new primary loses `pinnedAt` and `hidden`; the old one becomes shown and unpinned (it is an ordinary row now).
 *   7. the pointer (`pibot.primary`) is written last, in the same commit.
 * A swap back is not an exact undo: it restores the pointer, not the pinned/hidden flags or a role step 5 replaced.
 */
export async function setPrimaryBot(
	bot: BotHarness,
	slug: string,
): Promise<{ primary: string; changed: boolean }> {
	assertValidSlug(slug);
	if (!(await botBySlug(bot.harness, slug))) throw new UnknownBotError(slug);
	return withBotLock(bot.harness, slug, async () => {
		// A committed read before the commit: the replay no-op must write NOTHING (not even the pointer's own creation
		// on an install from before it), and a swap is serialized on this harness anyway.
		if ((await primarySlug(bot.harness)) === slug) return { primary: slug, changed: false };
		return bot.harness.commit(async (tx) => {
			const oldSlug = await primarySlugIn(tx);
			if (oldSlug === slug) return { primary: slug, changed: false };
			const old = await tx.doc(BotDoc, oldSlug, oldSlug);
			const next = await tx.doc(BotDoc, slug, slug);
			if (next.conversationId === 0) throw new UnknownBotError(slug);
			// Either side working (a run, or an ask_bot turn about to start): the prompt must not change under a run.
			const busy =
				(await botBusy(tx, oldSlug)) || (await hasActiveJob(tx, oldSlug))
					? oldSlug
					: (await botBusy(tx, slug)) || (await hasActiveJob(tx, slug))
						? slug
						: undefined;
			if (busy !== undefined) throw new BotBusyError(busy, "hand over the primary role");
			// Two bots must not read as "the primary" in the team section: a role the user never touched becomes neutral
			// (the exact-match rule of `migratePrimaryBot`; a role they wrote stays, word for word).
			if (old.role === DEFAULT_PRIMARY_ROLE) old.role = demotedRole(old.name, oldSlug);
			// The bot that hands the role on is an ordinary bot again: the card rule on its own conversation and on every
			// room conversation. Written here, not through the pointer: it still names the old primary.
			const wrapper = botInstructions(old.role);
			for (const id of [old.conversationId, ...Object.values(old.roomConversations ?? {})])
				await configure(tx, id, { instructions: wrapper });
			// The new primary keeps the plain role everywhere; lead.ts adds its section to every conversation it owns.
			for (const id of [next.conversationId, ...Object.values(next.roomConversations ?? {})])
				await configure(tx, id, { instructions: next.role });
			// The primary is always on top (never pinned, never hidden). The bot that handed the role on stays in sight:
			// shown and pinned first (the sidebar sorts ascending by `pinnedAt`, web/src/sidebar.ts), so the bot the user
			// was just talking to is still at the top of the list.
			delete next.pinnedAt;
			delete next.hidden;
			delete old.hidden;
			old.pinnedAt = firstPin(await pinnedTimes(tx, slug));
			// With a stored order the old primary also goes to its front (first among the pinned); the new primary leaves it.
			// No stored order: the fallback already puts it first by `pinnedAt`.
			const order = await tx.doc(OrderDoc);
			if (order.slugs.length > 0)
				setOrder(order, [oldSlug, ...order.slugs.filter((s) => s !== oldSlug && s !== slug)]);
			(await tx.doc(PrimaryDoc)).slug = slug;
			await syncAllBotToolsIn(tx, bot.harness);
			return { primary: slug, changed: true };
		}, ctx);
	});
}

/** The version of stored picture bytes: the first 16 base64url characters of their SHA-256. */
function avatarVersion(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("base64url").slice(0, 16);
}

/**
 * Store `bytes` as the bot's avatar picture (info pane slice 5a). The bytes are checked first (`sniffAvatarImage`:
 * PNG or still WebP, at most 512 KiB and 512 px a side; `AvatarImageError` otherwise, also when the detected type is not
 * `declaredType`). Under the slug's lifecycle lock (never while it is being deleted): a temp file next to
 * `<dataDir>/avatars/<slug>.img` is written (folder 0700, file 0600) and renamed over it, then `avatarImage` (the new
 * version) is committed. Returns the stored record. An unknown bot fails with `unknown bot "<slug>"`.
 */
export async function setBotAvatarImage(
	bot: BotHarness,
	slug: string,
	bytes: Uint8Array,
	declaredType?: AvatarImageType,
): Promise<BotRecord> {
	const info = sniffAvatarImage(bytes);
	if (declaredType !== undefined && info.type !== declaredType)
		throw new AvatarImageError("unsupported", "The picture is not the type it says it is.");
	const version = avatarVersion(bytes);
	return withBotLock(bot.harness, slug, async () => {
		const record = await botBySlug(bot.harness, slug);
		if (!record) throw new Error(`unknown bot ${JSON.stringify(slug)}`);
		const file = botFilePaths(bot.dataDir, slug).avatar;
		const temp = `${file}.tmp`;
		mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
		try {
			rmSync(temp, { force: true }); // an earlier crash may have left one with other permissions
			writeFileSync(temp, bytes, { mode: 0o600, flag: "wx" });
			renameSync(temp, file);
		} catch (error) {
			rmAvatarFile(temp);
			throw error;
		}
		await bot.harness.commit(async (tx) => {
			const entry = await tx.doc(BotDoc, slug, slug);
			if (entry.conversationId !== record.conversationId)
				throw new Error(`unknown bot ${JSON.stringify(slug)}`);
			entry.avatarImage = version;
		}, ctx);
		const updated = await botBySlug(bot.harness, slug);
		if (!updated) throw new Error(`unknown bot ${JSON.stringify(slug)}`);
		return updated;
	});
}

/**
 * The bot's avatar picture as stored: its bytes, the type read again from them (never a client-declared one) and its
 * version. Undefined unless the registry says the bot has a picture (`avatarImage`) AND the file on disk still hashes
 * to that version: a leftover file, or one whose commit failed, is never served.
 */
export async function readBotAvatarImage(
	bot: BotHarness,
	slug: string,
): Promise<{ bytes: Buffer; type: AvatarImageType; version: string } | undefined> {
	const record = await botBySlug(bot.harness, slug);
	if (!record?.avatarImage) return undefined;
	let bytes: Buffer;
	try {
		bytes = readFileSync(botFilePaths(bot.dataDir, slug).avatar);
	} catch {
		return undefined;
	}
	if (avatarVersion(bytes) !== record.avatarImage) return undefined;
	try {
		return { bytes, type: sniffAvatarImage(bytes).type, version: record.avatarImage };
	} catch {
		return undefined;
	}
}

/** Most library files one bot may pin (info pane slice 7a). */
export const BOT_PINS_MAX = 50;

/** A pin the registry refuses: the bot already pins `BOT_PINS_MAX` files. */
export class BotPinsError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BotPinsError";
	}
}

/**
 * Pin (`pinned`) or unpin a library file of the bot (info pane slice 7a): one commit under the slug's lifecycle lock,
 * the same machinery as an avatar change, so two toggles at once both land and a delete never interleaves.
 *   - Pinning checks the file exists and is a regular file inside the workspace (`statLibraryFile`: a symlink, a
 *     directory, a dot segment or an escape throws its `LibraryError`, the caller maps it to 400/404/413). Any library
 *     file may pin, not only uploads. Pinning a path that is already pinned keeps its place in the order.
 *   - Unpinning never looks at the disk (the bot may have deleted the file) and an unknown path is a no-op success, so
 *     a toggle is idempotent.
 *   - At most `BOT_PINS_MAX` paths are stored (`BotPinsError` for a 51st). The stored list keeps pin order (the client
 *     sorts pinned files first anyway).
 * Returns the stored record; an unknown bot fails with `unknown bot "<slug>"`.
 */
export async function setBotPin(
	bot: BotHarness,
	slug: string,
	relativePath: string,
	pinned: boolean,
): Promise<BotRecord> {
	return withBotLock(bot.harness, slug, async () => {
		const record = await botBySlug(bot.harness, slug);
		if (!record) throw new Error(`unknown bot ${JSON.stringify(slug)}`);
		// The existence check (and the path rules) are the library's own: 400 for baggage, 404 for a symlink, a
		// directory, a dot segment or a miss. Pinning is idempotent: an already-pinned path keeps its place.
		if (pinned) await statLibraryFile(bot.libraryRootsFor(record.slug), relativePath);
		const current = record.pins ?? [];
		let next: string[];
		if (pinned) {
			if (current.includes(relativePath)) return record;
			next = [...current, relativePath];
			// The cap counts what is STORED: a pin whose file is gone still holds its slot until it is unpinned.
			if (next.length > BOT_PINS_MAX)
				throw new BotPinsError(`A bot can pin at most ${BOT_PINS_MAX} files.`);
		} else {
			if (!current.includes(relativePath)) return record;
			next = current.filter((entry) => entry !== relativePath);
		}
		await bot.harness.commit(async (tx) => {
			const entry = await tx.doc(BotDoc, slug, slug);
			if (entry.conversationId !== record.conversationId)
				throw new Error(`unknown bot ${JSON.stringify(slug)}`); // deleted by someone else meanwhile
			if (next.length > 0) entry.pins = next;
			else delete entry.pins;
		}, ctx);
		const updated = await botBySlug(bot.harness, slug);
		if (!updated) throw new Error(`unknown bot ${JSON.stringify(slug)}`);
		return updated;
	});
}
