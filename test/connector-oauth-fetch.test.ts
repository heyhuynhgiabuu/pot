// The OAuth fetch (docs/app-catalog-design.md §3, PR B1): the preset's exact origins only, https only, a 3xx returned
// never followed, a deadline over the request and its body, a body cap, and a failure text that names the host and
// nothing else. No network: the resolver and the socket are injected, the seam `createWeb` has (web.ts), as
// test/web-tools.test.ts uses it; the fake stands where `guardedRequest`'s pinned request would connect.
import assert from "node:assert/strict";
import test from "node:test";
import {
	createOAuthFetch,
	OAUTH_FETCH_MAX_BODY_BYTES,
	OAUTH_FETCH_TIMEOUT_MS,
	OAuthFetchError,
} from "../src/core/connector-oauth-fetch.ts";
import type { DnsResolver, WebFetchFn } from "../src/core/web.ts";
import { CONNECTOR_PRESETS } from "../src/shared/connector-presets.ts";

const PUBLIC_DNS: DnsResolver = async () => [{ address: "93.184.216.34", family: 4 }];
/** Todoist's allowlist is the split host (connector-presets.ts `oauthOrigins`). */
const TODOIST = CONNECTOR_PRESETS.find((preset) => preset.id === "todoist")?.oauthOrigins ?? [];
assert.deepEqual(TODOIST, ["https://ai.todoist.net", "https://todoist.com"]);
const TOKEN_URL = "https://todoist.com/oauth/access_token";

/** A fetch that records every call (what reached "the socket") and answers as `answer` says. */
function fakeSocket(answer: (init: RequestInit | undefined) => Response | Promise<Response>) {
	const calls: { url: string; init: RequestInit | undefined }[] = [];
	const fetch: WebFetchFn = async (input, init) => {
		calls.push({ url: input.toString(), init });
		return answer(init);
	};
	return { calls, fetch };
}
/** A socket that never answers: it rejects only when the request's signal aborts. */
function HUNG(init: RequestInit | undefined): Promise<Response> {
	// A typed const, not `new Promise<Response>(…)`: in an expression-bodied arrow Biome prints that as a comparison.
	const pending: Promise<Response> = new Promise((_resolve, reject) => {
		init?.signal?.addEventListener("abort", () => reject(init?.signal?.reason));
	});
	return pending;
}
/** A body that starts and never ends: the deadline has to cover the read too. */
const ENDLESS_BODY = () =>
	new Response(
		new ReadableStream<Uint8Array>({
			start: (controller) => controller.enqueue(new Uint8Array(1)),
		}),
	);

/** The error `call` rejects with, asserted to be the one kind this fetch throws. */
async function refusalOf(call: Promise<Response>): Promise<OAuthFetchError> {
	try {
		await call;
	} catch (error) {
		assert.ok(error instanceof OAuthFetchError, String(error));
		return error;
	}
	throw new assert.AssertionError({ message: "the request was not refused" });
}

test("an allowed origin is reached with a header record, a string body and redirect manual; the answer is a Response", async () => {
	const { calls, fetch } = fakeSocket(() => new Response('{"issuer":"https://todoist.com"}'));
	const oauthFetch = createOAuthFetch(TODOIST, { fetch, resolveDns: PUBLIC_DNS });
	// pi-mcp's token request (oauth/flow.js:97-113): a URL, a Headers object, a URLSearchParams body, its content type set.
	const response = await oauthFetch(new URL(TOKEN_URL), {
		method: "POST",
		headers: new Headers({
			Accept: "application/json",
			"content-type": "application/x-www-form-urlencoded",
		}),
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code: "the-code",
			code_verifier: "the-verifier",
		}),
	});
	assert.deepEqual(await response.json(), { issuer: "https://todoist.com" });
	const [call] = calls;
	assert.equal(call?.url, TOKEN_URL);
	assert.equal(call?.init?.method, "POST");
	assert.deepEqual(call?.init?.headers, {
		accept: "application/json",
		"content-type": "application/x-www-form-urlencoded",
	});
	assert.equal(
		call?.init?.body,
		"grant_type=authorization_code&code=the-code&code_verifier=the-verifier",
	);
	assert.equal(call?.init?.redirect, "manual");
	assert.ok(call?.init?.signal instanceof AbortSignal);
	// The split host: the resource's origin is allowed too, as a GET with a record of headers and no body.
	const metadata = await oauthFetch(
		new URL("https://ai.todoist.net/.well-known/oauth-protected-resource"),
		{
			headers: { Accept: "application/json" },
		},
	);
	assert.equal(await metadata.text(), '{"issuer":"https://todoist.com"}');
	assert.equal(calls[1]?.init?.body, undefined);
});

