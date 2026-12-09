// Owner-wide permissions (permissions wave 4). Effective rules, read fresh for every call:
// | Gate | Ask every time | Auto-review (= today's fixed rule, unchanged) | Allow everything |
// | egress send (non-GET to allowlisted host, approvals.ts raise after bash) | card | card | card |
// | connector tool set Always allow | card | runs | runs |
// | connector tool set Auto-review (`review`) | card | card unless an Allow rule matches (direct chat, checks pass) | same as Auto-review |
// | connector tool set Ask | card | card | card (still asks: connector writes act on owner accounts — email, payments, purchases — which SECURITY_MODEL.md marks critical) |
// | connector tool set Never | blocked (not offered) in every mode |
// | Computer rule allow (bash/write/edit) | card | runs | runs |
// | Computer rule ask | card | card | runs, no card |
// | Computer rule never | blocked in every mode, with a plain sentence to the model |
// | vault login first use, skill save, web_fetch URL-provenance card | card in every mode |
// `read` is never gated by the Computer rule.
// Session scope: pi-durable dist/documents.d.ts:9-11; checkpoint policy: dist/types.d.ts:69-70.

import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { DocumentReader, Harness, Tx } from "@earendil-works/pi-durable";
import { defineDoc } from "@earendil-works/pi-durable";

/** Owner-wide approval policy. */
export type ApprovalMode = "ask" | "auto" | "allow-all";
/** Policy for bash, write and edit, never read. */
export type ComputerRule = "allow" | "ask" | "never";
/** Stored owner permissions. */
export type Permissions = {
	mode: ApprovalMode;
	computer: ComputerRule;
	askRules: PermissionRule[];
	allowRules: PermissionRule[];
};
/** One owner-written rule, identified by the server. */
export type PermissionRule = { id: string; text: string; createdAt: number };

/** Session-wide permissions, defaulting to today's automatic review. */
export const PermissionsDoc = defineDoc<Permissions>({
	kind: "pibot.permissions",
	version: 1,
	scope: "session",
	initial: () => ({ mode: "auto", computer: "allow", askRules: [], allowRules: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

/** Whether an external value is an approval mode. */
export function isApprovalMode(value: unknown): value is ApprovalMode {
	return value === "ask" || value === "auto" || value === "allow-all";
}

/** Whether an external value is a computer rule. */
export function isComputerRule(value: unknown): value is ComputerRule {
	return value === "allow" || value === "ask" || value === "never";
}

/** Read current permissions without creating a document. */
export async function readPermissions(reader: DocumentReader): Promise<Readonly<Permissions>> {
	const saved = await reader.snapshot(PermissionsDoc, BACKGROUND_CONTEXT);
	return {
		mode: saved?.mode ?? "auto",
		computer: saved?.computer ?? "allow",
		askRules: saved?.askRules ?? [],
		allowRules: saved?.allowRules ?? [],
	};
}

/** Invalid owner rule input, suitable for a plain HTTP 400. */
export class PermissionRuleError extends Error {}

/** Add one validated rule atomically, enforcing the per-list limit. */
export async function addPermissionRule(
	harness: Harness,
	list: "ask" | "allow",
	text: string,
	now: number,
): Promise<void> {
	const trimmed = text.trim();
	if (!trimmed || trimmed.length > 1000)
		throw new PermissionRuleError("Write a rule between 1 and 1000 characters.");
	await harness.commit(async (tx) => {
		const doc = await tx.doc(PermissionsDoc);
		const key = list === "ask" ? "askRules" : "allowRules";
		const rules = doc[key] ?? [];
		if (rules.length >= 50)
			throw new PermissionRuleError("Each list can have up to 50 rules. Remove a rule first.");
		doc[key] = [...rules, { id: randomUUID(), text: trimmed, createdAt: now }];
	}, BACKGROUND_CONTEXT);
}

/** Remove a rule by its server-generated id; repeated removals are harmless. */
export async function removePermissionRule(harness: Harness, id: string): Promise<void> {
	await harness.commit(async (tx) => {
		const doc = await tx.doc(PermissionsDoc);
		doc.askRules = (doc.askRules ?? []).filter((rule) => rule.id !== id);
		doc.allowRules = (doc.allowRules ?? []).filter((rule) => rule.id !== id);
	}, BACKGROUND_CONTEXT);
}

const permissionsSync = new WeakMap<Harness, (tx: Tx) => Promise<void>>();

/** Register a commit-time hook (bots.ts `syncAllBotToolsIn`) run atomically inside `setPermissions`. */
export function registerPermissionsSync(harness: Harness, sync: (tx: Tx) => Promise<void>): void {
	permissionsSync.set(harness, sync);
}

/** Save only the supplied permission fields. */
export async function setPermissions(harness: Harness, patch: Partial<Permissions>): Promise<void> {
	await harness.commit(async (tx) => {
		Object.assign(await tx.doc(PermissionsDoc), patch);
		await permissionsSync.get(harness)?.(tx);
	}, BACKGROUND_CONTEXT);
}
