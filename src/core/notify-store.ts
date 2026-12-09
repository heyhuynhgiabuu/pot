// Pending push deadlines (M7b1): atomic, private JSON like seen-store.ts. No message content or push credentials.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { PendingNotify, PendingNotifyStore } from "./notify-policy.ts";

function isPending(value: unknown): value is PendingNotify {
	if (!value || typeof value !== "object") return false;
	const row = value as Partial<PendingNotify>;
	const validBlockedKind =
		row.blockedKind === undefined ||
		row.blockedKind === "permission" ||
		row.blockedKind === "question" ||
		row.blockedKind === "auth";
	return (
		validBlockedKind &&
		typeof row.target === "string" &&
		typeof row.entryId === "string" &&
		Number.isSafeInteger(Number(row.entryId)) &&
		Number(row.entryId) > 0 &&
		typeof row.deadline === "number" &&
		Number.isSafeInteger(row.deadline) &&
		(row.kind === "reply" ||
			row.kind === "error" ||
			(row.kind === "approval" &&
				Number.isSafeInteger(row.approval?.conversation) &&
				typeof row.approval?.id === "string"))
	);
}

/** Open the pending deadline store for one installation. */
export function openNotifyStore(stateDir: string): PendingNotifyStore {
	const file = path.join(stateDir, "pending-notify.json");
	return {
		load() {
			try {
				const rows: unknown = JSON.parse(readFileSync(file, "utf8"));
				return Array.isArray(rows) ? rows.filter(isPending) : [];
			} catch {
				return [];
			}
		},
		save(rows) {
			const temp = `${file}.${process.pid}.tmp`;
			writeFileSync(temp, `${JSON.stringify(rows)}\n`, { mode: 0o600 });
			renameSync(temp, file);
		},
	};
}
