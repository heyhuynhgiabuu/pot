// Zero-dependency WebAuthn L2/L3 registration and authentication using Node built-in `node:crypto` and `cbor.ts`.
import {
	constants,
	createHash,
	createPublicKey,
	type KeyObject,
	randomBytes,
	timingSafeEqual,
	verify,
} from "node:crypto";
import type { IncomingMessage } from "node:http";
import net from "node:net";
import type { SecureAccess } from "../core/secure-access.ts";
import { type Auth, SESSION_TTL_MS, sessionLabelFromUserAgent } from "./auth.ts";
import { CborError, type CborValue, decodeCbor, decodeCborPrefix } from "./cbor.ts";
import { HttpError, onlyFields } from "./http.ts";
import {
	cleanPasskeyLabel,
	cleanPasskeyTransports,
	MAX_PASSKEYS,
	type PasskeyAlgorithm,
	type PasskeyStore,
	PasskeyStoreError,
	type PasskeySummary,
	passkeyId,
} from "./passkey-store.ts";

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const CHALLENGE_BYTES = 32;
const CEREMONY_TIMEOUT_MS = 60_000;
const MAX_REGISTER_CHALLENGES = 32;
const MAX_AUTH_CHALLENGES = 64;
const MAX_AUTH_CHALLENGES_PER_CLIENT = 4;
const MAX_CLIENT_DATA_BYTES = 4 * 1024;
const MAX_AUTH_DATA_BYTES = 4 * 1024;
const MAX_ATTESTATION_BYTES = 16 * 1024;
const MAX_SIGNATURE_BYTES = 1024;
const MAX_CREDENTIAL_ID_BYTES = 1023;
const MAX_USER_HANDLE_BYTES = 64;
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;
const FLAG_ED = 0x80;
const BASE64URL_STRICT = /^[A-Za-z0-9_-]+$/;
const HOST_PORT_PATTERN = /^(\[[0-9a-f:.]+\]|[^:/\s]+)(?::(\d+))?$/i;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

/** Allowed WebAuthn Relying Party identifier and exact expected origin for one request. */
export type PasskeyContext = {
	rpId: string;
	origin: string;
};

/** Dependencies for `createPasskeyService`. */
export type PasskeyServiceDeps = {
	auth: Auth;
	store: PasskeyStore;
	boundPort: number;
	externalUrl?: string;
	secureAccess?: SecureAccess;
	now: () => number;
	log: (line: string) => void;
};

type RegisterChallenge = {
	challenge: Buffer;
	rpId: string;
	origin: string;
	sessionId: string;
	expiresAt: number;
};

type AuthChallenge = {
	challenge: Buffer;
	rpId: string;
	origin: string;
	clientKey: string;
	expiresAt: number;
};

/** Server-side WebAuthn passkey service handling options, verification, challenge lifecycle, and listing. */
export type PasskeyService = {
	contextFor(req: IncomingMessage): PasskeyContext | undefined;
	list(req: IncomingMessage): { passkeys: PasskeySummary[]; supported: boolean; rpId?: string };
	beginRegistration(req: IncomingMessage, sessionId: string): Record<string, unknown>;
	verifyRegistration(
		req: IncomingMessage,
		sessionId: string,
		body: Record<string, unknown>,
	): PasskeySummary;
	beginAuthentication(req: IncomingMessage, clientKey?: string): Record<string, unknown>;
	verifyAuthentication(req: IncomingMessage, body: Record<string, unknown>): string;
	remove(id: string): boolean;
	clearChallenges(): void;
	clearChallengesForSession(sessionId: string): void;
};

