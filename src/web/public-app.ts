// The public template listener (docs/share-plan.md D1, D3, D5, D11; slice S4): a SECOND HTTP server, on its own port and
// with its own origin, that answers exactly two GET/HEAD routes for a published share —
//
//   GET|HEAD /t/<id>        the landing page: title, byline, description, counts, the third-party warning, "Add to my Pi
//                           Bot" (an import page with the snapshot in the URL fragment, only when it is small enough) and
//                           "Download the template file". HTML, one fixed inline style, NO script.
//   GET|HEAD /t/<id>.json   the stored snapshot, byte for byte, as a download.
//
// It shares nothing with the main app: no routes, no cookies (never read, never set), no session, no API, no static files.
// The only thing it imports from the app is the read side of the share store (`shareLinkReader`: the `pibot.share-links`
// index, then that bot's share doc). It never touches the live bot, so a link cannot run a model, read a memory or reach
// the owner's data. Everything else — an unknown id, a deleted id, a malformed id, any other path, a foreign `Host` — is
// ONE byte-identical 404, so a link that was never published is indistinguishable from one that was turned off (D3, D4).

import { createHash } from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { DocumentReader } from "@earendil-works/pi-durable";
import { type BotTemplate, parseTemplate } from "../core/bot-template.ts";
import type { BotHarness } from "../core/harness.ts";
import { readShare, ShareLinksDoc, type SharePublished } from "../core/share-store.ts";
import { assertBindAllowed, DEFAULT_HOST, DEFAULT_PORT } from "./config.ts";
import { hostnameOf } from "./http.ts";

const ctx = BACKGROUND_CONTEXT;

/** A link id: `randomBytes(18)` base64url, checked BEFORE any lookup (D3). */
export const LINK_ID_PATTERN = /^[A-Za-z0-9_-]{24}$/;

/** At most this many snapshot bytes get an "Add to my Pi Bot" href: browsers may refuse a huge `<a href>` (plan check #2). */
export const IMPORT_LINK_MAX_BYTES = 32 * 1024;

/** Per-client-IP token bucket: a burst of 10 and 30 requests a minute thereafter (D3). */
export const RATE_BURST = 10;
export const RATE_PER_MINUTE = 30;
/** The install-wide cap behind the per-IP buckets: a burst of 200, 600 requests a minute thereafter. */
export const GLOBAL_RATE_BURST = 200;
export const GLOBAL_RATE_PER_MINUTE = 600;
/** Above this many per-IP buckets, the full (idle) ones are swept; a map that is still full is emptied. */
export const MAX_CLIENT_BUCKETS = 4096;
/** Longest client key taken from `X-Forwarded-For`: an address, never a header's whole content (a bounded map key). */
const MAX_CLIENT_KEY_CHARS = 64;

/** The fixed inline style. Its SHA-256 is the whole of `style-src` (no `'unsafe-inline'`, no second request). */
export const PAGE_STYLE = `:root{color-scheme:light dark}
body{margin:0;padding:2.5rem 1.25rem;background:#fbfbfa;color:#1b1b19;font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:34rem;margin:0 auto}
p{margin:0 0 1rem;overflow-wrap:anywhere}
.kicker{margin-bottom:.35rem;font-size:.78rem;letter-spacing:.08em;text-transform:uppercase;color:#6b6b66}
h1{margin:0 0 .4rem;font-size:1.6rem;line-height:1.25;overflow-wrap:anywhere}
.byline{color:#6b6b66}
.counts{color:#6b6b66}
.warning{margin-bottom:1.35rem;padding:.6rem .85rem;border-left:3px solid #b45309;background:#fff7ed;color:#7c2d12}
.primary{display:inline-block;padding:.6rem 1.05rem;border-radius:.5rem;background:#1b1b19;color:#fbfbfa;text-decoration:none;font-weight:600}
.hint{margin-bottom:0;font-size:.9rem;color:#6b6b66}
@media (prefers-color-scheme:dark){body{background:#171716;color:#f2f2ef}.kicker,.byline,.counts,.hint{color:#a3a39d}.primary{background:#f2f2ef;color:#171716}.warning{background:#2a1c0d;color:#fcd9b0}}`;

