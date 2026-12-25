// The M3b egress approval channel between the sandbox launcher and pi-bot (docs/m3-design.md "M3b — approvals").
//
// Problem: the HTTP(S) policy runs in the launcher process (the VM owner), not in pi-bot's process, so the two cannot
// call each other. The channel lives in a 0700 per-bot directory:
//
//   - `active-run.json` (0600, guarded by `active-run.json.lock`): tracks active bash runs (with PID pruning) so the
//     launcher stamps `runId` only when a single run is active, and stamps `runId: ""` when runs overlap.
//   - `blocked.<runId>.jsonl` / `blocked.jsonl` / `blocked.ambiguous.jsonl` (0600): the launcher appends one line per
//     refused send attempt `{at, method, host, path, runId?}`. Uniquely attributed runs go to `blocked.<runId>.jsonl`;
//     legacy unattributed writes (`runId === undefined`) go to `blocked.jsonl`; overlapping ambiguous writes (`runId === ""`)
//     go to `blocked.ambiguous.jsonl` so scoped `takeBlocked(dir, { runId })` never rewrites them. Scoped `takeBlocked`
//     also sweeps orphaned per-run, ambiguous, and stale `.taken-*` files older than 1 hour.
//   - `grants.json` (0600, guarded by `grants.lock` + atomic temp rename + `flushDir`): the launcher re-reads it for
//     every request. An entry `{id, host, method, path, expiresAt}` lets exactly one matching non-GET/HEAD request through
//     (same host, same method, same path-and-query preview as the card showed), then it is removed (one-shot, 30 minutes).
//     A grant is consumed by the first request that matches, before gondolin's own later checks (see `createEgressGate`).
//
// What is gated: sending data out — any request whose method is not GET or HEAD to a host on the bot's allowlist.
// Reads pass. A host that is not allowlisted is not approvable: the allowlist refuses it as before and the launcher
// writes no line (a card would promise a send the allowlist still forbids).

import { createHash, randomBytes } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";

/** How long a grant lets one matching request through. */
export const GRANT_TTL_MS = 30 * 60_000;

/** Most lines `blocked.jsonl` keeps; a runaway loop in the guest must not grow the file without bound. */
export const MAX_BLOCKED_LINES = 200;

/** One refused send attempt, as the launcher writes it and pi-bot reads it. */
export type BlockedAttempt = {
	/** Epoch ms of the attempt (the launcher's clock). */
	at: number;
	method: string;
	host: string;
	/** Path and query, shortened (see `pathPreview`). */
	path: string;
	/** SHA-256 hash binding full path + disallowed header names when truncated or header-gated. */
	pathHash?: string;
	/** Sorted lowercase names of disallowed request headers on a gated GET/HEAD (never values). */
	blockedHeaders?: string[];
	/** Originating bash tool run id (`t<taskId>-<callId>`) for per-run attribution. */
	runId?: string;
	/** Originating durable tool task id. */
	taskId?: number;
	/** Originating conversation id. */
	conversationId?: number;
};

/** Currently executing bash run metadata written by pi-bot and read by the launcher for per-run attribution. */
export type ActiveRun = {
	runId: string;
	taskId: number;
	conversationId: number;
	at: number;
	pid?: number;
	/** True when the conversation has ingested external untrusted content before this bash run. */
	tainted?: boolean;
};

/** One permission to send: exactly one matching request, until `expiresAt`. */
export type Grant = {
	/** The approval id it was decided for (so pi-bot can mark the doc consumed). */
	id: string;
	host: string;
	method: string;
	/** The path-and-query preview the card showed (`pathPreview`): the grant opens that request, not the whole host. */
	path: string;
	/** Optional SHA-256 hash binding full path + disallowed header names when truncated or header-gated. */
	pathHash?: string;
	/** Epoch ms. */
	expiresAt: number;
	/**
	 * The conversation the card was raised in. Card ids are per conversation, so `id` alone names two cards of one bot;
	 * `(conversation, id)` names one. Absent on grants written before this field: those match any conversation's id.
	 */
	conversation?: number;
};

type GrantsFile = { grants: Grant[] };

/**
 * Whether `grant` belongs to card `id` of `conversation`. A record without a conversation (written before the field
 * existed) belongs to every conversation's `id`: it is dropped and replaced exactly as it was, never kept wider.
 */
export function isCardGrant(
	grant: { id: string; conversation?: number },
	id: string,
	conversation: number | undefined,
): boolean {
	return (
		grant.id === id && (grant.conversation === undefined || grant.conversation === conversation)
	);
}

/** Whether a stored `conversation` is absent or a number (anything else is a malformed record: no grant). */
export function validConversation(grant: { conversation?: unknown }): boolean {
	return grant.conversation === undefined || typeof grant.conversation === "number";
}

