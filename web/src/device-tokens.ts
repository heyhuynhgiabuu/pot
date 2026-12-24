// Lazy API helpers for scoped device Bearer tokens (imported only by AccountGroup so first-load JS stays unchanged).
import type { DeviceScope, DeviceTokenSummary } from "../../src/shared/device-tokens.ts";
import { ApiError, UnauthorizedError } from "./api.ts";

/** Result returned once when creating a new scoped device token. */
export type CreatedDeviceToken = {
	device: DeviceTokenSummary;
	token: string;
};

async function readErrorMessage(res: Response): Promise<string> {
	try {
		const json = (await res.json()) as { error?: unknown };
		if (json && typeof json.error === "string" && json.error.trim() !== "") {
			return json.error;
		}
	} catch {
		// Non-JSON error response: fall back to HTTP status.
	}
	return `HTTP ${res.status}`;
}

/** List live scoped device tokens (never returns raw tokens or hashes). */
export async function listDeviceTokens(): Promise<DeviceTokenSummary[]> {
	const res = await fetch("/api/devices", { credentials: "same-origin" });
	if (res.status === 401) throw new UnauthorizedError();
	if (!res.ok) throw new ApiError(res.status, await readErrorMessage(res));
	const json = (await res.json()) as { devices: DeviceTokenSummary[] };
	return json.devices;
}

/** Create a scoped device token; the raw token string is returned only in this response. */
export async function createDeviceToken(input: {
	label: string;
	scopes: DeviceScope[];
	expiresInDays?: number;
}): Promise<CreatedDeviceToken> {
	const res = await fetch("/api/devices", {
		method: "POST",
		credentials: "same-origin",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			label: input.label,
			scopes: input.scopes,
			...(input.expiresInDays !== undefined ? { expiresInDays: input.expiresInDays } : {}),
		}),
	});
	if (res.status === 401) throw new UnauthorizedError();
	if (!res.ok) throw new ApiError(res.status, await readErrorMessage(res));
	return (await res.json()) as CreatedDeviceToken;
}

/** Revoke one device token by opaque 64-hex `id`. */
export async function revokeDeviceToken(id: string): Promise<void> {
	const res = await fetch(`/api/devices/${encodeURIComponent(id)}`, {
		method: "DELETE",
		credentials: "same-origin",
		headers: { "Content-Type": "application/json" },
		body: "{}",
	});
	if (res.status === 401) throw new UnauthorizedError();
	if (!res.ok) throw new ApiError(res.status, await readErrorMessage(res));
}
