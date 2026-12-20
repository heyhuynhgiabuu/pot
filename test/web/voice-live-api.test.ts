// HTTP & WebSocket upgrade integration tests for M8 Slice 4 Live Voice (/api/voice, /api/voice/live/preview, /api/voice/live/ws).
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { PRIMARY_SLUG } from "../../src/core/bots.ts";
import { modelAuthPath } from "../../src/core/credentials.ts";
import type { LiveSocketLike } from "../../src/core/voice-live.ts";
import { startWebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { httpRequest, signIn, tempDir } from "./helpers.ts";

function rawUpgrade(
	port: number,
	path: string,
	headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const req = http.request({
			host: "127.0.0.1",
			port,
			path,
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
				resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
			);
		});
		req.on("upgrade", (_res, socket) => {
			socket.destroy();
			resolve({ status: 101, body: "" });
		});
		req.on("error", reject);
		req.end();
	});
}

test("PUT /api/voice persists liveVoice + per-bot override and POST /api/voice/live/preview works", async () => {
	const dir = tempDir();
	const bot = await openFauxBot(dir);
	const auth = new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir));
	const web = await startWebServer({
		bot,
		auth,
		host: "127.0.0.1",
		port: 0,
		liveVoiceDeps: {
			fetch: async () =>
				new Response(
					JSON.stringify({
						candidates: [
							{
								content: {
									parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AQID" } }],
								},
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				),
		},
		log: () => {},
	});
	const cookie = await signIn(web);
	try {
		const origin = `http://127.0.0.1:${web.port}`;
		const initial = await httpRequest(`${web.url}/api/voice`, "GET", { Cookie: cookie });
		assert.equal(initial.status, 200);
		const initialJson = initial.json as {
			live: { available: boolean; voice: string; chosen: boolean };
		};
		assert.equal(initialJson.live.available, false);
		assert.equal(initialJson.live.voice, "Zephyr");
		assert.equal(initialJson.live.chosen, false);

		// Save Google key so live.available flips to true.
		writeFileSync(
			modelAuthPath(bot.stateDir),
			JSON.stringify({ google: { type: "api_key", key: "google-test-key" } }),
			{ mode: 0o600 },
		);

		const putRes = await httpRequest(
			`${web.url}/api/voice`,
			"PUT",
			{ Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
			JSON.stringify({ liveVoice: "Kore", botSlug: PRIMARY_SLUG }),
		);
		assert.equal(putRes.status, 200);
		const putJson = putRes.json as {
			live: {
				available: boolean;
				voice: string;
				chosen: boolean;
				voicesByBot: Record<string, string>;
			};
		};
		assert.equal(putJson.live.available, true);
		assert.equal(putJson.live.voice, "Kore");
		assert.equal(putJson.live.chosen, true);
		assert.equal(putJson.live.voicesByBot[PRIMARY_SLUG], "Kore");

		const preview = await httpRequest(
			`${web.url}/api/voice/live/preview`,
			"POST",
			{ Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
			JSON.stringify({ voice: "Kore", lang: "vi" }),
		);
		assert.equal(preview.status, 200);
		assert.equal((preview.json as { audioBase64: string }).audioBase64, "AQID");
	} finally {
		await web.close();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("GET /api/voice/live/ws enforces auth (401), Origin (403), bot (404), key (503), and upgrades (101) with full-duplex bridge", async () => {
	let upstreamMsgCb: ((data: string) => void) | undefined;
	let upstreamOpenCb: (() => void) | undefined;
	const fakeUpstream: LiveSocketLike = {
		send(data: string) {
			const parsed = JSON.parse(data) as {
				setup?: unknown;
				realtimeInput?: { audio?: { data?: string } };
			};
			if (parsed.setup) {
				upstreamMsgCb?.(JSON.stringify({ setupComplete: {} }));
			}
			if (parsed.realtimeInput?.audio?.data) {
				upstreamMsgCb?.(
					JSON.stringify({
						serverContent: {
							modelTurn: {
								parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "CCCC" } }],
							},
						},
					}),
				);
			}
		},
		close() {},
		onOpen(cb) {
			upstreamOpenCb = cb;
			queueMicrotask(() => upstreamOpenCb?.());
		},
		onMessage(cb) {
			upstreamMsgCb = cb;
		},
		onClose() {},
		onError() {},
	};

	const dir = tempDir();
	const bot = await openFauxBot(dir);
	const auth = new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir));
	const web = await startWebServer({
		bot,
		auth,
		host: "127.0.0.1",
		port: 0,
		liveVoiceDeps: {
			createUpstreamSocket: () => fakeUpstream,
		},
		log: () => {},
	});
	const cookie = await signIn(web);
	try {
		const origin = `http://127.0.0.1:${web.port}`;

		// 403 bad Origin
		const badOrigin = await rawUpgrade(web.port, `/api/voice/live/ws?bot=${PRIMARY_SLUG}`, {
			Origin: "https://evil.example",
			Cookie: cookie,
		});
		assert.equal(badOrigin.status, 403);

		// 401 unauthenticated
		const unauth = await rawUpgrade(web.port, `/api/voice/live/ws?bot=${PRIMARY_SLUG}`, {
			Origin: origin,
		});
		assert.equal(unauth.status, 401);

		// 404 unknown bot
		const unknown = await rawUpgrade(web.port, "/api/voice/live/ws?bot=no-such-bot", {
			Origin: origin,
			Cookie: cookie,
		});
		assert.equal(unknown.status, 404);

		// 503 missing Google API key
		const noKey = await rawUpgrade(web.port, `/api/voice/live/ws?bot=${PRIMARY_SLUG}`, {
			Origin: origin,
			Cookie: cookie,
		});
		assert.equal(noKey.status, 503);

		// Save Google API key -> 101 Switching Protocols + full-duplex Node 24 WebSocket client!
		writeFileSync(
			modelAuthPath(bot.stateDir),
			JSON.stringify({ google: { type: "api_key", key: "google-ws-test-key" } }),
			{ mode: 0o600 },
		);

		type NodeWsCtor = new (url: string, init?: { headers?: Record<string, string> }) => WebSocket;
		const NodeWs = globalThis.WebSocket as unknown as NodeWsCtor;
		const ws = new NodeWs(
			`ws://127.0.0.1:${web.port}/api/voice/live/ws?bot=${PRIMARY_SLUG}&voice=Zephyr&lang=vi`,
			{ headers: { Origin: origin, Cookie: cookie } },
		);
		const received: { type: string; data?: string }[] = [];
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("timed out waiting for live audio")), 4000);
			ws.addEventListener("error", () => {
				clearTimeout(timer);
				reject(new Error("ws error"));
			});
			ws.addEventListener("message", (event) => {
				const msg = JSON.parse(String(event.data)) as { type: string; data?: string };
				received.push(msg);
				if (msg.type === "ready") {
					ws.send(JSON.stringify({ type: "audio", data: "AAAA" }));
				}
				if (msg.type === "audio" && msg.data === "CCCC") {
					clearTimeout(timer);
					ws.send(JSON.stringify({ type: "end" }));
					ws.close();
					resolve();
				}
			});
		});
		assert.ok(received.some((m) => m.type === "ready"));
		assert.ok(received.some((m) => m.type === "audio" && m.data === "CCCC"));
	} finally {
		await web.close();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("OpenAI Realtime HTTP routes: provider preference, preview, SDP proxy, bridge, and transcript persistence", async () => {
	const dir = tempDir();
	const bot = await openFauxBot(dir);
	const auth = new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir));
	const web = await startWebServer({
		bot,
		auth,
		host: "127.0.0.1",
		port: 0,
		liveVoiceDeps: {
			fetch: async (url) => {
				const target = String(url);
				if (target.includes("/v1/realtime/calls")) {
					return new Response("v=0\r\no=openai 1 1 IN IP4 0.0.0.0\r\n", {
						status: 201,
						headers: { "Content-Type": "application/sdp" },
					});
				}
				return new Response(new Uint8Array([9, 8, 7]), {
					status: 200,
					headers: { "Content-Type": "audio/mpeg" },
				});
			},
		},
		log: () => {},
	});
	const cookie = await signIn(web);
	const origin = `http://127.0.0.1:${web.port}`;
	try {
		writeFileSync(
			modelAuthPath(bot.stateDir),
			JSON.stringify({
				openai: { type: "api_key", key: "openai-api-test-key" },
				google: { type: "api_key", key: "google-api-test-key" },
			}),
			{ mode: 0o600 },
		);

		// GET /api/voice defaults to Google Gemini Live when both keys exist
		const statusRes = await fetch(`${origin}/api/voice`, { headers: { Cookie: cookie } });
		assert.equal(statusRes.status, 200);
		const statusBody = (await statusRes.json()) as {
			live: {
				available: boolean;
				provider: string;
				activeProvider: string;
				providers: { openai: boolean; google: boolean };
				openaiVoice: string;
			};
		};
		assert.equal(statusBody.live.available, true);
		assert.equal(statusBody.live.provider, "google");
		assert.equal(statusBody.live.activeProvider, "google");
		assert.deepEqual(statusBody.live.providers, { openai: true, google: true });
		assert.equal(statusBody.live.openaiVoice, "marin");

		// PUT /api/voice saves liveProvider and openaiLiveVoice
		const putRes = await fetch(`${origin}/api/voice`, {
			method: "PUT",
			headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
			body: JSON.stringify({
				liveProvider: "openai",
				openaiLiveVoice: "cedar",
				botSlug: PRIMARY_SLUG,
			}),
		});
		assert.equal(putRes.status, 200);
		const putBody = (await putRes.json()) as {
			live: {
				provider: string;
				openaiVoice: string;
				openaiChosen: boolean;
				openaiVoicesByBot: Record<string, string>;
			};
		};
		assert.equal(putBody.live.provider, "openai");
		assert.equal(putBody.live.openaiVoice, "cedar");
		assert.equal(putBody.live.openaiChosen, true);
		assert.equal(putBody.live.openaiVoicesByBot[PRIMARY_SLUG], "cedar");

		// POST /api/voice/live/preview with provider="openai"
		const prevRes = await fetch(`${origin}/api/voice/live/preview`, {
			method: "POST",
			headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
			body: JSON.stringify({ voice: "marin", provider: "openai", lang: "vi" }),
		});
		assert.equal(prevRes.status, 200);
		const prevBody = (await prevRes.json()) as { mimeType: string; voice: string };
		assert.equal(prevBody.mimeType, "audio/mpeg");
		assert.equal(prevBody.voice, "marin");

		// POST /api/voice/live/openai/sdp
		const sdpRes = await fetch(`${origin}/api/voice/live/openai/sdp`, {
			method: "POST",
			headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
			body: JSON.stringify({
				bot: PRIMARY_SLUG,
				sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n",
				lang: "vi",
			}),
		});
		assert.equal(sdpRes.status, 200);
		const sdpBody = (await sdpRes.json()) as { sdp: string; voice: string; model: string };
		assert.match(sdpBody.sdp, /^v=0/);
		assert.equal(sdpBody.voice, "cedar");
		assert.equal(sdpBody.model, "gpt-realtime-mini");

		// POST /api/voice/live/transcript persists spoken turn
		const trRes = await fetch(`${origin}/api/voice/live/transcript`, {
			method: "POST",
			headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
			body: JSON.stringify({
				bot: PRIMARY_SLUG,
				userText: "Xin chào",
				assistantText: "Chào bạn",
				model: "gpt-realtime-mini",
				provider: "openai",
			}),
		});
		assert.equal(trRes.status, 200);
		const msgsRes = await fetch(`${origin}/api/bots/${PRIMARY_SLUG}/messages`, {
			headers: { Cookie: cookie },
		});
		const msgsBody = (await msgsRes.json()) as { entries: { text?: string }[] };
		assert.ok(msgsBody.entries.some((e) => e.text === "Xin chào"));
		assert.ok(msgsBody.entries.some((e) => e.text === "Chào bạn"));
	} finally {
		await web.close();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("GET /api/voice/live/ws: early client disconnect during async bridge setup opens zero upstream sockets", async () => {
	const dir = tempDir();
	const bot = await openFauxBot(dir);
	const auth = new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir));
	let upstreamCreated = 0;
	let releaseDiscovery!: () => void;
	const discoveryGate = new Promise<void>((resolve) => {
		releaseDiscovery = resolve;
	});
	const web = await startWebServer({
		bot,
		auth,
		host: "127.0.0.1",
		port: 0,
		liveVoiceDeps: {
			fetch: async () => {
				await discoveryGate;
				return new Response(
					JSON.stringify({
						models: [
							{
								name: "models/gemini-2.5-flash-native-audio-preview-12-2025",
								supportedGenerationMethods: ["bidiGenerateContent"],
							},
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			},
			createUpstreamSocket: () => {
				upstreamCreated += 1;
				return {
					send() {},
					onOpen() {},
					onMessage() {},
					onClose() {},
					onError() {},
					close() {},
				};
			},
		},
		log: () => {},
	});
	const cookie = await signIn(web);
	const origin = `http://127.0.0.1:${web.port}`;
	try {
		writeFileSync(
			modelAuthPath(bot.stateDir),
			JSON.stringify({ google: { type: "api_key", key: "google-ws-early-close-key" } }),
			{ mode: 0o600 },
		);

		type NodeWsCtor = new (url: string, init?: { headers?: Record<string, string> }) => WebSocket;
		const NodeWs = globalThis.WebSocket as unknown as NodeWsCtor;
		const ws = new NodeWs(
			`ws://127.0.0.1:${web.port}/api/voice/live/ws?bot=${PRIMARY_SLUG}&voice=Zephyr`,
			{ headers: { Origin: origin, Cookie: cookie } },
		);
		await new Promise<void>((resolve, reject) => {
			ws.addEventListener("open", () => {
				ws.close(1000, "bye early");
			});
			ws.addEventListener("close", () => resolve());
			ws.addEventListener("error", () => reject(new Error("unexpected ws error")));
		});
		releaseDiscovery();
		await new Promise((r) => setTimeout(r, 50));
		assert.equal(
			upstreamCreated,
			0,
			"early client disconnect must not open an upstream Gemini Live socket",
		);
	} finally {
		releaseDiscovery();
		await web.close();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("POST /api/voice/live/bridge validates optional sessionId/turnId/callId and deduplicates identical callId replays", async () => {
	const dir = tempDir();
	const bot = await openFauxBot(dir, {
		responses: [fauxAssistantMessage("First idempotent answer.")],
	});
	const auth = new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir));
	const web = await startWebServer({
		bot,
		auth,
		host: "127.0.0.1",
		port: 0,
		log: () => {},
	});
	const cookie = await signIn(web);
	const origin = `http://127.0.0.1:${web.port}`;
	try {
		for (const key of ["sessionId", "turnId", "callId"] as const) {
			const badType = await fetch(`${origin}/api/voice/live/bridge`, {
				method: "POST",
				headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
				body: JSON.stringify({ bot: PRIMARY_SLUG, request: "Hi", [key]: 123 }),
			});
			assert.equal(badType.status, 400, `${key} non-string`);

			const tooLong = await fetch(`${origin}/api/voice/live/bridge`, {
				method: "POST",
				headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
				body: JSON.stringify({ bot: PRIMARY_SLUG, request: "Hi", [key]: "x".repeat(257) }),
			});
			assert.equal(tooLong.status, 400, `${key} > 256 chars`);
		}

		const payload = {
			bot: PRIMARY_SLUG,
			request: "Remember this",
			sessionId: "oa-sess-1",
			callId: "call-1",
		};
		const first = await fetch(`${origin}/api/voice/live/bridge`, {
			method: "POST",
			headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		});
		assert.equal(first.status, 200);
		assert.deepEqual(await first.json(), { ok: true, reply: "First idempotent answer." });

		const replay = await fetch(`${origin}/api/voice/live/bridge`, {
			method: "POST",
			headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		});
		assert.equal(replay.status, 200);
		assert.deepEqual(await replay.json(), { ok: true, reply: "First idempotent answer." });
		assert.equal(bot.faux.state.callCount, 1, "duplicate callId replay must not run a second turn");
	} finally {
		await web.close();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