/** Longest path preview stored (a card shows it; a long query string is not worth keeping whole). */
export const MAX_PATH_PREVIEW = 300;

/** Longest no-query path auto-allowed for an untainted exact-host bash GET/HEAD (allows PyPI wheel paths). */
export const MAX_EGRESS_GET_PATH = 256;

/** Longest no-query path auto-allowed for a tainted exact-host bash GET/HEAD. */
export const MAX_TAINTED_EGRESS_GET_PATH = 64;

/** Maximum length for an auto-allowed read header value before gating. */
export const MAX_SAFE_HEADER_VALUE_CHARS = 200;

/** Longest untainted User-Agent value allowed automatically (`pip` JSON UAs are ~300–400 chars). */
export const MAX_UNTAINTED_USER_AGENT_CHARS = 512;

/** Lowercase header names allowed on auto-allowed bash GET/HEAD requests when values are bounded and non-secret. */
export const SAFE_EGRESS_READ_HEADERS = new Set([
	"host",
	"user-agent",
	"accept",
	"accept-encoding",
	"accept-language",
	"accept-charset",
	"connection",
	"if-none-match",
	"if-modified-since",
	"range",
	"cache-control",
	"pragma",
	"te",
]);

const ETAG_READ_HEADERS = new Set(["if-none-match"]);
const STANDARD_HASH_HEX_LENGTHS = new Set([32, 40, 64]);

const EGRESS_KEY_SHAPES: readonly RegExp[] = [
	/\bsk-[A-Za-z0-9_-]{16,}/u,
	/\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/u,
	/\bgh[pousr]_[A-Za-z0-9]{20,}/u,
	/\bgithub_pat_[A-Za-z0-9_]{20,}/u,
	/\bxox[abprs]-[A-Za-z0-9-]{10,}/u,
	/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u,
	/\bAIza[0-9A-Za-z_-]{35}\b/u,
	/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/u,
	/\bbearer\s+[A-Za-z0-9._~+/=-]{20,}/iu,
];

function shannonEntropy(token: string): number {
	const counts = new Map<string, number>();
	for (const ch of token) counts.set(ch, (counts.get(ch) ?? 0) + 1);
	let bits = 0;
	for (const n of counts.values()) bits -= (n / token.length) * Math.log2(n / token.length);
	return bits;
}

function hasSensitiveEgressToken(text: string, allowHashHex: boolean): boolean {
	if (EGRESS_KEY_SHAPES.some((shape) => shape.test(text))) return true;
	for (const match of text.matchAll(/[A-Za-z0-9_+=]{32,}/gu)) {
		const token = match[0];
		if (
			allowHashHex &&
			STANDARD_HASH_HEX_LENGTHS.has(token.length) &&
			/^[0-9a-f]+$/iu.test(token)
		) {
			continue;
		}
		if (/[A-Za-z]/u.test(token) && /\d/u.test(token) && shannonEntropy(token) >= 3.5) return true;
	}
	return false;
}

/** SHA-256 grant binding for truncated paths (`> MAX_PATH_PREVIEW`) or header-gated read requests. */
export function egressPathHash(
	fullPath: string,
	blockedHeaders?: readonly string[],
): string | undefined {
	if (fullPath.length <= MAX_PATH_PREVIEW && (!blockedHeaders || blockedHeaders.length === 0)) {
		return undefined;
	}
	return createHash("sha256")
		.update(JSON.stringify({ path: fullPath, headers: blockedHeaders ? [...blockedHeaders] : [] }))
		.digest("hex");
}

