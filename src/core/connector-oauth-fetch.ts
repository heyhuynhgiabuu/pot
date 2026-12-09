// The OAuth flow's `fetch` (docs/app-catalog-design.md §3, PR B1): the one transport pi-mcp's `authorizeMcp` and
// `refreshAuthorization` get for discovery, dynamic client registration and token requests. It is NOT the fetch MCP
// traffic uses (`connector-auth.ts` `createGatedFetch`, unchanged): OAuth goes to the authorization server, which for
// Todoist is another host than the resource, and carries an authorization code, a refresh token or a client credential.
//
// Per request it guarantees:
//  - The URL's origin is EXACTLY one of the preset's `oauthOrigins` (connector-presets.ts) and https. A host discovery
//    names is not trusted for being named: a changed authorization server fails closed until the preset is updated (§11
//    risk 5). Both checks run before any lookup, so a refused host never reaches the resolver (web.ts).
//  - Underneath is `guardedRequest` (web.ts): the DNS answer that was checked is the address the socket connects to, and
//    a private, loopback or link-local answer is refused.
//  - `redirect: "manual"`: a 3xx comes back as the response and is never followed — a token request must not be replayed
//    at whatever host a redirect names.
//  - A deadline (`OAUTH_FETCH_TIMEOUT_MS`) over the request and its body, and a body cap (`OAUTH_FETCH_MAX_BODY_BYTES`).
//  - Every failure is an `OAuthFetchError` whose message names the host and a fixed reason: never a query string, a
//    body, a code or a token, because that text reaches a status, a log or the owner's screen.
//
// pi-mcp's `McpFetch` is `(input: string | URL, init?: RequestInit) => Promise<Response>` (dist/auth-provider.d.ts:1).
// It calls it with a `URL`, `headers` as a `Headers` (token requests) or a record (discovery, registration), a body that
// is a `URLSearchParams` with the content type already set or a JSON string, and an optional signal (oauth/flow.js:97-113).
import { lookup } from "node:dns/promises";
import type { McpFetch } from "@earendil-works/pi-mcp";
import {
	type DnsResolver,
	type GuardedInit,
	guardedRequest,
	SsrfError,
	type WebFetchFn,
} from "./web.ts";

/** pi-mcp's own OAuth request timeout (`oauth/client-settings.js:78`, §1): the same number, so one deadline governs. */
export const OAUTH_FETCH_TIMEOUT_MS = 15_000;
/** Metadata, a registration and a token answer are a few KiB; 64 KiB leaves room for a verbose metadata document (§3). */
export const OAUTH_FETCH_MAX_BODY_BYTES = 64 * 1024;

/** What `createOAuthFetch` is built from. `fetch` and `resolveDns` are the test seam `createWeb` has (web.ts). */
export type OAuthFetchOptions = {
	/** Replaces only the socket (tests); the default is `guardedRequest`'s pinned `node:https` request. */
	fetch?: WebFetchFn;
	/** The default is the platform lookup, as `createWeb` passes it (web.ts). */
	resolveDns?: DnsResolver;
	timeoutMs?: number;
	maxBodyBytes?: number;
};

/**
 * A refused or failed OAuth request: the only error this fetch throws. The message names the host and a fixed reason;
 * the underlying error is not attached, so no query string, body, code or token can travel through it.
 */
export class OAuthFetchError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OAuthFetchError";
	}
}

const refusal = (host: string, why: string): OAuthFetchError =>
	new OAuthFetchError(`OAuth request to ${host}: ${why}`);

/**
 * The `McpFetch` for one preset: `origins` is its exact-origin allowlist (`oauthOrigins`). A 3xx is returned as the
 * response; every refusal and failure is an `OAuthFetchError` naming the host.
 */