/** Resolve strict `(rpId, origin)` from `Host` against localhost:<boundPort>, `PI_BOT_EXTERNAL_URL`, or Tailscale Serve only. */
export function resolvePasskeyContext(params: {
	req: IncomingMessage;
	boundPort: number;
	externalUrl?: string;
	secureAccess?: SecureAccess;
}): PasskeyContext | undefined {
	const rawHost = (params.req.headers.host ?? "").trim();
	const parsedHost = HOST_PORT_PATTERN.exec(rawHost);
	if (!parsedHost) return undefined;
	const hostname = (parsedHost[1] as string).replace(/^\[|\]$/g, "").toLowerCase();
	const portText = parsedHost[2];
	let hostPort: number | undefined;
	if (portText !== undefined) {
		hostPort = Number(portText);
		if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65535) return undefined;
	}
	// Reject all IP literals (including 127.0.0.1, [::1], and IPv6 PI_BOT_EXTERNAL_URL): WebAuthn requires a domain or localhost.
	if (net.isIP(hostname) !== 0) return undefined;

	if (hostname === "localhost") {
		if (hostPort === params.boundPort || (hostPort === undefined && params.boundPort === 80)) {
			const origin =
				params.boundPort === 80 ? "http://localhost" : `http://localhost:${params.boundPort}`;
			return { rpId: "localhost", origin };
		}
		return undefined;
	}

	if (params.externalUrl) {
		try {
			const ext = new URL(params.externalUrl);
			const extHost = ext.hostname.replace(/^\[|\]$/g, "").toLowerCase();
			const extPort = ext.port ? Number(ext.port) : 443;
			if (
				ext.protocol === "https:" &&
				net.isIP(extHost) === 0 &&
				hostname === extHost &&
				(hostPort ?? 443) === extPort
			) {
				return { rpId: extHost, origin: ext.origin };
			}
		} catch {
			// Malformed externalUrl is ignored; never fall back to X-Forwarded-Proto.
		}
	}

	if (params.secureAccess?.has(hostname) === true && (hostPort === undefined || hostPort === 443)) {
		return { rpId: hostname, origin: `https://${hostname}` };
	}
	return undefined;
}

