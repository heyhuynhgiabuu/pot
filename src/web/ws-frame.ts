// Minimal zero-dependency RFC 6455 WebSocket server connection over Node's HTTP upgrade socket
// (M8 Slice 4, docs/m8-design.md §6.2). Preserves strict `HTML_CSP` (`connect-src 'self'`) with no npm deps.
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

/** RFC 6455 §4.2.2 GUID appended to `Sec-WebSocket-Key` before SHA-1 hashing. */
export const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** Maximum accepted incoming message payload size (256 KiB; PCM audio chunks are ~3–8 KiB). */
export const WS_MAX_FRAME_BYTES = 256 * 1024;
/** Default server ping interval keeping WebSockets alive past 100 s reverse-proxy idle timeouts. */
export const WS_HEARTBEAT_MS = 30_000;

/** Optional heartbeat configuration for `WsConnection` (set `heartbeatMs: 0` to disable). */
export type WsConnectionOptions = {
	heartbeatMs?: number;
	setInterval?: typeof setInterval;
	clearInterval?: typeof clearInterval;
};

const OPCODE_CONT = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

/** Compute the RFC 6455 `Sec-WebSocket-Accept` header value from a client's `Sec-WebSocket-Key`. */
export function computeWebSocketAccept(key: string): string {
	return createHash("sha1").update(`${key.trim()}${WS_GUID}`).digest("base64");
}

/** Reject an HTTP upgrade request cleanly before switching protocols, then destroy the socket. */
export function rejectWebSocketUpgrade(
	socket: Duplex,
	status: number,
	message: string,
	headers?: Record<string, string>,
): void {
	if (socket.destroyed) return;
	const reason =
		status === 400
			? "Bad Request"
			: status === 401
				? "Unauthorized"
				: status === 403
					? "Forbidden"
					: status === 404
						? "Not Found"
						: status === 409
							? "Conflict"
							: status === 429
								? "Too Many Requests"
								: status === 503
									? "Service Unavailable"
									: "Error";
	const body = JSON.stringify({ error: message });
	let extraHeaders = "";
	if (headers) {
		for (const [key, value] of Object.entries(headers)) {
			if (/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) && !/[\r\n]/.test(value)) {
				extraHeaders += `${key}: ${value}\r\n`;
			}
		}
	}
	const response =
		`HTTP/1.1 ${status} ${reason}\r\n` +
		"Content-Type: application/json; charset=utf-8\r\n" +
		`Content-Length: ${Buffer.byteLength(body)}\r\n` +
		extraHeaders +
		"Connection: close\r\n\r\n" +
		body;
	socket.end(response, () => {
		socket.destroy();
	});
}

function encodeServerFrame(opcode: number, payload: Buffer): Buffer {
	const len = payload.length;
	let header: Buffer;
	if (len < 126) {
		header = Buffer.alloc(2);
		header[0] = 0x80 | opcode;
		header[1] = len;
	} else if (len < 65536) {
		header = Buffer.alloc(4);
		header[0] = 0x80 | opcode;
		header[1] = 126;
		header.writeUInt16BE(len, 2);
	} else {
		header = Buffer.alloc(10);
		header[0] = 0x80 | opcode;
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(len), 2);
	}
	return Buffer.concat([header, payload]);
}

/** One server-side RFC 6455 WebSocket connection over an upgraded TCP/TLS duplex stream. */
export class WsConnection {
	#socket: Duplex;
	#buffer: Buffer = Buffer.alloc(0);
	#fragOpcode: number | undefined;
	#fragChunks: Buffer[] = [];
	#fragBytes = 0;
	#closed = false;
	#closeCode = 1006;
	#closeReason = "closed";
	#messageListeners: ((data: string | Buffer) => void)[] = [];
	#closeListeners: ((code: number, reason: string) => void)[] = [];
	#heartbeatTimer: ReturnType<typeof setInterval> | undefined;
	#clearInterval: typeof clearInterval;

