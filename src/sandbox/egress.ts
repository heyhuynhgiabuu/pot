// The M3b egress approval channel between the sandbox launcher and pi-bot (docs/m3-design.md "M3b — approvals").
//
// Problem: the HTTP(S) policy runs in the launcher process (the VM owner), not in pi-bot's process, so the two cannot
// call each other. The channel is two small files in a 0700 per-bot directory:
//
//   - `blocked.jsonl` (0600): the launcher appends one line per refused send attempt `{at, method, host, path}`.
//     pi-bot takes the lines after every bash command that ran in the sandbox (`takeBlocked`: a rename, so a line
//     appended meanwhile stays for the next take and nothing is lost), so each attempt becomes one approval card; a POST
//     that a client retries 4 times is 4 lines and one card. Lines are per BOT, not per command: a background process
//     or a concurrent run of the same bot (a room conversation) is attributed to whichever bash call takes them next.
//   - `grants.json` (0600): the launcher re-reads it for every request. An entry `{id, host, method, path, expiresAt}`
//     lets exactly one matching non-GET/HEAD request through (same host, same method, same path-and-query preview as
//     the card showed), then it is removed (one-shot, 30 minutes), so a second identical request is refused again and
//     asks once more. A grant is consumed by the first request that matches, before gondolin's own later checks (see
//     `createEgressGate`).
//
// What is gated: sending data out — any request whose method is not GET or HEAD to a host on the bot's allowlist.
// Reads pass. A host that is not allowlisted is not approvable: the allowlist refuses it as before and the launcher
// writes no line (a card would promise a send the allowlist still forbids).
//
// Both files are written read-modify-write with `renameSync`, so a reader never sees a half-written file, and a write
// happens only when something changed. The launcher is one process per VM disk (`acquireDiskLock`), and its file
// operations here are synchronous, so a grant is consumed by exactly one request even when several are in flight. The
// remaining window is between processes: pi-bot (adding or removing a grant) and the launcher (consuming one) each
// read-modify-write the same file without a lock, so a change made by one inside the other's read→rename gap is lost.
// A lost add means the request is refused and asks again; a lost removal means a revoked or consumed grant may survive
// until its TTL. docs/m3-design.md "M3b, built so far" records it.

import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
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
};

/** One permission to send: exactly one matching request, until `expiresAt`. */
export type Grant = {
	/** The approval id it was decided for (so pi-bot can mark the doc consumed). */
	id: string;
	host: string;
	method: string;
	/** The path-and-query preview the card showed (`pathPreview`): the grant opens that request, not the whole host. */
	path: string;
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
const grantsPath = (dir: string) => path.join(dir, "grants.json");

/** Append one refused attempt (the launcher). Never throws at the caller: a full disk must not break a request. */
export function logBlocked(dir: string, attempt: BlockedAttempt): void {
	try {
		ensureEgressDir(dir);
		const file = blockedPath(dir);
		// A guest stuck in a retry loop could append forever; keep the newest MAX_BLOCKED_LINES lines.
		if (existsSync(file) && statSync(file).size > 64 * 1024) {
			const kept = readBlocked(dir).slice(-MAX_BLOCKED_LINES);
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
				out.push({ at: value.at, method: value.method, host: value.host, path: value.path });
			}
		} catch {
			// A half-written line (the launcher appends one buffer at a time): skip it.
		}
	}
	return out;
}

/** Every refused attempt recorded and not yet taken, oldest first (a look; pi-bot uses `takeBlocked`). */
export function readBlocked(dir: string): BlockedAttempt[] {
	try {
		return parseBlocked(readFileSync(blockedPath(dir), "utf8"));
	} catch {
		return [];
	}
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
 * lands in a fresh `blocked.jsonl` for the next take, never in a file being deleted. Files a crashed earlier take left
 * behind (`blocked.jsonl.taken-*`, not changed for a minute, by ctime: a rename updates it, mtime would not, so a live take is not stolen) are recovered with it.
 */
export function takeBlocked(dir: string): TakenBlocked {
	const taken: string[] = [];
	const mine = `${blockedPath(dir)}.taken-${process.pid}-${++takeCounter}`;
	try {
		renameSync(blockedPath(dir), mine);
		taken.push(mine);
	} catch {
		// No log: nothing to take.
	}
	try {
		for (const name of readdirSync(dir)) {
			if (!name.startsWith("blocked.jsonl.taken-")) continue;
			const file = path.join(dir, name);
			if (file === mine || Date.now() - statSync(file).ctimeMs < 60_000) continue;
			const claimed = `${file}.r${process.pid}-${++takeCounter}`;
			renameSync(file, claimed);
			taken.push(claimed);
		}
	} catch {
		// A missing directory or a race with another taker: nothing more to recover now.
	}
	const raw = taken.map((file) => readFileSync(file, "utf8")).join("");
	return {
		attempts: parseBlocked(raw),
		done: () => {
			for (const file of taken) rmSync(file, { force: true });
		},
		restore: () => {
			try {
				ensureEgressDir(dir);
				appendFileSync(blockedPath(dir), raw, { mode: 0o600 });
				for (const file of taken) rmSync(file, { force: true });
			} catch {
				// The taken files stay on disk and the next take recovers them after a minute.
			}
		},
	};
}

/** Remove the blocked log (idempotent). Tests and bot deletion; pi-bot's cards go through `takeBlocked`. */
export function clearBlocked(dir: string): void {
	rmSync(blockedPath(dir), { force: true });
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
				typeof grant?.expiresAt === "number" &&
				validConversation(grant),
		);
	} catch {
		return []; // unparseable: treat as no grant (refuse, ask again)
	}
}

