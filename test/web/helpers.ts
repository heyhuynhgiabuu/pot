// Web test bootstrap: a faux-provider bot (sandbox off) behind the real HTTP server on port 0, plus a small client
// and SSE reader. No network beyond loopback, no model calls.

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import type { Extension } from "@earendil-works/pi-durable";
import type { Notifier } from "../../src/core/notify-policy.ts";
import type { WebServer } from "../../src/web/app.ts";
import { startWebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";

export type FauxBot = Awaited<ReturnType<typeof openFauxBot>>;

export type Harnessed = {
	dataDir: string;
	bot: FauxBot;
	auth: Auth;
	web: WebServer;
	/** Session cookie of a completed sign-in (`name=value`). */
	cookie: string;
	origin: string;
	request(method: string, path: string, options?: RequestOptions): Promise<Reply>;
	get(path: string): Promise<Reply>;
	post(path: string, body?: unknown): Promise<Reply>;
	sse(path: string, headers?: Record<string, string>): Promise<SseClient>;
};

export type RequestOptions = {
	body?: unknown;
	/** Raw body text (overrides `body`). */
	raw?: string;
	headers?: Record<string, string | undefined>;
	/** Send the signed-in cookie (default true). */
	cookie?: boolean | string;
	/** Send the matching Origin and a JSON content type on non-GET requests (default true). */
	proper?: boolean;
};

export type Reply = {
	status: number;
	headers: IncomingHttpHeaders;
	text: string;
	// biome-ignore lint/suspicious/noExplicitAny: tests index freely into parsed JSON replies
	json: any;
};

// biome-ignore lint/suspicious/noExplicitAny: tests index freely into parsed event data
export type SseEvent = { event: string; id?: string; data: any };

export type SseClient = {
	status: number;
	events: SseEvent[];
	comments: string[];
	ended: Promise<void>;
	waitFor(predicate: (events: SseEvent[]) => boolean, timeoutMs?: number): Promise<SseEvent[]>;
	close(): void;
};

export function httpRequest(
	url: string,
	method: string,
	headers: Record<string, string>,
	body?: string,
): Promise<Reply> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const req = http.request(url, { method, headers }, (res) => {
			const status = res.statusCode ?? 0;
			const contentType = String(res.headers["content-type"] ?? "")
				.toLowerCase()
				.trimStart();
			if (
				method.toUpperCase() !== "HEAD" &&
				status >= 200 &&
				status < 300 &&
				contentType.split(";", 1)[0]?.trim() === "text/event-stream"
			) {
				settled = true;
				res.destroy();
				req.destroy();
				reject(new Error("httpRequest received an open text/event-stream; use openSse"));
				return;
			}
			const chunks: Buffer[] = [];
			res.on("data", (chunk) => chunks.push(chunk));
			res.on("end", () => {
				if (settled) return;
				settled = true;
				const text = Buffer.concat(chunks).toString("utf8");
				let json: unknown;
				try {
					json = JSON.parse(text);
				} catch {
					json = undefined;
				}
				resolve({ status, headers: res.headers, text, json });
			});
		});
		req.on("error", (error) => {
			if (settled) return;
			settled = true;
			reject(error);
		});
		req.end(body);
	});
}

/**
 * Signed-in JSON PUTs whose handlers resume together: each holds back its last body byte until the server has the rest
 * of all of them, so a race between saves reproduces every run instead of depending on arrival order.
 */
export async function putTogether(
	h: Harnessed,
	requests: readonly { path: string; headers?: Record<string, string>; body: unknown }[],
): Promise<Reply[]> {
	const pending = requests.map((request) => {
		const bytes = Buffer.from(JSON.stringify(request.body));
		const req = http.request(`${h.web.url}${request.path}`, {
			method: "PUT",
			headers: {
				Cookie: h.cookie,
				Origin: h.web.url,
				"Content-Type": "application/json",
				"Content-Length": String(bytes.length),
				...request.headers,
			},
		});
		const reply = new Promise<Reply>((resolve, reject) => {
			req.on("error", reject);
			req.on("response", (res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk) => chunks.push(chunk));
				res.on("end", () => {
					const text = Buffer.concat(chunks).toString("utf8");
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						text,
						json: JSON.parse(text),
					});
				});
			});
		});
		const sent = new Promise<void>((resolve) => req.write(bytes.subarray(0, -1), () => resolve()));
		return { req, reply, sent, last: bytes.subarray(-1) };
	});
	await Promise.all(pending.map((p) => p.sent));
	await delay(100);
	for (const p of pending) p.req.end(p.last);
	return Promise.all(pending.map((p) => p.reply));
}