/** Build the WebAuthn passkey service bound to `auth`, `store`, and the server's real listening port. */
export function createPasskeyService(deps: PasskeyServiceDeps): PasskeyService {
	const registerChallenges = new Map<string, RegisterChallenge>();
	const authChallenges = new Map<string, AuthChallenge>();

	const contextFor = (req: IncomingMessage): PasskeyContext | undefined =>
		resolvePasskeyContext({
			req,
			boundPort: deps.boundPort,
			...(deps.externalUrl !== undefined ? { externalUrl: deps.externalUrl } : {}),
			...(deps.secureAccess !== undefined ? { secureAccess: deps.secureAccess } : {}),
		});

	const requireContext = (req: IncomingMessage): PasskeyContext => {
		const ctx = contextFor(req);
		if (!ctx) {
			throw new HttpError(400, "passkeys require HTTPS or localhost (not an IP address)");
		}
		const origin = req.headers.origin;
		if (typeof origin === "string" && origin.toLowerCase() !== ctx.origin.toLowerCase()) {
			throw new HttpError(403, "Origin does not match passkey address");
		}
		return ctx;
	};

	const sweep = <T extends { expiresAt: number }>(map: Map<string, T>, now: number): void => {
		for (const [key, entry] of map) {
			if (entry.expiresAt <= now) map.delete(key);
		}
	};

	const takeChallenge = <T extends { expiresAt: number }>(
		map: Map<string, T>,
		ceremonyId: unknown,
		now: number,
	): T => {
		if (typeof ceremonyId !== "string" || ceremonyId.length === 0 || ceremonyId.length > 64) {
			throw new HttpError(401, "passkey challenge is invalid or expired");
		}
		// Delete synchronously before any parsing, crypto, or disk I/O so every ceremony is strictly single-use.
		const entry = map.get(ceremonyId);
		map.delete(ceremonyId);
		if (!entry || entry.expiresAt <= now) {
			throw new HttpError(401, "passkey challenge is invalid or expired");
		}
		return entry;
	};

	function storeHttpError(error: unknown): never {
		if (error instanceof PasskeyStoreError) {
			if (error.code === "limit" || error.code === "duplicate") {
				throw new HttpError(409, error.message);
			}
			throw new HttpError(500, "passkey storage cannot be read");
		}
		throw error;
	}

	return {
		contextFor,

		list(req) {
			let passkeys: PasskeySummary[];
			try {
				passkeys = deps.store.listStrict();
			} catch (error) {
				return storeHttpError(error);
			}
			const ctx = contextFor(req);
			return ctx ? { passkeys, supported: true, rpId: ctx.rpId } : { passkeys, supported: false };
		},

		beginRegistration(req, sessionId) {
			const ctx = requireContext(req);
			let existingCount = 0;
			try {
				existingCount = deps.store.listStrict().length;
			} catch (error) {
				return storeHttpError(error);
			}
			if (existingCount >= MAX_PASSKEYS) {
				throw new HttpError(409, `maximum of ${MAX_PASSKEYS} passkeys reached`);
			}
			const now = deps.now();
			sweep(registerChallenges, now);
			if (registerChallenges.size >= MAX_REGISTER_CHALLENGES) {
				throw new HttpError(429, "too many pending passkey requests; wait a moment and try again", {
					"Retry-After": "60",
				});
			}
			const ceremonyId = randomBytes(16).toString("hex");
			const challenge = randomBytes(CHALLENGE_BYTES);
			registerChallenges.set(ceremonyId, {
				challenge,
				rpId: ctx.rpId,
				origin: ctx.origin,
				sessionId,
				expiresAt: now + CHALLENGE_TTL_MS,
			});
			const excludeCredentials = deps.store.listForRpId(ctx.rpId).map((record) => ({
				type: "public-key",
				id: record.credentialId,
				...(record.transports ? { transports: record.transports } : {}),
			}));
			return {
				ceremonyId,
				publicKey: {
					challenge: challenge.toString("base64url"),
					rp: { name: "Pot", id: ctx.rpId },
					user: {
						id: deps.auth.passkeyUserId(),
						name: "owner",
						displayName: "Pot Owner",
					},
					pubKeyCredParams: [
						{ type: "public-key", alg: -7 },
						{ type: "public-key", alg: -257 },
					],
					attestation: "none",
					timeout: CEREMONY_TIMEOUT_MS,
					excludeCredentials,
					// Omit authenticatorAttachment so hybrid/caBLE QR sign-in works with a phone across browsers.
					authenticatorSelection: {
						residentKey: "required",
						requireResidentKey: true,
						userVerification: "required",
					},
				},
			};
		},

		verifyRegistration(req, sessionId, body) {
			const ctx = requireContext(req);
			onlyFields(body, ["ceremonyId", "id", "rawId", "type", "response", "label", "transports"]);
			const entry = takeChallenge(registerChallenges, body.ceremonyId, deps.now());
			if (entry.sessionId !== sessionId || entry.rpId !== ctx.rpId || entry.origin !== ctx.origin) {
				throw new HttpError(401, "passkey registration failed");
			}
			if (body.type !== "public-key") throw new HttpError(400, "invalid credential type");
			const response = asPlainObject(body.response, "response");
			onlyFields(response, ["clientDataJSON", "attestationObject"]);

			const clientDataBytes = decodeBase64UrlBounded(
				response.clientDataJSON,
				MAX_CLIENT_DATA_BYTES,
				"clientDataJSON",
			);
			verifyClientData(clientDataBytes, "webauthn.create", entry.challenge, entry.origin);

			const attBytes = decodeBase64UrlBounded(
				response.attestationObject,
				MAX_ATTESTATION_BYTES,
				"attestationObject",
			);
			let attObj: CborValue;
			try {
				attObj = decodeCbor(attBytes, { maxBytes: MAX_ATTESTATION_BYTES });
			} catch (error) {
				throw new HttpError(
					400,
					error instanceof CborError ? error.message : "invalid attestationObject",
				);
			}
			if (!(attObj instanceof Map)) throw new HttpError(400, "invalid attestationObject");
			if (typeof attObj.get("fmt") !== "string") {
				throw new HttpError(400, "invalid attestation format");
			}
			const authData = attObj.get("authData");
			if (
				!(authData instanceof Uint8Array) ||
				authData.length < 55 ||
				authData.length > MAX_AUTH_DATA_BYTES
			) {
				throw new HttpError(400, "invalid authenticator data");
			}
			const view = new DataView(authData.buffer, authData.byteOffset, authData.byteLength);
			if (!safeEqual(authData.subarray(0, 32), sha256(entry.rpId))) {
				throw new HttpError(400, "passkey domain does not match");
			}
			const flags = authData[32] as number;
			if ((flags & FLAG_UP) === 0 || (flags & FLAG_UV) === 0 || (flags & FLAG_AT) === 0) {
				throw new HttpError(400, "passkey did not complete user verification");
			}
			const signCount = view.getUint32(33, false);
			const credIdLen = view.getUint16(53, false);
			if (credIdLen < 1 || credIdLen > MAX_CREDENTIAL_ID_BYTES) {
				throw new HttpError(400, "invalid credential id length");
			}
			const keyOffset = 55 + credIdLen;
			if (keyOffset >= authData.length) {
				throw new HttpError(400, "missing credential public key");
			}
			const credIdBytes = authData.subarray(55, keyOffset);
			const credIdB64 = Buffer.from(credIdBytes).toString("base64url");
			if (body.id !== credIdB64 || body.rawId !== credIdB64) {
				throw new HttpError(400, "credential id mismatch");
			}

			let parsedKey: { value: CborValue; nextOffset: number };
			try {
				parsedKey = decodeCborPrefix(authData, keyOffset, { maxBytes: MAX_AUTH_DATA_BYTES });
			} catch (error) {
				throw new HttpError(
					400,
					error instanceof CborError ? error.message : "invalid credential public key",
				);
			}
			verifyTrailingAuthData(authData, parsedKey.nextOffset, (flags & FLAG_ED) !== 0);
			const { algorithm, spkiDer } = coseKeyToSpki(parsedKey.value);
			const label =
				cleanPasskeyLabel(body.label) ?? sessionLabelFromUserAgent(req.headers["user-agent"]);
			const transports = cleanPasskeyTransports(body.transports);
			try {
				return deps.store.add({
					id: passkeyId(credIdBytes),
					credentialId: credIdB64,
					rpId: entry.rpId,
					algorithm,
					publicKeySpki: spkiDer.toString("base64"),
					signCount,
					createdAt: deps.now(),
					label,
					...(transports !== undefined ? { transports } : {}),
				});
			} catch (error) {
				return storeHttpError(error);
			}
		},

		beginAuthentication(req, rawClientKey = "unknown") {
			const ctx = requireContext(req);
			if (!deps.store.hasAnyForRpId(ctx.rpId)) {
				throw new HttpError(409, "no passkey is registered for this address");
			}
			const clientKey = rawClientKey || "unknown";
			const now = deps.now();
			sweep(authChallenges, now);
			// Cap each client first so a single IP spamming options only cycles its own slots.
			const clientIds: string[] = [];
			for (const [id, entry] of authChallenges) {
				if (entry.clientKey === clientKey) clientIds.push(id);
			}
			for (let i = 0; i <= clientIds.length - MAX_AUTH_CHALLENGES_PER_CLIENT; i++) {
				authChallenges.delete(clientIds[i] as string);
			}
			// If still at the global ceiling, evict the oldest entry from whichever client holds the most slots.
			if (authChallenges.size >= MAX_AUTH_CHALLENGES) {
				const counts = new Map<string, number>();
				const oldestByClient = new Map<string, string>();
				for (const [id, entry] of authChallenges) {
					counts.set(entry.clientKey, (counts.get(entry.clientKey) ?? 0) + 1);
					if (!oldestByClient.has(entry.clientKey)) oldestByClient.set(entry.clientKey, id);
				}
				let evictClient: string | undefined;
				let evictCount = 0;
				for (const [key, count] of counts) {
					if (count > evictCount) {
						evictCount = count;
						evictClient = key;
					}
				}
				const victim =
					(evictClient !== undefined ? oldestByClient.get(evictClient) : undefined) ??
					authChallenges.keys().next().value;
				if (victim !== undefined) authChallenges.delete(victim);
			}
			const ceremonyId = randomBytes(16).toString("hex");
			const challenge = randomBytes(CHALLENGE_BYTES);
			authChallenges.set(ceremonyId, {
				challenge,
				rpId: ctx.rpId,
				origin: ctx.origin,
				clientKey,
				expiresAt: now + CHALLENGE_TTL_MS,
			});
			return {
				ceremonyId,
				publicKey: {
					challenge: challenge.toString("base64url"),
					rpId: ctx.rpId,
					timeout: CEREMONY_TIMEOUT_MS,
					userVerification: "required",
					allowCredentials: [],
				},
			};
		},

		verifyAuthentication(req, body) {
			const ctx = requireContext(req);
			onlyFields(body, ["ceremonyId", "id", "rawId", "type", "response"]);
			const entry = takeChallenge(authChallenges, body.ceremonyId, deps.now());
			if (entry.rpId !== ctx.rpId || entry.origin !== ctx.origin) {
				throw new HttpError(401, "passkey sign-in failed");
			}
			if (body.type !== "public-key") throw new HttpError(401, "passkey sign-in failed");
			const credIdBytes = decodeBase64UrlBounded(body.id, MAX_CREDENTIAL_ID_BYTES, "id");
			if (credIdBytes.length < 1 || body.rawId !== body.id) {
				throw new HttpError(401, "passkey sign-in failed");
			}
			const record = deps.store.findByCredentialId(body.id as string);
			if (!record || record.rpId !== entry.rpId) {
				throw new HttpError(401, "passkey sign-in failed");
			}
			const response = asPlainObject(body.response, "response");
			onlyFields(response, ["clientDataJSON", "authenticatorData", "signature", "userHandle"]);
			if (
				response.userHandle !== undefined &&
				response.userHandle !== null &&
				response.userHandle !== ""
			) {
				const handle = decodeBase64UrlBounded(
					response.userHandle,
					MAX_USER_HANDLE_BYTES,
					"userHandle",
				);
				if (!safeEqual(handle, deps.auth.passkeyUserHandle())) {
					throw new HttpError(401, "passkey sign-in failed");
				}
			}

			const clientDataBytes = decodeBase64UrlBounded(
				response.clientDataJSON,
				MAX_CLIENT_DATA_BYTES,
				"clientDataJSON",
			);
			try {
				verifyClientData(clientDataBytes, "webauthn.get", entry.challenge, entry.origin);
			} catch {
				throw new HttpError(401, "passkey sign-in failed");
			}

			const authData = decodeBase64UrlBounded(
				response.authenticatorData,
				MAX_AUTH_DATA_BYTES,
				"authenticatorData",
			);
			if (authData.length < 37) throw new HttpError(401, "passkey sign-in failed");
			if (!safeEqual(authData.subarray(0, 32), sha256(entry.rpId))) {
				throw new HttpError(401, "passkey sign-in failed");
			}
			const flags = authData[32] as number;
			if ((flags & FLAG_UP) === 0 || (flags & FLAG_UV) === 0 || (flags & FLAG_AT) !== 0) {
				throw new HttpError(401, "passkey sign-in failed");
			}
			try {
				verifyTrailingAuthData(authData, 37, (flags & FLAG_ED) !== 0);
			} catch {
				throw new HttpError(401, "passkey sign-in failed");
			}
			const signCount = new DataView(
				authData.buffer,
				authData.byteOffset,
				authData.byteLength,
			).getUint32(33, false);

			const signature = decodeBase64UrlBounded(
				response.signature,
				MAX_SIGNATURE_BYTES,
				"signature",
			);
			if (signature.length === 0) throw new HttpError(401, "passkey sign-in failed");
			let valid = false;
			try {
				const publicKey = createPublicKey({
					key: Buffer.from(record.publicKeySpki, "base64"),
					format: "der",
					type: "spki",
				});
				const signed = Buffer.concat([authData, sha256(clientDataBytes)]);
				if (record.algorithm === "ES256") {
					valid = verify("sha256", signed, { key: publicKey, dsaEncoding: "der" }, signature);
				} else {
					valid = verify(
						"sha256",
						signed,
						{ key: publicKey, padding: constants.RSA_PKCS1_PADDING },
						signature,
					);
				}
			} catch {
				valid = false;
			}
			if (!valid) throw new HttpError(401, "passkey sign-in failed");

			if ((record.signCount > 0 || signCount > 0) && signCount <= record.signCount) {
				deps.log(
					`pi-bot web: passkey signCount did not advance for rpId=${record.rpId} id=${record.id.slice(0, 8)}`,
				);
				throw new HttpError(401, "passkey sign-in failed");
			}
			try {
				// Persist signCount before creating or returning the session cookie.
				deps.store.recordUsage(record.id, signCount, deps.now());
			} catch (error) {
				return storeHttpError(error);
			}
			return deps.auth.createSession(SESSION_TTL_MS, {
				label: sessionLabelFromUserAgent(req.headers["user-agent"]),
			});
		},

		remove(id) {
			try {
				return deps.store.remove(id);
			} catch (error) {
				return storeHttpError(error);
			}
		},

		clearChallenges() {
			registerChallenges.clear();
			authChallenges.clear();
		},

		clearChallengesForSession(sessionId) {
			for (const [id, entry] of registerChallenges) {
				if (entry.sessionId === sessionId) registerChallenges.delete(id);
			}
		},
	};
}

