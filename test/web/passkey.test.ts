// Zero-dependency WebAuthn passkey tests: CBOR attestation (ED=0/1), ES256 & RS256 crypto, rejection matrix,
// origin/RP resolver, challenge replay/expiry/cap/session binding, authLimiter, PasskeyStore persistence/corruption,
// SIGNIN_FILES allowlist, and SignedOut/AccountGroup SSR (no inline styles).
import assert from "node:assert/strict";
import {
	constants,
	createHash,
	generateKeyPairSync,
	type KeyObject,
	randomBytes,
	sign,
} from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import type { SecureAccess } from "../../src/core/secure-access.ts";
import { startWebServer } from "../../src/web/app.ts";
import { Auth, SESSION_COOKIE } from "../../src/web/auth.ts";
import { resolvePasskeyContext } from "../../src/web/passkey.ts";
import {
	MAX_PASSKEYS,
	PasskeyStore,
	PasskeyStoreError,
	passkeyId,
} from "../../src/web/passkey-store.ts";
import { SIGNIN_FILES } from "../../src/web/static.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { tempDir } from "./helpers.ts";

const root = path.resolve(import.meta.dirname, "../..");

type Encodable =
	bigint | Uint8Array | string | boolean | null | Encodable[] | Map<bigint | string, Encodable>;

function encodeHead(major: number, value: bigint): Uint8Array {
	const prefix = major << 5;
	if (value < 24n) return new Uint8Array([prefix | Number(value)]);
	if (value <= 0xffn) return new Uint8Array([prefix | 24, Number(value)]);
	if (value <= 0xffffn) {
		const out = new Uint8Array(3);
		out[0] = prefix | 25;
		new DataView(out.buffer).setUint16(1, Number(value), false);
		return out;
	}
	if (value <= 0xffff_ffffn) {
		const out = new Uint8Array(5);
		out[0] = prefix | 26;
		new DataView(out.buffer).setUint32(1, Number(value), false);
		return out;
	}
	const out = new Uint8Array(9);
	out[0] = prefix | 27;
	new DataView(out.buffer).setBigUint64(1, value, false);
	return out;
}

function encodeCbor(value: Encodable): Buffer {
	if (typeof value === "bigint") {
		if (value >= 0n) return Buffer.from(encodeHead(0, value));
		return Buffer.from(encodeHead(1, -1n - value));
	}
	if (value instanceof Uint8Array) {
		return Buffer.concat([encodeHead(2, BigInt(value.length)), value]);
	}
	if (typeof value === "string") {
		const utf8 = Buffer.from(value, "utf8");
		return Buffer.concat([encodeHead(3, BigInt(utf8.length)), utf8]);
	}
	if (value === false) return Buffer.from([0xf4]);
	if (value === true) return Buffer.from([0xf5]);
	if (value === null) return Buffer.from([0xf6]);
	if (Array.isArray(value)) {
		return Buffer.concat([encodeHead(4, BigInt(value.length)), ...value.map(encodeCbor)]);
	}
	const parts: Buffer[] = [Buffer.from(encodeHead(5, BigInt(value.size)))];
	for (const [k, v] of value.entries()) {
		parts.push(encodeCbor(k), encodeCbor(v));
	}
	return Buffer.concat(parts);
}

function sha256(input: string | Uint8Array): Buffer {
	return createHash("sha256").update(input).digest();
}

function makeEcPair(): {
	privateKey: KeyObject;
	publicKey: KeyObject;
	cose: Map<bigint, Encodable>;
} {
	const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
	const jwk = pair.publicKey.export({ format: "jwk" });
	const x = Buffer.from(jwk.x as string, "base64url");
	const y = Buffer.from(jwk.y as string, "base64url");
	const cose = new Map<bigint, Encodable>([
		[1n, 2n],
		[3n, -7n],
		[-1n, 1n],
		[-2n, x],
		[-3n, y],
	]);
	return { ...pair, cose };
}

function makeRsaPair(modulusLength: number): {
	privateKey: KeyObject;
	publicKey: KeyObject;
	cose: Map<bigint, Encodable>;
} {
	const pair = generateKeyPairSync("rsa", { modulusLength });
	const jwk = pair.publicKey.export({ format: "jwk" });
	const n = Buffer.from(jwk.n as string, "base64url");
	const e = Buffer.from(jwk.e as string, "base64url");
	const cose = new Map<bigint, Encodable>([
		[1n, 3n],
		[3n, -257n],
		[-1n, n],
		[-2n, e],
	]);
	return { ...pair, cose };
}

function buildAttestation(params: {
	rpId: string;
	credId: Buffer;
	cose: Map<bigint, Encodable>;
	flags?: number;
	signCount?: number;
	extensions?: Map<string, Encodable>;
}): Buffer {
	const extFlag = params.extensions ? 0x80 : 0;
	const flags = (params.flags ?? 0x45) | extFlag; // UP | UV | AT (+ optional ED)
	const header = Buffer.alloc(37 + 16 + 2);
	sha256(params.rpId).copy(header, 0);
	header[32] = flags;
	header.writeUInt32BE(params.signCount ?? 0, 33);
	header.writeUInt16BE(params.credId.length, 53);
	const parts = [header, params.credId, encodeCbor(params.cose)];
	if (params.extensions) parts.push(encodeCbor(params.extensions));
	const authData = Buffer.concat(parts);
	return encodeCbor(
		new Map<string, Encodable>([
			["fmt", "none"],
			["attStmt", new Map()],
			["authData", authData],
		]),
	);
}

function buildAssertion(params: {
	rpId: string;
	privateKey: KeyObject;
	alg: "ES256" | "RS256";
	challenge: string;
	origin: string;
	flags?: number;
	signCount?: number;
	crossOrigin?: boolean;
	type?: string;
	extensions?: Map<string, Encodable>;
}): { clientDataJSON: string; authenticatorData: string; signature: string } {
	const clientObj: Record<string, unknown> = {
		type: params.type ?? "webauthn.get",
		challenge: params.challenge,
		origin: params.origin,
	};
	if (params.crossOrigin !== undefined) clientObj.crossOrigin = params.crossOrigin;
	const clientData = Buffer.from(JSON.stringify(clientObj), "utf8");
	const extFlag = params.extensions ? 0x80 : 0;
	const header = Buffer.alloc(37);
	sha256(params.rpId).copy(header, 0);
	header[32] = (params.flags ?? 0x05) | extFlag;
	header.writeUInt32BE(params.signCount ?? 0, 33);
	const authData = params.extensions
		? Buffer.concat([header, encodeCbor(params.extensions)])
		: header;
	const signed = Buffer.concat([authData, sha256(clientData)]);
	const signature =
		params.alg === "ES256"
			? sign("sha256", signed, { key: params.privateKey, dsaEncoding: "der" })
			: sign("sha256", signed, { key: params.privateKey, padding: constants.RSA_PKCS1_PADDING });
	return {
		clientDataJSON: clientData.toString("base64url"),
		authenticatorData: authData.toString("base64url"),
		signature: signature.toString("base64url"),
	};
}

