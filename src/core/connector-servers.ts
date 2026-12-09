// The MCP servers the owner has added (docs/connectors-design.md slice 4): a small config file in the data dir,
// `<dataDir>/state/connector-servers.json`, written through the owner's API routes (src/web/connectors-api.ts).
//
//   { "servers": [ { "name": "docs", "url": "http://127.0.0.1:9000/mcp", "kind": "bearer" }, ... ] }
//
// What it may hold, and what it must never hold:
//  - a name, an https URL (http only on this machine, `connectorOrigin`), and HOW the server is authenticated: `kind`
//    `bearer` (`Authorization: Bearer <secret>`) or `api-key` (the secret goes in one header of that NAME). Absent kind =
//    the server needs no credential.
//  - NO secret and no header VALUE, ever: the secret is the vault's entry for (server, account) (connector-vault.ts), and a
//    URL that carries userinfo, a query string or a fragment is refused, since each of those is a place a token ends up.
// The file is therefore safe to read, copy and back up; it is still written 0600 and atomically, like the vault.
//
// SSRF (review M1): a server URL whose host is an IP LITERAL is refused unless the owner sent `allowPrivate: true`, which is
// recorded on the entry. A literal that points at this machine or at a private / link-local / CGNAT / cloud-metadata
// address (10/8, 172.16/12, 192.168/16, 127/8, 169.254/16, 100.64/10, 0.0.0.0, ::1, fc00::/7, fe80::/10 and the IPv4
// mapped forms) is exactly what a server-side request forgery wants, and the owner is the only one who may ask for it.
// A HOSTNAME is not resolved here: DNS is not pinned, so a name that resolves to a private address today (or is rebound to
// one later) is not caught. The owner is trusted with the network — this is a single-owner install and the same person can
// run curl — so the check stops an injected body, not a determined owner.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectorOrigin } from "./connector-auth.ts";
import type { ConnectorServerConfig } from "./connectors.ts";

/** How a server authenticates, as the owner API and the file spell it. */
export type ConnectorServerKind = "bearer" | "api-key";

/** One server as the owner entered it, and as the file stores it. */
export type ConnectorServerEntry = {
	name: string;
	url: string;
	/** Absent = the server needs no credential. */
	kind?: ConnectorServerKind;
	/** `api-key` only: the NAME of the header the secret is sent in (never a value). */
	header?: string;
	/**
	 * The owner accepted an IP-literal host (loopback or private), which is refused otherwise (SSRF, review M1). Recorded
	 * on the entry, so the acceptance is visible in the file and cannot be inherited from a body elsewhere.
	 */
	allowPrivate?: true;
};

/** A server entry that cannot be accepted: the message is for the owner and never repeats a credential. */
export class ConnectorServerError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConnectorServerError";
	}
}

/** A server change that clashes with what exists: the name is taken, or a bot still uses the server (HTTP 409). */
export class ConnectorServerConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConnectorServerConflictError";
	}
}

/** The header an `api-key` server gets when the owner names none. */
export const DEFAULT_API_KEY_HEADER = "x-api-key";

/** A lowercase letter, then lowercase letters, digits or "-": safe in a vault key, a tool name and a code mode namespace. */
/** A server name: lowercase letter, then lowercase letters, digits or `-` (also the id a connect card may carry). */
export const SERVER_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** An HTTP header NAME (a token): what an api-key server may be told to use. */
const HEADER_PATTERN = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;

/** Headers the transport owns: an api-key header with one of these names would break or hijack the MCP request. */
const RESERVED_HEADERS: ReadonlySet<string> = new Set([
	"authorization",
	"host",
	"content-length",
	"content-type",
	"accept",
	"cookie",
	"origin",
	"mcp-session-id",
	"mcp-protocol-version",
	"last-event-id",
]);

const ENTRY_FIELDS: readonly string[] = ["name", "url", "kind", "header", "allowPrivate"];
const MAX_URL_CHARS = 2048;

