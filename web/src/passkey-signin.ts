// Shared zero-React WebAuthn sign-in helper used by both `/signin.js` and the React `SignedOut` screen.

/** Outcome returned by `signInWithPasskey()`. */
export type PasskeySignInResult =
	| { ok: true }
	| { ok: false; code: "unsupported" | "none" | "rate_limited" | "cancelled" | "failed" };

type PasskeyAuthOptionsReply = {
	ceremonyId: string;
	publicKey: {
		challenge: string;
		rpId?: string;
		timeout?: number;
		userVerification?: UserVerificationRequirement;
		allowCredentials?: { type: PublicKeyCredentialType; id: string }[];
	};
};

/** Encode binary WebAuthn bytes to unpadded base64url. */
export function toBase64Url(bytes: ArrayBuffer | Uint8Array): string {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	let binary = "";
	for (let i = 0; i < view.length; i++) binary += String.fromCharCode(view[i] as number);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decode unpadded base64url to a fresh `ArrayBuffer` for `navigator.credentials`. */
export function fromBase64Url(value: string): ArrayBuffer {
	const padded = value.replace(/-/g, "+").replace(/_/g, "/");
	const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out.buffer;
}

/** Whether the current browser context exposes WebAuthn credentials APIs. */
export function isPasskeyBrowserSupported(): boolean {
	return (
		typeof window !== "undefined" &&
		typeof navigator !== "undefined" &&
		typeof window.PublicKeyCredential !== "undefined" &&
		typeof navigator.credentials?.get === "function"
	);
}

/** Run the full browser passkey assertion ceremony against `/api/auth/passkey/*`. */
export async function signInWithPasskey(): Promise<PasskeySignInResult> {
	if (!isPasskeyBrowserSupported()) return { ok: false, code: "unsupported" };
	let optionsReply: PasskeyAuthOptionsReply;
	try {
		const res = await fetch("/api/auth/passkey/options", {
			method: "POST",
			credentials: "same-origin",
			headers: { "Content-Type": "application/json" },
			body: "{}",
		});
		if (res.status === 409) return { ok: false, code: "none" };
		if (res.status === 429) return { ok: false, code: "rate_limited" };
		if (res.status === 400) return { ok: false, code: "unsupported" };
		if (!res.ok) return { ok: false, code: "failed" };
		optionsReply = (await res.json()) as PasskeyAuthOptionsReply;
	} catch {
		return { ok: false, code: "failed" };
	}

	let credential: Credential | null;
	try {
		credential = await navigator.credentials.get({
			publicKey: {
				challenge: fromBase64Url(optionsReply.publicKey.challenge),
				...(optionsReply.publicKey.rpId ? { rpId: optionsReply.publicKey.rpId } : {}),
				...(optionsReply.publicKey.timeout ? { timeout: optionsReply.publicKey.timeout } : {}),
				...(optionsReply.publicKey.userVerification
					? { userVerification: optionsReply.publicKey.userVerification }
					: {}),
				allowCredentials: (optionsReply.publicKey.allowCredentials ?? []).map((item) => ({
					type: item.type,
					id: fromBase64Url(item.id),
				})),
			},
		});
	} catch (error) {
		if (error instanceof DOMException && error.name === "NotAllowedError") {
			return { ok: false, code: "cancelled" };
		}
		return { ok: false, code: "failed" };
	}
	if (!(credential instanceof PublicKeyCredential)) return { ok: false, code: "cancelled" };
	const response = credential.response;
	if (!(response instanceof AuthenticatorAssertionResponse)) return { ok: false, code: "failed" };

	try {
		const verifyRes = await fetch("/api/auth/passkey/verify", {
			method: "POST",
			credentials: "same-origin",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				ceremonyId: optionsReply.ceremonyId,
				id: credential.id,
				rawId: toBase64Url(credential.rawId),
				type: credential.type,
				response: {
					clientDataJSON: toBase64Url(response.clientDataJSON),
					authenticatorData: toBase64Url(response.authenticatorData),
					signature: toBase64Url(response.signature),
					...(response.userHandle ? { userHandle: toBase64Url(response.userHandle) } : {}),
				},
			}),
		});
		if (verifyRes.ok) return { ok: true };
		if (verifyRes.status === 429) return { ok: false, code: "rate_limited" };
		return { ok: false, code: "failed" };
	} catch {
		return { ok: false, code: "failed" };
	}
}
