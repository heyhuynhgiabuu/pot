// Unit and HTTP/SSE/WS integration tests for scoped device Bearer tokens (`devices.json`, mode 0600).
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { PRIMARY_SLUG } from "../../src/core/bots.ts";
import { modelAuthPath } from "../../src/core/credentials.ts";
import type { LiveSocketLike } from "../../src/core/voice-live.ts";
import { startWebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import {
	DEVICE_LAST_USED_PERSIST_MS,
	DEVICE_TOKEN_ID_PATTERN,
	DEVICE_TOKEN_PATTERN,
	DeviceTokenStore,
	DeviceTokenStoreError,
	hashDeviceToken,
} from "../../src/web/device-token-store.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { openRoomsBot } from "../helpers/rooms-bot.ts";
import { httpRequest, openSse, signIn, tempDir } from "./helpers.ts";

function encodeMaskedTextFrame(text: string): Buffer {
	const payload = Buffer.from(text, "utf8");
	const mask = Buffer.from([1, 2, 3, 4]);
	const header = Buffer.allocUnsafe(6);
	header[0] = 0x81;
	header[1] = 0x80 | payload.length;
	mask.copy(header, 2);
	const masked = Buffer.allocUnsafe(payload.length);
	for (let i = 0; i < payload.length; i++) {
		masked[i] = (payload[i] as number) ^ (mask[i % 4] as number);
	}
	return Buffer.concat([header, masked]);
}

function rawUpgrade(
	port: number,
	reqPath: string,
	headers: Record<string, string>,
): Promise<{
	status: number;
	headers: http.IncomingHttpHeaders;
	body: string;
	ready?: Promise<boolean>;
	closed?: Promise<void>;
	sendText?: (text: string) => void;
}> {
	return new Promise((resolve, reject) => {
		const req = http.request({
			host: "127.0.0.1",
			port,
			path: reqPath,
			method: "GET",
			headers: {
				Connection: "Upgrade",
				Upgrade: "websocket",
				"Sec-WebSocket-Version": "13",
				"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
				...headers,
			},
		});
		req.on("response", (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (c) => chunks.push(c));
			res.on("end", () =>
				resolve({
					status: res.statusCode ?? 0,
					headers: res.headers,
					body: Buffer.concat(chunks).toString("utf8"),
				}),
			);
		});
		req.on("upgrade", (res, socket, head) => {
			let readyDone = false;
			let resolveReady!: (ok: boolean) => void;
			const ready = new Promise<boolean>((resReady) => {
				resolveReady = resReady;
			});
			let seen = head.toString("latin1");
			const checkReady = () => {
				if (!readyDone && seen.includes('"type":"ready"')) {
					readyDone = true;
					resolveReady(true);
				}
			};
			checkReady();
			socket.on("data", (chunk: Buffer) => {
				if (readyDone) return;
				seen += chunk.toString("latin1");
				checkReady();
			});
			const closed = new Promise<void>((done) => {
				const finish = () => {
					if (!readyDone) {
						readyDone = true;
						resolveReady(false);
					}
					done();
				};
				socket.once("close", finish);
				socket.once("end", () => {
					socket.destroy();
					finish();
				});
			});
			socket.on("error", () => {});
			socket.resume();
			resolve({
				status: 101,
				headers: res.headers,
				body: "",
				ready,
				closed,
				sendText: (text: string) => {
					socket.write(encodeMaskedTextFrame(text));
				},
			});
		});
		req.on("error", reject);
		req.end();
	});
}