/** Inspect a bash GET/HEAD request to decide whether it may auto-allow or requires an approval card. */
export function inspectReadRequest(
	request: Request,
	options: { exactHost: boolean; tainted: boolean },
):
	| { allow: true }
	| {
			allow: false;
			reason: "wildcard" | "query" | "path" | "headers" | "sensitive-path";
			blockedHeaders?: string[];
	  } {
	const disallowed = new Set<string>();
	request.headers.forEach((value, rawName) => {
		const name = rawName.toLowerCase();
		const maxHeaderChars =
			!options.tainted && name === "user-agent"
				? MAX_UNTAINTED_USER_AGENT_CHARS
				: MAX_SAFE_HEADER_VALUE_CHARS;
		if (
			!SAFE_EGRESS_READ_HEADERS.has(name) ||
			value.length > maxHeaderChars ||
			hasSensitiveEgressToken(value, ETAG_READ_HEADERS.has(name) && !options.tainted)
		) {
			disallowed.add(name);
		}
	});
	if (disallowed.size > 0) {
		return { allow: false, reason: "headers", blockedHeaders: [...disallowed].sort() };
	}
	if (!options.exactHost) return { allow: false, reason: "wildcard" };
	const url = new URL(request.url);
	const beforeHash = request.url.split("#", 1)[0] ?? request.url;
	if (url.search !== "" || beforeHash.includes("?")) return { allow: false, reason: "query" };
	const maxPath = options.tainted ? MAX_TAINTED_EGRESS_GET_PATH : MAX_EGRESS_GET_PATH;
	if (url.pathname.length > maxPath) return { allow: false, reason: "path" };
	const segments: string[] = [];
	for (const segment of url.pathname.split("/")) {
		if (!segment) continue;
		let decoded = segment;
		try {
			decoded = decodeURIComponent(segment);
		} catch {
			// keep raw segment
		}
		segments.push(decoded);
	}
	for (let i = 0; i < segments.length; i += 1) {
		const decoded = segments[i] ?? "";
		// PyPI (`files.pythonhosted.org`) splits a 64-hex BLAKE2b-256 digest as `/<2-hex>/<2-hex>/<60-hex>/<file>`.
		const isPypiSplitHash =
			!options.tainted &&
			i >= 2 &&
			/^[0-9a-f]{60}$/iu.test(decoded) &&
			/^[0-9a-f]{2}$/iu.test(segments[i - 1] ?? "") &&
			/^[0-9a-f]{2}$/iu.test(segments[i - 2] ?? "");
		if (isPypiSplitHash) continue;
		if (hasSensitiveEgressToken(decoded, !options.tainted)) {
			return { allow: false, reason: "sensitive-path" };
		}
	}
	return { allow: true };
}

/** A request's method that sends nothing: reads pass the gate. */
export function isReadMethod(method: string): boolean {
	return method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD";
}

/** `/path?query`, shortened to `MAX_PATH_PREVIEW` characters. */
export function pathPreview(pathAndQuery: string): string {
	return pathAndQuery.length > MAX_PATH_PREVIEW
		? `${pathAndQuery.slice(0, MAX_PATH_PREVIEW)}…`
		: pathAndQuery;
}

/**
 * The per-bot directory of the channel: `<dataDir>/state/egress/<botId>`, 0700. The id is sanitized exactly as
 * `createSandboxEnv` sanitizes it, so the launcher and pi-bot always name the same directory.
 */
export function egressDirFor(dataDir: string, botId: string): string {
	const id = botId.replace(/[^A-Za-z0-9._-]/g, "-");
	return path.join(dataDir, "state", "egress", id);
}

/** Create `dir` with mode 0700 (idempotent); returns it. */
export function ensureEgressDir(dir: string): string {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	return dir;
}

const blockedPath = (dir: string) => path.join(dir, "blocked.jsonl");
const blockedAmbiguousPath = (dir: string) => path.join(dir, "blocked.ambiguous.jsonl");
const grantsPath = (dir: string) => path.join(dir, "grants.json");
const grantsLockPath = (dir: string) => path.join(dir, "grants.lock");
const activeRunPath = (dir: string) => path.join(dir, "active-run.json");
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function sanitizeRunId(runId: string): string {
	return runId.replace(/[^A-Za-z0-9._-]/g, "_");
}

function blockedPathForRun(dir: string, runId: string): string {
	return path.join(dir, `blocked.${sanitizeRunId(runId)}.jsonl`);
}

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Flush directory metadata after an atomic rename so the directory entry is durable on crash. */
export function flushDir(dir: string): void {
	let fd: number | undefined;
	try {
		fd = openSync(dir, "r");
		fsyncSync(fd);
	} catch {
		// Some filesystems disallow fsync on directory fds; ignore benign platform errors.
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore
			}
		}
	}
}

/**
 * Synchronous cross-process exclusive file lock (`O_CREAT | O_EXCL` + `Atomics.wait` backoff + stale-lock recovery).
 * Serializes `grants.json` read-modify-write between pi-bot and sandbox launcher processes.
 */
