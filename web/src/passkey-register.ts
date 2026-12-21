// Lazy passkey registration helper imported only by AccountGroup so it adds 0 B to first-load JS.
import { ApiError, api, type PasskeyInfo, UnauthorizedError } from "./api.ts";
import { fromBase64Url, toBase64Url } from "./passkey-signin.ts";

/** Outcome returned by `registerPasskey()`. */
export type PasskeyRegisterResult =
	| { ok: true; passkey: PasskeyInfo }
	| {
			ok: false;
			code: "unsupported" | "duplicate" | "limit" | "cancelled" | "unauthorized" | "failed";
	  };

/** Whether the browser supports creating WebAuthn passkeys. */
export function isPasskeyCreateSupported(): boolean {
	return (
		typeof window !== "undefined" &&
		typeof navigator !== "undefined" &&
		typeof window.PublicKeyCredential !== "undefined" &&
		typeof navigator.credentials?.create === "function"
	);
}

/** Run the authenticated WebAuthn registration ceremony and return the saved passkey summary. */
export async function registerPasskey(label?: string): Promise<PasskeyRegisterResult> {
	if (!isPasskeyCreateSupported()) return { ok: false, code: "unsupported" };
	let optionsReply: Awaited<ReturnType<typeof api.passkeyRegisterOptions>>;
	try {
		optionsReply = await api.passkeyRegisterOptions();
	} catch (error) {
		if (error instanceof UnauthorizedError) return { ok: false, code: "unauthorized" };
		if (error instanceof ApiError && error.status === 409) return { ok: false, code: "limit" };
		return { ok: false, code: "failed" };
	}

	let credential: Credential | null;
	try {
		credential = await navigator.credentials.create({
			publicKey: {
				challenge: fromBase64Url(optionsReply.publicKey.challenge),
				rp: optionsReply.publicKey.rp,
				user: {
					id: fromBase64Url(optionsReply.publicKey.user.id),
					name: optionsReply.publicKey.user.name,
					displayName: optionsReply.publicKey.user.displayName,
				},
				pubKeyCredParams: optionsReply.publicKey.pubKeyCredParams,
				attestation: optionsReply.publicKey.attestation,
				timeout: optionsReply.publicKey.timeout,
				excludeCredentials: optionsReply.publicKey.excludeCredentials.map((item) => {
					const transports = item.transports?.filter(
						(transport): transport is AuthenticatorTransport => transport !== "smart-card",
					);
					return {
						type: item.type,
						id: fromBase64Url(item.id),
						...(transports && transports.length > 0 ? { transports } : {}),
					};
				}),
				authenticatorSelection: optionsReply.publicKey.authenticatorSelection,
			},
		});
	} catch (error) {
		if (error instanceof DOMException) {
			if (error.name === "InvalidStateError") return { ok: false, code: "duplicate" };
			if (error.name === "NotAllowedError") return { ok: false, code: "cancelled" };
		}
		return { ok: false, code: "failed" };
	}
	if (!(credential instanceof PublicKeyCredential)) return { ok: false, code: "cancelled" };
	const response = credential.response;
	if (!(response instanceof AuthenticatorAttestationResponse)) {
		return { ok: false, code: "failed" };
	}
	const transports =
		typeof response.getTransports === "function" ? response.getTransports() : undefined;

	try {
		const saved = await api.passkeyRegisterVerify({
			ceremonyId: optionsReply.ceremonyId,
			id: credential.id,
			rawId: toBase64Url(credential.rawId),
			type: credential.type,
			response: {
				clientDataJSON: toBase64Url(response.clientDataJSON),
				attestationObject: toBase64Url(response.attestationObject),
			},
			...(label?.trim() ? { label: label.trim() } : {}),
			...(transports && transports.length > 0 ? { transports } : {}),
		});
		return { ok: true, passkey: saved.passkey };
	} catch (error) {
		if (error instanceof UnauthorizedError) return { ok: false, code: "unauthorized" };
		if (error instanceof ApiError && error.status === 409) {
			return {
				ok: false,
				code: /maximum/i.test(error.message) ? "limit" : "duplicate",
			};
		}
		return { ok: false, code: "failed" };
	}
}