/** The base64 of the SHA-256 of `PAGE_STYLE`: the only style `style-src` allows. Computed once, at load. */
export const PAGE_STYLE_HASH = createHash("sha256").update(PAGE_STYLE, "utf8").digest("base64");

/** The landing page's CSP: nothing loads, nothing frames, nothing submits, and the one inline style by its hash. */
export const PUBLIC_CSP = `default-src 'none'; img-src data:; style-src 'sha256-${PAGE_STYLE_HASH}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

/** The line every landing page carries (D5): the recipient is told a stranger wrote this template. */
export const THIRD_PARTY_LINE =
	"This bot was made by someone else, not by Pi Bot. It may act on your behalf. Review everything before you add it.";

/** The one line under the download link, for a recipient whose Pi Bot is not on this machine's default address (D5). */
export const OTHER_ADDRESS_LINE =
	"Pi Bot on another address? Download the file and use New bot → Create from a file.";

/** Headers on EVERY response, 404 and 405 included: nothing cached, nothing framed, nothing sniffed, nothing indexed. */
const BASE_HEADERS: Readonly<Record<string, string>> = {
	"Cache-Control": "no-store",
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
	"X-Frame-Options": "DENY",
	"X-Robots-Tag": "noindex",
};

/** The one 404 body: an unknown link, a deleted link, a malformed id, another path and a foreign `Host` are the same. */
const NOT_FOUND_BODY = "Not found.\n";
const METHOD_BODY = "Method not allowed.\n";

/** Escapes text for HTML element content and quoted attribute values. */
export function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/gu, (character) => {
		switch (character) {
			case "&":
				return "&amp;";
			case "<":
				return "&lt;";
			case ">":
				return "&gt;";
			case '"':
				return "&quot;";
			default:
				return "&#39;";
		}
	});
}

/** `N memory`/`N memories`, so the count reads as a sentence. */
function memories(count: number): string {
	return count === 1 ? "1 memory" : `${count} memories`;
}

/**
 * A download name from a template name: ASCII only, `[A-Za-z0-9._-]` kept, runs of anything else as one `-`, at most 60
 * characters, `template` when nothing usable is left. A name is template text, so it never reaches the header as given.
 */
export function safeFilename(name: string): string {
	const ascii = name
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/gu, "")
		.replace(/[^A-Za-z0-9._-]+/gu, "-")
		.replace(/^[-._]+|[-._]+$/gu, "")
		.slice(0, 60)
		.replace(/[-._]+$/gu, "");
	return ascii === "" ? "template" : ascii;
}

/** The import href of a snapshot, or undefined when it is too big for a browser to follow (plan check #2). */
export function importHref(
	importOrigin: string,
	snapshot: string,
	maxBytes: number = IMPORT_LINK_MAX_BYTES,
): string | undefined {
	if (Buffer.byteLength(snapshot, "utf8") > maxBytes) return undefined;
	return `${importOrigin}/import#t=${Buffer.from(snapshot, "utf8").toString("base64url")}`;
}

/**
 * The landing page (D3, D5): every template string escaped, one fixed inline style, no script and no other resource. The
 * instructions and the memories are NOT on it — the recipient reads them in their own app's dialog, from the same file
 * this page hands over — only their counts are.
 */