/** IPv4 address literals in the ranges a request from this process must not be pointed at by an injected body. */
function privateIpv4(address: string): boolean {
	const parts = address.split(".").map(Number);
	if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255))
		return false;
	const [a, b] = parts as [number, number, number, number];
	return (
		a === 0 || // 0.0.0.0/8: "this host on this network"
		a === 10 || // 10/8
		a === 127 || // 127/8: loopback
		(a === 100 && b >= 64 && b <= 127) || // 100.64/10: CGNAT
		(a === 169 && b === 254) || // 169.254/16: link-local, cloud metadata (169.254.169.254)
		(a === 172 && b >= 16 && b <= 31) || // 172.16/12
		(a === 192 && b === 168) // 192.168/16
	);
}

/**
 * Whether an IPv6 literal (lowercase, no brackets) is loopback, unique-local, link-local, unspecified or an IPv4-mapped
 * form of one of the private IPv4 ranges above.
 */
function privateIpv6(address: string): boolean {
	const text = address.split("%")[0] as string; // a zone id ("fe80::1%en0") does not change the range
	if (text === "::1" || text === "::") return true;
	// ::ffff:10.0.0.1 and ::ffff:a00:1 both mean 10.0.0.1 (the WHATWG URL parser keeps the dotted form).
	const mapped = /^::ffff:(.+)$/.exec(text);
	if (mapped) {
		const rest = mapped[1] as string;
		if (rest.includes(".")) return privateIpv4(rest);
		const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
		if (hex)
			return privateIpv4(
				`${Number.parseInt(hex[1] as string, 16) >> 8}.${Number.parseInt(hex[1] as string, 16) & 255}.${Number.parseInt(hex[2] as string, 16) >> 8}.${Number.parseInt(hex[2] as string, 16) & 255}`,
			);
		return false;
	}
	const leading = /^([0-9a-f]{1,4})/.exec(text)?.[1];
	if (leading === undefined) return false;
	const first = Number.parseInt(leading, 16);
	if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7: unique local
	if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10: link-local
	return false;
}

/** Whether `host` (as `new URL().hostname` gives it) is an IP literal, and whether that literal is a private-ish one. */
export function hostKind(host: string): { literal: boolean; private: boolean } {
	const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
	if (bare.includes(":") || /^[0-9.]+$/.test(bare)) {
		const isV4 = /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/.test(bare);
		if (!isV4 && !bare.includes(":")) return { literal: false, private: false };
		return {
			literal: true,
			private: isV4 ? privateIpv4(bare) : privateIpv6(bare),
		};
	}
	return { literal: false, private: false };
}

/** How many servers an install may hold: a mis-click or a loop must not fill the file or the catalog. */
export const MAX_CONNECTOR_SERVERS = 50;

/**
 * `value` as a server entry, or a `ConnectorServerError` saying why not. Strict: an unknown field is refused (a client
 * that sent `headers: { Authorization: ... }` must hear that static headers are not stored, not have them dropped), and
 * the URL is checked by `connectorOrigin` (https, or http on this machine; no userinfo).
 */
