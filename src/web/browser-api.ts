// Live Browser Side Pane HTTP & SSE API handlers (docs/browser-design.md Slice 3).
// Zero WebSocket server dependency: streams `state` and `frame` events over SSE (`text/event-stream`), serves JPEG
// frames from memory on same-origin `/api/bots/:slug/browser/frame/:seq` (no CSP `img-src` widening), and relays
// human mouse/keyboard events strictly when Take control or an active handoff is on.
import type { IncomingMessage, ServerResponse } from "node:http";
import { BrowserControlError } from "../core/browser.ts";
import type { BrowserHumanInput } from "../core/browser-cdp.ts";
import type { BotHarness } from "../core/harness.ts";
import { type ApiResult, resolveBot } from "./api.ts";
import { HttpError, setSecurityHeaders } from "./http.ts";
import type { StreamRegistry } from "./stream.ts";

const HEARTBEAT_MS = 15_000;
const MAX_PENDING_BYTES = 1_000_000;

function asObject(body: unknown): Record<string, unknown> {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		throw new HttpError(400, "request body must be a JSON object");
	}
	return body as Record<string, unknown>;
}

function finiteNumber(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new HttpError(400, `${field} must be a finite number`);
	}
	return value;
}

function parseHumanInput(body: unknown): BrowserHumanInput {
	const obj = asObject(body);
	switch (obj.kind) {
		case "click": {
			const button =
				obj.button === undefined
					? undefined
					: obj.button === "left" || obj.button === "right"
						? obj.button
						: (() => {
								throw new HttpError(400, 'button must be "left" or "right"');
							})();
			return {
				kind: "click",
				x: finiteNumber(obj.x, "x"),
				y: finiteNumber(obj.y, "y"),
				...(button ? { button } : {}),
			};
		}
		case "move":
			return { kind: "move", x: finiteNumber(obj.x, "x"), y: finiteNumber(obj.y, "y") };
		case "wheel":
			return {
				kind: "wheel",
				x: finiteNumber(obj.x, "x"),
				y: finiteNumber(obj.y, "y"),
				deltaX: finiteNumber(obj.deltaX ?? 0, "deltaX"),
				deltaY: finiteNumber(obj.deltaY ?? 0, "deltaY"),
			};
		case "keydown":
			if (typeof obj.key !== "string" || obj.key.length === 0 || obj.key.length > 32) {
				throw new HttpError(400, "key must be a non-empty string (max 32 chars)");
			}
			return { kind: "keydown", key: obj.key };
		case "text":
			if (typeof obj.text !== "string" || obj.text.length === 0 || obj.text.length > 1024) {
				throw new HttpError(400, "text must be a non-empty string (max 1024 chars)");
			}
			return { kind: "text", text: obj.text };
		default:
			throw new HttpError(400, "invalid browser input kind");
	}
}

/** `GET /api/bots/:slug/browser`: live browser status and any pending human handoff. */
export async function browserStatusApi(bot: BotHarness, slug: string): Promise<ApiResult> {
	await resolveBot(bot, slug);
	return { status: 200, json: await bot.browser.status(slug) };
}

