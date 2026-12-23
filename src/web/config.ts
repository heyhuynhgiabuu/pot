// Web server configuration from the environment (docs/history/plan-log.md "M2 design"/"Bind").
import net from "node:net";
import { isAbsolute } from "node:path";
import { isExecutable } from "../core/tailscale.ts";
import { parseHttpsOrigin } from "./signin-store.ts";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8787;
/** The public template listener's own port (docs/share-plan.md D1, slice S4); different from `DEFAULT_PORT`. */
export const DEFAULT_PUBLIC_PORT = 8788;

/** What the public listener needs (S4): where it binds, whether it trusts a proxy, and its checks. */
export type PublicListenerConfig = {
	host: string;
	port: number;
	/** `PI_BOT_PUBLIC_TRUST_PROXY=1`: the client IP is the last `X-Forwarded-For` hop. */
	trustProxy: boolean;
};

export type WebConfig = {
	host: string;
	port: number;
	/** `PI_BOT_ALLOW_REMOTE=1`: a non-loopback host may be bound. */
	allowRemote: boolean;
	/** Extra host names accepted in the `Host` header (reverse proxy): `PI_BOT_ALLOWED_HOSTS`, comma list. */
	allowedHosts: string[];
	/**
	 * `PI_BOT_TAILSCALE_PATH`: where the Tailscale program is when the owner knows (Secure access,
	 * docs/secure-access-design.md §2): an absolute path to a regular file this user may execute, checked when the server
	 * starts, or the server refuses to start. Unset: the program's fixed places, then `PATH`.
	 */
	tailscalePath?: string;
	/**
	 * `PI_BOT_PUBLIC_URL` as `publicBaseUrl` read it (docs/share-plan.md D1): the address published links point at, or
	 * absent when it is unset or is not a usable http(s) URL — then there is nothing to publish. A configured address
	 * also starts the public listener on `public` (slice S4).
	 */
	publicUrl?: string;
	/** `PI_BOT_EXTERNAL_URL`: optional configured `https:` origin used by `pot login --qr`, remote device handoff, and `allowedHosts`. */
	externalUrl?: string;
	/** `PI_BOT_TRUST_PROXY=1`: trust the rightmost `X-Forwarded-For` hop from a loopback reverse proxy for auth rate limiting. */
	trustProxy: boolean;
	/** `PI_BOT_TRUST_CF_CONNECTING_IP=1`: trust a valid `CF-Connecting-IP` header from a loopback proxy (`cloudflared`) for auth rate limiting. */
	trustCfConnectingIp: boolean;
	/** Where the public listener binds (`PI_BOT_PUBLIC_HOST`/`PI_BOT_PUBLIC_PORT`); only used with `publicUrl`. */
	public: PublicListenerConfig;
};

/** `127.0.0.0/8`, `::1`, `localhost` (also `[::1]`). */
export function isLoopbackHost(host: string): boolean {
	const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
	if (bare === "localhost" || bare === "::1") return true;
	return net.isIPv4(bare) && bare.startsWith("127.");
}

/** Refuse a non-loopback bind unless the operator opted in. */
export function assertBindAllowed(host: string, allowRemote: boolean): void {
	if (isLoopbackHost(host) || allowRemote) return;
	throw new Error(
		`refusing to bind non-loopback host ${JSON.stringify(host)}: set PI_BOT_ALLOW_REMOTE=1 to allow it ` +
			"(and put a TLS reverse proxy in front; see docs/reference.md 'Web server')",
	);
}

/**
 * The public template listener's bind (`docs/share-plan.md` D1, slice S4): `PI_BOT_PUBLIC_HOST` (default
 * `PI_BOT_HOST`, i.e. loopback unless the operator moved the main listener) and `PI_BOT_PUBLIC_PORT` (default
 * `DEFAULT_PUBLIC_PORT`, 8788 — never the app's own port, so the two listeners cannot fight over one socket). A
 * non-loopback host is refused unless `PI_BOT_ALLOW_REMOTE=1`, exactly as for the main listener: a public bind is meant to
 * sit behind a TLS reverse proxy on the operator's own domain (D2: no tunnels, no third party).
 */