async function rawRequest(
	url: string,
	options: {
		method?: string;
		headers?: Record<string, string>;
		body?: string;
	} = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
	return new Promise((resolve, reject) => {
		const headers: Record<string, string> = { ...options.headers };
		if (options.body !== undefined && !("Content-Length" in headers)) {
			headers["Content-Length"] = String(Buffer.byteLength(options.body));
		}
		const req = http.request(url, { method: options.method ?? "GET", headers }, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (chunk) => chunks.push(chunk));
			res.on("end", () =>
				resolve({
					status: res.statusCode ?? 0,
					headers: res.headers,
					text: Buffer.concat(chunks).toString("utf8"),
				}),
			);
		});
		req.on("error", reject);
		if (options.body !== undefined) req.end(options.body);
		else req.end();
	});
}

function fakeHostReq(host: string): IncomingMessage {
	return { headers: { host } } as unknown as IncomingMessage;
}

async function renderAuthComponents(): Promise<{ signedOut: string; account: string }> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-passkey-ssr-"));
	try {
		const outfile = path.join(dir, "bundle.cjs");
		await build({
			stdin: {
				contents: `
					import React from "react";
					import { renderToStaticMarkup } from "react-dom/server";
					import { AccountGroup } from "./web/src/AccountGroup.tsx";
					import { SignedOut } from "./web/src/App.tsx";
					export const signedOut = renderToStaticMarkup(React.createElement(SignedOut, { loggedOut: false }));
					export const account = renderToStaticMarkup(React.createElement(AccountGroup, {
						onSignOutEverywhere: async () => undefined,
						onUnauthorized: () => {},
					}));
				`,
				resolveDir: root,
				loader: "ts",
			},
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
		});
		const require = createRequire(import.meta.url);
		return require(outfile) as { signedOut: string; account: string };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("resolvePasskeyContext allows only localhost:<boundPort>, domain PI_BOT_EXTERNAL_URL, and active Tailscale Serve", () => {
	const tsOn = { has: (name: string) => name === "mac.tail1234.ts.net" } as unknown as SecureAccess;
	assert.deepEqual(resolvePasskeyContext({ req: fakeHostReq("localhost:8787"), boundPort: 8787 }), {
		rpId: "localhost",
		origin: "http://localhost:8787",
	});
	assert.equal(
		resolvePasskeyContext({ req: fakeHostReq("localhost:9999"), boundPort: 8787 }),
		undefined,
	);
	assert.equal(
		resolvePasskeyContext({ req: fakeHostReq("127.0.0.1:8787"), boundPort: 8787 }),
		undefined,
	);
	assert.equal(
		resolvePasskeyContext({ req: fakeHostReq("[::1]:8787"), boundPort: 8787 }),
		undefined,
	);
	assert.deepEqual(
		resolvePasskeyContext({
			req: fakeHostReq("pot.example.test"),
			boundPort: 8787,
			externalUrl: "https://pot.example.test",
		}),
		{ rpId: "pot.example.test", origin: "https://pot.example.test" },
	);
	// IPv6 literal external URL must be rejected.
	assert.equal(
		resolvePasskeyContext({
			req: fakeHostReq("[2001:db8::1]:8443"),
			boundPort: 8787,
			externalUrl: "https://[2001:db8::1]:8443",
		}),
		undefined,
	);
	// Active Tailscale Serve hostname works; generic allowedHosts does not.
	assert.deepEqual(
		resolvePasskeyContext({
			req: fakeHostReq("mac.tail1234.ts.net"),
			boundPort: 8787,
			secureAccess: tsOn,
		}),
		{ rpId: "mac.tail1234.ts.net", origin: "https://mac.tail1234.ts.net" },
	);
	assert.equal(
		resolvePasskeyContext({
			req: fakeHostReq("other.example.test"),
			boundPort: 8787,
			externalUrl: "https://pot.example.test",
			secureAccess: tsOn,
		}),
		undefined,
	);
});

test("ES256 (ED=0 and ED=1) and RS256 register/sign-in, enforce signCount, survive restart, and keep revokeAll safe", async () => {
	const dir = tempDir();
	let now = 1_700_000_000_000;
	const logs: string[] = [];
	const bot = await openFauxBot(dir, { now: () => now });
	const auth = new Auth(
		Buffer.alloc(32, 11),
		new (await import("../../src/web/session-store.ts")).SessionStore(bot.stateDir),
		() => now,
	);
	const store = new PasskeyStore(bot.stateDir, (line) => logs.push(line));
	let web = await startWebServer({
		bot,
		auth,
		host: "127.0.0.1",
		port: 0,
		passkeyStore: store,
		externalUrl: "https://pot.example.test",
		allowedHosts: ["pot.example.test"],
		log: (line) => logs.push(line),
	});
	try {
		const localHost = `localhost:${web.port}`;
		const localOrigin = `http://${localHost}`;
		const signin = new URL(web.signinUrl());
		const signed = await rawRequest(`${web.url}${signin.pathname}${signin.search}`);
		const cookie = signed.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
		assert.ok(cookie.startsWith(`${SESSION_COOKIE}=`));

		// 127.0.0.1 reports supported: false; localhost reports supported: true.
		const listIp = await rawRequest(`${web.url}/api/passkeys`, { headers: { Cookie: cookie } });
		assert.equal(listIp.status, 200);
		assert.equal(JSON.parse(listIp.text).supported, false);

		const listLocal = await rawRequest(`${web.url}/api/passkeys`, {
			headers: { Host: localHost, Cookie: cookie },
		});
		assert.equal(listLocal.status, 200);
		assert.deepEqual(JSON.parse(listLocal.text), {
			passkeys: [],
			supported: true,
			rpId: "localhost",
		});

		// Zero passkeys on localhost -> 409 on auth options.
		const noPasskey = await rawRequest(`${web.url}/api/auth/passkey/options`, {
			method: "POST",
			headers: { Host: localHost, Origin: localOrigin, "Content-Type": "application/json" },
			body: "{}",
		});
		assert.equal(noPasskey.status, 409);

		// Register ES256 passkey with ED=1 extensions map and omit authenticatorAttachment.
		const ec = makeEcPair();
		const ecCredId = randomBytes(32);
		const ecCredB64 = ecCredId.toString("base64url");
		const regOptRes = await rawRequest(`${web.url}/api/passkeys/register/options`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				Cookie: cookie,
				"Content-Type": "application/json",
			},
			body: "{}",
		});
		assert.equal(regOptRes.status, 200);
		const regOpt = JSON.parse(regOptRes.text) as {
			ceremonyId: string;
			publicKey: {
				challenge: string;
				authenticatorSelection: Record<string, unknown>;
			};
		};
		assert.equal("authenticatorAttachment" in regOpt.publicKey.authenticatorSelection, false);
		assert.equal(regOpt.publicKey.authenticatorSelection.residentKey, "required");

		const ecClientData = Buffer.from(
			JSON.stringify({
				type: "webauthn.create",
				challenge: regOpt.publicKey.challenge,
				origin: localOrigin,
				crossOrigin: false,
			}),
		);
		const ecAtt = buildAttestation({
			rpId: "localhost",
			credId: ecCredId,
			cose: ec.cose,
			signCount: 5,
			extensions: new Map([["credProps", new Map([["rk", true]])]]),
		});
		const regVerifyRes = await rawRequest(`${web.url}/api/passkeys/register/verify`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				Cookie: cookie,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				ceremonyId: regOpt.ceremonyId,
				id: ecCredB64,
				rawId: ecCredB64,
				type: "public-key",
				label: "Touch ID\nMac",
				transports: ["internal", "hybrid", "bogus"],
				response: {
					clientDataJSON: ecClientData.toString("base64url"),
					attestationObject: ecAtt.toString("base64url"),
				},
			}),
		});
		assert.equal(regVerifyRes.status, 201);
		const ecSaved = JSON.parse(regVerifyRes.text).passkey as {
			id: string;
			label: string;
			rpId: string;
		};
		assert.equal(ecSaved.label, "Touch IDMac");
		assert.equal(ecSaved.rpId, "localhost");
		assert.equal(statSync(path.join(bot.stateDir, "passkeys.json")).mode & 0o077, 0);

		// Register RS256 (2048-bit, signCount=0, ED=0) on external HTTPS origin.
		const rsa = makeRsaPair(2048);
		const rsaCredId = randomBytes(24);
		const rsaCredB64 = rsaCredId.toString("base64url");
		const extHost = "pot.example.test";
		const extOrigin = "https://pot.example.test";
		const rsaOptRes = await rawRequest(`${web.url}/api/passkeys/register/options`, {
			method: "POST",
			headers: {
				Host: extHost,
				Origin: extOrigin,
				Cookie: cookie,
				"Content-Type": "application/json",
			},
			body: "{}",
		});
		assert.equal(rsaOptRes.status, 200);
		const rsaOpt = JSON.parse(rsaOptRes.text) as {
			ceremonyId: string;
			publicKey: { challenge: string; excludeCredentials: unknown[] };
		};
		// Isolated by rpId: localhost credential is NOT in external origin's excludeCredentials.
		assert.equal(rsaOpt.publicKey.excludeCredentials.length, 0);
		const rsaReg = await rawRequest(`${web.url}/api/passkeys/register/verify`, {
			method: "POST",
			headers: {
				Host: extHost,
				Origin: extOrigin,
				Cookie: cookie,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				ceremonyId: rsaOpt.ceremonyId,
				id: rsaCredB64,
				rawId: rsaCredB64,
				type: "public-key",
				response: {
					clientDataJSON: Buffer.from(
						JSON.stringify({
							type: "webauthn.create",
							challenge: rsaOpt.publicKey.challenge,
							origin: extOrigin,
						}),
					).toString("base64url"),
					attestationObject: buildAttestation({
						rpId: extHost,
						credId: rsaCredId,
						cose: rsa.cose,
						signCount: 0,
					}).toString("base64url"),
				},
			}),
		});
		assert.equal(rsaReg.status, 201);

		// Authenticate ES256 with increasing signCount (5 -> 6) and ED=1 extension map.
		const authOpt1Res = await rawRequest(`${web.url}/api/auth/passkey/options`, {
			method: "POST",
			headers: { Host: localHost, Origin: localOrigin, "Content-Type": "application/json" },
			body: "{}",
		});
		assert.equal(authOpt1Res.status, 200);
		const authOpt1 = JSON.parse(authOpt1Res.text) as {
			ceremonyId: string;
			publicKey: { challenge: string; allowCredentials: unknown[] };
		};
		assert.deepEqual(authOpt1.publicKey.allowCredentials, []);
		const assertion1 = buildAssertion({
			rpId: "localhost",
			privateKey: ec.privateKey,
			alg: "ES256",
			challenge: authOpt1.publicKey.challenge,
			origin: localOrigin,
			signCount: 6,
			extensions: new Map([["uvm", []]]),
		});
		const authOk1 = await rawRequest(`${web.url}/api/auth/passkey/verify`, {
			method: "POST",
			headers: { Host: localHost, Origin: localOrigin, "Content-Type": "application/json" },
			body: JSON.stringify({
				ceremonyId: authOpt1.ceremonyId,
				id: ecCredB64,
				rawId: ecCredB64,
				type: "public-key",
				response: { ...assertion1, userHandle: auth.passkeyUserId() },
			}),
		});
		assert.equal(authOk1.status, 200);
		assert.match(authOk1.headers["set-cookie"]?.[0] ?? "", /pibot_session=v2\./);

		// Replaying same ceremonyId fails synchronously with 401.
		const replay = await rawRequest(`${web.url}/api/auth/passkey/verify`, {
			method: "POST",
			headers: { Host: localHost, Origin: localOrigin, "Content-Type": "application/json" },
			body: JSON.stringify({
				ceremonyId: authOpt1.ceremonyId,
				id: ecCredB64,
				rawId: ecCredB64,
				type: "public-key",
				response: assertion1,
			}),
		});
		assert.equal(replay.status, 401);

		// Equal signCount (6 -> 6) fails closed!
		const authOpt2 = JSON.parse(
			(
				await rawRequest(`${web.url}/api/auth/passkey/options`, {
					method: "POST",
					headers: { Host: localHost, Origin: localOrigin, "Content-Type": "application/json" },
					body: "{}",
				})
			).text,
		) as { ceremonyId: string; publicKey: { challenge: string } };
		const stalled = buildAssertion({
			rpId: "localhost",
			privateKey: ec.privateKey,
			alg: "ES256",
			challenge: authOpt2.publicKey.challenge,
			origin: localOrigin,
			signCount: 6,
		});
		const stalledRes = await rawRequest(`${web.url}/api/auth/passkey/verify`, {
			method: "POST",
			headers: { Host: localHost, Origin: localOrigin, "Content-Type": "application/json" },
			body: JSON.stringify({
				ceremonyId: authOpt2.ceremonyId,
				id: ecCredB64,
				rawId: ecCredB64,
				type: "public-key",
				response: stalled,
			}),
		});
		assert.equal(stalledRes.status, 401);

		// revokeAll clears pending passkey challenges while keeping saved passkeys registered.
		const pendingOpt = JSON.parse(
			(
				await rawRequest(`${web.url}/api/auth/passkey/options`, {
					method: "POST",
					headers: { Host: extHost, Origin: extOrigin, "Content-Type": "application/json" },
					body: "{}",
				})
			).text,
		) as { ceremonyId: string; publicKey: { challenge: string } };
		auth.revokeAll();
		const clearedVerify = await rawRequest(`${web.url}/api/auth/passkey/verify`, {
			method: "POST",
			headers: { Host: extHost, Origin: extOrigin, "Content-Type": "application/json" },
			body: JSON.stringify({
				ceremonyId: pendingOpt.ceremonyId,
				id: rsaCredB64,
				rawId: rsaCredB64,
				type: "public-key",
				response: buildAssertion({
					rpId: extHost,
					privateKey: rsa.privateKey,
					alg: "RS256",
					challenge: pendingOpt.publicKey.challenge,
					origin: extOrigin,
					signCount: 0,
				}),
			}),
		});
		assert.equal(clearedVerify.status, 401);

		// Restart server over the same stateDir: both passkeys survive and RS256 0 -> 0 sign-in works!
		const port = web.port;
		await web.close();
		const store2 = new PasskeyStore(bot.stateDir, (line) => logs.push(line));
		web = await startWebServer({
			bot,
			auth,
			host: "127.0.0.1",
			port,
			passkeyStore: store2,
			externalUrl: "https://pot.example.test",
			allowedHosts: ["pot.example.test"],
			log: (line) => logs.push(line),
		});
		const rsaAuthOpt = JSON.parse(
			(
				await rawRequest(`${web.url}/api/auth/passkey/options`, {
					method: "POST",
					headers: { Host: extHost, Origin: extOrigin, "Content-Type": "application/json" },
					body: "{}",
				})
			).text,
		) as { ceremonyId: string; publicKey: { challenge: string } };
		const rsaAuthOk = await rawRequest(`${web.url}/api/auth/passkey/verify`, {
			method: "POST",
			headers: { Host: extHost, Origin: extOrigin, "Content-Type": "application/json" },
			body: JSON.stringify({
				ceremonyId: rsaAuthOpt.ceremonyId,
				id: rsaCredB64,
				rawId: rsaCredB64,
				type: "public-key",
				response: buildAssertion({
					rpId: extHost,
					privateKey: rsa.privateKey,
					alg: "RS256",
					challenge: rsaAuthOpt.publicKey.challenge,
					origin: extOrigin,
					signCount: 0,
				}),
			}),
		});
		assert.equal(rsaAuthOk.status, 200);
		assert.match(rsaAuthOk.headers["set-cookie"]?.[0] ?? "", /;\s*Secure\b/);

		// Cross-rpId use of ES256 localhost credential on pot.example.test fails closed (401).
		const crossRpOpt = JSON.parse(
			(
				await rawRequest(`${web.url}/api/auth/passkey/options`, {
					method: "POST",
					headers: { Host: extHost, Origin: extOrigin, "Content-Type": "application/json" },
					body: "{}",
				})
			).text,
		) as { ceremonyId: string; publicKey: { challenge: string } };
		const crossRp = await rawRequest(`${web.url}/api/auth/passkey/verify`, {
			method: "POST",
			headers: { Host: extHost, Origin: extOrigin, "Content-Type": "application/json" },
			body: JSON.stringify({
				ceremonyId: crossRpOpt.ceremonyId,
				id: ecCredB64,
				rawId: ecCredB64,
				type: "public-key",
				response: buildAssertion({
					rpId: extHost,
					privateKey: ec.privateKey,
					alg: "ES256",
					challenge: crossRpOpt.publicKey.challenge,
					origin: extOrigin,
					signCount: 99,
				}),
			}),
		});
		assert.equal(crossRp.status, 401);

		// signCount persisted immediately on disk after restart verification.
		const persisted = JSON.parse(
			readFileSync(path.join(bot.stateDir, "passkeys.json"), "utf8"),
		) as {
			passkeys: { id: string; signCount: number }[];
		};
		assert.equal(persisted.passkeys.find((p) => p.id === ecSaved.id)?.signCount, 6);
		now += 1000;
	} finally {
		await web.close();
		await bot.close();
	}
});