function sha256(value: string | Uint8Array): Buffer {
	return createHash("sha256").update(value).digest();
}

function safeEqual(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && timingSafeEqual(a, b);
}

function asPlainObject(value: unknown, field: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new HttpError(400, `${field} must be an object`);
	}
	return value as Record<string, unknown>;
}

function decodeBase64UrlBounded(value: unknown, maxBytes: number, field: string): Buffer {
	if (typeof value !== "string" || value.length === 0) {
		throw new HttpError(400, `${field} is required`);
	}
	if (!BASE64URL_STRICT.test(value)) {
		throw new HttpError(400, `${field} must be unpadded base64url`);
	}
	const maxChars = Math.ceil((maxBytes * 4) / 3) + 1;
	if (value.length > maxChars) {
		throw new HttpError(400, `${field} is too large`);
	}
	const bytes = Buffer.from(value, "base64url");
	if (bytes.length > maxBytes || bytes.toString("base64url") !== value) {
		throw new HttpError(400, `${field} is not canonical base64url`);
	}
	return bytes;
}

function verifyClientData(
	bytes: Uint8Array,
	expectedType: "webauthn.create" | "webauthn.get",
	expectedChallenge: Buffer,
	expectedOrigin: string,
): void {
	let text: string;
	try {
		text = UTF8_DECODER.decode(bytes);
	} catch {
		throw new HttpError(400, "clientDataJSON must be valid UTF-8");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new HttpError(400, "clientDataJSON must be valid JSON");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new HttpError(400, "clientDataJSON must be a JSON object");
	}
	const data = parsed as Record<string, unknown>;
	if (data.type !== expectedType) throw new HttpError(400, "unexpected WebAuthn ceremony type");
	const challenge = decodeBase64UrlBounded(data.challenge, 128, "challenge");
	if (!safeEqual(challenge, expectedChallenge)) {
		throw new HttpError(400, "challenge mismatch");
	}
	if (data.origin !== expectedOrigin) {
		throw new HttpError(400, "origin mismatch");
	}
	if (data.crossOrigin !== undefined && data.crossOrigin !== false) {
		throw new HttpError(400, "cross-origin passkey ceremony refused");
	}
}

