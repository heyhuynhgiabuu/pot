// In-process loopback HTTP/CONNECT SSRF proxy for headless Chrome (docs/browser-design.md Slice 1).
// Resolves DNS once per connection via `validateUrlSyntax` + `resolveAndCheckDns` (src/core/web.ts) and connects
// directly to the pinned public IP so hostile JS, redirects, WebSockets, or DNS rebinding inside Chromium cannot reach
// loopback, LAN, link-local, or cloud metadata addresses.
import { lookup } from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import {
	type DnsResolver,
	type PinnedAddress,
	resolveAndCheckDns,
	SsrfError,
	validateUrlSyntax,
} from "./web.ts";

/** Active loopback proxy handle returned by `startBrowserProxy`. */
export type BrowserProxy = {
	readonly host: "127.0.0.1";
	readonly port: number;
	readonly url: string;
	/** Close the proxy server and destroy all active sockets (idempotent). */
	close(): Promise<void>;
};

/** Options for `startBrowserProxy` (injectable DNS resolver and socket connector for deterministic tests). */
export type BrowserProxyOptions = {
	resolveDns?: DnsResolver;
	connectSocket?: (target: { host: string; port: number; family: 4 | 6 }) => net.Socket;
	connectTimeoutMs?: number;
};

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const HOP_BY_HOP_HEADERS = new Set([
	"proxy-connection",
	"proxy-authorization",
	"connection",
	"keep-alive",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

function isLoopbackRemote(address: string | undefined): boolean {
	return address === "127.0.0.1" || address === "::ffff:127.0.0.1" || address === "::1";
}

function parseConnectAuthority(raw: string): { host: string; port: number } {
	const trimmed = raw.trim();
	if (!trimmed || /[\s@/?#]/.test(trimmed)) {
		throw new SsrfError(`invalid CONNECT authority: ${raw}`);
	}
	let host: string;
	let portText: string;
	if (trimmed.startsWith("[")) {
		const end = trimmed.indexOf("]");
		if (end === -1) throw new SsrfError(`invalid IPv6 CONNECT authority: ${raw}`);
		host = trimmed.slice(0, end + 1);
		const rest = trimmed.slice(end + 1);
		if (rest === "") {
			portText = "443";
		} else if (rest.startsWith(":")) {
			portText = rest.slice(1);
		} else {
			throw new SsrfError(`invalid IPv6 CONNECT port: ${raw}`);
		}
	} else {
		const colon = trimmed.lastIndexOf(":");
		if (colon === -1) {
			host = trimmed;
			portText = "443";
		} else {
			host = trimmed.slice(0, colon);
			portText = trimmed.slice(colon + 1);
		}
	}
	if (!host || !/^\d{1,5}$/.test(portText)) {
		throw new SsrfError(`invalid CONNECT authority: ${raw}`);
	}
	const port = Number(portText);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new SsrfError(`invalid CONNECT port: ${portText}`);
	}
	return { host, port };
}

async function resolvePublicTarget(
	rawUrl: string,
	resolveDns: DnsResolver,
): Promise<{ parsed: URL; pinned: PinnedAddress }> {
	// `validateUrlSyntax` MUST run before `resolveAndCheckDns` because `resolveAndCheckDns` trusts already-validated IP literals.
	const parsed = validateUrlSyntax(rawUrl);
	const pinned = await resolveAndCheckDns(parsed, resolveDns);
	return { parsed, pinned };
}

function rejectConnect(socket: net.Socket, status: 403 | 502, reason: string): void {
	if (!socket.destroyed) {
		const phrase = status === 403 ? "Forbidden" : "Bad Gateway";
		const body = `${reason}\n`;
		socket.write(
			`HTTP/1.1 ${status} ${phrase}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
		);
		socket.end();
	}
}

/** Start an in-process `127.0.0.1:0` HTTP/CONNECT proxy that blocks all private/local/metadata addresses and pins DNS. */
export async function startBrowserProxy(options: BrowserProxyOptions = {}): Promise<BrowserProxy> {
	const resolveDns: DnsResolver =
		options.resolveDns ?? ((hostname) => lookup(hostname, { all: true }));
	const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
	const sockets = new Set<net.Socket>();
	const track = (socket: net.Socket): void => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	};

	const openSocket = (target: { host: string; port: number; family: 4 | 6 }): net.Socket => {
		const sock = options.connectSocket
			? options.connectSocket(target)
			: net.connect({ host: target.host, port: target.port, family: target.family });
		track(sock);
		return sock;
	};

	const server = http.createServer((req, res) => {
		if (!isLoopbackRemote(req.socket.remoteAddress)) {
			res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
			res.end("forbidden: non-loopback client\n");
			return;
		}
		const rawUrl = req.url ?? "";
		void (async () => {
			let parsed: URL;
			let pinned: PinnedAddress;
			try {
				const resolved = await resolvePublicTarget(rawUrl, resolveDns);
				if (resolved.parsed.protocol !== "http:") {
					throw new SsrfError(
						`refused proxy request scheme ${resolved.parsed.protocol}: use CONNECT for https`,
					);
				}
				parsed = resolved.parsed;
				pinned = resolved.pinned;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (!res.headersSent) {
					res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
				}
				res.end(`blocked by browser proxy: ${message}\n`);
				return;
			}

			const headers: Record<string, string | string[]> = {};
			for (const [name, value] of Object.entries(req.headers)) {
				if (value === undefined) continue;
				if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue;
				headers[name] = value;
			}
			const port = parsed.port ? Number(parsed.port) : 80;
			const upstream = http.request(
				{
					hostname: parsed.hostname,
					port,
					path: `${parsed.pathname}${parsed.search}`,
					method: req.method ?? "GET",
					headers,
					timeout: connectTimeoutMs,
					...(options.connectSocket
						? {
								createConnection: () =>
									openSocket({ host: pinned.address, port, family: pinned.family }),
							}
						: {
								agent: false,
								lookup: (_hostname, lookupOptions, callback) => {
									if (lookupOptions.all) {
										callback(null, [{ address: pinned.address, family: pinned.family }]);
									} else {
										callback(null, pinned.address, pinned.family);
									}
								},
							}),
				},
				(upstreamRes) => {
					res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
					upstreamRes.pipe(res);
				},
			);
			upstream.on("timeout", () => {
				upstream.destroy(new Error("upstream request timed out"));
			});
			upstream.on("error", (error) => {
				if (!res.headersSent) {
					res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
				}
				res.end(`upstream error: ${error.message}\n`);
			});
			res.on("close", () => {
				if (!res.writableEnded) upstream.destroy();
			});
			req.pipe(upstream);
		})();
	});

	server.on("connection", (socket) => {
		track(socket);
		socket.on("error", () => {
			// Ignore abrupt client resets (e.g. Chrome closing a blocked or idle proxy socket).
		});
	});

	server.on("connect", (req, clientSocket, head) => {
		const client = clientSocket as net.Socket;
		track(client);
		if (!isLoopbackRemote(client.remoteAddress)) {
			rejectConnect(client, 403, "forbidden: non-loopback client");
			return;
		}
		void (async () => {
			let pinned: PinnedAddress;
			let port: number;
			try {
				const authority = parseConnectAuthority(req.url ?? "");
				port = authority.port;
				const resolved = await resolvePublicTarget(
					`https://${authority.host}:${authority.port}/`,
					resolveDns,
				);
				pinned = resolved.pinned;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				rejectConnect(client, 403, `blocked by browser proxy: ${message}`);
				return;
			}

			let connected = false;
			const upstream = openSocket({ host: pinned.address, port, family: pinned.family });
			upstream.setTimeout(connectTimeoutMs, () => {
				upstream.destroy(new Error("upstream connect timed out"));
			});
			upstream.once("connect", () => {
				connected = true;
				upstream.setTimeout(0);
				if (client.destroyed) {
					upstream.destroy();
					return;
				}
				client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				if (head.length > 0) upstream.write(head);
				upstream.pipe(client);
				client.pipe(upstream);
			});
			upstream.on("error", (error) => {
				if (!connected) {
					rejectConnect(client, 502, `upstream connect failed: ${error.message}`);
				} else {
					client.destroy();
				}
			});
			client.on("error", () => {
				upstream.destroy();
			});
			client.on("close", () => {
				upstream.destroy();
			});
			upstream.on("close", () => {
				client.destroy();
			});
		})();
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});

	const addr = server.address();
	if (!addr || typeof addr === "string") {
		server.close();
		throw new Error("browser proxy failed to bind to an ephemeral TCP port");
	}
	const port = addr.port;
	let closed: Promise<void> | undefined;

	return {
		host: "127.0.0.1",
		port,
		url: `http://127.0.0.1:${port}`,
		close() {
			if (!closed) {
				closed = new Promise<void>((resolve) => {
					for (const socket of sockets) socket.destroy();
					sockets.clear();
					server.close(() => resolve());
				});
			}
			return closed;
		},
	};
}
