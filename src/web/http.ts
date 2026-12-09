// HTTP plumbing for the web server: errors, JSON responses, bounded JSON bodies, Host/Origin checks.
import type { IncomingMessage, ServerResponse } from "node:http";

/** Fits a 32,000-character message even when multibyte/escaped (up to ~6 bytes per character in JSON). */
export const MAX_BODY_BYTES = 256 * 1024;

/** An error with the HTTP status and the message to send to the client. */
export class HttpError extends Error {
	readonly status: number;
	readonly headers: Record<string, string>;
	constructor(status: number, message: string, headers: Record<string, string> = {}) {
		super(message);
		this.status = status;
		this.headers = headers;
	}
}

export function sendJson(
	res: ServerResponse,
	status: number,
	body: unknown,
	headers: Record<string, string> = {},
): void {
	const text = JSON.stringify(body);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": Buffer.byteLength(text),
		...headers,
	});
	res.end(text);
}

/** Headers on every response. No `Access-Control-*`: the API is same-origin only. */
export function setSecurityHeaders(res: ServerResponse): void {
	res.setHeader("Cache-Control", "no-store");
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("Referrer-Policy", "no-referrer");
	res.setHeader("X-Frame-Options", "DENY");
	res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
}

/** `example.com`, `127.0.0.1`, `::1` out of a `Host` header value (`example.com:8787`, `[::1]:8787`); lowercased. */
export function hostnameOf(host: string): string | undefined {
	const match = /^(\[[0-9a-f:.]+\]|[^:/\s]+)(?::\d+)?$/i.exec(host.trim());
	if (!match) return undefined;
	return (match[1] as string).replace(/^\[|\]$/g, "").toLowerCase();
}

/**
 * CSRF guard for a state-changing request: a browser always sends `Origin` on cross-site and on same-site POSTs, so a
 * missing, `null` or foreign Origin is refused (curl users pass `-H "Origin: http://<host>:<port>"`), and so is a
 * `Sec-Fetch-Site` that says the request came from elsewhere. The Origin's host:port must equal the `Host` header,
 * whose host name was already checked against the allowed list.
 */
export function checkOrigin(req: IncomingMessage): void {
	const origin = req.headers.origin;
	if (typeof origin !== "string" || origin === "")
		throw new HttpError(403, "missing Origin header");
	let parsed: URL;
	try {
		parsed = new URL(origin);
	} catch {
		throw new HttpError(403, "bad Origin header");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
		throw new HttpError(403, "bad Origin header");
	if (parsed.host.toLowerCase() !== (req.headers.host ?? "").toLowerCase()) {
		throw new HttpError(403, "Origin does not match Host");
	}
	const site = req.headers["sec-fetch-site"];
	if (typeof site === "string" && site !== "same-origin" && site !== "none") {
		throw new HttpError(403, "cross-site request refused");
	}
}

/** Require `Content-Type: application/json` (charset parameter allowed). */
export function requireJson(req: IncomingMessage): void {
	const type = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
	if (type !== "application/json") {
		throw new HttpError(415, "Content-Type must be application/json");
	}
}

/**
 * The raw request body, at most `limit` bytes: 413 when the declared Content-Length is over, and again on the running
 * total while streaming (a client can lie about, or omit, its length).
 */
export async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
	const declared = Number(req.headers["content-length"]);
	if (Number.isFinite(declared) && declared > limit) {
		throw new HttpError(413, `body too large (limit ${limit} bytes)`, { Connection: "close" });
	}
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		const buffer = chunk as Buffer;
		size += buffer.length;
		if (size > limit) {
			throw new HttpError(413, `body too large (limit ${limit} bytes)`, { Connection: "close" });
		}
		chunks.push(buffer);
	}
	return Buffer.concat(chunks);
}

/** The request body as a JSON object (an empty body is `{}`), at most `limit` bytes. */
export async function readJsonObject(
	req: IncomingMessage,
	limit: number = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
	const text = (await readBody(req, limit)).toString("utf8").trim();
	if (text === "") return {};
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new HttpError(400, "request body is not valid JSON");
	}
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new HttpError(400, "request body must be a JSON object");
	}
	return value as Record<string, unknown>;
}

/** The body may carry only `allowed` fields; any other is refused before anything is done (an empty list: the body must be `{}`). */
export function onlyFields(body: Record<string, unknown>, allowed: readonly string[]): void {
	for (const field of Object.keys(body))
		if (!allowed.includes(field)) throw new HttpError(400, "unknown field");
}
