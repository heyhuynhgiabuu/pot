// One-shot grants for connector tools (docs/connectors-design.md, decision D3). This is the MCP twin of the egress grants
// in src/sandbox/egress.ts, and it is deliberately a SEPARATE file: an egress grant opens one HTTP request inside the
// bot's VM (the launcher matches host, method and path for a request), a connector grant opens one MCP tool call in this
// process (the gate matches server, tool and a hash of the arguments). Keeping them apart means neither matcher can ever
// satisfy the other; a bot's directory holds both files.
//
//   `<dataDir>/state/egress/<bot>/tool-grants.json` (0600): `{ grants: [{ id, server, tool, argsHash, expiresAt }] }`
//
// A grant is consumed by the first matching call (`takeConnectorGrant`), so a second identical call raises a new card, and
// an argument that differs at all hashes differently and needs its own approval. Written read-modify-write through a
// rename, so a reader never sees a half-written file, and only when something changed.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { egressDirFor, isCardGrant, validConversation } from "../sandbox/egress.ts";
import { DEFAULT_ACCOUNT } from "./connector-vault.ts";

/** How long an Allow lets exactly one matching tool call through. */
export const CONNECTOR_GRANT_TTL_MS = 30 * 60_000;

/** One permission to call a connector tool once, until `expiresAt`. */
export type ConnectorGrant = {
	/** The approval id it was decided for. */
	id: string;
	/** The MCP server's name (what the record and the card name). */
	server: string;
	/** The connector account id this grant was approved for (absent on legacy grants -> `"default"`). */
	account?: string;
	/** The MCP tool's own name, as the server lists it. */
	tool: string;
	/** `argsHash` of the arguments the user saw on the card. */
	argsHash: string;
	/** Epoch ms. */
	expiresAt: number;
	/** The conversation the card was raised in; absent on older records (see `isCardGrant`). */
	conversation?: number;
};

type GrantsFile = { grants: ConnectorGrant[] };

const grantsPath = (dir: string) => path.join(dir, "tool-grants.json");

/** The per-bot directory these grants live in (the egress directory, shared with the blocked log and the egress grants). */
export function connectorGrantDir(dataDir: string, botId: string): string {
	return egressDirFor(dataDir, botId);
}

/** `args` as canonical JSON: object keys sorted, recursively, so member order never changes the hash. */
function canonicalArgs(args: unknown): string {
	if (Array.isArray(args)) return `[${args.map((item) => canonicalArgs(item)).join(",")}]`;
	if (typeof args === "object" && args !== null) {
		const entries = Object.entries(args as Record<string, unknown>)
			.filter(([, value]) => value !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([key, value]) => `${JSON.stringify(key)}:${canonicalArgs(value)}`).join(",")}}`;
	}
	return JSON.stringify(args) ?? "null";
}

/** SHA-256 of `canonicalArgs(args)`: what a grant is keyed by, so equal arguments match and a changed one does not. */
export function argsHash(args: unknown): string {
	return createHash("sha256").update(canonicalArgs(args)).digest("hex").slice(0, 32);
}

/** The arguments as the card shows them and the gate hashes them: the canonical JSON, in one block of plain text. */
export function argsText(args: unknown): string {
	return canonicalArgs(args);
}

/** The grants still in the file (expired ones included: `takeConnectorGrant` prunes them). */
export function readConnectorGrants(dir: string): ConnectorGrant[] {
	let raw: string;
	try {
		raw = readFileSync(grantsPath(dir), "utf8");
	} catch {
		return [];
	}
	try {
		const value = JSON.parse(raw) as Partial<GrantsFile>;
		const grants = Array.isArray(value.grants) ? value.grants : [];
		return grants.filter(
			(grant): grant is ConnectorGrant =>
				typeof grant?.id === "string" &&
				typeof grant?.server === "string" &&
				(grant.account === undefined || typeof grant.account === "string") &&
				typeof grant?.tool === "string" &&
				typeof grant?.argsHash === "string" &&
				typeof grant?.expiresAt === "number" &&
				validConversation(grant),
		);
	} catch {
		return []; // unparseable: no grant (refuse, ask again)
	}
}

/** Add one grant (called when the user allows a connector card). Returns the grants afterwards. */
export function addConnectorGrant(dir: string, grant: ConnectorGrant): ConnectorGrant[] {
	const before = readConnectorGrants(dir);
	const grants = before.filter((existing) => !isCardGrant(existing, grant.id, grant.conversation));
	grants.push(grant);
	writeConnectorGrants(dir, grants);
	return grants;
}

/** Drop every grant of card `id` of `conversation` (a denial, a cancellation). */
export function removeConnectorGrantsOf(
	dir: string,
	conversation: number,
	id: string,
): ConnectorGrant[] {
	const before = readConnectorGrants(dir);
	const grants = before.filter((grant) => !isCardGrant(grant, id, conversation));
	if (grants.length !== before.length) writeConnectorGrants(dir, grants); // nothing to drop: no write
	return grants;
}

/**
 * Take the first unexpired grant matching `server`, `tool` AND `argsHash`, removing it: the next identical call finds
 * none and asks again. Expired grants are dropped on the way.
 */
export function takeConnectorGrant(
	dir: string,
	call: { server: string; account?: string; tool: string; argsHash: string },
	now: number,
): ConnectorGrant | undefined {
	const grants = readConnectorGrants(dir);
	const live = grants.filter((grant) => grant.expiresAt > now);
	const callAccount = call.account ?? DEFAULT_ACCOUNT;
	const at = live.findIndex(
		(grant) =>
			grant.server === call.server &&
			(grant.account ?? DEFAULT_ACCOUNT) === callAccount &&
			grant.tool === call.tool &&
			grant.argsHash === call.argsHash,
	);
	if (at < 0) {
		if (live.length !== grants.length) writeConnectorGrants(dir, live); // prune only
		return undefined;
	}
	const [taken] = live.splice(at, 1);
	writeConnectorGrants(dir, live);
	return taken;
}

/** Write the grants file atomically with mode 0600; an empty list removes it. */
function writeConnectorGrants(dir: string, grants: readonly ConnectorGrant[]): void {
	const file = grantsPath(dir);
	if (grants.length === 0) {
		rmSync(file, { force: true });
		return;
	}
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = `${file}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify({ grants: [...grants] } satisfies GrantsFile)}\n`, {
		mode: 0o600,
	});
	renameSync(tmp, file);
}
