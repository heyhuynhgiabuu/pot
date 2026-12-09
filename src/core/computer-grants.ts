// One-shot Computer permissions (C1), isolated from egress and connector grants in computer-grants.json.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isCardGrant, validConversation } from "../sandbox/egress.ts";

/** How long an allowed Computer call may be retried. */
export const COMPUTER_GRANT_TTL_MS = 30 * 60_000;
/** One exact approved tool invocation. */
export type ComputerGrant = {
	id: string;
	tool: string;
	argsHash: string;
	expiresAt: number;
	/** The conversation the card was raised in; absent on older records (see `isCardGrant`). */
	conversation?: number;
};

/** Read grants, failing closed on absent or malformed files. */
export function readComputerGrants(dir: string): ComputerGrant[] {
	try {
		const value = JSON.parse(readFileSync(path.join(dir, "computer-grants.json"), "utf8")) as {
			grants?: unknown;
		};
		return Array.isArray(value.grants)
			? value.grants.filter(
					(grant): grant is ComputerGrant =>
						typeof grant?.id === "string" &&
						typeof grant?.tool === "string" &&
						typeof grant?.argsHash === "string" &&
						typeof grant?.expiresAt === "number" &&
						validConversation(grant),
				)
			: [];
	} catch {
		return [];
	}
}

/** Add or replace a grant by (conversation, approval id). */
export function addComputerGrant(dir: string, grant: ComputerGrant): void {
	writeGrants(dir, [
		...readComputerGrants(dir).filter((item) => !isCardGrant(item, grant.id, grant.conversation)),
		grant,
	]);
}

/** Revoke every unused grant for card `id` of `conversation`. */
export function removeComputerGrantsOf(dir: string, conversation: number, id: string): void {
	const before = readComputerGrants(dir);
	const after = before.filter((grant) => !isCardGrant(grant, id, conversation));
	if (before.length !== after.length) writeGrants(dir, after);
}

/** Consume exactly one live grant for the tool and complete argument hash. */
export function takeComputerGrant(
	dir: string,
	tool: string,
	hash: string,
	now: number,
): ComputerGrant | undefined {
	const before = readComputerGrants(dir);
	const live = before.filter((grant) => grant.expiresAt > now);
	const at = live.findIndex((grant) => grant.tool === tool && grant.argsHash === hash);
	const taken = at < 0 ? undefined : live.splice(at, 1)[0];
	if (live.length !== before.length) writeGrants(dir, live);
	return taken;
}

function writeGrants(dir: string, grants: ComputerGrant[]): void {
	const file = path.join(dir, "computer-grants.json");
	if (grants.length === 0) {
		rmSync(file, { force: true });
		return;
	}
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = `${file}.tmp-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify({ grants })}\n`, { mode: 0o600 });
	renameSync(tmp, file);
}