export function landingPage(
	template: BotTemplate,
	published: SharePublished,
	options: { linkId: string; importOrigin: string; importMaxBytes?: number },
): string {
	const date = new Date(published.updatedAt).toISOString().slice(0, 10);
	const title = escapeHtml(template.name);
	const byline =
		template.author === undefined
			? `Last updated ${date}`
			: `By ${escapeHtml(template.author)} · Last updated ${date}`;
	const counts = `${memories(template.memories.length)} · ${template.instructions.length} characters of instructions`;
	const href = importHref(options.importOrigin, published.snapshot, options.importMaxBytes);
	// A relative download href: it resolves next to the page under any path prefix the public address carries.
	const file = `${options.linkId}.json`;
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${title} — a Pi Bot template</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<main>
<p class="kicker">Pi Bot template</p>
<h1>${title}</h1>
<p class="byline">${byline}</p>
${template.description === "" ? "" : `<p class="description">${escapeHtml(template.description)}</p>\n`}<p class="counts">${counts}</p>
<p class="warning">${THIRD_PARTY_LINE}</p>
${href === undefined ? "" : `<p><a class="primary" href="${escapeHtml(href)}">Add to my Pi Bot</a></p>\n`}<p><a href="${escapeHtml(file)}">Download the template file</a></p>
<p class="hint">${OTHER_ADDRESS_LINE}</p>
</main>
</body>
</html>
`;
}

/**
 * The template a stored snapshot holds, or undefined when this build cannot read it (a corrupt doc, a newer format). A
 * snapshot is only ever written by share-publish.ts from a `parseTemplate` result, so a failure here is not the visitor's
 * fault: the download still serves the exact stored bytes.
 */
function storedTemplate(snapshot: string): BotTemplate | undefined {
	let value: unknown;
	try {
		value = JSON.parse(snapshot);
	} catch {
		return undefined;
	}
	const parsed = parseTemplate(value);
	return parsed.ok ? parsed.template : undefined;
}

/**
 * The landing page for a snapshot this build cannot read (a corrupt doc, a newer format): the same page shape with a
 * neutral title and NO import link, plus the download — the file is still exactly what was published.
 */
function unreadablePage(linkId: string): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>A Pi Bot template</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<main>
<p class="kicker">Pi Bot template</p>
<h1>A Pi Bot template</h1>
<p class="byline">This template cannot be shown by this version of Pi Bot.</p>
<p class="warning">${THIRD_PARTY_LINE}</p>
<p><a href="${escapeHtml(linkId)}.json">Download the template file</a></p>
<p class="hint">${OTHER_ADDRESS_LINE}</p>
</main>
</body>
</html>
`;
}

/** One token bucket (`capacity` tokens, `perMinute` refilled) and the retry-after it refuses with. */
export class TokenBucket {
	private readonly capacity: number;
	private readonly perMinute: number;
	private readonly now: () => number;
	private tokens: number;
	private at: number;

	constructor(capacity: number, perMinute: number, now: () => number) {
		this.capacity = capacity;
		this.perMinute = perMinute;
		this.now = now;
		this.tokens = capacity;
		this.at = now();
	}

	/** Takes one token: undefined when it was taken, else the whole seconds to wait for one. */
	take(): number | undefined {
		this.refill();
		if (this.tokens < 1) return Math.max(1, Math.ceil(((1 - this.tokens) / this.perMinute) * 60));
		this.tokens -= 1;
		return undefined;
	}

	/** Restores a token just taken for an admission that was refused elsewhere. */
	refund(): void {
		this.tokens = Math.min(this.capacity, this.tokens + 1);
	}

	/**
	 * True when the bucket is full again — the last take is at least `capacity / perMinute` minutes back — so dropping
	 * the entry changes nothing a fresh one would not do (the bound on the map's memory).
	 */
	get idle(): boolean {
		this.refill();
		return this.tokens >= this.capacity;
	}

	/** Adds the tokens the elapsed time earned (never above `capacity`). */
	private refill(): void {
		const now = this.now();
		this.tokens = Math.min(
			this.capacity,
			this.tokens + ((now - this.at) / 60_000) * this.perMinute,
		);
		this.at = now;
	}
}

