// Web Push on node:crypto only (M7b2, docs/m7-design.md): VAPID (RFC 8292, ES256) and the aes128gcm payload encoding
// (RFC 8291 over RFC 8188). Pure functions with injectable randomness, so the RFC 8291 Appendix A vector can be checked.
// The VAPID private key never leaves this module's callers except as the signature; only the public key is shown.
import {
	createCipheriv,
	createDecipheriv,
	createECDH,
	createPrivateKey,
	generateKeyPairSync,
	hkdfSync,
	randomBytes,
	sign,
} from "node:crypto";

export const b64u = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
/** Strict unpadded base64url (the alphabet only), or undefined. */
export function fromB64u(text: string): Buffer | undefined {
	if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return undefined;
	return Buffer.from(text, "base64url");
}

const RECORD_SIZE = 4096;

export type EncryptOptions = {
	/** Test hooks: the sender's ephemeral P-256 private key (32 bytes) and the 16-byte salt. Default: random. */
	senderPrivateKey?: Buffer;
	salt?: Buffer;
};

/**
 * Encrypt `plaintext` for a subscription (`p256dh` = its 65-byte public key, `auth` = its 16-byte secret) as ONE
 * aes128gcm record (RFC 8291 §3-4, RFC 8188): the returned bytes are the request body (header + ciphertext).
 */
export function encryptPayload(
	plaintext: Buffer,
	p256dh: Buffer,
	auth: Buffer,
	options: EncryptOptions = {},
): Buffer {
	if (plaintext.length > RECORD_SIZE - 17 - 1) throw new Error("push payload too large");
	const ecdh = createECDH("prime256v1");
	if (options.senderPrivateKey) ecdh.setPrivateKey(options.senderPrivateKey);
	else ecdh.generateKeys();
	const senderPublic = ecdh.getPublicKey();
	const shared = ecdh.computeSecret(p256dh);
	const salt = options.salt ?? randomBytes(16);
	const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), p256dh, senderPublic]);
	const ikm = Buffer.from(hkdfSync("sha256", shared, auth, keyInfo, 32));
	const cek = Buffer.from(
		hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16),
	);
	const nonce = Buffer.from(
		hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12),
	);
	const cipher = createCipheriv("aes-128-gcm", cek, nonce);
	// 0x02 = the last (only) record's padding delimiter.
	const body = Buffer.concat([
		cipher.update(Buffer.concat([plaintext, Buffer.from([2])])),
		cipher.final(),
		cipher.getAuthTag(),
	]);
	const header = Buffer.alloc(21);
	salt.copy(header, 0);
	header.writeUInt32BE(RECORD_SIZE, 16);
	header[20] = senderPublic.length;
	return Buffer.concat([header, senderPublic, body]);
}

/** The subscriber's side (tests, and a way to prove the sender's output): decrypt one aes128gcm record. */
export function decryptPayload(
	body: Buffer,
	subscriberPrivateKey: Buffer,
	p256dh: Buffer,
	auth: Buffer,
): Buffer {
	const salt = body.subarray(0, 16);
	const idLength = body[20] as number;
	const senderPublic = body.subarray(21, 21 + idLength);
	const data = body.subarray(21 + idLength);
	const ecdh = createECDH("prime256v1");
	ecdh.setPrivateKey(subscriberPrivateKey);
	const shared = ecdh.computeSecret(senderPublic);
	const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), p256dh, senderPublic]);
	const ikm = Buffer.from(hkdfSync("sha256", shared, auth, keyInfo, 32));
	const cek = Buffer.from(
		hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16),
	);
	const nonce = Buffer.from(
		hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12),
	);
	const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
	decipher.setAuthTag(data.subarray(data.length - 16));
	const padded = Buffer.concat([
		decipher.update(data.subarray(0, data.length - 16)),
		decipher.final(),
	]);
	let end = padded.length;
	while (end > 0 && padded[end - 1] === 0) end--;
	if (end === 0 || padded[end - 1] !== 2) throw new Error("bad padding");
	return padded.subarray(0, end - 1);
}

/** A VAPID key pair as stored: the private scalar `d` (base64url, SECRET) and the uncompressed public point. */
export type VapidKeys = { d: string; publicKey: string };

export function generateVapidKeys(): VapidKeys {
	const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	const jwk = privateKey.export({ format: "jwk" });
	const point = Buffer.concat([
		Buffer.from([4]),
		Buffer.from(jwk.x as string, "base64url"),
		Buffer.from(jwk.y as string, "base64url"),
	]);
	return { d: jwk.d as string, publicKey: b64u(point) };
}

/** `Authorization: vapid t=<jwt>, k=<public key>` for a push to `endpoint` (RFC 8292); the token lasts 12 hours. */
export function vapidAuthorization(
	keys: VapidKeys,
	endpoint: string,
	subject: string,
	nowMs: number = Date.now(),
): string {
	const point = Buffer.from(keys.publicKey, "base64url");
	const privateKey = createPrivateKey({
		format: "jwk",
		key: {
			kty: "EC",
			crv: "P-256",
			d: keys.d,
			x: b64u(point.subarray(1, 33)),
			y: b64u(point.subarray(33, 65)),
		},
	});
	const part = (value: unknown): string => b64u(Buffer.from(JSON.stringify(value)));
	const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({
		aud: new URL(endpoint).origin,
		exp: Math.floor(nowMs / 1000) + 12 * 3600,
		sub: subject,
	})}`;
	const signature = sign("sha256", Buffer.from(unsigned), {
		key: privateKey,
		dsaEncoding: "ieee-p1363",
	});
	return `vapid t=${unsigned}.${b64u(signature)}, k=${keys.publicKey}`;
}
