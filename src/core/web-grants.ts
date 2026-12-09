// One-shot grants for `web_fetch` URLs that require user approval (P0-6 URL-provenance rule).
// Stored in `<dataDir>/state/egress/<bot>/web-grants.json` (0600), separate from `grants.json` (VM egress) and
// `tool-grants.json` (MCP connectors) so neither matcher can satisfy another.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { egressDirFor, isCardGrant, validConversation } from "../sandbox/egress.ts";

/** How long an Allow lets exactly one matching `web_fetch` call through. */
export const WEB_GRANT_TTL_MS = 30 * 60_000;

export type WebGrant = {
	/** Approval id it was decided for. */
	id: string;
	/** Exact URL hash (`urlHash(url)`). */
	urlHash: string;
	/** Epoch ms. */
	expiresAt: number;
	/** The conversation the card was raised in; absent on older records (see `isCardGrant`). */
	conversation?: number;
};

type GrantsFile = { grants: WebGrant[] };

const grantsPath = (dir: string) => path.join(dir, "web-grants.json");

export function webGrantDir(dataDir: string, botId: string): string {
	return egressDirFor(dataDir, botId);
}

export function urlHash(url: string): string {
	return createHash("sha256").update(url).digest("hex").slice(0, 32);
}

export function readWebGrants(dir: string): WebGrant[] {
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
			(grant): grant is WebGrant =>
				typeof grant?.id === "string" &&
				typeof grant?.urlHash === "string" &&
				typeof grant?.expiresAt === "number" &&
				validConversation(grant),
		);
	} catch {
		return [];
	}
}

export function addWebGrant(dir: string, grant: WebGrant): WebGrant[] {
	const before = readWebGrants(dir);
	const grants = before.filter((existing) => !isCardGrant(existing, grant.id, grant.conversation));
	grants.push(grant);
	writeWebGrants(dir, grants);
	return grants;
}

/** Drop every grant of card `id` of `conversation`. */
export function removeWebGrantsOf(dir: string, conversation: number, id: string): WebGrant[] {
	const before = readWebGrants(dir);
	const grants = before.filter((grant) => !isCardGrant(grant, id, conversation));
	if (grants.length !== before.length) writeWebGrants(dir, grants);
	return grants;
}

export function takeWebGrant(dir: string, url: string, now: number): WebGrant | undefined {
	const targetHash = urlHash(url);
	const grants = readWebGrants(dir);
	const live = grants.filter((grant) => grant.expiresAt > now);
	const at = live.findIndex((grant) => grant.urlHash === targetHash);
	if (at < 0) {
		if (live.length !== grants.length) writeWebGrants(dir, live);
		return undefined;
	}
	const [taken] = live.splice(at, 1);
	writeWebGrants(dir, live);
	return taken;
}

function writeWebGrants(dir: string, grants: readonly WebGrant[]): void {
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