test("another origin, http, an IP literal and a private DNS answer are refused: nothing is sent, a refused host is never looked up", async () => {
	const { calls, fetch } = fakeSocket(() => new Response("never"));
	const lookedUp: string[] = [];
	const oauthFetch = createOAuthFetch(TODOIST, {
		fetch,
		resolveDns: async (host) => {
			lookedUp.push(host);
			return [{ address: "10.0.0.5", family: 4 }];
		},
	});
	for (const [url, refused] of [
		["https://evil.example/oauth/token?code=SECRET", "evil.example: refused, its origin"],
		["https://todoist.com.evil.example/token", "todoist.com.evil.example: refused, its origin"],
		["https://todoist.com:8443/token", "todoist.com:8443: refused, its origin"],
		["http://todoist.com/oauth/access_token", "todoist.com: refused, https is required"],
		["https://127.0.0.1/token", "127.0.0.1: refused, its origin"],
		["https://[::1]/token", "[::1]: refused, its origin"],
	]) {
		const error = await refusalOf(oauthFetch(url));
		assert.ok(error.message.includes(`OAuth request to ${refused}`), error.message);
		assert.equal(error.message.includes("SECRET"), false);
	}
	assert.deepEqual(lookedUp, []);
	// An allowed host whose DNS answer is private: the address guard refuses it before a connection.
	const guarded = await refusalOf(oauthFetch(`${TOKEN_URL}?code=SECRET`));
	assert.equal(
		guarded.message,
		"OAuth request to todoist.com: refused by the address guard: a private, loopback or local address, or no public answer",
	);
	assert.deepEqual(lookedUp, ["todoist.com"]);
	// A method or body pi-mcp never sends is refused too.
	await assert.rejects(
		oauthFetch("https://todoist.com/x", { method: "DELETE" }),
		/only GET and POST/,
	);
	await assert.rejects(
		oauthFetch("https://todoist.com/x", { method: "POST", body: new Uint8Array(4) }),
		/the body must be a string or URLSearchParams/,
	);
	assert.deepEqual(calls, []);
});

test("a 302 is returned as the response and never followed", async () => {
	const { calls, fetch } = fakeSocket(
		() => new Response(null, { status: 302, headers: { location: "https://other.example/next" } }),
	);
	const oauthFetch = createOAuthFetch(TODOIST, { fetch, resolveDns: PUBLIC_DNS });
	const response = await oauthFetch(new URL(TOKEN_URL), {
		method: "POST",
		body: "grant_type=authorization_code",
	});
	assert.equal(response.status, 302);
	assert.equal(response.headers.get("location"), "https://other.example/next");
	assert.equal(await response.text(), "");
	assert.equal(calls.length, 1);
});

test("a deadline cuts off a socket that never answers and a body that never ends, naming the host only", async () => {
	const hung = fakeSocket(HUNG);
	const slow = (answer: typeof HUNG | typeof ENDLESS_BODY) =>
		createOAuthFetch(TODOIST, {
			fetch: fakeSocket(answer).fetch,
			resolveDns: PUBLIC_DNS,
			timeoutMs: 30,
		});
	for (const [candidate, url] of [
		[slow(HUNG), `${TOKEN_URL}?code=SECRET`],
		[slow(ENDLESS_BODY), "https://todoist.com/token"],
	] as const) {
		const started = Date.now();
		const error = await refusalOf(candidate(url));
		assert.equal(error.message, "OAuth request to todoist.com: timed out after 30 ms");
		assert.ok(Date.now() - started < 5_000);
	}
	// The caller's own signal is reported as an abort; the defaults are the named numbers.
	const aborted = await refusalOf(
		createOAuthFetch(TODOIST, { fetch: hung.fetch, resolveDns: PUBLIC_DNS })(
			"https://todoist.com/x",
			{
				signal: AbortSignal.abort(),
			},
		),
	);
	assert.match(aborted.message, /todoist\.com: was aborted/);
	assert.equal(OAUTH_FETCH_TIMEOUT_MS, 15_000);
	assert.equal(OAUTH_FETCH_MAX_BODY_BYTES, 64 * 1024);
});

test("a body over the cap is refused; one at the cap is returned", async () => {
	const sized = (maxBodyBytes: number, bytes: number) =>
		createOAuthFetch(TODOIST, {
			fetch: fakeSocket(() => new Response("x".repeat(bytes))).fetch,
			resolveDns: PUBLIC_DNS,
			maxBodyBytes,
		});
	const refused = await refusalOf(sized(64, 65)("https://todoist.com/token"));
	assert.equal(
		refused.message,
		"OAuth request to todoist.com: refused, the response body is larger than 64 bytes",
	);
	assert.equal(await (await sized(64, 64)("https://todoist.com/token")).text(), "x".repeat(64));
	await assert.rejects(
		sized(OAUTH_FETCH_MAX_BODY_BYTES, OAUTH_FETCH_MAX_BODY_BYTES + 1)("https://todoist.com/token"),
		/larger than 65536 bytes/,
	);
});

test("no failure text carries a query string, a body, a code or a token from the request or the transport", async () => {
	const CODE = "CANARY-code-9f3a";
	const { fetch } = fakeSocket((init) => {
		throw new Error(
			`upstream failed with body ${String(init?.body)} and header ${JSON.stringify(init?.headers)}`,
		);
	});
	const oauthFetch = createOAuthFetch(TODOIST, { fetch, resolveDns: PUBLIC_DNS });
	const error = await refusalOf(
		oauthFetch(`${TOKEN_URL}?code=${CODE}&client_id=CLIENT-CANARY`, {
			method: "POST",
			headers: { authorization: `Basic ${CODE}` },
			body: `refresh_token=${CODE}`,
		}),
	);
	assert.equal(
		error.message,
		"OAuth request to todoist.com: failed, the connection did not complete",
	);
	for (const part of [
		CODE,
		"CLIENT-CANARY",
		"code=",
		"refresh_token",
		"oauth/access_token",
		"?",
		"Basic",
	])
		assert.equal(error.message.includes(part), false, part);
});