export function createOAuthFetch(
	origins: readonly string[],
	options: OAuthFetchOptions = {},
): McpFetch {
	const allowed = new Set(origins);
	const resolveDns: DnsResolver =
		options.resolveDns ?? ((hostname) => lookup(hostname, { all: true }));
	const timeoutMs = options.timeoutMs ?? OAUTH_FETCH_TIMEOUT_MS;
	const maxBodyBytes = options.maxBodyBytes ?? OAUTH_FETCH_MAX_BODY_BYTES;
	return async (input, init) => {
		const url = parseUrl(input);
		const host = url.host;
		if (url.protocol !== "https:") throw refusal(host, "refused, https is required");
		if (!allowed.has(url.origin))
			throw refusal(host, "refused, its origin is not one this app may reach");
		const method = init?.method ?? "GET";
		if (method !== "GET" && method !== "POST")
			throw refusal(host, "refused, only GET and POST are allowed");
		// Not `AbortSignal.timeout`: its timer is unref'd, so a hung transport that holds nothing else open would let the
		// process exit with this promise still pending. This one stays referenced until the request settles.
		const expiry = new AbortController();
		const timer = setTimeout(() => expiry.abort(), timeoutMs);
		const deadline = expiry.signal;
		const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
		try {
			const guarded: GuardedInit = {
				method,
				headers: headerRecord(host, init?.headers),
				body: bodyText(host, init?.body),
				signal,
			};
			return await Promise.race([
				request(url, guarded, host, maxBodyBytes, options.fetch, resolveDns),
				aborted(signal),
			]);
		} catch (error) {
			throw failure(host, error, signal, deadline, timeoutMs);
		} finally {
			clearTimeout(timer);
		}
	};
}

function parseUrl(input: string | URL): URL {
	try {
		return new URL(input);
	} catch {
		throw new OAuthFetchError("OAuth request refused: the URL could not be parsed.");
	}
}

/** `init.headers` as the plain record `guardedRequest` takes, as `Headers` would send it: lowercased, duplicates joined. */
function headerRecord(host: string, headers: RequestInit["headers"]): Record<string, string> {
	const out: Record<string, string> = {};
	try {
		new Headers(headers).forEach((value, name) => {
			out[name] = value;
		});
	} catch {
		// `Headers` refuses a value it cannot carry by quoting it: the refusal is ours instead.
		throw refusal(host, "refused, a header could not be sent");
	}
	return out;
}

/**
 * The body as the string `guardedRequest` sends: a `URLSearchParams` as its form text (pi-mcp sets the content type
 * itself, oauth/flow.js:97), a string as is, nothing else.
 */
function bodyText(host: string, body: RequestInit["body"]): string | undefined {
	if (body === undefined || body === null) return undefined;
	if (typeof body === "string") return body;
	if (body instanceof URLSearchParams) return body.toString();
	throw refusal(host, "refused, the body must be a string or URLSearchParams");
}

/** One guarded request whose body is read up to the cap, handed back as a `Response` over those bytes (pi-mcp reads it). */
async function request(
	url: URL,
	init: GuardedInit,
	host: string,
	maxBytes: number,
	base: WebFetchFn | undefined,
	resolveDns: DnsResolver,
): Promise<Response> {
	const response = await guardedRequest(url, init, { fetch: base, resolveDns });
	const bytes = await readCapped(response.body, maxBytes, () =>
		refusal(host, `refused, the response body is larger than ${maxBytes} bytes`),
	);
	return new Response(bytes, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

/**
 * At most `maxBytes` of the stream; one byte more is `tooLarge()`. The stream is cancelled either way, so the socket
 * is released.
 */
async function readCapped(
	stream: ReadableStream<Uint8Array> | null,
	maxBytes: number,
	tooLarge: () => OAuthFetchError,
): Promise<Uint8Array | null> {
	if (!stream) return null;
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {});
				throw tooLarge();
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const out = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.byteLength;
	}
	return out;
}

/** Rejects the moment `signal` aborts, so a transport or a body stream that ignores it cannot outwait the deadline. */
function aborted(signal: AbortSignal): Promise<never> {
	return new Promise((_resolve, reject) => {
		if (signal.aborted) reject(signal.reason);
		else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
	});
}

/** The error as the one kind this fetch throws: the host and a fixed reason, nothing the request carried. */
function failure(
	host: string,
	error: unknown,
	signal: AbortSignal,
	deadline: AbortSignal,
	timeoutMs: number,
): OAuthFetchError {
	if (error instanceof OAuthFetchError) return error;
	if (signal.aborted)
		return refusal(host, deadline.aborted ? `timed out after ${timeoutMs} ms` : "was aborted");
	// The guard's own text is safe for the host, the IP and the protocol, but it also carries a resolver's message: not ours.
	if (error instanceof SsrfError)
		return refusal(
			host,
			"refused by the address guard: a private, loopback or local address, or no public answer",
		);
	return refusal(host, "failed, the connection did not complete");
}