/** `GET /api/bots/:slug/browser/stream`: SSE stream of browser `state` and `frame` metadata events. */
export async function browserStreamApi(
	bot: BotHarness,
	slug: string,
	req: IncomingMessage,
	res: ServerResponse,
	options: {
		registry?: StreamRegistry;
		heartbeatMs?: number;
		signedIn?: () => boolean;
	} = {},
): Promise<undefined> {
	await resolveBot(bot, slug);
	const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
	const signedIn = options.signedIn;
	setSecurityHeaders(res);
	res.writeHead(200, {
		"Content-Type": "text/event-stream; charset=utf-8",
		"Cache-Control": "no-store",
		Connection: "keep-alive",
		"X-Accel-Buffering": "no",
	});

	let closed = false;
	const close = (reason?: string): void => {
		if (closed) return;
		closed = true;
		clearInterval(heartbeat);
		unsubStatus();
		unsubFrames();
		options.registry?.remove(handle);
		if (!res.writableEnded) {
			if (reason) {
				res.write(`event: end\ndata: ${JSON.stringify({ reason })}\n\n`);
			}
			res.end();
		}
	};

	const sendEvent = (event: string, data: unknown): void => {
		if (closed || res.writableEnded) return;
		if (res.writableLength > MAX_PENDING_BYTES) {
			close("slow client");
			return;
		}
		res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
	};

	const pushState = (): void => {
		void bot.browser
			.status(slug)
			.then((status) => sendEvent("state", status))
			.catch(() => {});
	};

	const handle = {
		close: async (reason: string) => {
			close(reason);
		},
	};
	options.registry?.add(handle);

	const unsubStatus = bot.browser.subscribeStatus(slug, pushState);
	const unsubFrames = bot.browser.subscribeFrames(slug, (frame) => {
		sendEvent("frame", frame);
	});
	const heartbeat = setInterval(() => {
		if (closed || res.writableEnded) return;
		if (signedIn && !signedIn()) {
			close("signed out");
			return;
		}
		if (res.writableLength > MAX_PENDING_BYTES) {
			close("slow client");
			return;
		}
		res.write(": ping\n\n");
	}, heartbeatMs);
	heartbeat.unref();

	const onGone = (): void => close();
	req.on("close", onGone);
	req.on("error", onGone);
	res.on("close", onGone);
	pushState();
	return undefined;
}

/** `GET /api/bots/:slug/browser/frame/:seq`: same-origin JPEG frame served from memory. */
export async function browserFrameApi(
	bot: BotHarness,
	slug: string,
	seqText: string,
	res: ServerResponse,
): Promise<undefined> {
	await resolveBot(bot, slug);
	const seq = /^\d+$/.test(seqText) ? Number(seqText) : undefined;
	if (seq === undefined) throw new HttpError(400, "invalid frame sequence");
	const frame = bot.browser.latestFrame(slug, seq);
	if (!frame) throw new HttpError(404, "frame not found");
	setSecurityHeaders(res);
	res.writeHead(200, {
		"Content-Type": frame.mimeType,
		"Content-Length": String(frame.bytes.length),
		"Cache-Control": "no-store",
	});
	res.end(frame.bytes);
	return undefined;
}

/** `POST /api/bots/:slug/browser/control { enabled: boolean }`: toggle owner Take control mode. */
export async function browserControlApi(
	bot: BotHarness,
	slug: string,
	body: unknown,
): Promise<ApiResult> {
	await resolveBot(bot, slug);
	const obj = asObject(body);
	if (typeof obj.enabled !== "boolean") {
		throw new HttpError(400, "enabled must be a boolean");
	}
	return { status: 200, json: await bot.browser.setControl(slug, obj.enabled) };
}

/** `POST /api/bots/:slug/browser/input`: forward mouse/keyboard event while Take control or handoff is active. */
export async function browserInputApi(
	bot: BotHarness,
	slug: string,
	body: unknown,
): Promise<ApiResult> {
	await resolveBot(bot, slug);
	const event = parseHumanInput(body);
	try {
		await bot.browser.dispatchHumanInput(slug, event);
	} catch (error) {
		if (error instanceof BrowserControlError) throw new HttpError(403, error.message);
		throw new HttpError(400, error instanceof Error ? error.message : String(error));
	}
	return { status: 200, json: { ok: true } };
}

/** `POST /api/bots/:slug/browser/nav { op: "back" | "forward" | "reload" | "goto" | "close", url? }`: toolbar navigation control. */
export async function browserNavApi(
	bot: BotHarness,
	slug: string,
	body: unknown,
): Promise<ApiResult> {
	await resolveBot(bot, slug);
	const obj = asObject(body);
	if (
		obj.op !== "back" &&
		obj.op !== "forward" &&
		obj.op !== "reload" &&
		obj.op !== "goto" &&
		obj.op !== "close"
	) {
		throw new HttpError(400, 'op must be "back", "forward", "reload", "goto", or "close"');
	}
	let url: string | undefined;
	if (obj.op === "goto") {
		if (typeof obj.url !== "string" || obj.url.trim().length === 0 || obj.url.length > 2048) {
			throw new HttpError(400, "url must be a non-empty string (max 2048 chars)");
		}
		url = obj.url;
	}
	try {
		return { status: 200, json: await bot.browser.navigateControl(slug, obj.op, url) };
	} catch (error) {
		throw new HttpError(400, error instanceof Error ? error.message : String(error));
	}
}