function verifyTrailingAuthData(
	authData: Uint8Array,
	offset: number,
	hasExtensions: boolean,
): void {
	if (!hasExtensions) {
		if (offset !== authData.length) {
			throw new HttpError(400, "unexpected trailing authenticator data");
		}
		return;
	}
	if (offset >= authData.length) {
		throw new HttpError(400, "missing authenticator extension data");
	}
	let ext: { value: CborValue; nextOffset: number };
	try {
		ext = decodeCborPrefix(authData, offset, { maxBytes: MAX_AUTH_DATA_BYTES });
	} catch (error) {
		throw new HttpError(
			400,
			error instanceof CborError ? error.message : "invalid authenticator extensions",
		);
	}
	if (!(ext.value instanceof Map) || ext.nextOffset !== authData.length) {
		throw new HttpError(400, "invalid authenticator extensions");
	}
}

function bitLength(bytes: Uint8Array): number {
	if (bytes.length === 0) return 0;
	const first = bytes[0] as number;
	return (bytes.length - 1) * 8 + (32 - Math.clz32(first));
}

function coseKeyToSpki(value: CborValue): { algorithm: PasskeyAlgorithm; spkiDer: Buffer } {
	if (!(value instanceof Map)) throw new HttpError(400, "COSE public key must be a map");
	const kty = value.get(1n);
	const alg = value.get(3n);
	let key: KeyObject;
	let algorithm: PasskeyAlgorithm;

	if (kty === 2n && alg === -7n) {
		if (value.get(-1n) !== 1n) throw new HttpError(400, "unsupported EC curve");
		const x = value.get(-2n);
		const y = value.get(-3n);
		if (
			!(x instanceof Uint8Array) ||
			x.length !== 32 ||
			!(y instanceof Uint8Array) ||
			y.length !== 32
		) {
			throw new HttpError(400, "invalid P-256 coordinate length");
		}
		try {
			key = createPublicKey({
				key: {
					kty: "EC",
					crv: "P-256",
					x: Buffer.from(x).toString("base64url"),
					y: Buffer.from(y).toString("base64url"),
				},
				format: "jwk",
			});
		} catch {
			throw new HttpError(400, "invalid P-256 public key");
		}
		algorithm = "ES256";
	} else if (kty === 3n && alg === -257n) {
		const n = value.get(-1n);
		const e = value.get(-2n);
		if (
			!(n instanceof Uint8Array) ||
			n.length === 0 ||
			n[0] === 0 ||
			((n[n.length - 1] as number) & 1) === 0
		) {
			throw new HttpError(400, "invalid RSA modulus");
		}
		const nBits = bitLength(n);
		if (nBits < 2048 || nBits > 4096) {
			throw new HttpError(400, "RSA modulus must be between 2048 and 4096 bits");
		}
		if (!(e instanceof Uint8Array) || e.length < 1 || e.length > 8 || e[0] === 0) {
			throw new HttpError(400, "invalid RSA exponent");
		}
		const eValue = BigInt(`0x${Buffer.from(e).toString("hex")}`);
		if (eValue < 3n || (eValue & 1n) === 0n) {
			throw new HttpError(400, "invalid RSA exponent");
		}
		try {
			key = createPublicKey({
				key: {
					kty: "RSA",
					n: Buffer.from(n).toString("base64url"),
					e: Buffer.from(e).toString("base64url"),
				},
				format: "jwk",
			});
		} catch {
			throw new HttpError(400, "invalid RSA public key");
		}
		algorithm = "RS256";
	} else {
		throw new HttpError(400, "unsupported passkey algorithm");
	}

	const spkiDer = key.export({ format: "der", type: "spki" });
	return { algorithm, spkiDer: Buffer.from(spkiDer) };
}