test("rejection matrix: weak RSA, bad EC point, crossOrigin, flags, AT=1 auth, wrong scheme Origin, and rate limit", async () => {
	const dir = tempDir();
	const now = 1_700_000_000_000;
	const bot = await openFauxBot(dir, { now: () => now });
	const auth = new Auth(
		Buffer.alloc(32, 12),
		new (await import("../../src/web/session-store.ts")).SessionStore(bot.stateDir),
		() => now,
	);
	const web = await startWebServer({
		bot,
		auth,
		host: "127.0.0.1",
		port: 0,
		externalUrl: "https://pot.example.test",
		allowedHosts: ["pot.example.test"],
		authRate: { burst: 3, perMinute: 1, globalBurst: 100, globalPerMinute: 300 },
	});
	try {
		const localHost = `localhost:${web.port}`;
		const localOrigin = `http://${localHost}`;
		const signin = new URL(web.signinUrl());
		const signed = await rawRequest(`${web.url}${signin.pathname}${signin.search}`);
		const cookie = signed.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";

		const beginReg = async () =>
			JSON.parse(
				(
					await rawRequest(`${web.url}/api/passkeys/register/options`, {
						method: "POST",
						headers: {
							Host: localHost,
							Origin: localOrigin,
							Cookie: cookie,
							"Content-Type": "application/json",
						},
						body: "{}",
					})
				).text,
			) as { ceremonyId: string; publicKey: { challenge: string } };

		// 1024-bit RSA must be rejected.
		const weakRsa = makeRsaPair(1024);
		const weakCred = randomBytes(16);
		const optWeak = await beginReg();
		const weakRes = await rawRequest(`${web.url}/api/passkeys/register/verify`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				Cookie: cookie,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				ceremonyId: optWeak.ceremonyId,
				id: weakCred.toString("base64url"),
				rawId: weakCred.toString("base64url"),
				type: "public-key",
				response: {
					clientDataJSON: Buffer.from(
						JSON.stringify({
							type: "webauthn.create",
							challenge: optWeak.publicKey.challenge,
							origin: localOrigin,
						}),
					).toString("base64url"),
					attestationObject: buildAttestation({
						rpId: "localhost",
						credId: weakCred,
						cose: weakRsa.cose,
					}).toString("base64url"),
				},
			}),
		});
		assert.equal(weakRes.status, 400);

		// Invalid EC coordinate length (31B) and crossOrigin: true and missing UV must all be rejected.
		const badEc = new Map<bigint, Encodable>([
			[1n, 2n],
			[3n, -7n],
			[-1n, 1n],
			[-2n, Buffer.alloc(31, 1)],
			[-3n, Buffer.alloc(32, 2)],
		]);
		const optBadEc = await beginReg();
		const cred2 = randomBytes(16);
		const badEcRes = await rawRequest(`${web.url}/api/passkeys/register/verify`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				Cookie: cookie,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				ceremonyId: optBadEc.ceremonyId,
				id: cred2.toString("base64url"),
				rawId: cred2.toString("base64url"),
				type: "public-key",
				response: {
					clientDataJSON: Buffer.from(
						JSON.stringify({
							type: "webauthn.create",
							challenge: optBadEc.publicKey.challenge,
							origin: localOrigin,
						}),
					).toString("base64url"),
					attestationObject: buildAttestation({
						rpId: "localhost",
						credId: cred2,
						cose: badEc,
					}).toString("base64url"),
				},
			}),
		});
		assert.equal(badEcRes.status, 400);

		const ec = makeEcPair();
		const optCross = await beginReg();
		const crossRes = await rawRequest(`${web.url}/api/passkeys/register/verify`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				Cookie: cookie,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				ceremonyId: optCross.ceremonyId,
				id: cred2.toString("base64url"),
				rawId: cred2.toString("base64url"),
				type: "public-key",
				response: {
					clientDataJSON: Buffer.from(
						JSON.stringify({
							type: "webauthn.create",
							challenge: optCross.publicKey.challenge,
							origin: localOrigin,
							crossOrigin: true,
						}),
					).toString("base64url"),
					attestationObject: buildAttestation({
						rpId: "localhost",
						credId: cred2,
						cose: ec.cose,
					}).toString("base64url"),
				},
			}),
		});
		assert.equal(crossRes.status, 400);

		// Wrong scheme Origin on external host -> 403.
		const wrongScheme = await rawRequest(`${web.url}/api/passkeys/register/options`, {
			method: "POST",
			headers: {
				Host: "pot.example.test",
				Origin: "http://pot.example.test",
				Cookie: cookie,
				"Content-Type": "application/json",
			},
			body: "{}",
		});
		assert.equal(wrongScheme.status, 403);

		// Missing UV flag (0x41 = UP|AT) rejected.
		const optNoUv = await beginReg();
		const noUvRes = await rawRequest(`${web.url}/api/passkeys/register/verify`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				Cookie: cookie,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				ceremonyId: optNoUv.ceremonyId,
				id: cred2.toString("base64url"),
				rawId: cred2.toString("base64url"),
				type: "public-key",
				response: {
					clientDataJSON: Buffer.from(
						JSON.stringify({
							type: "webauthn.create",
							challenge: optNoUv.publicKey.challenge,
							origin: localOrigin,
						}),
					).toString("base64url"),
					attestationObject: buildAttestation({
						rpId: "localhost",
						credId: cred2,
						cose: ec.cose,
						flags: 0x41,
					}).toString("base64url"),
				},
			}),
		});
		assert.equal(noUvRes.status, 400);

		// AT=1 assertion rejected even with valid signature.
		const optGood = await beginReg();
		const goodReg = await rawRequest(`${web.url}/api/passkeys/register/verify`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				Cookie: cookie,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				ceremonyId: optGood.ceremonyId,
				id: cred2.toString("base64url"),
				rawId: cred2.toString("base64url"),
				type: "public-key",
				response: {
					clientDataJSON: Buffer.from(
						JSON.stringify({
							type: "webauthn.create",
							challenge: optGood.publicKey.challenge,
							origin: localOrigin,
						}),
					).toString("base64url"),
					attestationObject: buildAttestation({
						rpId: "localhost",
						credId: cred2,
						cose: ec.cose,
					}).toString("base64url"),
				},
			}),
		});
		assert.equal(goodReg.status, 201);

		// Initial /signin spent 1 token; GET /api/auth/passkey/options returns 405 without spending one (burst=3).
		const get405 = await rawRequest(`${web.url}/api/auth/passkey/options`, {
			method: "GET",
			headers: { Host: localHost },
		});
		assert.equal(get405.status, 405);
		assert.equal(get405.headers.allow, "POST");

		const a1 = await rawRequest(`${web.url}/api/auth/passkey/options`, {
			method: "POST",
			headers: { Host: localHost, Origin: localOrigin, "Content-Type": "application/json" },
			body: "{}",
		});
		assert.equal(a1.status, 200);
		const a1Opt = JSON.parse(a1.text) as { ceremonyId: string; publicKey: { challenge: string } };
		const atOne = await rawRequest(`${web.url}/api/auth/passkey/verify`, {
			method: "POST",
			headers: { Host: localHost, Origin: localOrigin, "Content-Type": "application/json" },
			body: JSON.stringify({
				ceremonyId: a1Opt.ceremonyId,
				id: cred2.toString("base64url"),
				rawId: cred2.toString("base64url"),
				type: "public-key",
				response: buildAssertion({
					rpId: "localhost",
					privateKey: ec.privateKey,
					alg: "ES256",
					challenge: a1Opt.publicKey.challenge,
					origin: localOrigin,
					flags: 0x45,
				}),
			}),
		});
		assert.equal(atOne.status, 401);

		// Third request hits authLimiter 429.
		const a3 = await rawRequest(`${web.url}/api/auth/passkey/options`, {
			method: "POST",
			headers: { Host: localHost, Origin: localOrigin, "Content-Type": "application/json" },
			body: "{}",
		});
		assert.equal(a3.status, 429);
		assert.ok(Number(a3.headers["retry-after"]) >= 1);
	} finally {
		await web.close();
		await bot.close();
	}
});