export function withFileLock<T>(lockPath: string, fn: () => T, timeoutMs = 5_000): T {
	ensureEgressDir(path.dirname(lockPath));
	const deadline = Date.now() + timeoutMs;
	const reclaimLockPath = `${lockPath}.reclaim`;
	for (;;) {
		const token = randomBytes(8).toString("hex");
		try {
			const fd = openSync(lockPath, "wx", 0o600);
			try {
				writeFileSync(
					fd,
					`${JSON.stringify({ pid: process.pid, token, at: Date.now() })}\n`,
					"utf8",
				);
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
			try {
				return fn();
			} finally {
				try {
					const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { token?: unknown };
					if (parsed.token === token) rmSync(lockPath, { force: true });
				} catch {
					// Lock was already removed or replaced; do not unlink another holder's lock.
				}
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			// Recover stale lock safely under a dedicated O_EXCL reclaim guard, re-verifying the stale token/mtime
			// before unlinking so two racing waiters can never delete a fresh live lock acquired by a third holder.
			let st: ReturnType<typeof statSync>;
			try {
				st = statSync(lockPath);
			} catch {
				// Lock disappeared between EEXIST and stat: retry immediately.
				continue;
			}
			const age = Date.now() - st.mtimeMs;
			let deadHolder = false;
			let observedToken: string | undefined;
			try {
				const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as {
					pid?: unknown;
					token?: unknown;
				};
				if (typeof parsed.token === "string") observedToken = parsed.token;
				if (typeof parsed.pid === "number" && !isPidAlive(parsed.pid)) deadHolder = true;
			} catch {
				// Lock file may still be mid-write; rely on age.
			}
			if (deadHolder || age > LOCK_STALE_MS) {
				try {
					const rfd = openSync(reclaimLockPath, "wx", 0o600);
					closeSync(rfd);
					try {
						const st2 = statSync(lockPath);
						let sameLock = st2.mtimeMs === st.mtimeMs && st2.ino === st.ino;
						if (observedToken !== undefined) {
							try {
								const parsed2 = JSON.parse(readFileSync(lockPath, "utf8")) as {
									token?: unknown;
								};
								sameLock = parsed2.token === observedToken;
							} catch {
								sameLock = false;
							}
						}
						if (sameLock) rmSync(lockPath, { force: true });
					} catch {
						// Lock disappeared before verification.
					} finally {
						rmSync(reclaimLockPath, { force: true });
					}
				} catch {
					// Another waiter holds reclaimLockPath; clear it only if orphaned (> 5s old).
					try {
						if (Date.now() - statSync(reclaimLockPath).mtimeMs > 5_000) {
							rmSync(reclaimLockPath, { force: true });
						}
					} catch {
						// ignore
					}
					if (Date.now() >= deadline) {
						throw new Error(`timed out acquiring file lock ${lockPath}`);
					}
					Atomics.wait(LOCK_WAIT_BUF, 0, 0, 10);
				}
				continue;
			}
			if (Date.now() >= deadline) {
				throw new Error(`timed out acquiring file lock ${lockPath}`);
			}
			Atomics.wait(LOCK_WAIT_BUF, 0, 0, 10);
		}
	}
}

function readActiveRuns(dir: string): ActiveRun[] {
	try {
		const raw = readFileSync(activeRunPath(dir), "utf8");
		const parsed = JSON.parse(raw) as Partial<ActiveRun> & { runs?: unknown };
		const entries = Array.isArray(parsed.runs) ? parsed.runs : [parsed];
		const out: ActiveRun[] = [];
		for (const item of entries) {
			if (typeof item !== "object" || item === null) continue;
			const candidate = item as Partial<ActiveRun>;
			if (
				typeof candidate.runId === "string" &&
				candidate.runId !== "" &&
				typeof candidate.taskId === "number" &&
				typeof candidate.conversationId === "number" &&
				typeof candidate.at === "number"
			) {
				if (typeof candidate.pid === "number" && !isPidAlive(candidate.pid)) continue;
				out.push({
					runId: candidate.runId,
					taskId: candidate.taskId,
					conversationId: candidate.conversationId,
					at: candidate.at,
					...(typeof candidate.pid === "number" ? { pid: candidate.pid } : {}),
					...(typeof candidate.tainted === "boolean" ? { tainted: candidate.tainted } : {}),
				});
			}
		}
		return out;
	} catch {
		return [];
	}
}

/** Record an active bash run so the launcher stamps blocked attempts only when uniquely attributable. */
export function setActiveRun(dir: string, run: ActiveRun): void {
	try {
		ensureEgressDir(dir);
		withFileLock(`${activeRunPath(dir)}.lock`, () => {
			const runs = readActiveRuns(dir).filter((item) => item.runId !== run.runId);
			runs.push({ ...run, pid: run.pid ?? process.pid });
			writeAtomic(activeRunPath(dir), `${JSON.stringify({ runs })}\n`);
		});
	} catch {
		// Best-effort attribution marker; never break tool execution.
	}
}

/** Read the uniquely active bash run marker, or undefined when zero or multiple runs overlap. */
export function readActiveRun(dir: string): ActiveRun | undefined {
	const runs = readActiveRuns(dir);
	return runs.length === 1 ? runs[0] : undefined;
}

/** Remove `runId` from the active bash run marker set. */
export function clearActiveRun(dir: string, runId: string): void {
	try {
		if (!existsSync(activeRunPath(dir))) return;
		withFileLock(`${activeRunPath(dir)}.lock`, () => {
			const runs = readActiveRuns(dir).filter((item) => item.runId !== runId);
			if (runs.length === 0) rmSync(activeRunPath(dir), { force: true });
			else writeAtomic(activeRunPath(dir), `${JSON.stringify({ runs })}\n`);
		});
	} catch {
		// ignore
	}
}

/** Append one refused attempt (the launcher). Never throws at the caller: a full disk must not break a request. */
export function logBlocked(dir: string, attempt: BlockedAttempt): void {
	try {
		ensureEgressDir(dir);
		const file =
			attempt.runId === ""
				? blockedAmbiguousPath(dir)
				: attempt.runId
					? blockedPathForRun(dir, attempt.runId)
					: blockedPath(dir);
		// A guest stuck in a retry loop could append forever; keep the newest MAX_BLOCKED_LINES lines.
		if (existsSync(file) && statSync(file).size > 64 * 1024) {
			const kept = parseBlocked(readFileSync(file, "utf8")).slice(-MAX_BLOCKED_LINES);
			writeAtomic(file, kept.map((line) => `${JSON.stringify(line)}\n`).join(""));
		}
		appendFileSync(file, `${JSON.stringify(attempt)}\n`, { mode: 0o600 });
	} catch {
		// The request is refused either way; a lost line only costs a card.
	}
}

/** Parse blocked-log text: one JSON line each; malformed (half-written) lines are skipped. */
function parseBlocked(raw: string): BlockedAttempt[] {
	const out: BlockedAttempt[] = [];
	for (const line of raw.split("\n")) {
		if (line.trim() === "") continue;
		try {
			const value = JSON.parse(line) as Partial<BlockedAttempt>;
			if (
				typeof value.method === "string" &&
				typeof value.host === "string" &&
				typeof value.path === "string" &&
				typeof value.at === "number"
			) {
				const blockedHeaders = Array.isArray(value.blockedHeaders)
					? value.blockedHeaders.filter(
							(name): name is string => typeof name === "string" && name !== "",
						)
					: undefined;
				out.push({
					at: value.at,
					method: value.method,
					host: value.host,
					path: value.path,
					...(typeof value.pathHash === "string" && value.pathHash !== ""
						? { pathHash: value.pathHash }
						: {}),
					...(blockedHeaders && blockedHeaders.length > 0 ? { blockedHeaders } : {}),
					...(typeof value.runId === "string" ? { runId: value.runId } : {}),
					...(typeof value.taskId === "number" ? { taskId: value.taskId } : {}),
					...(typeof value.conversationId === "number"
						? { conversationId: value.conversationId }
						: {}),
				});
			}
		} catch {
			// A half-written line (the launcher appends one buffer at a time): skip it.
		}
	}
	return out;
}

/** Every refused attempt recorded and not yet taken, oldest first (optionally filtered to one `runId`). */
export function readBlocked(dir: string, runId?: string): BlockedAttempt[] {
	if (runId !== undefined) {
		const out: BlockedAttempt[] = [];
		try {
			out.push(...parseBlocked(readFileSync(blockedPathForRun(dir, runId), "utf8")));
		} catch {
			// no per-run file yet
		}
		try {
			for (const attempt of parseBlocked(readFileSync(blockedPath(dir), "utf8"))) {
				if (attempt.runId === runId) out.push(attempt);
			}
		} catch {
			// no legacy file
		}
		return out;
	}
	const out: BlockedAttempt[] = [];
	for (const file of [blockedPath(dir), blockedAmbiguousPath(dir)]) {
		try {
			out.push(...parseBlocked(readFileSync(file, "utf8")));
		} catch {
			// file absent
		}
	}
	return out.sort((a, b) => a.at - b.at);
}

/** The lines `takeBlocked` removed from the log, until the caller settles them. */
export type TakenBlocked = {
	attempts: BlockedAttempt[];
	/** The attempts are safely stored (as cards): forget them. */
	done(): void;
	/** Handling failed: put the lines back for the next take; they are appended, so they land AFTER anything appended since. */
	restore(): void;
};

let takeCounter = 0;

/**
 * Take the log atomically: it is renamed to a private name and then read, so a line the launcher appends meanwhile
 * lands in a fresh log file for the next take, never in a file being deleted. When `scope.runId` is given, only that
 * run's `blocked.<runId>.jsonl` (plus matching/unattributed legacy lines) is claimed so concurrent runs never hijack
 * each other's approvals.
 */
export function takeBlocked(dir: string, scope?: { runId?: string }): TakenBlocked {
	const taken: { file: string; target: string }[] = [];
	const claimFile = (target: string) => {
		const base = path.basename(target);
		const mine = `${target}.taken-${process.pid}-${++takeCounter}`;
		try {
			renameSync(target, mine);
			taken.push({ file: mine, target });
		} catch {
			// No log: nothing to take.
		}
		try {
			for (const name of readdirSync(dir)) {
				if (!name.startsWith(`${base}.taken-`)) continue;
				const file = path.join(dir, name);
				if (file === mine || Date.now() - statSync(file).ctimeMs < 60_000) continue;
				const claimed = `${file}.r${process.pid}-${++takeCounter}`;
				renameSync(file, claimed);
				taken.push({ file: claimed, target });
			}
		} catch {
			// A missing directory or a race with another taker: nothing more to recover now.
		}
	};

	if (scope?.runId) {
		claimFile(blockedPathForRun(dir, scope.runId));
		// Also drain legacy `blocked.jsonl` for unattributed lines (backward compatibility with older callers/tests).
		claimFile(blockedPath(dir));
	} else {
		claimFile(blockedPath(dir));
		claimFile(blockedAmbiguousPath(dir));
	}
	// Best-effort sweep of orphaned per-run blocked/taken files older than 1 hour from crashed bash calls.
	// Never unlink files just claimed into `taken`; `.taken-*` checks both mtime and ctime since `renameSync` preserves old mtime, while un-renamed logs use mtime.
	try {
		const claimedPaths = new Set(taken.map((entry) => entry.file));
		const orphanCutoff = Date.now() - 3_600_000;
		for (const name of readdirSync(dir)) {
			const isTaken = name.startsWith("blocked") && name.includes(".taken-");
			if (
				name !== "blocked.jsonl" &&
				((name.startsWith("blocked.") && name.endsWith(".jsonl")) || isTaken)
			) {
				const orphanPath = path.join(dir, name);
				if (claimedPaths.has(orphanPath)) continue;
				const st = statSync(orphanPath);
				// Only `.taken-*` files are created via `renameSync` (which preserves old mtime); un-renamed logs use mtime.
				const lastTouchedMs = isTaken ? Math.max(st.mtimeMs, st.ctimeMs) : st.mtimeMs;
				if (lastTouchedMs < orphanCutoff) {
					rmSync(orphanPath, { force: true });
				}
			}
		}
	} catch {
		// Best-effort cleanup only.
	}

	const kept: BlockedAttempt[] = [];
	const restoredOther: BlockedAttempt[] = [];
	const rawByTarget = new Map<string, string>();
	for (const entry of taken) {
		const text = readFileSync(entry.file, "utf8");
		const parsed = parseBlocked(text);
		if (scope?.runId && entry.target === blockedPath(dir)) {
			for (const attempt of parsed) {
				if (attempt.runId === undefined || attempt.runId === scope.runId) kept.push(attempt);
				else restoredOther.push(attempt);
			}
		} else {
			kept.push(...parsed);
			rawByTarget.set(entry.target, (rawByTarget.get(entry.target) ?? "") + text);
		}
	}
	// Put back any legacy lines that belonged to a different runId so we never steal them.
	for (const other of restoredOther) {
		logBlocked(dir, other);
	}
	return {
		attempts: kept,
		done: () => {
			for (const entry of taken) rmSync(entry.file, { force: true });
		},
		restore: () => {
			try {
				ensureEgressDir(dir);
				if (scope?.runId) {
					const restoreTarget = blockedPathForRun(dir, scope.runId);
					const serialized = kept.map((a) => `${JSON.stringify(a)}\n`).join("");
					if (serialized) appendFileSync(restoreTarget, serialized, { mode: 0o600 });
				} else {
					for (const [target, raw] of rawByTarget) {
						if (raw) appendFileSync(target, raw, { mode: 0o600 });
					}
				}
				for (const entry of taken) rmSync(entry.file, { force: true });
			} catch {
				// The taken files stay on disk and the next take recovers them after a minute.
			}
		},
	};
}

/** Remove all blocked logs (idempotent). Tests and bot deletion; pi-bot's cards go through `takeBlocked`. */
export function clearBlocked(dir: string): void {
	rmSync(blockedPath(dir), { force: true });
	try {
		for (const name of readdirSync(dir)) {
			if (name.startsWith("blocked.") && (name.endsWith(".jsonl") || name.includes(".taken-"))) {
				rmSync(path.join(dir, name), { force: true });
			}
		}
	} catch {
		// Directory may not exist.
	}
}

/** The grants still in the file (expired ones included: `takeGrant` prunes them). */
export function readGrants(dir: string): Grant[] {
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
			(grant): grant is Grant =>
				typeof grant?.id === "string" &&
				typeof grant?.host === "string" &&
				typeof grant?.method === "string" &&
				typeof grant?.path === "string" &&
				(grant.pathHash === undefined || typeof grant.pathHash === "string") &&
				typeof grant?.expiresAt === "number" &&
				validConversation(grant),
		);
	} catch {
		return []; // unparseable: treat as no grant (refuse, ask again)
	}
}