export function parseServerEntry(value: unknown): ConnectorServerEntry {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new ConnectorServerError("a server must be { name, url, kind?, header? }");
	const body = value as Record<string, unknown>;
	for (const field of Object.keys(body))
		if (!ENTRY_FIELDS.includes(field))
			throw new ConnectorServerError(
				`unknown field ${JSON.stringify(field)}: a server has only name, url, kind and header (a secret goes in the vault, never in the server's settings)`,
			);
	const { name, url, kind, header, allowPrivate } = body;
	if (typeof name !== "string" || !SERVER_NAME_PATTERN.test(name))
		throw new ConnectorServerError(
			'"name" must be a lowercase letter, then lowercase letters, digits or "-", at most 32 characters',
		);
	if (typeof url !== "string" || url.trim() === "")
		throw new ConnectorServerError('"url" must be the server\'s address');
	const address = url.trim();
	if (address.length > MAX_URL_CHARS)
		throw new ConnectorServerError(`"url" is longer than ${MAX_URL_CHARS} characters`);
	try {
		connectorOrigin(address);
	} catch (error) {
		throw new ConnectorServerError(error instanceof Error ? error.message : String(error));
	}
	const parsed = new URL(address);
	if (parsed.search !== "" || parsed.hash !== "")
		throw new ConnectorServerError(
			'"url" must not carry a query string or a fragment: a token belongs in the vault',
		);
	if (allowPrivate !== undefined && allowPrivate !== null && allowPrivate !== true)
		throw new ConnectorServerError(
			'"allowPrivate" may only be true: it is the owner\'s own acceptance of a local address',
		);
	const kindOfHost = hostKind(parsed.hostname);
	if (kindOfHost.literal && allowPrivate !== true)
		throw new ConnectorServerError(
			`"url" may not name an IP address (${parsed.hostname}) unless the request allows it: ` +
				'send "allowPrivate": true to use a server on this machine or a private network',
		);
	if (kind !== undefined && kind !== null && kind !== "bearer" && kind !== "api-key")
		throw new ConnectorServerError('"kind" must be "bearer" or "api-key"');
	if (header !== undefined && header !== null && kind !== "api-key")
		throw new ConnectorServerError('"header" is only for kind "api-key"');
	const accepted = allowPrivate === true ? ({ allowPrivate: true } as const) : {};
	if (kind !== "api-key")
		return { name, url: address, ...(kind === "bearer" ? { kind } : {}), ...accepted };
	const headerName = header === undefined || header === null ? DEFAULT_API_KEY_HEADER : header;
	if (typeof headerName !== "string" || !HEADER_PATTERN.test(headerName))
		throw new ConnectorServerError('"header" must be an HTTP header name, such as "x-api-key"');
	if (RESERVED_HEADERS.has(headerName.toLowerCase()))
		throw new ConnectorServerError(
			`"header" cannot be ${JSON.stringify(headerName)}: the connection uses it itself (use kind "bearer" for Authorization)`,
		);
	return { name, url: address, kind, header: headerName, ...accepted };
}

/** The runtime config of an entry: how `connectors.ts` connects to it. */
export function serverConfigOf(entry: ConnectorServerEntry): ConnectorServerConfig {
	return {
		name: entry.name,
		url: entry.url,
		...(entry.kind === "bearer" ? { auth: { kind: "bearer" as const } } : {}),
		...(entry.kind === "api-key"
			? { auth: { kind: "apiKey" as const, header: entry.header ?? DEFAULT_API_KEY_HEADER } }
			: {}),
	};
}

/** The owner's server list on disk. */
export type ConnectorServerStore = {
	readonly file: string;
	/** The stored entries; an absent file is none, a file that is not JSON throws, an entry that is invalid is skipped. */
	load(): ConnectorServerEntry[];
	/** Replace the stored list (atomically, 0600). */
	save(entries: readonly ConnectorServerEntry[]): void;
};

export function createConnectorServerStore(file: string): ConnectorServerStore {
	return {
		file,
		load() {
			if (!existsSync(file)) return [];
			let parsed: unknown;
			try {
				parsed = JSON.parse(readFileSync(file, "utf8"));
			} catch {
				throw new Error(`pi-bot: connector servers file ${file} is not valid JSON`);
			}
			const list = (parsed as { servers?: unknown } | null)?.servers;
			if (!Array.isArray(list))
				throw new Error(`pi-bot: connector servers file ${file} must hold { "servers": [...] }`);
			const entries: ConnectorServerEntry[] = [];
			for (const [index, item] of list.entries()) {
				try {
					entries.push(parseServerEntry(item));
				} catch (error) {
					// One bad hand-edited entry must not keep the harness from opening: report it and go on without it.
					process.stderr.write(
						`pi-bot connectors: ${file}: entry ${index} ignored: ${error instanceof Error ? error.message : error}\n`,
					);
				}
			}
			return entries;
		},
		save(entries) {
			mkdirSync(path.dirname(file), { recursive: true });
			const tmp = `${file}.tmp`;
			writeFileSync(tmp, `${JSON.stringify({ servers: entries }, null, 2)}\n`, { mode: 0o600 });
			renameSync(tmp, file);
			chmodSync(file, 0o600);
		},
	};
}
