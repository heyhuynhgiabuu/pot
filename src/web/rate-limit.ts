// Bounded per-client token-bucket rate limiting and loopback-aware proxy client IP extraction for HTTP listeners.
import type { IncomingMessage } from "node:http";
import net from "node:net";
import { isLoopbackHost } from "./config.ts";

/** Per-client-IP token bucket for the public template listener: burst of 10, 30 requests/min thereafter (D3). */
export const RATE_BURST = 10;
export const RATE_PER_MINUTE = 30;
/** Install-wide cap behind the public listener's per-IP buckets: burst of 200, 600 requests/min thereafter. */
export const GLOBAL_RATE_BURST = 200;
export const GLOBAL_RATE_PER_MINUTE = 600;
/** Per-client-IP token bucket for `/signin` and passkey auth endpoints: burst of 10, 15 attempts/min thereafter. */
export const AUTH_RATE_BURST = 10;
export const AUTH_RATE_PER_MINUTE = 15;
/** Install-wide cap behind auth per-IP buckets: burst of 100, 300 attempts/min thereafter. */
export const AUTH_GLOBAL_RATE_BURST = 100;
export const AUTH_GLOBAL_RATE_PER_MINUTE = 300;
/** Dedicated per-client-IP bucket for failed device Bearer auth (isolated so spam never locks out /signin or passkeys). */
export const DEVICE_AUTH_RATE_BURST = 10;
export const DEVICE_AUTH_RATE_PER_MINUTE = 15;
export const DEVICE_AUTH_GLOBAL_RATE_BURST = 100;
export const DEVICE_AUTH_GLOBAL_RATE_PER_MINUTE = 300;
/** Per-token request bucket for valid device Bearer tokens (generous for sync reconnects and multi-uploads). */
export const DEVICE_TOKEN_RATE_BURST = 60;
export const DEVICE_TOKEN_RATE_PER_MINUTE = 120;
export const DEVICE_TOKEN_GLOBAL_RATE_BURST = 600;
export const DEVICE_TOKEN_GLOBAL_RATE_PER_MINUTE = 1200;
/** Above this many per-IP buckets, idle (full) entries are swept; a map still at the cap is cleared. */
export const MAX_CLIENT_BUCKETS = 4096;
/** Longest client key taken from `X-Forwarded-For`: an address, never a header's full contents. */
const MAX_CLIENT_KEY_CHARS = 64;

/** One token bucket (`capacity` tokens, `perMinute` refilled) and the retry-after seconds it refuses with. */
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

	/** Takes one token: undefined when allowed, else the whole seconds to wait for one. */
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

	/** True when the bucket is full again so dropping it changes nothing a fresh entry would not do. */
	get idle(): boolean {
		this.refill();
		return this.tokens >= this.capacity;
	}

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
 * Memory-bounded rate limiter: one bucket per client key, sweeping idle entries once the map holds `MAX_CLIENT_BUCKETS`
 * and clearing if still full.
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

	/** undefined when allowed, else retry-after seconds; per-IP is checked first so blocked clients spend no global token. */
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

/** True for loopback socket addresses including IPv4-mapped IPv6 (`::ffff:127.0.0.1`). */
export function isLoopbackSocketAddress(address: string | undefined): boolean {
	if (!address) return false;
	if (/^::ffff:/i.test(address)) {
		const mapped = address.slice(7);
		return net.isIPv4(mapped) && mapped.startsWith("127.");
	}
	return isLoopbackHost(address);
}

/**
 * Extract the bounded rate-limit key for `req`:
 * - when `trustCfConnectingIp` is true (and, if `requireLoopbackPeer` is set, the peer is loopback), a valid single
 *   IP in `CF-Connecting-IP` wins;
 * - else when `trustProxy` is true (with the same loopback check), the rightmost `X-Forwarded-For` hop is used;
 * - otherwise `req.socket.remoteAddress`.
 */
export function clientIp(
	req: IncomingMessage,
	options: {
		trustProxy: boolean;
		trustCfConnectingIp?: boolean;
		requireLoopbackPeer?: boolean;
	},
): string {
	const peer = req.socket.remoteAddress;
	const peerTrusted = !options.requireLoopbackPeer || isLoopbackSocketAddress(peer);
	if (options.trustCfConnectingIp && peerTrusted) {
		const cfRaw = req.headers["cf-connecting-ip"];
		if (typeof cfRaw === "string") {
			const cfIp = cfRaw.trim();
			if (cfIp.length <= MAX_CLIENT_KEY_CHARS && net.isIP(cfIp) !== 0) return cfIp;
		}
	}
	if (options.trustProxy && peerTrusted) {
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
	return peer ?? "unknown";
}