/** Add one grant (pi-bot, when the user allows). Serialized across processes with `grants.lock`. */
export function addGrant(dir: string, grant: Grant): Grant[] {
	ensureEgressDir(dir);
	return withFileLock(grantsLockPath(dir), () => {
		const before = readGrants(dir);
		if (before.some((existing) => JSON.stringify(existing) === JSON.stringify(grant)))
			return before; // already there
		const grants = before.filter(
			(existing) => !isCardGrant(existing, grant.id, grant.conversation),
		);
		grants.push(grant);
		writeGrants(dir, grants);
		return grants;
	});
}

/** Remove a bot's whole channel directory (bot deletion): its blocked log and every grant it still has. */
export function removeEgressDir(dataDir: string, botId: string): void {
	rmSync(egressDirFor(dataDir, botId), { recursive: true, force: true });
}

/** Drop every grant of card `id` of `conversation` (a denial, a cancellation, or a decided-then-cancelled card). */
export function removeGrantsOf(dir: string, conversation: number, id: string): Grant[] {
	return removeGrantsOfBatch(dir, conversation, [id]);
}

/** Drop every grant matching any of `ids` in `conversation` under a single lock acquisition. */
export function removeGrantsOfBatch(
	dir: string,
	conversation: number,
	ids: readonly string[],
): Grant[] {
	if (ids.length === 0 || !existsSync(grantsPath(dir))) return [];
	return withFileLock(grantsLockPath(dir), () => {
		const before = readGrants(dir);
		const grants = before.filter(
			(grant) => !ids.some((id) => isCardGrant(grant, id, conversation)),
		);
		if (grants.length !== before.length) writeGrants(dir, grants); // nothing to drop: no write
		return grants;
	});
}