export function loadPublicListenerConfig(
	env: NodeJS.ProcessEnv = process.env,
	allowRemote: boolean = env.PI_BOT_ALLOW_REMOTE === "1",
): PublicListenerConfig {
	const host = env.PI_BOT_PUBLIC_HOST?.trim() || env.PI_BOT_HOST?.trim() || DEFAULT_HOST;
	let port = DEFAULT_PUBLIC_PORT;
	if (env.PI_BOT_PUBLIC_PORT !== undefined && env.PI_BOT_PUBLIC_PORT !== "") {
		port = Number(env.PI_BOT_PUBLIC_PORT);
		if (!Number.isInteger(port) || port < 0 || port > 65535) {
			throw new Error(
				`PI_BOT_PUBLIC_PORT must be an integer from 0 to 65535, got ${JSON.stringify(env.PI_BOT_PUBLIC_PORT)}`,
			);
		}
	}
	assertBindAllowed(host, allowRemote);
	return { host, port, trustProxy: env.PI_BOT_PUBLIC_TRUST_PROXY === "1" };
}

/**
 * `PI_BOT_PUBLIC_URL` as the origin published links are built on (D1), or undefined: unset, blank, not an absolute
 * `http:`/`https:` URL, or carrying a query or fragment (it is an origin, not a page). A trailing `/` is dropped, so a
 * link is `${publicUrl}/t/<id>`. Parsed with the WHATWG URL parser: anything it cannot read is not an address.
 */
export function publicBaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const raw = env.PI_BOT_PUBLIC_URL?.trim();
	if (!raw) return undefined;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return undefined;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
	if (url.search !== "" || url.hash !== "") return undefined;
	return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * `PI_BOT_EXTERNAL_URL` as a strict `https:` origin (no userinfo/path/query/hash). Unset/blank returns undefined;
 * any invalid non-empty value throws so misconfiguration fails closed.
 */
export function externalBaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const raw = env.PI_BOT_EXTERNAL_URL?.trim();
	if (!raw) return undefined;
	const parsed = parseHttpsOrigin(raw);
	if (!parsed) {
		throw new Error(
			`PI_BOT_EXTERNAL_URL must be an https: origin without path, query, or fragment, got ${JSON.stringify(raw)}`,
		);
	}
	return parsed;
}

export function loadWebConfig(env: NodeJS.ProcessEnv = process.env): WebConfig {
	const host = env.PI_BOT_HOST?.trim() || DEFAULT_HOST;
	let port = DEFAULT_PORT;
	if (env.PI_BOT_PORT !== undefined && env.PI_BOT_PORT !== "") {
		port = Number(env.PI_BOT_PORT);
		if (!Number.isInteger(port) || port < 0 || port > 65535) {
			throw new Error(
				`PI_BOT_PORT must be an integer from 0 to 65535, got ${JSON.stringify(env.PI_BOT_PORT)}`,
			);
		}
	}
	const allowRemote = env.PI_BOT_ALLOW_REMOTE === "1";
	assertBindAllowed(host, allowRemote);
	const allowedHosts = (env.PI_BOT_ALLOWED_HOSTS ?? "")
		.split(",")
		.map((entry) => entry.trim().toLowerCase())
		.filter(Boolean);
	const publicUrl = publicBaseUrl(env);
	const externalUrl = externalBaseUrl(env);
	if (externalUrl) {
		const externalHost = new URL(externalUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase();
		if (!allowedHosts.includes(externalHost)) allowedHosts.push(externalHost);
	}
	// A relative path would run whatever sits at that spot in the working directory: refused here, where the owner sees it.
	const tailscalePath = env.PI_BOT_TAILSCALE_PATH?.trim() || undefined;
	if (tailscalePath !== undefined && !isAbsolute(tailscalePath)) {
		throw new Error(
			`PI_BOT_TAILSCALE_PATH must be an absolute path, got ${JSON.stringify(env.PI_BOT_TAILSCALE_PATH)}`,
		);
	}
	// Checked here because S1 takes a configured path as given: a program installed (or made executable) later needs a restart.
	if (tailscalePath !== undefined && !isExecutable(tailscalePath, process.platform)) {
		throw new Error(
			`PI_BOT_TAILSCALE_PATH must be a program this user can run (a regular executable file), got ${JSON.stringify(tailscalePath)}`,
		);
	}
	return {
		host,
		port,
		allowRemote,
		allowedHosts,
		trustProxy: env.PI_BOT_TRUST_PROXY === "1",
		trustCfConnectingIp: env.PI_BOT_TRUST_CF_CONNECTING_IP === "1",
		...(publicUrl ? { publicUrl } : {}),
		...(externalUrl ? { externalUrl } : {}),
		...(tailscalePath ? { tailscalePath } : {}),
		public: loadPublicListenerConfig(env, allowRemote),
	};
}