	constructor(socket: Duplex, initialHead?: Buffer, options?: WsConnectionOptions) {
		this.#socket = socket;
		this.#clearInterval = options?.clearInterval ?? clearInterval;
		const heartbeatMs = options?.heartbeatMs ?? WS_HEARTBEAT_MS;
		const startInterval = options?.setInterval ?? setInterval;
		socket.on("data", (chunk: Buffer) => this.#onData(chunk));
		socket.on("error", () => this.#finish(1006, "socket error"));
		socket.on("close", () => this.#finish(1006, "closed"));
		socket.on("end", () => this.#finish(1000, "ended"));
		if (heartbeatMs > 0) {
			const timer = startInterval(() => this.ping(), heartbeatMs);
			if (typeof timer === "object" && timer !== null && "unref" in timer) {
				(timer as { unref?: () => void }).unref?.();
			}
			this.#heartbeatTimer = timer;
		}
		if (initialHead && initialHead.length > 0) {
			this.#onData(initialHead);
		}
	}

	/** Send an unmasked RFC 6455 Ping frame so intermediaries keep idle connections open. */
	ping(): void {
		if (this.#closed || this.#socket.destroyed) return;
		try {
			this.#socket.write(encodeServerFrame(OPCODE_PING, Buffer.alloc(0)));
		} catch {
			// Ignore write failures; socket close/error listeners handle cleanup.
		}
	}

	/** True once the connection has closed or been torn down. */
	get closed(): boolean {
		return this.#closed;
	}

	/** Subscribe to incoming text (string) or binary (Buffer) messages. */
	onMessage(listener: (data: string | Buffer) => void): void {
		this.#messageListeners.push(listener);
	}

	/** Subscribe to connection close events (invoked at most once; fires immediately if already closed). */
	onClose(listener: (code: number, reason: string) => void): void {
		if (this.#closed) {
			try {
				listener(this.#closeCode, this.#closeReason);
			} catch {
				// Never let a late close listener break cleanup.
			}
			return;
		}
		this.#closeListeners.push(listener);
	}

	/** Send a UTF-8 text frame to the client. */
	sendText(text: string): void {
		if (this.#closed || this.#socket.destroyed) return;
		this.#socket.write(encodeServerFrame(OPCODE_TEXT, Buffer.from(text, "utf8")));
	}

	/** Serialize `value` as JSON and send it as a UTF-8 text frame. */
	sendJson(value: unknown): void {
		this.sendText(JSON.stringify(value));
	}

	/** Send a WebSocket Close frame (default 1000) and tear down the underlying socket. */
	close(code = 1000, reason = ""): void {
		if (this.#closed) return;
		const reasonBuf = Buffer.from(reason.slice(0, 120), "utf8");
		const payload = Buffer.alloc(2 + reasonBuf.length);
		payload.writeUInt16BE(code, 0);
		reasonBuf.copy(payload, 2);
		if (!this.#socket.destroyed) {
			try {
				this.#socket.write(encodeServerFrame(OPCODE_CLOSE, payload));
			} catch {
				// Ignore write failure while closing.
			}
			this.#socket.end();
		}
		this.#finish(code, reason);
	}

	#finish(code: number, reason: string): void {
		if (this.#closed) return;
		this.#closed = true;
		if (this.#heartbeatTimer !== undefined) {
			this.#clearInterval(this.#heartbeatTimer);
			this.#heartbeatTimer = undefined;
		}
		this.#closeCode = code;
		this.#closeReason = reason;
		this.#buffer = Buffer.alloc(0);
		this.#fragChunks = [];
		this.#fragBytes = 0;
		const listeners = this.#closeListeners;
		this.#closeListeners = [];
		for (const listener of listeners) {
			try {
				listener(code, reason);
			} catch {
				// Never let one close listener break socket cleanup.
			}
		}
	}

	#emitMessage(data: string | Buffer): void {
		for (const listener of this.#messageListeners) {
			try {
				listener(data);
			} catch {
				// Isolate listener errors from frame parsing.
			}
		}
	}

	#onData(chunk: Buffer): void {
		if (this.#closed) return;
		this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
		while (!this.#closed && this.#buffer.length >= 2) {
			const b0 = this.#buffer[0] as number;
			const b1 = this.#buffer[1] as number;
			const fin = (b0 & 0x80) !== 0;
			const opcode = b0 & 0x0f;
			const masked = (b1 & 0x80) !== 0;
			let payloadLen = b1 & 0x7f;
			let offset = 2;

			// RFC 6455 §5.1: every client-to-server frame MUST be masked.
			if (!masked) {
				this.close(1002, "client frames must be masked");
				return;
			}
			if (payloadLen === 126) {
				if (this.#buffer.length < 4) return;
				payloadLen = this.#buffer.readUInt16BE(2);
				offset = 4;
			} else if (payloadLen === 127) {
				if (this.#buffer.length < 10) return;
				const big = this.#buffer.readBigUInt64BE(2);
				if (big > BigInt(WS_MAX_FRAME_BYTES)) {
					this.close(1009, "message too large");
					return;
				}
				payloadLen = Number(big);
				offset = 10;
			}
			if (payloadLen > WS_MAX_FRAME_BYTES) {
				this.close(1009, "message too large");
				return;
			}
			const frameLen = offset + 4 + payloadLen;
			if (this.#buffer.length < frameLen) return;

			const mask0 = this.#buffer[offset] as number;
			const mask1 = this.#buffer[offset + 1] as number;
			const mask2 = this.#buffer[offset + 2] as number;
			const mask3 = this.#buffer[offset + 3] as number;
			const payload = Buffer.allocUnsafe(payloadLen);
			const dataStart = offset + 4;
			for (let i = 0; i < payloadLen; i += 1) {
				const m = i % 4 === 0 ? mask0 : i % 4 === 1 ? mask1 : i % 4 === 2 ? mask2 : mask3;
				payload[i] = (this.#buffer[dataStart + i] as number) ^ m;
			}
			this.#buffer = this.#buffer.subarray(frameLen);

			if (opcode === OPCODE_CLOSE) {
				const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
				const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
				this.close(code, reason);
				return;
			}
			if (opcode === OPCODE_PING) {
				if (!this.#socket.destroyed) {
					this.#socket.write(encodeServerFrame(OPCODE_PONG, payload));
				}
				continue;
			}
			if (opcode === OPCODE_PONG) continue;

			if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
				if (fin) {
					this.#emitMessage(opcode === OPCODE_TEXT ? payload.toString("utf8") : payload);
				} else {
					this.#fragOpcode = opcode;
					this.#fragChunks = [payload];
					this.#fragBytes = payload.length;
				}
			} else if (opcode === OPCODE_CONT) {
				if (this.#fragOpcode === undefined) {
					this.close(1002, "unexpected continuation frame");
					return;
				}
				this.#fragBytes += payload.length;
				if (this.#fragBytes > WS_MAX_FRAME_BYTES) {
					this.close(1009, "message too large");
					return;
				}
				this.#fragChunks.push(payload);
				if (fin) {
					const full = Buffer.concat(this.#fragChunks);
					const kind = this.#fragOpcode;
					this.#fragOpcode = undefined;
					this.#fragChunks = [];
					this.#fragBytes = 0;
					this.#emitMessage(kind === OPCODE_TEXT ? full.toString("utf8") : full);
				}
			} else {
				this.close(1002, "unsupported opcode");
				return;
			}
		}
	}
}

/**
 * Validate an RFC 6455 upgrade request and send the `101 Switching Protocols` response.
 * Returns `undefined` (and rejects the socket with 400) when required WebSocket headers are missing.
 */
export function acceptWebSocket(
	req: IncomingMessage,
	socket: Duplex,
	head?: Buffer,
): WsConnection | undefined {
	const upgrade = (req.headers.upgrade ?? "").toLowerCase();
	const version = req.headers["sec-websocket-version"];
	const key = req.headers["sec-websocket-key"];
	if (upgrade !== "websocket" || version !== "13" || typeof key !== "string" || key.trim() === "") {
		rejectWebSocketUpgrade(socket, 400, "Invalid WebSocket upgrade headers.");
		return undefined;
	}
	const accept = computeWebSocketAccept(key);
	if ("setNoDelay" in socket && typeof socket.setNoDelay === "function") {
		socket.setNoDelay(true);
	}
	socket.write(
		"HTTP/1.1 101 Switching Protocols\r\n" +
			"Upgrade: websocket\r\n" +
			"Connection: Upgrade\r\n" +
			`Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
	);
	return new WsConnection(socket, head);
}