/** An SSE reader over node:http that parses frames and comments. */
export function openSse(url: string, headers: Record<string, string>): Promise<SseClient> {
	return new Promise((resolve, reject) => {
		const events: SseEvent[] = [];
		const comments: string[] = [];
		const waiters: (() => void)[] = [];
		let endResolve: () => void = () => {};
		const ended = new Promise<void>((r) => {
			endResolve = r;
		});
		const req = http.request(url, { method: "GET", headers }, (res) => {
			let buffer = "";
			res.setEncoding("utf8");
			res.on("data", (chunk: string) => {
				buffer += chunk;
				for (;;) {
					const end = buffer.indexOf("\n\n");
					if (end < 0) break;
					const block = buffer.slice(0, end);
					buffer = buffer.slice(end + 2);
					let event = "message";
					let id: string | undefined;
					let data = "";
					let isEvent = false;
					for (const line of block.split("\n")) {
						if (line.startsWith(":")) comments.push(line);
						else if (line.startsWith("event: ")) {
							event = line.slice(7);
							isEvent = true;
						} else if (line.startsWith("id: ")) id = line.slice(4);
						else if (line.startsWith("data: ")) {
							data += line.slice(6);
							isEvent = true;
						}
					}
					if (isEvent) events.push({ event, id, data: data ? JSON.parse(data) : undefined });
				}
				for (const wake of waiters.splice(0)) wake();
			});
			res.on("close", () => {
				endResolve();
				for (const wake of waiters.splice(0)) wake();
			});
			const client: SseClient = {
				status: res.statusCode ?? 0,
				events,
				comments,
				ended,
				close: () => req.destroy(),
				waitFor: (predicate, timeoutMs = 5000) =>
					new Promise((resolveWait, rejectWait) => {
						const timer = setTimeout(
							() => rejectWait(new Error(`SSE wait timed out; events: ${JSON.stringify(events)}`)),
							timeoutMs,
						);
						const check = () => {
							if (predicate(events)) {
								clearTimeout(timer);
								resolveWait(events);
							} else waiters.push(check);
						};
						check();
					}),
			};
			resolve(client);
		});
		req.on("error", (error) => {
			if ((error as NodeJS.ErrnoException).code === "ECONNRESET") return; // our own destroy()
			reject(error);
		});
		req.end();
	});
}

export async function until(
	condition: () => boolean | Promise<boolean>,
	timeoutMs = 5000,
	what = "condition",
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await condition())) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

export function tempDir(): string {
	return mkdtempSync(path.join(os.tmpdir(), "pibot-web-"));
}