/** `POST /api/bots/:slug/browser/inspect { x, y }`: inspect element at `(x, y)` for Point-and-Comment mode. */
export async function browserInspectApi(
	bot: BotHarness,
	slug: string,
	body: unknown,
): Promise<ApiResult> {
	await resolveBot(bot, slug);
	const obj = asObject(body);
	const x = finiteNumber(obj.x, "x");
	const y = finiteNumber(obj.y, "y");
	try {
		const element = await bot.browser.inspectPoint(slug, x, y);
		return { status: 200, json: { element } };
	} catch (error) {
		throw new HttpError(400, error instanceof Error ? error.message : String(error));
	}
}

/** `POST /api/bots/:slug/browser/viewport { width, height, dpr? }`: adapt Chrome viewport to Side Pane size. */
export async function browserViewportApi(
	bot: BotHarness,
	slug: string,
	body: unknown,
): Promise<ApiResult> {
	await resolveBot(bot, slug);
	const obj = asObject(body);
	const width = finiteNumber(obj.width, "width");
	const height = finiteNumber(obj.height, "height");
	const dpr = obj.dpr === undefined ? undefined : finiteNumber(obj.dpr, "dpr");
	return { status: 200, json: await bot.browser.resizeViewport(slug, width, height, dpr) };
}

/** `POST /api/bots/:slug/browser/handoff { decision: "continue" | "cancel" }`: resume or cancel a paused handoff. */
export async function browserHandoffApi(
	bot: BotHarness,
	slug: string,
	body: unknown,
): Promise<ApiResult> {
	await resolveBot(bot, slug);
	const obj = asObject(body);
	if (obj.decision !== "continue" && obj.decision !== "cancel") {
		throw new HttpError(400, 'decision must be "continue" or "cancel"');
	}
	const result = await bot.browser.resolveHandoff(slug, obj.decision);
	return { status: 200, json: { ok: true, ...result } };
}

function parseSiteHost(raw: unknown): string {
	if (typeof raw !== "string") throw new HttpError(400, '"host" must be a hostname');
	const trimmed = raw.trim().toLowerCase();
	if (trimmed === "" || trimmed.length > 253 || /[\s/?#:@\\]/u.test(trimmed)) {
		throw new HttpError(400, "Enter a valid website host name.");
	}
	for (const ch of trimmed) {
		const code = ch.codePointAt(0) ?? 0;
		if (code <= 0x20 || code === 0x7f) {
			throw new HttpError(400, "Enter a valid website host name.");
		}
	}
	let parsed: URL;
	try {
		parsed = new URL(`https://${trimmed}`);
	} catch {
		throw new HttpError(400, "Enter a valid website host name.");
	}
	if (
		parsed.hostname !== trimmed ||
		parsed.pathname !== "/" ||
		parsed.search !== "" ||
		parsed.hash !== "" ||
		parsed.port !== ""
	) {
		throw new HttpError(400, "Enter a valid website host name.");
	}
	return parsed.hostname;
}

/** `POST /api/bots/:slug/browser/forget-site { host }`: clear browser & web_fetch cookies for one site on one bot. */
export async function browserForgetSiteApi(
	bot: BotHarness,
	slug: string,
	body: unknown,
): Promise<ApiResult> {
	await resolveBot(bot, slug);
	const obj = asObject(body);
	const host = parseSiteHost(obj.host);
	const clearedBrowser = await bot.browser.forgetBotWebsites(slug, [host]);
	const hadJar = bot.cookies.signedIn(slug, host);
	bot.cookies.forget(slug, host);
	return { status: 200, json: { ok: true, cleared: clearedBrowser || hadJar, host } };
}