/**
 * A rate limit that keeps its memory bounded: one bucket per client IP, and the map is swept once it holds `MAX_BUCKETS`
 * entries — idle buckets go, and if that is not enough the map is emptied (the next request starts a fresh window, which
 * is the only safe way to drop state for a bucket that is still being used).
 */
export class PerClientLimiter {
	private readonly buckets = new Map<string, TokenBucket>();
	private readonly global: TokenBucket;
	private readonly burst: number;
	private readonly perMinute: number;
	private readonly now: () => number;

	constructor(
		options: { burst: number; perMinute: number; globalBurst: number; globalPerMinute: number },
		now: () => number,
	) {
		this.burst = options.burst;
		this.perMinute = options.perMinute;
		this.now = now;
		this.global = new TokenBucket(options.globalBurst, options.globalPerMinute, now);
	}

	/**
	 * undefined: allowed. A number: the retry-after in seconds. The per-IP bucket is checked first so an over-limit
	 * client spends no global token; a global refusal refunds the client's token.
	 */
	take(client: string): number | undefined {
		const existing = this.buckets.get(client);
		const bucket = existing ?? new TokenBucket(this.burst, this.perMinute, this.now);
		const clientWait = bucket.take();
		if (clientWait !== undefined) return clientWait;
		const wait = this.global.take();
		if (wait !== undefined) {
			bucket.refund();
			return wait;
		}
		if (!existing) {
			if (this.buckets.size >= MAX_CLIENT_BUCKETS) this.sweep();
			this.buckets.set(client, bucket);
		}
		return undefined;
	}

	/** Idle buckets out; still over the cap, all of them (bounded memory beats a stale bucket). */
	private sweep(): void {
		for (const [client, bucket] of this.buckets) if (bucket.idle) this.buckets.delete(client);
		if (this.buckets.size < MAX_CLIENT_BUCKETS) return;
		this.buckets.clear();
	}

	/** For tests: how many client buckets are held. */
	get size(): number {
		return this.buckets.size;
	}
}

/**
 * The read side of the share store, and the ONLY thing this listener gets from the app (D11): `linkId` → its published
 * snapshot, through the `pibot.share-links` index and then that bot's share doc. It never resolves the live bot, so a
 * link cannot read a draft, a memory or a conversation.
 */
export function shareLinkReader(
	source: BotHarness,
): (linkId: string) => Promise<SharePublished | undefined>;
export function shareLinkReader(
	source: DocumentReader,
): (linkId: string) => Promise<SharePublished | undefined>;
export function shareLinkReader(
	source: BotHarness | DocumentReader,
): (linkId: string) => Promise<SharePublished | undefined> {
	const read: DocumentReader = "harness" in source ? (source as BotHarness).harness : source;
	return async (linkId) => {
		const index = (await read.snapshot(ShareLinksDoc, ctx)) ?? {};
		const slug = index[linkId];
		if (slug === undefined) return undefined;
		const share = await readShare(read, slug);
		const published = share?.published;
		return published?.linkId === linkId ? published : undefined;
	};
}

export type PublicServerOptions = {
	/** The store read: a published snapshot by link id, or undefined (`shareLinkReader`). */
	link: (linkId: string) => Promise<SharePublished | undefined>;
	/** `PI_BOT_PUBLIC_URL` (`loadWebConfig().publicUrl`): the address links are built on; its host is answered. */
	publicUrl: string;
	host: string;
	/** 0 = any free port (tests). */
	port: number;
	/** Non-loopback bind opt-in; the same `PI_BOT_ALLOW_REMOTE=1` as the main listener. */
	allowRemote?: boolean;
	/** `PI_BOT_PUBLIC_TRUST_PROXY=1`: the client IP is the LAST `X-Forwarded-For` hop (a TLS proxy in front). */
	trustProxy?: boolean;
	/**
	 * Where "Add to my Pi Bot" points: the RECIPIENT's own app (`http://127.0.0.1:8787` by default), never the owner's
	 * public address (D5).
	 */
	importOrigin?: string;
	/** Default `IMPORT_LINK_MAX_BYTES`. */
	importMaxBytes?: number;
	/** Rate limit (tests shrink it); defaults are `RATE_*`/`GLOBAL_RATE_*`. */
	rate?: { burst: number; perMinute: number; globalBurst: number; globalPerMinute: number };
	/** Clock for the rate limit (tests). */
	now?: () => number;
	/** One line of diagnostics (never secrets); default stderr. */
	log?: (line: string) => void;
};