/**
 * Take the first unexpired grant matching `host`, `method` AND `path` (the launcher, for one request): it is removed
 * from the file, so the next identical request finds none. `path` is the `pathPreview` of path and query, the same
 * (truncated to `MAX_PATH_PREVIEW`) text the card shows, compared exactly. Expired grants are dropped on the way. Hosts
 * and methods compare case-insensitively; hosts ignore one trailing dot, as the allowlist does.
 */
export function takeGrant(
	dir: string,
	host: string,
	method: string,
	path: string,
	now: number,
	pathHash?: string,
): Grant | undefined {
	if (!existsSync(grantsPath(dir))) return undefined;
	return withFileLock(grantsLockPath(dir), () => {
		const grants = readGrants(dir);
		const live = grants.filter((grant) => grant.expiresAt > now);
		const wanted = normalizeHost(host);
		const at = live.findIndex(
			(grant) =>
				normalizeHost(grant.host) === wanted &&
				grant.method.toUpperCase() === method.toUpperCase() &&
				grant.path === path &&
				grant.pathHash === pathHash,
		);
		if (at < 0) {
			if (live.length !== grants.length) writeGrants(dir, live); // prune only
			return undefined;
		}
		const [taken] = live.splice(at, 1);
		writeGrants(dir, live);
		return taken;
	});
}