/** Add one grant (pi-bot, when the user allows). Writes only when the file changes. Returns the grants afterwards. */
export function addGrant(dir: string, grant: Grant): Grant[] {
	ensureEgressDir(dir);
	const before = readGrants(dir);
	if (before.some((existing) => JSON.stringify(existing) === JSON.stringify(grant))) return before; // already there
	const grants = before.filter((existing) => !isCardGrant(existing, grant.id, grant.conversation));
	grants.push(grant);
	writeGrants(dir, grants);
	return grants;
}

/** Remove a bot's whole channel directory (bot deletion): its blocked log and every grant it still has. */
export function removeEgressDir(dataDir: string, botId: string): void {
	rmSync(egressDirFor(dataDir, botId), { recursive: true, force: true });
}

/** Drop every grant of card `id` of `conversation` (a denial, a cancellation, or a decided-then-cancelled card). */
export function removeGrantsOf(dir: string, conversation: number, id: string): Grant[] {
	const before = readGrants(dir);
	const grants = before.filter((grant) => !isCardGrant(grant, id, conversation));
	if (grants.length !== before.length) writeGrants(dir, grants); // nothing to drop: no write
	return grants;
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
): Grant | undefined {
	const grants = readGrants(dir);
	const live = grants.filter((grant) => grant.expiresAt > now);
	const wanted = normalizeHost(host);
	const at = live.findIndex(
		(grant) =>
			normalizeHost(grant.host) === wanted &&
			grant.method.toUpperCase() === method.toUpperCase() &&
			grant.path === path,
	);
	if (at < 0) {
		if (live.length !== grants.length) writeGrants(dir, live); // prune only
		return undefined;
	}
	const [taken] = live.splice(at, 1);
	writeGrants(dir, live);
	return taken;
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

/** Replace `file` in one step (`<file>.tmp-<pid>` then rename), so a concurrent reader sees old or new, never half. */
function writeAtomic(file: string, text: string): void {
	const tmp = `${file}.tmp-${process.pid}`;
	writeFileSync(tmp, text, { mode: 0o600 });
	renameSync(tmp, file);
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
export function blockedText(attempt: { method: string; host: string; path: string }): string {
	return (
		`Pi Bot blocked this request: sending data to ${attempt.host} needs the user's approval ` +
		`(${attempt.method.toUpperCase()} ${pathPreview(attempt.path)}). Nothing was sent. ` +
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
	/** The clock (epoch ms) for the log line and grant expiry; default `Date.now`. */
	now?: () => number;
};

/**
 * The HTTP(S) request hook the sandbox launcher installs (`vmOptions` `onRequest`): the M3b gate. A read (GET/HEAD) to
 * an allowlisted host passes; a send is let through only by consuming a one-shot grant, otherwise it is logged and
 * answered `403` with `blockedText`. A host that is not allowlisted is left to the allowlist's own refusal, so no card
 * promises a send that would still be forbidden.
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
		if (isReadMethod(request.method)) return undefined;
		const attempt = {
			method: request.method.toUpperCase(),
			host,
			path: pathPreview(`${url.pathname}${url.search}`),
			at: now(),
		};
		if (egressVerdict(options.dir, attempt, attempt.at) === "grant") return undefined;
		logBlocked(options.dir, attempt);
		return new Response(blockedText(attempt), {
			status: 403,
			statusText: "Forbidden",
			headers: { "content-type": "text/plain; charset=utf-8" },
		});
	};
}
