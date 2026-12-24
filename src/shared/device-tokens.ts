// Shared scoped device Bearer token types and validators (Continuity Stage 2.3; zero node:* imports).

/** Closed set of narrow scopes assignable to a device Bearer token stored in `devices.json`. */
export const DEVICE_SCOPES = ["approval:decide", "share:send", "voice:live", "sync:read"] as const;

/** One narrow capability granted to a companion device token. */
export type DeviceScope = (typeof DEVICE_SCOPES)[number];

/** Distinguishing prefix on every generated device Bearer token (`pot_dev_<43 base64url chars>`). */
export const DEVICE_TOKEN_PREFIX = "pot_dev_";

/** Maximum number of live device tokens stored simultaneously in `devices.json`. */
export const MAX_DEVICE_TOKENS = 32;

/** Maximum Unicode code points allowed in a device token label. */
export const MAX_DEVICE_LABEL_CHARS = 80;

/** Maximum expiry duration accepted when creating a device token (days). */
export const MAX_DEVICE_EXPIRES_DAYS = 365;

/** Safe device token summary returned by `GET /api/devices` (never contains the token or its SHA-256 hash). */
export type DeviceTokenSummary = {
	id: string;
	label: string;
	scopes: DeviceScope[];
	createdAt: number;
	lastUsedAt?: number;
	expiresAt?: number;
};

const SCOPE_SET: ReadonlySet<string> = new Set(DEVICE_SCOPES);

/** Type guard verifying `value` is one of `DEVICE_SCOPES`. */
export function isDeviceScope(value: unknown): value is DeviceScope {
	return typeof value === "string" && SCOPE_SET.has(value);
}

/** Validate and deduplicate a scope list in canonical `DEVICE_SCOPES` order; returns `undefined` when invalid or empty. */
export function normalizeDeviceScopes(raw: unknown): DeviceScope[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const chosen = new Set<DeviceScope>();
	for (const item of raw) {
		if (!isDeviceScope(item)) return undefined;
		chosen.add(item);
	}
	return DEVICE_SCOPES.filter((scope) => chosen.has(scope));
}