/** Reads `web/src/ConnectApps.tsx` plus every file in `web/src/connect-apps/` (sorted) for whole-feature source assertions. */
export function readConnectAppsSources(
	root: string = path.resolve(import.meta.dirname, "../.."),
): { path: string; text: string }[] {
	const splitDir = path.join(root, "web/src/connect-apps");
	const splitFiles = readdirSync(splitDir, { withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => `web/src/connect-apps/${entry.name}`)
		.sort();
	return ["web/src/ConnectApps.tsx", ...splitFiles].map((rel) => ({
		path: rel,
		text: readFileSync(path.join(root, rel), "utf8"),
	}));
}

/** `PI_BOT_TAILSCALE_PATH` for a spawned server (Secure access reads the Tailscale state at start): an existing executable
 * file that is no Tailscale, because the server checks the path at start and a configured path ends the search for the
 * program, so a Tailscale on the test machine is never found. A two-line script that answers nothing and exits 1, so the
 * server sees the ordinary failed run (`not-running`), not the error Node throws for an executable file that is no program. */
export function noTailscale(dataDir: string): string {
	const file = path.join(dataDir, "no-tailscale");
	writeFileSync(file, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	return file;
}

/** Sign in through `/signin?token=…` and return the `name=value` cookie. */
export async function signIn(web: WebServer): Promise<string> {
	const url = web.signinUrl();
	const reply = await httpRequest(url, "GET", { Host: new URL(url).host });
	const setCookie = reply.headers["set-cookie"]?.[0];
	if (reply.status !== 200 || !setCookie)
		throw new Error(`sign-in failed: ${reply.status} ${reply.text}`);
	return (setCookie.split(";")[0] as string).trim();
}

export async function withServer(
	run: (h: Harnessed) => Promise<void>,
	options: {
		responses?: FauxResponseStep[];
		slowToolMs?: number;
		heartbeatMs?: number;
		maxStreams?: number;
		streamWindow?: { min: number; max: number };
		dataDir?: string;
		uiDir?: string;
		/** Harness clock (`openFauxBot({ now })`). */
		now?: () => number;
		/** "Needs you" wiring (`openFauxBot`, M7b1). */
		notifier?: Notifier;
		notifySetTimer?: (fn: () => void, ms: number) => () => void;
		push?: Parameters<typeof openFauxBot>[1] extends infer O
			? O extends { push?: infer P }
				? P
				: never
			: never;
		/** `PI_BOT_PUBLIC_URL` as the server would read it: the base a published link is built on (docs/share-plan.md D1).
		 * Absent = no address, so Publish answers 409 `no-public-url`. */
		publicUrl?: string;
		/** Extra Host names the server answers to (`PI_BOT_ALLOWED_HOSTS`), e.g. a reverse proxy's public name. */
		allowedHosts?: string[];
		/** The global egress allowlist (`openFauxBot({ allowHosts })`, `PI_BOT_ALLOW_HOSTS`). */
		allowHosts?: string[];
		/** MCP connectors (`openFauxBot({ connectors })`): the servers the install starts with (docs/connectors-design.md). */
		connectors?: Parameters<typeof openFauxBot>[1] extends infer O
			? O extends { connectors?: infer C }
				? C
				: never
			: never;
		/** Extra pi-durable extensions installed alongside the slow test tool. */
		extensions?: Extension[];
	} = {},
): Promise<void> {
	const dataDir = options.dataDir ?? tempDir();
	const bot = await openFauxBot(dataDir, {
		responses: options.responses,
		slowToolMs: options.slowToolMs,
		now: options.now,
		...(options.notifier ? { notifier: options.notifier } : {}),
		...(options.notifySetTimer ? { notifySetTimer: options.notifySetTimer } : {}),
		...(options.push ? { push: options.push } : {}),
		...(options.connectors ? { connectors: options.connectors } : {}),
		...(options.allowHosts ? { allowHosts: options.allowHosts } : {}),
		...(options.extensions ? { extensions: options.extensions } : {}),
	});
	const auth = new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir));
	const web = await startWebServer({
		bot,
		auth,
		host: "127.0.0.1",
		port: 0,
		heartbeatMs: options.heartbeatMs,
		maxStreams: options.maxStreams,
		streamWindow: options.streamWindow,
		uiDir: options.uiDir,
		...(options.publicUrl === undefined ? {} : { publicUrl: options.publicUrl }),
		...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : {}),
		log: () => {},
	});
	const cookie = await signIn(web);
	const origin = web.url;
	const harness: Harnessed = {
		dataDir,
		bot,
		auth,
		web,
		cookie,
		origin,
		request(method, requestPath, opts = {}) {
			const headers: Record<string, string> = {};
			if (opts.cookie !== false)
				headers.Cookie = typeof opts.cookie === "string" ? opts.cookie : cookie;
			const proper = opts.proper !== false;
			let body: string | undefined;
			if (method !== "GET") {
				if (proper) {
					headers.Origin = origin;
					headers["Content-Type"] = "application/json";
				}
				body = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
			}
			for (const [name, value] of Object.entries(opts.headers ?? {})) {
				if (value === undefined) delete headers[name];
				else headers[name] = value;
			}
			if (body !== undefined) headers["Content-Length"] = String(Buffer.byteLength(body));
			return httpRequest(`${web.url}${requestPath}`, method, headers, body);
		},
		get: (p) => harness.request("GET", p),
		post: (p, body) => harness.request("POST", p, { body: body ?? {} }),
		sse: (p, headers = {}) => openSse(`${web.url}${p}`, { Cookie: cookie, ...headers }),
	};
	try {
		await run(harness);
	} finally {
		await web.close().catch(() => {});
		await bot.close().catch(() => {});
		if (!options.dataDir) rmSync(dataDir, { recursive: true, force: true });
	}
}