test("PasskeyStore enforces 0600, MAX_PASSKEYS cap, throttled lastUsedAt, corrupt fail-closed, and never overwrites corrupt file", () => {
	const dir = tempDir();
	try {
		const logs: string[] = [];
		const store = new PasskeyStore(dir, (line) => logs.push(line));
		const makeRec = (i: number) => {
			const cred = Buffer.alloc(16, i);
			return {
				id: passkeyId(cred),
				credentialId: cred.toString("base64url"),
				rpId: "localhost",
				algorithm: "ES256" as const,
				publicKeySpki: Buffer.from("spki-placeholder").toString("base64"),
				signCount: 0,
				createdAt: 1000 + i,
				label: `Key ${i}`,
			};
		};
		for (let i = 0; i < MAX_PASSKEYS; i++) store.add(makeRec(i));
		assert.throws(
			() => store.add(makeRec(99)),
			(err: unknown) => err instanceof PasskeyStoreError && err.code === "limit",
		);
		assert.throws(
			() => store.add(makeRec(0)),
			(err: unknown) => err instanceof PasskeyStoreError && err.code === "limit",
		);

		const file = path.join(dir, "passkeys.json");
		assert.equal(statSync(file).mode & 0o077, 0);
		chmodSync(file, 0o644);
		store.listStrict();
		assert.equal(statSync(file).mode & 0o077, 0);

		// Throttle lastUsedAt-only write.
		const firstId = makeRec(0).id;
		store.recordUsage(firstId, 0, 10_000);
		const afterFirst = readFileSync(file, "utf8");
		store.recordUsage(firstId, 0, 20_000);
		assert.equal(readFileSync(file, "utf8"), afterFirst);
		// Increasing signCount writes immediately.
		store.recordUsage(firstId, 1, 20_000);
		assert.notEqual(readFileSync(file, "utf8"), afterFirst);

		// Corrupt file fails closed on auth and refuses mutation without overwriting.
		writeFileSync(file, "{not-json", { mode: 0o600 });
		assert.equal(store.hasAnyForRpId("localhost"), false);
		assert.equal(store.findByCredentialId(makeRec(0).credentialId), undefined);
		assert.throws(
			() => store.listStrict(),
			(err: unknown) => err instanceof PasskeyStoreError && err.code === "corrupt",
		);
		assert.throws(
			() => store.add(makeRec(42)),
			(err: unknown) => err instanceof PasskeyStoreError && err.code === "corrupt",
		);
		assert.throws(
			() => store.remove(firstId),
			(err: unknown) => err instanceof PasskeyStoreError && err.code === "corrupt",
		);
		assert.equal(readFileSync(file, "utf8"), "{not-json");
		assert.equal(logs.length, 1);

		// Non-canonical publicKeySpki ("===") is rejected as corrupt.
		writeFileSync(
			file,
			JSON.stringify({
				version: 1,
				passkeys: [{ ...makeRec(1), publicKeySpki: "===" }],
			}),
			{ mode: 0o600 },
		);
		assert.equal(store.hasAnyForRpId("localhost"), false);
		assert.throws(
			() => store.listStrict(),
			(err: unknown) => err instanceof PasskeyStoreError && err.code === "corrupt",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("SIGNIN_FILES serves /signin.js and /signin.css without cookie, refuses POST, and SSR has zero inline styles", async () => {
	assert.deepEqual([...SIGNIN_FILES.keys()].sort(), ["/signin.css", "/signin.js"]);
	const uiDir = mkdtempSync(path.join(os.tmpdir(), "pibot-signin-ui-"));
	const dir = tempDir();
	const bot = await openFauxBot(dir);
	const auth = new Auth(
		Buffer.alloc(32, 13),
		new (await import("../../src/web/session-store.ts")).SessionStore(bot.stateDir),
	);
	let web: Awaited<ReturnType<typeof startWebServer>> | undefined;
	try {
		const { buildUi } = await import("../../scripts/build-ui.ts");
		await buildUi(uiDir);
		web = await startWebServer({ bot, auth, host: "127.0.0.1", port: 0, uiDir });
		const js = await rawRequest(`${web.url}/signin.js`);
		assert.equal(js.status, 200);
		assert.match(js.headers["content-type"] ?? "", /javascript/);
		const css = await rawRequest(`${web.url}/signin.css`);
		assert.equal(css.status, 200);
		assert.match(css.headers["content-type"] ?? "", /text\/css/);
		const postJs = await rawRequest(`${web.url}/signin.js`, { method: "POST" });
		assert.equal(postJs.status, 405);

		const rendered = await renderAuthComponents();
		assert.match(rendered.signedOut, /class="signed-out"/);
		assert.match(rendered.account, /Passkeys/);
		assert.doesNotMatch(rendered.signedOut + rendered.account, /\sstyle=/i);
	} finally {
		await web?.close();
		await bot.close();
		rmSync(uiDir, { recursive: true, force: true });
	}
});

test("challenge expiry, caps (reg 32 -> 429, auth evicts per-client/global instead of 429), session binding, logout clear, userHandle mismatch, ED=0 trailing, even RSA, and DELETE", async () => {
	const dir = tempDir();
	let now = 1_700_000_000_000;
	const bot = await openFauxBot(dir, { now: () => now });
	const auth = new Auth(
		Buffer.alloc(32, 14),
		new (await import("../../src/web/session-store.ts")).SessionStore(bot.stateDir),
		() => now,
	);
	const web = await startWebServer({
		bot,
		auth,
		host: "127.0.0.1",
		port: 0,
		trustProxy: true,
		authRate: { burst: 200, perMinute: 200, globalBurst: 200, globalPerMinute: 200 },
	});
	try {
		const localHost = `localhost:${web.port}`;
		const localOrigin = `http://${localHost}`;
		const signInNewSession = async (): Promise<string> => {
			const link = new URL(web.signinUrl());
			const res = await rawRequest(`${web.url}${link.pathname}${link.search}`);
			return res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
		};
		const cookieA = await signInNewSession();
		const cookieB = await signInNewSession();

		const beginReg = async (cookie: string) =>
			rawRequest(`${web.url}/api/passkeys/register/options`, {
				method: "POST",
				headers: {
					Host: localHost,
					Origin: localOrigin,
					Cookie: cookie,
					"Content-Type": "application/json",
				},
				body: "{}",
			});

		const ec = makeEcPair();
		const credId = randomBytes(20);
		const credB64 = credId.toString("base64url");
		const makeRegBody = (ceremonyId: string, challenge: string, att: Buffer) =>
			JSON.stringify({
				ceremonyId,
				id: credB64,
				rawId: credB64,
				type: "public-key",
				response: {
					clientDataJSON: Buffer.from(
						JSON.stringify({ type: "webauthn.create", challenge, origin: localOrigin }),
					).toString("base64url"),
					attestationObject: att.toString("base64url"),
				},
			});

		// Cross-session verifyRegistration fails with 401.
		const crossOpt = JSON.parse((await beginReg(cookieA)).text) as {
			ceremonyId: string;
			publicKey: { challenge: string };
		};
		const crossRes = await rawRequest(`${web.url}/api/passkeys/register/verify`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				Cookie: cookieB,
				"Content-Type": "application/json",
			},
			body: makeRegBody(
				crossOpt.ceremonyId,
				crossOpt.publicKey.challenge,
				buildAttestation({ rpId: "localhost", credId, cose: ec.cose }),
			),
		});
		assert.equal(crossRes.status, 401);

		// POST /api/logout clears pending register challenges for that session.
		const logoutOpt = JSON.parse((await beginReg(cookieB)).text) as {
			ceremonyId: string;
			publicKey: { challenge: string };
		};
		const logoutRes = await rawRequest(`${web.url}/api/logout`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				Cookie: cookieB,
				"Content-Type": "application/json",
			},
			body: "{}",
		});
		assert.equal(logoutRes.status, 200);
		const afterLogout = await rawRequest(`${web.url}/api/passkeys/register/verify`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				Cookie: cookieA,
				"Content-Type": "application/json",
			},
			body: makeRegBody(
				logoutOpt.ceremonyId,
				logoutOpt.publicKey.challenge,
				buildAttestation({ rpId: "localhost", credId, cose: ec.cose }),
			),
		});
		assert.equal(afterLogout.status, 401);

		// Challenge TTL expiry (> 5 minutes) returns 401.
		const expOpt = JSON.parse((await beginReg(cookieA)).text) as {
			ceremonyId: string;
			publicKey: { challenge: string };
		};
		now += 5 * 60 * 1000 + 1;
		const expiredRes = await rawRequest(`${web.url}/api/passkeys/register/verify`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				Cookie: cookieA,
				"Content-Type": "application/json",
			},
			body: makeRegBody(
				expOpt.ceremonyId,
				expOpt.publicKey.challenge,
				buildAttestation({ rpId: "localhost", credId, cose: ec.cose }),
			),
		});
		assert.equal(expiredRes.status, 401);

		// Even RSA modulus is rejected with 400.
		const evenRsa = makeRsaPair(2048);
		const evenN = Buffer.from(evenRsa.cose.get(-1n) as Uint8Array);
		evenN[evenN.length - 1] = (evenN[evenN.length - 1] as number) & 0xfe;
		evenRsa.cose.set(-1n, evenN);
		const evenOpt = JSON.parse((await beginReg(cookieA)).text) as {
			ceremonyId: string;
			publicKey: { challenge: string };
		};
		const evenRes = await rawRequest(`${web.url}/api/passkeys/register/verify`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				Cookie: cookieA,
				"Content-Type": "application/json",
			},
			body: makeRegBody(
				evenOpt.ceremonyId,
				evenOpt.publicKey.challenge,
				buildAttestation({ rpId: "localhost", credId, cose: evenRsa.cose }),
			),
		});
		assert.equal(evenRes.status, 400);

		// ED=0 with trailing bytes in authData is rejected with 400.
		const trailingHeader = Buffer.alloc(37 + 16 + 2);
		sha256("localhost").copy(trailingHeader, 0);
		trailingHeader[32] = 0x45;
		trailingHeader.writeUInt16BE(credId.length, 53);
		const trailingAtt = encodeCbor(
			new Map<string, Encodable>([
				["fmt", "none"],
				["attStmt", new Map()],
				[
					"authData",
					Buffer.concat([trailingHeader, credId, encodeCbor(ec.cose), Buffer.from([0x01])]),
				],
			]),
		);
		const trailOpt = JSON.parse((await beginReg(cookieA)).text) as {
			ceremonyId: string;
			publicKey: { challenge: string };
		};
		const trailRes = await rawRequest(`${web.url}/api/passkeys/register/verify`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				Cookie: cookieA,
				"Content-Type": "application/json",
			},
			body: makeRegBody(trailOpt.ceremonyId, trailOpt.publicKey.challenge, trailingAtt),
		});
		assert.equal(trailRes.status, 400);

		// Register valid credential, verify userHandle mismatch -> 401.
		const goodOpt = JSON.parse((await beginReg(cookieA)).text) as {
			ceremonyId: string;
			publicKey: { challenge: string };
		};
		const savedRes = await rawRequest(`${web.url}/api/passkeys/register/verify`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				Cookie: cookieA,
				"Content-Type": "application/json",
			},
			body: makeRegBody(
				goodOpt.ceremonyId,
				goodOpt.publicKey.challenge,
				buildAttestation({ rpId: "localhost", credId, cose: ec.cose }),
			),
		});
		assert.equal(savedRes.status, 201);
		const savedId = (JSON.parse(savedRes.text) as { passkey: { id: string } }).passkey.id;

		const authOpt = JSON.parse(
			(
				await rawRequest(`${web.url}/api/auth/passkey/options`, {
					method: "POST",
					headers: { Host: localHost, Origin: localOrigin, "Content-Type": "application/json" },
					body: "{}",
				})
			).text,
		) as { ceremonyId: string; publicKey: { challenge: string } };
		const wrongHandle = await rawRequest(`${web.url}/api/auth/passkey/verify`, {
			method: "POST",
			headers: { Host: localHost, Origin: localOrigin, "Content-Type": "application/json" },
			body: JSON.stringify({
				ceremonyId: authOpt.ceremonyId,
				id: credB64,
				rawId: credB64,
				type: "public-key",
				response: {
					...buildAssertion({
						rpId: "localhost",
						privateKey: ec.privateKey,
						alg: "ES256",
						challenge: authOpt.publicKey.challenge,
						origin: localOrigin,
					}),
					userHandle: Buffer.alloc(32, 0xaa).toString("base64url"),
				},
			}),
		});
		assert.equal(wrongHandle.status, 401);

		// Register challenge cap stays 32 -> 429 (authenticated sessions).
		for (let i = 0; i < 32; i++) assert.equal((await beginReg(cookieA)).status, 200);
		const regCap = await beginReg(cookieA);
		assert.equal(regCap.status, 429);
		assert.ok(Number(regCap.headers["retry-after"]) >= 1);

		// Unauthenticated auth challenges cap per client (evicting oldest) and never lock out another client.
		const ownerOptRes = await rawRequest(`${web.url}/api/auth/passkey/options`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				"Content-Type": "application/json",
				"X-Forwarded-For": "198.51.100.10",
			},
			body: "{}",
		});
		assert.equal(ownerOptRes.status, 200);
		const ownerOpt = JSON.parse(ownerOptRes.text) as {
			ceremonyId: string;
			publicKey: { challenge: string };
		};

		const spamCeremonies: { ceremonyId: string; challenge: string }[] = [];
		for (let i = 0; i < 70; i++) {
			const res = await rawRequest(`${web.url}/api/auth/passkey/options`, {
				method: "POST",
				headers: {
					Host: localHost,
					Origin: localOrigin,
					"Content-Type": "application/json",
					"X-Forwarded-For": "203.0.113.77",
				},
				body: "{}",
			});
			assert.equal(res.status, 200);
			const parsed = JSON.parse(res.text) as {
				ceremonyId: string;
				publicKey: { challenge: string };
			};
			spamCeremonies.push({ ceremonyId: parsed.ceremonyId, challenge: parsed.publicKey.challenge });
		}
		// Spamming client's earliest challenge was evicted; its newest and the owner's challenge still verify cleanly.
		const evictedSpam = spamCeremonies[0] as { ceremonyId: string; challenge: string };
		const staleSpamVerify = await rawRequest(`${web.url}/api/auth/passkey/verify`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				"Content-Type": "application/json",
				"X-Forwarded-For": "203.0.113.77",
			},
			body: JSON.stringify({
				ceremonyId: evictedSpam.ceremonyId,
				id: credB64,
				rawId: credB64,
				type: "public-key",
				response: buildAssertion({
					privateKey: ec.privateKey,
					alg: "ES256",
					rpId: "localhost",
					challenge: evictedSpam.challenge,
					origin: localOrigin,
				}),
			}),
		});
		assert.equal(staleSpamVerify.status, 401);

		const ownerVerify = await rawRequest(`${web.url}/api/auth/passkey/verify`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				"Content-Type": "application/json",
				"X-Forwarded-For": "198.51.100.10",
			},
			body: JSON.stringify({
				ceremonyId: ownerOpt.ceremonyId,
				id: credB64,
				rawId: credB64,
				type: "public-key",
				response: buildAssertion({
					privateKey: ec.privateKey,
					alg: "ES256",
					rpId: "localhost",
					challenge: ownerOpt.publicKey.challenge,
					origin: localOrigin,
				}),
			}),
		});
		assert.equal(ownerVerify.status, 200, ownerVerify.text);

		// Filling 64 slots across 1 multi-slot client (4) + 60 single-slot clients evicts the multi-slot client's oldest.
		const heavyClient: { ceremonyId: string; challenge: string }[] = [];
		for (let i = 0; i < 4; i++) {
			const res = await rawRequest(`${web.url}/api/auth/passkey/options`, {
				method: "POST",
				headers: {
					Host: localHost,
					Origin: localOrigin,
					"Content-Type": "application/json",
					"X-Forwarded-For": "198.51.100.50",
				},
				body: "{}",
			});
			assert.equal(res.status, 200);
			const parsed = JSON.parse(res.text) as {
				ceremonyId: string;
				publicKey: { challenge: string };
			};
			heavyClient.push({ ceremonyId: parsed.ceremonyId, challenge: parsed.publicKey.challenge });
		}
		let singleSlot: { ceremonyId: string; challenge: string } | undefined;
		for (let i = 0; i < 60; i++) {
			const res = await rawRequest(`${web.url}/api/auth/passkey/options`, {
				method: "POST",
				headers: {
					Host: localHost,
					Origin: localOrigin,
					"Content-Type": "application/json",
					"X-Forwarded-For": `198.51.100.${100 + i}`,
				},
				body: "{}",
			});
			assert.equal(res.status, 200);
			if (i === 0) {
				const parsed = JSON.parse(res.text) as {
					ceremonyId: string;
					publicKey: { challenge: string };
				};
				singleSlot = { ceremonyId: parsed.ceremonyId, challenge: parsed.publicKey.challenge };
			}
		}
		const afterGlobalFull = await rawRequest(`${web.url}/api/auth/passkey/options`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				"Content-Type": "application/json",
				"X-Forwarded-For": "198.51.100.250",
			},
			body: "{}",
		});
		assert.equal(afterGlobalFull.status, 200);

		const evictedHeavy = heavyClient[0] as { ceremonyId: string; challenge: string };
		const heavyVerify = await rawRequest(`${web.url}/api/auth/passkey/verify`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				"Content-Type": "application/json",
				"X-Forwarded-For": "198.51.100.50",
			},
			body: JSON.stringify({
				ceremonyId: evictedHeavy.ceremonyId,
				id: credB64,
				rawId: credB64,
				type: "public-key",
				response: buildAssertion({
					privateKey: ec.privateKey,
					alg: "ES256",
					rpId: "localhost",
					challenge: evictedHeavy.challenge,
					origin: localOrigin,
				}),
			}),
		});
		assert.equal(heavyVerify.status, 401);

		const keptSingle = singleSlot as { ceremonyId: string; challenge: string };
		const singleVerify = await rawRequest(`${web.url}/api/auth/passkey/verify`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				"Content-Type": "application/json",
				"X-Forwarded-For": "198.51.100.100",
			},
			body: JSON.stringify({
				ceremonyId: keptSingle.ceremonyId,
				id: credB64,
				rawId: credB64,
				type: "public-key",
				response: buildAssertion({
					privateKey: ec.privateKey,
					alg: "ES256",
					rpId: "localhost",
					challenge: keptSingle.challenge,
					origin: localOrigin,
				}),
			}),
		});
		assert.equal(singleVerify.status, 200, singleVerify.text);

		// DELETE /api/passkeys/:id returns 200, second delete 404, list is empty.
		const del1 = await rawRequest(`${web.url}/api/passkeys/${savedId}`, {
			method: "DELETE",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				Cookie: cookieA,
				"Content-Type": "application/json",
			},
			body: "{}",
		});
		assert.equal(del1.status, 200, del1.text);
		const del2 = await rawRequest(`${web.url}/api/passkeys/${savedId}`, {
			method: "DELETE",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				Cookie: cookieA,
				"Content-Type": "application/json",
			},
			body: "{}",
		});
		assert.equal(del2.status, 404);
		const listAfter = await rawRequest(`${web.url}/api/passkeys`, {
			headers: { Host: localHost, Cookie: cookieA },
		});
		assert.deepEqual(JSON.parse(listAfter.text).passkeys, []);
	} finally {
		await web.close();
		await bot.close();
	}
});