/** Normalize a host for comparison: lower case, one trailing dot dropped. */
function normalizeHost(host: string): string {
	return host.toLowerCase().replace(/\.$/, "");
}

/** Write the grants file atomically with mode 0600; an empty list removes it. */
function writeGrants(dir: string, grants: readonly Grant[]): void {
	const file = grantsPath(dir);
	if (grants.length === 0) {
		rmSync(file, { force: true });
		return;
	}
	writeAtomic(file, `${JSON.stringify({ grants: [...grants] } satisfies GrantsFile)}\n`);
}

/** Replace `file` in one crash-safe step (unique temp file, fsync, rename, fsync parent dir). */
function writeAtomic(file: string, text: string): void {
	const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}`;
	const fd = openSync(tmp, "wx", 0o600);
	try {
		writeFileSync(fd, text, "utf8");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(tmp, file);
	flushDir(path.dirname(file));
}

/**
 * The launcher's decision for one request to an allowlisted host: `read` (GET/HEAD), `grant` (a one-shot grant was
 * consumed and the request may go out), `block` (no grant: the caller logs the attempt and refuses with `blockedText`).
 */
export type EgressVerdict = "read" | "grant" | "block";

/** Decide one request against the grants file, consuming a matching grant (the launcher's per-request check). */
export function egressVerdict(
	dir: string,
	request: { method: string; host: string; path: string },
	now: number,
): EgressVerdict {
	if (isReadMethod(request.method)) return "read";
	return takeGrant(dir, request.host, request.method, request.path, now) ? "grant" : "block";
}

/**
 * What the guest (and so the model, through bash output) reads for a blocked attempt: it names the host and method,
 * says an approval is needed, and says nothing was sent, so the bot can tell the user instead of retrying blindly.
 */
export function blockedText(attempt: {
	method: string;
	host: string;
	path: string;
	blockedHeaders?: readonly string[];
}): string {
	const headerNote =
		attempt.blockedHeaders && attempt.blockedHeaders.length > 0
			? ` with extra headers (${attempt.blockedHeaders.join(", ")})`
			: "";
	return (
		`Pi Bot blocked this request: sending data to ${attempt.host} needs the user's approval ` +
		`(${attempt.method.toUpperCase()} ${pathPreview(attempt.path)})${headerNote}. Nothing was sent. ` +
		"Ask the user to approve it; do not retry until then."
	);
}

