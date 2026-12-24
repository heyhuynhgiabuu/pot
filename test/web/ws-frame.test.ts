// Unit tests for pure-Node RFC 6455 WebSocket framing (src/web/ws-frame.ts, M8 Slice 4).
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
	computeWebSocketAccept,
	WS_MAX_FRAME_BYTES,
	WsConnection,
} from "../../src/web/ws-frame.ts";

/** Build one masked client-to-server RFC 6455 frame. */
function makeMaskedFrame(opcode: number, payload: Buffer, fin = true): Buffer {
	const mask = Buffer.from([0x37, 0xfa, 0x21, 0x3d]);
	const len = payload.length;
	let header: Buffer;
	if (len < 126) {
		header = Buffer.alloc(6);
		header[0] = (fin ? 0x80 : 0x00) | opcode;
		header[1] = 0x80 | len;
		mask.copy(header, 2);
	} else {
		header = Buffer.alloc(8);
		header[0] = (fin ? 0x80 : 0x00) | opcode;
		header[1] = 0x80 | 126;
		header.writeUInt16BE(len, 2);
		mask.copy(header, 4);
	}
	const masked = Buffer.alloc(len);
	for (let i = 0; i < len; i += 1) {
		masked[i] = (payload[i] as number) ^ (mask[i % 4] as number);
	}
	return Buffer.concat([header, masked]);
}

test("computeWebSocketAccept matches the RFC 6455 §4.2.2 test vector", () => {
	assert.equal(computeWebSocketAccept("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
});

test("WsConnection decodes masked text, 16-bit extended length, fragmented frames, and replies to ping with pong", () => {
	const socket = new PassThrough();
	const outgoing: Buffer[] = [];
	socket.write = ((chunk: unknown) => {
		outgoing.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
		return true;
	}) as typeof socket.write;

	const conn = new WsConnection(socket);
	const received: (string | Buffer)[] = [];
	conn.onMessage((data) => received.push(data));

	// Short masked text frame.
	socket.emit("data", makeMaskedFrame(0x1, Buffer.from("Xin chào", "utf8")));
	assert.deepEqual(received, ["Xin chào"]);

	// 16-bit extended length frame (>125 bytes).
	const longText = "a".repeat(300);
	socket.emit("data", makeMaskedFrame(0x1, Buffer.from(longText, "utf8")));
	assert.equal(received[1], longText);

	// Fragmented text frame (FIN=0, then continuation FIN=1).
	socket.emit("data", makeMaskedFrame(0x1, Buffer.from("Hello ", "utf8"), false));
	socket.emit("data", makeMaskedFrame(0x0, Buffer.from("world", "utf8"), true));
	assert.equal(received[2], "Hello world");

	// Ping frame -> server replies with unmasked Pong carrying identical payload.
	outgoing.length = 0;
	socket.emit("data", makeMaskedFrame(0x9, Buffer.from("hi", "utf8")));
	assert.equal(outgoing.length, 1);
	assert.equal(outgoing[0]?.[0], 0x8a);
	assert.equal(outgoing[0]?.[1], 2);
	assert.equal(outgoing[0]?.subarray(2).toString("utf8"), "hi");

	// Server sendJson encodes unmasked text frame.
	outgoing.length = 0;
	conn.sendJson({ type: "ready" });
	assert.equal(outgoing.length, 1);
	assert.equal(outgoing[0]?.[0], 0x81);
	assert.equal(outgoing[0]?.subarray(2).toString("utf8"), '{"type":"ready"}');

	conn.close(1000, "done");
	assert.equal(conn.closed, true);
});

test("WsConnection rejects unmasked client frames (1002) and oversized frames (1009)", () => {
	const s1 = new PassThrough();
	const c1 = new WsConnection(s1);
	let closed1: { code: number; reason: string } | undefined;
	c1.onClose((code, reason) => {
		closed1 = { code, reason };
	});
	// Unmasked frame (b1 mask bit = 0)
	s1.emit("data", Buffer.from([0x81, 0x02, 0x68, 0x69]));
	assert.equal(c1.closed, true);
	assert.equal(closed1?.code, 1002);

	const s2 = new PassThrough();
	const c2 = new WsConnection(s2);
	let closed2: { code: number; reason: string } | undefined;
	c2.onClose((code, reason) => {
		closed2 = { code, reason };
	});
	// 64-bit length frame exceeding WS_MAX_FRAME_BYTES
	const bigHeader = Buffer.alloc(14);
	bigHeader[0] = 0x81;
	bigHeader[1] = 0x80 | 127;
	bigHeader.writeBigUInt64BE(BigInt(WS_MAX_FRAME_BYTES + 1), 2);
	s2.emit("data", bigHeader);
	assert.equal(c2.closed, true);
	assert.equal(closed2?.code, 1009);

	// Registering onClose after the connection is already closed invokes the listener immediately.
	let lateClose: { code: number; reason: string } | undefined;
	c2.onClose((code, reason) => {
		lateClose = { code, reason };
	});
	assert.deepEqual(lateClose, { code: 1009, reason: "message too large" });
});

test("WsConnection sends periodic Ping frames and clears its heartbeat timer on close", () => {
	const socket = new PassThrough();
	const outgoing: Buffer[] = [];
	socket.write = ((chunk: unknown) => {
		outgoing.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
		return true;
	}) as typeof socket.write;

	let tick: (() => void) | undefined;
	let cleared = false;
	let observedMs: number | undefined;
	const conn = new WsConnection(socket, undefined, {
		heartbeatMs: 30_000,
		setInterval: ((fn: () => void, ms?: number) => {
			tick = fn;
			observedMs = ms;
			return 42 as unknown as ReturnType<typeof setInterval>;
		}) as typeof setInterval,
		clearInterval: ((id: ReturnType<typeof setInterval>) => {
			if ((id as unknown as number) === 42) cleared = true;
		}) as typeof clearInterval,
	});

	assert.equal(observedMs, 30_000);
	assert.ok(tick);
	tick();
	assert.equal(outgoing.length, 1);
	assert.equal(outgoing[0]?.[0], 0x89);
	assert.equal(outgoing[0]?.[1], 0);

	conn.close(1000, "done");
	assert.equal(cleared, true);
	outgoing.length = 0;
	tick();
	assert.equal(outgoing.length, 0);
});