test("DeviceTokenStore: 0600 file, SHA-256 only, separate 64-hex id, throttle, expiry, corruption & limit fail closed, restart persistence", () => {
	const dir = tempDir();
	const file = path.join(dir, "devices.json");
	try {
		const logs: string[] = [];
		const store = new DeviceTokenStore(dir, (line) => logs.push(line));
		assert.deepEqual(store.listStrict(1_000), []);

		const created = store.create({
			label: "  iPhone\u0007 companion  ",
			scopes: ["sync:read", "approval:decide", "sync:read"],
			now: 10_000,
			expiresAt: 10_000 + 2 * DEVICE_LAST_USED_PERSIST_MS,
		});
		assert.match(created.token, DEVICE_TOKEN_PATTERN);
		assert.match(created.device.id, DEVICE_TOKEN_ID_PATTERN);
		assert.equal(created.device.label, "iPhone companion");
		assert.deepEqual(created.device.scopes, ["approval:decide", "sync:read"]);
		assert.notEqual(created.device.id, hashDeviceToken(created.token));
		assert.equal(statSync(file).mode & 0o777, 0o600);

		const rawDisk = readFileSync(file, "utf8");
		assert.equal(rawDisk.includes(created.token), false, "raw token must never be stored");
		assert.equal(rawDisk.includes(hashDeviceToken(created.token)), true, "SHA-256 hash stored");

		// Restart over same file
		const reopened = new DeviceTokenStore(dir, (line) => logs.push(line));
		const verified = reopened.verify(created.token, 11_000);
		assert.ok(verified);
		assert.equal(verified.id, created.device.id);
		assert.deepEqual(verified.scopes, ["approval:decide", "sync:read"]);
		// First verify writes lastUsedAt immediately because it was undefined.
		const afterFirst = JSON.parse(readFileSync(file, "utf8")) as {
			devices: { lastUsedAt?: number }[];
		};
		assert.equal(afterFirst.devices[0]?.lastUsedAt, 11_000);

		// Within throttle window: in-memory summary updates, disk write skipped.
		assert.ok(reopened.verify(created.token, 12_000));
		const afterThrottled = JSON.parse(readFileSync(file, "utf8")) as {
			devices: { lastUsedAt?: number }[];
		};
		assert.equal(afterThrottled.devices[0]?.lastUsedAt, 11_000);
		assert.equal(reopened.listStrict(12_000)[0]?.lastUsedAt, 12_000);

		// Past throttle window: persists lastUsedAt.
		assert.ok(reopened.verify(created.token, 11_000 + DEVICE_LAST_USED_PERSIST_MS));
		const afterWindow = JSON.parse(readFileSync(file, "utf8")) as {
			devices: { lastUsedAt?: number }[];
		};
		assert.equal(afterWindow.devices[0]?.lastUsedAt, 11_000 + DEVICE_LAST_USED_PERSIST_MS);

		// Widened file permissions are tightened back to 0600 on read.
		chmodSync(file, 0o644);
		assert.ok(reopened.isLive(created.device.id, 12_000));
		assert.equal(statSync(file).mode & 0o777, 0o600);

		// Expired token fails verify, isLive, and is hidden from listStrict.
		const expiredAt = 10_000 + 2 * DEVICE_LAST_USED_PERSIST_MS;
		assert.equal(reopened.verify(created.token, expiredAt), undefined);
		assert.equal(reopened.isLive(created.device.id, expiredAt), false);
		assert.deepEqual(reopened.listStrict(expiredAt), []);

		// Limit enforcement (32 live tokens -> 33rd throws limit).
		for (let i = 0; i < 32; i++) {
			reopened.create({ label: `dev-${i}`, scopes: ["sync:read"], now: expiredAt + i });
		}
		assert.throws(
			() => reopened.create({ label: "overflow", scopes: ["sync:read"], now: expiredAt + 100 }),
			(err: unknown) => err instanceof DeviceTokenStoreError && err.code === "limit",
		);

		// Corrupt file fails closed on auth and throws on management calls without overwriting.
		const corruptRaw = "{not-json";
		writeFileSync(file, corruptRaw, { mode: 0o600 });
		const corruptStore = new DeviceTokenStore(dir, (line) => logs.push(line));
		assert.equal(corruptStore.verify(created.token, 1_000), undefined);
		assert.equal(corruptStore.isLive(created.device.id, 1_000), false);
		assert.throws(
			() => corruptStore.listStrict(1_000),
			(err: unknown) => err instanceof DeviceTokenStoreError && err.code === "corrupt",
		);
		assert.equal(readFileSync(file, "utf8"), corruptRaw, "corrupt file must not be wiped");
		assert.equal(logs.length, 1);

		// clear() (Sign out everywhere) replaces corrupt state cleanly with empty list.
		corruptStore.clear();
		assert.deepEqual(corruptStore.listStrict(1_000), []);
		assert.equal(existsSync(file), true);
		assert.equal(statSync(file).mode & 0o777, 0o600);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("HTTP/SSE/WS: Bearer isolation, exact scope allowlist, dedicated limiter, Origin bypass, and live revocation", async () => {
	const dir = tempDir();
	let clock = Date.parse("2026-12-25T00:00:00Z");
	const bot = await openRoomsBot(dir, { now: () => clock });
	const auth = new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir), () => clock);
	const deviceTokenStore = new DeviceTokenStore(bot.stateDir, () => {});
	const upstreamClosed: string[] = [];
	const upstreamSent: string[] = [];
	const web = await startWebServer({
		bot,
		rooms: bot.rooms,
		auth,
		deviceTokenStore,
		host: "127.0.0.1",
		port: 0,
		heartbeatMs: 60,
		deviceAuthRate: { burst: 2, perMinute: 1, globalBurst: 2, globalPerMinute: 1 },
		deviceRequestRate: { burst: 20, perMinute: 120, globalBurst: 100, globalPerMinute: 120 },
		liveVoiceDeps: {
			createUpstreamSocket: () => {
				let onOpen: (() => void) | undefined;
				let onMessage: ((data: string) => void) | undefined;
				const sock: LiveSocketLike = {
					send(data: string) {
						upstreamSent.push(data);
						const parsed = JSON.parse(data) as { setup?: unknown };
						if (parsed.setup) onMessage?.(JSON.stringify({ setupComplete: {} }));
					},
					close(code = 1000, reason = "") {
						upstreamClosed.push(`${code}:${reason}`);
					},
					onOpen(cb) {
						onOpen = cb;
						queueMicrotask(() => onOpen?.());
					},
					onMessage(cb) {
						onMessage = cb;
					},
					onClose() {},
					onError() {},
				};
				return sock;
			},
		},
		log: () => {},
	});
	try {
		const origin = `http://127.0.0.1:${web.port}`;
		const cookie = await signIn(web);
		writeFileSync(
			modelAuthPath(bot.stateDir),
			JSON.stringify({ google: { type: "api_key", key: "google-test-key" } }),
			{ mode: 0o600 },
		);

		// Create all-scope token, sync-only token, and voice-only token via cookie.
		const createAll = await httpRequest(
			`${web.url}/api/devices`,
			"POST",
			{ Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
			JSON.stringify({
				label: "All Scopes",
				scopes: ["approval:decide", "share:send", "voice:live", "sync:read"],
				expiresInDays: 30,
			}),
		);
		assert.equal(createAll.status, 201);
		const allToken = (createAll.json as { token: string; device: { id: string } }).token;
		const allId = (createAll.json as { token: string; device: { id: string } }).device.id;

		// Management routes never expose tokenHash or raw token.
		const listed = await httpRequest(`${web.url}/api/devices`, "GET", { Cookie: cookie });
		assert.equal(listed.status, 200);
		assert.equal(listed.text.includes(allToken), false);
		assert.equal(listed.text.includes(hashDeviceToken(allToken)), false);
		assert.equal(listed.text.includes("tokenHash"), false);

		// Even all-scope token + valid Cookie gets 403 on cookie-only /api/devices (no cookie fallback!).
		const mgmtWithBearer = await httpRequest(`${web.url}/api/devices`, "GET", {
			Authorization: `Bearer ${allToken}`,
			Cookie: cookie,
		});
		assert.equal(mgmtWithBearer.status, 403);

		// Out-of-scope routes stay 403 even with all 4 scopes.
		for (const [method, p] of [
			["POST", "/api/seen"],
			["POST", "/api/unread"],
			["POST", "/api/needs-you/snooze"],
			["GET", "/api/vault"],
			["GET", "/api/sessions"],
			["GET", "/api/passkeys"],
		] as const) {
			const res = await httpRequest(
				`${web.url}${p}`,
				method,
				{
					Authorization: `Bearer ${allToken}`,
					...(method === "POST" ? { "Content-Type": "application/json" } : {}),
				},
				method === "POST" ? "{}" : undefined,
			);
			assert.equal(res.status, 403, `expected 403 on ${method} ${p}`);
		}

		// Sync-only token allows read-only sync routes, denies share:send and approval:decide.
		const syncCreated = await httpRequest(
			`${web.url}/api/devices`,
			"POST",
			{ Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
			JSON.stringify({ label: "Sync Only", scopes: ["sync:read"] }),
		);
		const syncToken = (syncCreated.json as { token: string; device: { id: string } }).token;
		const syncId = (syncCreated.json as { token: string; device: { id: string } }).device.id;
		for (const p of ["/api/bots", "/api/rooms", "/api/jobs", "/api/needs-you", "/api/desk"]) {
			assert.equal(
				(await httpRequest(`${web.url}${p}`, "GET", { Authorization: `Bearer ${syncToken}` }))
					.status,
				200,
				`sync:read should allow GET ${p}`,
			);
		}
		assert.equal(
			(
				await httpRequest(`${web.url}/api/approvals`, "GET", {
					Authorization: `Bearer ${syncToken}`,
				})
			).status,
			403,
		);
		assert.equal(
			(
				await httpRequest(
					`${web.url}/api/bots/${PRIMARY_SLUG}/messages`,
					"POST",
					{ Authorization: `Bearer ${syncToken}`, "Content-Type": "application/json" },
					JSON.stringify({ text: "nope", requestId: "r1" }),
				)
			).status,
			403,
		);

		// share:send without Origin header bypasses checkOrigin, while foreign Origin or Sec-Fetch-Site: cross-site returns 403!
		const sharePostOk = await httpRequest(
			`${web.url}/api/bots/${PRIMARY_SLUG}/messages`,
			"POST",
			{ Authorization: `Bearer ${allToken}`, "Content-Type": "application/json" },
			JSON.stringify({ text: "hi via bearer", requestId: "dev-req-1" }),
		);
		assert.equal(sharePostOk.status, 202);
		assert.equal(
			(
				await httpRequest(
					`${web.url}/api/bots/${PRIMARY_SLUG}/messages`,
					"POST",
					{
						Authorization: `Bearer ${allToken}`,
						Origin: "https://evil.example",
						"Content-Type": "application/json",
					},
					JSON.stringify({ text: "evil", requestId: "dev-req-2" }),
				)
			).status,
			403,
		);
		assert.equal(
			(
				await httpRequest(
					`${web.url}/api/bots/${PRIMARY_SLUG}/messages`,
					"POST",
					{
						Authorization: `Bearer ${allToken}`,
						"Sec-Fetch-Site": "cross-site",
						"Content-Type": "application/json",
					},
					JSON.stringify({ text: "evil2", requestId: "dev-req-3" }),
				)
			).status,
			403,
		);

		// Revoking syncToken closes its open /api/sync/stream on heartbeat.
		const sse = await openSse(`${web.url}/api/sync/stream`, {
			Authorization: `Bearer ${syncToken}`,
		});
		assert.equal(sse.status, 200);
		const delSync = await httpRequest(`${web.url}/api/devices/${syncId}`, "DELETE", {
			Cookie: cookie,
			Origin: origin,
			"Content-Type": "application/json",
		});
		assert.equal(delSync.status, 200);
		await Promise.race([
			sse.ended,
			new Promise((_, reject) =>
				setTimeout(() => reject(new Error("sync stream stayed open after revoke")), 1000),
			),
		]);

		// WS upgrade accepts voice:live Bearer without Origin, rejects bad Origin / missing scope, and closes immediately on revoke.
		const noScopeWs = await rawUpgrade(web.port, `/api/voice/live/ws?bot=${PRIMARY_SLUG}`, {
			Authorization: `Bearer ${
				(
					(
						await httpRequest(
							`${web.url}/api/devices`,
							"POST",
							{ Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
							JSON.stringify({ label: "No Voice", scopes: ["approval:decide"] }),
						)
					).json as { token: string }
				).token
			}`,
		});
		assert.equal(noScopeWs.status, 403);
		const crossOriginWs = await rawUpgrade(web.port, `/api/voice/live/ws?bot=${PRIMARY_SLUG}`, {
			Authorization: `Bearer ${allToken}`,
			Origin: "https://evil.example",
		});
		assert.equal(crossOriginWs.status, 403);
		const okWs = await rawUpgrade(web.port, `/api/voice/live/ws?bot=${PRIMARY_SLUG}`, {
			Authorization: `Bearer ${allToken}`,
		});
		assert.equal(okWs.status, 101);
		assert.equal(
			(
				await httpRequest(`${web.url}/api/devices/${allId}`, "DELETE", {
					Cookie: cookie,
					Origin: origin,
					"Content-Type": "application/json",
				})
			).status,
			200,
		);
		await Promise.race([
			okWs.closed,
			new Promise((_, reject) =>
				setTimeout(() => reject(new Error("live voice WS stayed open after revoke")), 1000),
			),
		]);
		assert.ok(upstreamClosed.length >= 1, "revoking device token must close live voice bridge");

		// Expired voice:live token closes its open WS bridge as soon as a client frame arrives after expiresAt.
		const shortVoice = deviceTokenStore.create({
			label: "Short Voice",
			scopes: ["voice:live"],
			now: clock,
			expiresAt: clock + 1_000,
		});
		const closedBeforeExpiry = upstreamClosed.length;
		const expWs = await rawUpgrade(web.port, `/api/voice/live/ws?bot=${PRIMARY_SLUG}`, {
			Authorization: `Bearer ${shortVoice.token}`,
		});
		assert.equal(expWs.status, 101);
		assert.ok(expWs.ready, "expected ready promise");
		const gotReady = await Promise.race([
			expWs.ready,
			new Promise<boolean>((_, reject) =>
				setTimeout(() => reject(new Error("live voice WS never sent ready frame")), 1000),
			),
		]);
		assert.equal(gotReady, true, "live voice WS closed before sending ready frame");
		assert.ok(expWs.sendText, "expected upgrade socket writer");
		const sentBeforeExpiry = upstreamSent.length;
		clock += 2_000;
		expWs.sendText(JSON.stringify({ type: "text", text: "after expiry" }));
		await Promise.race([
			expWs.closed,
			new Promise((_, reject) =>
				setTimeout(() => reject(new Error("live voice WS stayed open after token expiry")), 1000),
			),
		]);
		assert.ok(
			upstreamClosed.slice(closedBeforeExpiry).includes("1000:token expired"),
			`expected token expired close reason, got ${JSON.stringify(upstreamClosed.slice(closedBeforeExpiry))}`,
		);
		assert.equal(
			upstreamSent.length,
			sentBeforeExpiry,
			"post-expiry client frame must not be forwarded upstream",
		);

		// Invalid Bearer never falls back to valid Cookie and charges dedicated deviceAuthLimiter (not /signin authLimiter).
		const bad1 = await httpRequest(`${web.url}/api/bots`, "GET", {
			Authorization: "Bearer invalid",
			Cookie: cookie,
		});
		assert.equal(bad1.status, 401);
		assert.equal(bad1.headers["www-authenticate"], "Bearer");
		const bad2 = await httpRequest(`${web.url}/api/bots`, "GET", {
			Authorization: `Bearer pot_dev_${"a".repeat(43)}`,
			Cookie: cookie,
		});
		assert.equal(bad2.status, 401);
		const bad3 = await httpRequest(`${web.url}/api/bots`, "GET", {
			Authorization: "Bearer malformed",
			Cookie: cookie,
		});
		assert.equal(bad3.status, 429);
		assert.ok(bad3.headers["retry-after"]);
		// /signin authLimiter must remain completely unaffected!
		const signinOk = await httpRequest(web.signinUrl(), "GET", {});
		assert.equal(signinOk.status, 200);

		// POST /api/sessions/revoke-all revokes device tokens too.
		const freshDev = await httpRequest(
			`${web.url}/api/devices`,
			"POST",
			{ Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
			JSON.stringify({ label: "Before Revoke All", scopes: ["sync:read"] }),
		);
		const freshToken = (freshDev.json as { token: string }).token;
		const freshId = (freshDev.json as { device: { id: string } }).device.id;
		assert.equal(deviceTokenStore.isLive(freshId, clock), true);
		const revokeAll = await httpRequest(
			`${web.url}/api/sessions/revoke-all`,
			"POST",
			{ Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
			"{}",
		);
		assert.equal(revokeAll.status, 200);
		assert.equal(deviceTokenStore.isLive(freshId, clock), false);
		assert.equal(deviceTokenStore.verify(freshToken, clock), undefined);
		clock += 120_000;
	} finally {
		await web.close();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