/** The allowlist matcher the policy uses (injected so this module needs no import from lib.ts). */
export type HostAllowed = (host: string) => boolean;

export type EgressGateOptions = {
	/** The per-bot channel directory (`egressDirFor`). */
	dir: string;
	/** Whether a host is on the bot's allowlist. */
	allowed: HostAllowed;
	/**
	 * Whether a host matched an exact (non-wildcard) entry in `allowHosts`. When omitted (legacy tests), falls back to
	 * `allowed`; `src/sandbox/lib.ts` always passes the exact-match predicate so wildcard patterns gate reads too.
	 */
	exactAllowed?: HostAllowed;
	/** The clock (epoch ms) for the log line and grant expiry; default `Date.now`. */
	now?: () => number;
	/** Optional fixed run id (overrides `active-run.json` for deterministic attribution in tests/workers). */
	runId?: string;
};

/**
 * The HTTP(S) request hook the sandbox launcher installs (`vmOptions` `onRequest`): the M3b gate. A clean read
 * (GET/HEAD to an exact allowlisted host with no query, bounded non-secret path, safe headers, and untainted run)
 * passes; any other read or non-read send is let through only by consuming a one-shot grant, otherwise it is logged
 * and answered `403` with `blockedText`. A host that is not allowlisted is left to the allowlist's own refusal, so no
 * card promises a send that would still be forbidden.
 *
 * Known limit (gondolin `qemu/http.js`): with an `onRequest` hook installed gondolin runs its own checks AFTER the hook
 * (`isRequestAllowed` again, then the DNS/IP policy `ensureIpAllowed`). The hook is the only seam and it cannot see how
 * those later checks end, so a grant is consumed here even when a later DNS/IP refusal stops the request. Nothing was
 * sent in that case; the grant is gone and the model's retry asks again (fail-safe, costs one more card). Consuming
 * after those checks is not possible without a post-check hook.
 */
export function createEgressGate(
	options: EgressGateOptions,
): (request: Request) => Response | undefined {
	const now = options.now ?? Date.now;
	return (request) => {
		const url = new URL(request.url);
		const host = url.hostname;
		if (!options.allowed(host)) return undefined;
		const activeRuns = readActiveRuns(options.dir);
		const tainted = activeRuns.some((run) => run.tainted === true);
		const active = activeRuns.length === 1 ? activeRuns[0] : undefined;
		const runId = options.runId ?? (activeRuns.length > 1 ? "" : active?.runId);
		const fullPath = `${url.pathname}${url.search}`;
		let blockedHeaders: string[] | undefined;
		if (isReadMethod(request.method)) {
			const exactHost = (options.exactAllowed ?? options.allowed)(host);
			const verdict = inspectReadRequest(request, { exactHost, tainted });
			if (verdict.allow) return undefined;
			blockedHeaders = verdict.blockedHeaders;
		}
		const pathHash = egressPathHash(fullPath, blockedHeaders);
		const attempt: BlockedAttempt = {
			method: request.method.toUpperCase(),
			host,
			path: pathPreview(fullPath),
			at: now(),
			...(pathHash ? { pathHash } : {}),
			...(blockedHeaders && blockedHeaders.length > 0 ? { blockedHeaders } : {}),
			...(runId !== undefined ? { runId } : {}),
			...(active?.taskId !== undefined ? { taskId: active.taskId } : {}),
			...(active?.conversationId !== undefined ? { conversationId: active.conversationId } : {}),
		};
		if (
			takeGrant(
				options.dir,
				attempt.host,
				attempt.method,
				attempt.path,
				attempt.at,
				attempt.pathHash,
			)
		) {
			return undefined;
		}
		logBlocked(options.dir, attempt);
		return new Response(blockedText(attempt), {
			status: 403,
			statusText: "Forbidden",
			headers: { "content-type": "text/plain; charset=utf-8" },
		});
	};
}