export type PublicServer = {
	/** `http://127.0.0.1:<port>` (the address to proxy to; links go through `PI_BOT_PUBLIC_URL`). */
	url: string;
	port: number;
	/** Stop accepting and drop connections. */
	close(): Promise<void>;
};

/** The public listener. Nothing here is reachable from the main app, and nothing here reaches the main app's state. */
export async function startPublicServer(options: PublicServerOptions): Promise<PublicServer> {
	assertBindAllowed(options.host, options.allowRemote ?? false);
	const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
	const trustProxy = options.trustProxy === true;
	// The recipient's own app, never the owner's public address (D5).
	const importOrigin = options.importOrigin ?? `http://${DEFAULT_HOST}:${DEFAULT_PORT}`;
	const limiter = new PerClientLimiter(
		{
			burst: options.rate?.burst ?? RATE_BURST,
			perMinute: options.rate?.perMinute ?? RATE_PER_MINUTE,
			globalBurst: options.rate?.globalBurst ?? GLOBAL_RATE_BURST,
			globalPerMinute: options.rate?.globalPerMinute ?? GLOBAL_RATE_PER_MINUTE,
		},
		options.now ?? Date.now,
	);

	// `Host` names we answer to: the public address (it is what a browser sends through the proxy), loopback, and the
	// address we bound. Anything else is the same 404 — a DNS-rebinding probe learns nothing.
	const allowedNames = new Set(["127.0.0.1", "localhost", "::1"]);
	const publicHost = new URL(options.publicUrl).hostname.replace(/^\[|\]$/gu, "").toLowerCase();
	if (publicHost !== "") allowedNames.add(publicHost);
	if (options.host !== "0.0.0.0" && options.host !== "::")
		allowedNames.add(options.host.replace(/^\[|\]$/gu, "").toLowerCase());
	// A public address may carry a path (`https://example.com/bots`, as `publicBaseUrl` allows): then a link is
	// `<that path>/t/<id>`, so the route is anchored under it instead of at the root. `/t/` when there is no prefix.
	const prefix = new URL(options.publicUrl).pathname.replace(/\/+$/u, "");
	const ROUTE = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}/t/([^/]+)$`, "u");

	const send = (
		res: ServerResponse,
		status: number,
		body: string,
		headers: Record<string, string>,
		head: boolean,
	): void => {
		res.writeHead(status, {
			...BASE_HEADERS,
			"Content-Type": "text/plain; charset=utf-8",
			"Content-Length": Buffer.byteLength(body, "utf8"),
			...headers,
		});
		res.end(head ? undefined : body);
	};
	const notFound = (res: ServerResponse, head: boolean): void =>
		send(res, 404, NOT_FOUND_BODY, {}, head);

	/**
	 * The socket address, or the last `X-Forwarded-For` hop when the operator says a proxy sets it (D3). The value is a map
	 * key, so it is bounded: a header long enough to matter is not another client.
	 */
	const clientIp = (req: IncomingMessage): string => {
		if (trustProxy) {
			const raw = req.headers["x-forwarded-for"];
			const value = Array.isArray(raw) ? raw.join(",") : raw;
			if (typeof value === "string") {
				const hops = value
					.split(",")
					.map((hop) => hop.trim())
					.filter((hop) => hop !== "");
				const last = hops.at(-1);
				if (last !== undefined) return last.length > MAX_CLIENT_KEY_CHARS ? "unknown" : last;
			}
		}
		return req.socket.remoteAddress ?? "unknown";
	};

	async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const method = req.method ?? "GET";
		const head = method === "HEAD";
		const hostname = hostnameOf(req.headers.host ?? "");
		if (!hostname || !allowedNames.has(hostname)) {
			notFound(res, head);
			return;
		}
		if (method !== "GET" && method !== "HEAD") {
			send(res, 405, METHOD_BODY, { Allow: "GET, HEAD" }, head);
			return;
		}
		const retry = limiter.take(clientIp(req));
		if (retry !== undefined) {
			send(res, 429, "Too many requests.\n", { "Retry-After": String(retry) }, head);
			return;
		}
		let url: URL;
		try {
			url = new URL(req.url ?? "/", "http://localhost");
		} catch {
			notFound(res, head);
			return;
		}
		const match = ROUTE.exec(url.pathname);
		if (!match) {
			notFound(res, head);
			return;
		}
		const tail = match[1] as string;
		const asFile = tail.endsWith(".json");
		const linkId = asFile ? tail.slice(0, -".json".length) : tail;
		if (!LINK_ID_PATTERN.test(linkId)) {
			notFound(res, head);
			return;
		}
		const published = await options.link(linkId);
		if (published === undefined) {
			notFound(res, head);
			return;
		}
		const template = storedTemplate(published.snapshot);
		if (asFile) {
			// The stored bytes, verbatim: what was published is what the recipient gets (D4).
			const file = `${safeFilename(template?.name ?? "")}.bot.json`;
			res.writeHead(200, {
				...BASE_HEADERS,
				"Content-Type": "application/json; charset=utf-8",
				"Content-Disposition": `attachment; filename="${file}"`,
				"Content-Length": Buffer.byteLength(published.snapshot, "utf8"),
			});
			res.end(head ? undefined : published.snapshot);
			return;
		}
		const html =
			template === undefined
				? unreadablePage(linkId)
				: landingPage(template, published, {
						linkId,
						importOrigin,
						...(options.importMaxBytes === undefined
							? {}
							: { importMaxBytes: options.importMaxBytes }),
					});
		res.writeHead(200, {
			...BASE_HEADERS,
			"Content-Type": "text/html; charset=utf-8",
			"Content-Security-Policy": PUBLIC_CSP,
			"Content-Length": Buffer.byteLength(html, "utf8"),
		});
		res.end(head ? undefined : html);
	}

	const server: Server = createServer((req, res) => {
		route(req, res).catch((error: unknown) => {
			if (res.headersSent) {
				res.destroy();
				return;
			}
			log(
				`pi-bot public: ${req.method} ${req.url?.split("?")[0]}: ${error instanceof Error ? error.message : error}`,
			);
			send(res, 500, "Internal error.\n", {}, req.method === "HEAD");
		});
	});
	server.on("clientError", (_error, socket) => {
		if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port, options.host.replace(/^\[|\]$/gu, ""), () => {
			server.off("error", reject);
			resolve();
		});
	});
	const address = server.address() as AddressInfo;
	const shown =
		address.address === "0.0.0.0"
			? "127.0.0.1"
			: address.address === "::"
				? "::1"
				: address.address;
	const display = address.family === "IPv6" ? `[${shown}]` : shown;
	let closing: Promise<void> | undefined;
	return {
		url: `http://${display}:${address.port}`,
		port: address.port,
		close: () => {
			closing ??= (async () => {
				const closed = new Promise<void>((resolve) => server.close(() => resolve()));
				server.closeIdleConnections();
				const force = setTimeout(() => server.closeAllConnections(), 2000);
				force.unref();
				await closed;
				clearTimeout(force);
			})();
			return closing;
		},
	};
}
