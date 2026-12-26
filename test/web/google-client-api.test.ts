// The Google setup routes over REAL HTTP (docs/google-design.md §5, D2/D6, M10 Google slice B): the owner's one Google
// client — two fields, or the JSON Google's "client created" dialog downloads — the one setup check behind Test connection,
// and the four apps' sign-in as `static-oauth` apps. Against the fake issuer of test/helpers/fake-google-issuer.ts, with a
// local fake MCP server on each Google host's place, and no network beyond loopback.
//
// The server answers on plain http on 127.0.0.1, so a request that must look like it came through the owner's secure address
// carries `Host: bot.example.com` AND `Origin: https://bot.example.com` (which `checkOrigin` accepts: same host, https
// scheme, an allowed name — `allowedHosts`). That is also what makes the address pre-check pass: the request's own origin is
// https under a public name, the only shape Google accepts (§5, D5).
//
// Pins: no answer ever carries the client secret or a token; a bad paste leaves the saved client and its grants alone; a
// Desktop (installed) client and a file missing a redirect URI are refused in plain words; a changed client disconnects the
// four apps; the check reads the request's own address; Connect without a client says "Set up Google first" and starts
// nothing; Google's `error=access_denied` is the owner pressing Cancel; and each app's callback path is the shell.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, mock, test } from "node:test";
import { buildUi } from "../../scripts/build-ui.ts";
import { createBot } from "../../src/core/bots.ts";
import { DEFAULT_ACCOUNT } from "../../src/core/connector-vault.ts";
import { CONNECTOR_PRESETS } from "../../src/shared/connector-presets.ts";
import {
	GOOGLE_CANCEL_TEXT,
	GOOGLE_CLIENT_MISSING_TEXT,
	GOOGLE_INVALID_CLIENT_TEXT,
} from "../../src/shared/google-errors.ts";
import { HTML_CSP } from "../../src/web/page.ts";
import { GoogleIssuer, googleTestMetadata, PUBLIC_DNS } from "../helpers/fake-google-issuer.ts";
import { type FakeMcpServer, startFakeMcpServer } from "../helpers/fake-mcp-server.ts";
import { type Harnessed, type Reply, tempDir, withServer } from "./helpers.ts";

const PUBLIC_HOST = "bot.example.com";
const SECURE = `https://${PUBLIC_HOST}`;
const CLIENT_ID = "1234-owner.apps.googleusercontent.com";
const CLIENT_SECRET = "CANARY-SECRET-do-not-print-9f3a";
/** A second client, to prove a replaced id disconnects the apps. */
const OTHER_ID = "9876-other.apps.googleusercontent.com";
const OTHER_SECRET = "CANARY-OTHER-do-not-print-1b2c";

/** The four apps this slice ships, in the catalog's order (docs/google-design.md D1/D3). */
const GOOGLE_IDS: readonly string[] = ["gmail", "google-calendar", "google-drive", "google-sheets"];
/** Each app's MCP host: the transport's own origin gate (`connector-auth.ts`) confines its fetch to it. */
const MCP_HOSTS: Record<string, string> = {
	gmail: "https://gmailmcp.googleapis.com",
	"google-calendar": "https://calendarmcp.googleapis.com",
	"google-drive": "https://drivemcp.googleapis.com",
	"google-sheets": "https://sheetsmcp.googleapis.com",
};

let uiDir = "";
before(async () => {
	uiDir = mkdtempSync(path.join(os.tmpdir(), "pibot-google-client-ui-"));
	await buildUi(uiDir);
});
after(() => rmSync(uiDir, { recursive: true, force: true }));

type Rig = {
	h: Harnessed;
	issuer: GoogleIssuer;
	mcp: FakeMcpServer;
	/** Every MCP request's origin, in order (the one-origin-per-app rule). */
	mcpOrigins: string[];
	/** Every response and stderr line this test produced, for the canary. */
	seen: string[];
	/** `GET /api/connectors/google-client`, over the owner's secure address. */
	client(): Promise<Reply>;
	/** A request over the owner's secure address (`Host` and `Origin` both the public name). */
	secure(method: string, p: string, options?: Parameters<Harnessed["request"]>[2]): Promise<Reply>;
	/** Remember a reply for the canary and return it. */
	keep(reply: Reply): Reply;
};

/** The tools the fake MCP server advertises on every Google host: two reads, one catalog-unlisted read, one write. */
const GOOGLE_TOOLS = [
	{
		name: "get_thread",
		description: "Read one mail thread.",
		inputSchema: { type: "object", properties: {} },
		annotations: { readOnlyHint: true, openWorldHint: false },
	},
	{
		name: "send_message",
		description: "Send a mail.",
		inputSchema: { type: "object", properties: {} },
		annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
	},
	{
		name: "list_filters",
		description: "List the owner's mail rules.",
		inputSchema: { type: "object", properties: {} },
		annotations: { readOnlyHint: true, openWorldHint: false },
	},
];

async function withGoogle(
	run: (rig: Rig) => Promise<void>,
	options: { withClient?: boolean } = {},
): Promise<void> {
	const issuer = new GoogleIssuer();
	issuer.client = { id: CLIENT_ID, secret: CLIENT_SECRET };
	const mcp = await startFakeMcpServer({ accepted: [], tools: GOOGLE_TOOLS });
	const mcpOrigins: string[] = [];
	issuer.onToken = (access) => mcp.accepted.push(access);
	/** Every answer and every stderr line this test produced: the canary is searched for in all of them at the end. */
	const seen: string[] = [];
	const spy = mock.method(process.stderr, "write", (chunk: unknown) => {
		seen.push(String(chunk));
		return true;
	});
	try {
		await withServer(
			async (h) => {
				const secure = (
					method: string,
					p: string,
					requestOptions: Parameters<Harnessed["request"]>[2] = {},
				): Promise<Reply> =>
					h.request(method, p, {
						...requestOptions,
						headers: {
							Host: PUBLIC_HOST,
							Origin: SECURE,
							...(requestOptions.headers ?? {}),
						},
					});
				const keep = (reply: Reply): Reply => {
					seen.push(reply.text);
					for (const value of Object.values(reply.headers))
						if (value !== undefined) seen.push(String(value));
					return reply;
				};
				const rig: Rig = {
					h,
					issuer,
					mcp,
					mcpOrigins,
					seen,
					client: async () => keep(await secure("GET", "/api/connectors/google-client")),
					secure: async (method, p, requestOptions) =>
						keep(await secure(method, p, requestOptions)),
					keep,
				};
				if (options.withClient !== false)
					await h.bot.connectors.vault.writeGoogleClient({
						clientId: CLIENT_ID,
						clientSecret: CLIENT_SECRET,
					});
				await run(rig);
			},
			{
				uiDir,
				allowedHosts: [PUBLIC_HOST, "10.1.2.3", "pibot.local"],
				connectors: {
					metadata: googleTestMetadata,
					oauthFetch: { fetch: issuer.socket, resolveDns: PUBLIC_DNS },
					fetch: async (input: string | URL | Request, init?: RequestInit) => {
						const url = new URL(String(input));
						mcpOrigins.push(url.origin);
						return fetch(mcp.url, init);
					},
				},
			},
		);
	} finally {
		issuer.releaseAll();
		spy.mock.restore();
		await mcp.close();
	}
}

/** A client FILE as Google's "client created" dialog downloads it (§5, §8), with `redirectUris` as given. */
function clientFile(
	redirectUris: readonly string[] | undefined,
	client: { id: string; secret: string } = { id: CLIENT_ID, secret: CLIENT_SECRET },
): Record<string, unknown> {
	return {
		web: {
			client_id: client.id,
			project_id: "personal-mode-app",
			auth_uri: "https://accounts.google.com/o/oauth2/auth",
			token_uri: "https://oauth2.googleapis.com/token",
			auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs",
			client_secret: client.secret,
			...(redirectUris === undefined ? {} : { redirect_uris: [...redirectUris] }),
		},
	};
}

/** The four redirect URIs this install needs, on the owner's own address (§5 step 2). */
const NEEDED = GOOGLE_IDS.map((id) => `${SECURE}/api/connectors/oauth/callback/${id}`);

test("GET: the session, then a missing client, and never a secret", async () => {
	await withGoogle(
		async (r) => {
			const anon = await r.h.request("GET", "/api/connectors/google-client", { cookie: false });
			assert.equal(anon.status, 401);
			const missing = await r.client();
			assert.equal(missing.status, 200);
			assert.deepEqual(missing.json, { state: "missing" });
		},
		{ withClient: false },
	);
});

test("PUT the two fields: saved, answered as the id and the last 4 characters, and never the secret", async () => {
	await withGoogle(
		async (r) => {
			const saved = await r.secure("PUT", "/api/connectors/google-client", {
				body: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
			});
			assert.equal(saved.status, 200, saved.text);
			assert.deepEqual(saved.json, {
				state: "present",
				clientId: CLIENT_ID,
				secretLast4: "9f3a",
				// A first client is a change from no client at all, so it invalidates the four apps' grants (there were none).
				disconnected: [...GOOGLE_IDS],
			});
			assert.equal(r.seen.join("\n").includes(CLIENT_SECRET), false, "no answer, no log");
			// The vault holds it (its one key), and the GET answer is the same view.
			assert.equal((await r.h.bot.connectors.vault.readGoogleClient()).state, "present");
			const client = await r.client();
			assert.deepEqual(client.json, {
				state: "present",
				clientId: CLIENT_ID,
				secretLast4: "9f3a",
			});
			// Strict bodies: an unknown field, a missing value, a value that is not a string.
			for (const body of [
				{ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, extra: 1 },
				{ clientId: CLIENT_ID },
				{ clientId: 12, clientSecret: CLIENT_SECRET },
				{ clientId: "  ", clientSecret: CLIENT_SECRET },
			]) {
				const refused = await r.secure("PUT", "/api/connectors/google-client", { body });
				assert.equal(refused.status, 400, refused.text);
				assert.equal(refused.text.includes(CLIENT_SECRET), false, "no value is echoed");
			}
			// A body over the route's limit is a 413, before anything is read as a client.
			const huge = await r.secure("PUT", "/api/connectors/google-client", {
				raw: JSON.stringify({ clientId: "x".repeat(20_000), clientSecret: CLIENT_SECRET }),
			});
			assert.equal(huge.status, 413, huge.text);
			assert.equal(
				(r.seen.join("\n").match(new RegExp(CLIENT_SECRET, "g")) ?? []).length,
				0,
				"the canary is in no response, header or stderr line",
			);
		},
		{ withClient: false },
	);
});

test("PUT the downloaded file: only id and secret are kept, and its other fields are never stored", async () => {
	await withGoogle(
		async (r) => {
			const saved = await r.secure("PUT", "/api/connectors/google-client", {
				body: clientFile(NEEDED),
			});
			assert.equal(saved.status, 200, saved.text);
			assert.deepEqual(saved.json, {
				state: "present",
				clientId: CLIENT_ID,
				secretLast4: "9f3a",
				disconnected: [...GOOGLE_IDS],
			});
			const vault = readFileSync(path.join(r.h.dataDir, "state", "vault.json"), "utf8");
			assert.equal(vault.includes(CLIENT_SECRET), true, "the secret is stored (D6)");
			// The file's own fields are dropped: the client is exactly the id and the secret inside its entry.
			const entry = JSON.parse(vault) as Record<string, { key?: string } | undefined>;
			const stored = JSON.parse(entry["google-client"]?.key ?? "{}") as Record<string, unknown>;
			assert.deepEqual(Object.keys(stored).sort(), ["clientId", "clientSecret"]);
			for (const field of ["project_id", "auth_uri", "token_uri", "redirect_uris", "auth_provider"])
				assert.equal(r.seen.join("\n").includes(field), false, `${field} never leaves the parse`);
			// Review: `redirect_uris` are compared by EXACT equality, as Google compares them. A trailing "/" is another
			// address to Google, so accepting it is how an owner ends at `redirect_uri_mismatch` with no way back (§5); the
			// file is refused here, naming the four addresses Google must hold, and nothing is stored.
			const slashed = await r.secure("PUT", "/api/connectors/google-client", {
				body: clientFile(NEEDED.map((one) => `${one}/`)),
			});
			assert.equal(slashed.status, 400, slashed.text);
			assert.equal(slashed.json.error, `Add these addresses in Google: ${NEEDED.join(", ")}`);
			// The first, exact file is the one still saved (a refused file writes nothing).
			assert.equal((await r.client()).json.clientId, CLIENT_ID);
		},
		{ withClient: false },
	);
});

test("PUT refuses a Desktop client and a file missing a redirect URI, naming the address to add — and stores nothing", async () => {
	await withGoogle(
		async (r) => {
			// An `installed` (Desktop app) client signs in over a loopback port pi-bot does not have (§5, D5).
			const desktop = await r.secure("PUT", "/api/connectors/google-client", {
				body: {
					installed: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uris: [] },
				},
			});
			assert.equal(desktop.status, 400, desktop.text);
			assert.match(desktop.json.error, /Desktop app client/);
			assert.match(desktop.json.error, /Web application/);
			assert.equal(desktop.text.includes(CLIENT_SECRET), false);

			// A file that lists three of the four: the missing one is named, in §5's words.
			const three = NEEDED.slice(0, 3);
			const short = await r.secure("PUT", "/api/connectors/google-client", {
				body: clientFile(three),
			});
			assert.equal(short.status, 400, short.text);
			assert.equal(
				short.json.error,
				`Add this address in Google: ${NEEDED[3]}`,
				"the exact address Google must have",
			);
			// None at all: all four are named, one message.
			const none = await r.secure("PUT", "/api/connectors/google-client", {
				body: clientFile(undefined),
			});
			assert.equal(none.status, 400, none.text);
			assert.equal(none.json.error, `Add these addresses in Google: ${NEEDED.join(", ")}`);
			// Shapes that are not a client file at all.
			for (const body of [
				{ web: [] },
				{ web: { client_id: CLIENT_ID } },
				{ web: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uris: "x" } },
				{ web: clientFile(NEEDED).web, other: 1 },
			]) {
				const refused = await r.secure("PUT", "/api/connectors/google-client", { body });
				assert.equal(refused.status, 400, JSON.stringify(body));
			}
			// Nothing was stored by any of them.
			assert.deepEqual((await r.client()).json, { state: "missing" });
			assert.equal(
				(r.seen.join("\n").match(new RegExp(CLIENT_SECRET, "g")) ?? []).length,
				0,
				"no refusal quotes the secret",
			);
		},
		{ withClient: false },
	);
});

test("PUT of a client file over an address Google would refuse (an IP, a private name) is a 400 in pi-bot's own words", async () => {
	await withGoogle(
		async (r) => {
			// D5: Google accepts no redirect URI on a raw IP or a private name, so the file is refused HERE, with the sentence
			// every sign-in path uses — not accepted and handed back by Google as `redirect_uri_mismatch`.
			for (const host of ["10.1.2.3", "pibot.local"]) {
				const origin = `https://${host}`;
				const onHost = NEEDED.map((one) => `${origin}${new URL(one).pathname}`);
				const refused = await r.h.request("PUT", "/api/connectors/google-client", {
					body: clientFile(onHost),
					headers: { Host: host, Origin: origin },
				});
				assert.equal(refused.status, 400, refused.text);
				assert.equal(
					refused.json.error,
					`Google only signs in to an https address with a public name. Yours is ${origin}.`,
					host,
				);
			}
			// Plain http is the catalog's own rule: "not available here", as the sign-in path says it.
			const http = await r.h.request("PUT", "/api/connectors/google-client", {
				body: clientFile(NEEDED.map((one) => `http${one.slice(5)}`)),
				headers: { Host: PUBLIC_HOST, Origin: `http://${PUBLIC_HOST}` },
			});
			assert.equal(http.status, 400, http.text);
			assert.match(http.json.error, /App sign-in isn't available here/);
			// Nothing was stored, and no value was echoed.
			assert.deepEqual((await r.client()).json, { state: "missing" });
			assert.equal(r.seen.join("\n").includes(CLIENT_SECRET), false);
		},
		{ withClient: false },
	);
});

test("POST check takes no body field, and refuses one like every other route", async () => {
	await withGoogle(async (r) => {
		// Review: an unknown field is a 400, not a silent check of a request whose meaning would have to be guessed.
		const refused = await r.secure("POST", "/api/connectors/google-client/check", {
			body: { origin: "https://evil.example" },
		});
		assert.equal(refused.status, 400, refused.text);
		assert.match(refused.json.error, /unknown field/);
		// An empty body is the route's own: the check reads the REQUEST's address, never a field.
		const checked = await r.secure("POST", "/api/connectors/google-client/check", { body: {} });
		assert.equal(checked.status, 200, checked.text);
		assert.equal(checked.json.steps.find((s: { id: string }) => s.id === "address").ok, true);
	});
});

test("a bad paste disconnects nothing: the saved client and the four grants stay, and the apps stay ready", async () => {
	await withGoogle(async (r) => {
		// A bot uses Gmail, and the app is signed in: the state a wrong paste must not destroy.
		const { conversation } = await createBot(r.h.bot.harness, { slug: "alpha", role: "A." });
		assert.ok(conversation);
		const started = await r.secure("POST", "/api/connectors/oauth/start", {
			body: { presetId: "gmail" },
		});
		assert.equal(started.json.kind, "redirect", started.text);
		r.issuer.challenge(started.json.authorizeUrl);
		const state = new URL(started.json.authorizeUrl).searchParams.get("state") as string;
		const done = await r.secure("POST", "/api/connectors/oauth/finish", {
			body: { presetId: "gmail", state, code: "good-code", iss: "https://accounts.google.com" },
		});
		assert.deepEqual(done.json, { kind: "connected" }, done.text);
		const enabled = await r.h.request("PATCH", "/api/bots/alpha", {
			body: { connectors: [{ server: "app-gmail", tools: {} }] },
		});
		assert.equal(enabled.status, 200, enabled.text);
		assert.equal(enabled.json.bot.connectors[0].status, "ready", enabled.text);
		const grantBefore = await r.h.bot.connectors.vault.readOAuth("app-gmail", DEFAULT_ACCOUNT);
		assert.equal(grantBefore.state, "present");

		// Every kind of bad paste the route can refuse, and never a disconnect.
		const bad: Record<string, unknown>[] = [
			{ clientId: CLIENT_ID, clientSecret: "has a space" },
			{ clientId: CLIENT_ID },
			{ installed: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET } },
			clientFile(NEEDED.slice(0, 2)),
		];
		for (const body of bad) {
			const refused = await r.secure("PUT", "/api/connectors/google-client", { body });
			assert.equal(refused.status, 400, JSON.stringify(body));
			assert.equal(
				(await r.h.bot.connectors.vault.readOAuth("app-gmail", DEFAULT_ACCOUNT)).state,
				"present",
				"the grant survives a refused paste",
			);
			assert.equal((await r.client()).json.clientId, CLIENT_ID);
		}
		const status = (await r.h.get("/api/bots")).json.bots.find(
			(bot: { slug: string }) => bot.slug === "alpha",
		).connectors[0];
		assert.equal(status.status, "ready", "the bot's app was never disconnected");
		assert.equal(r.issuer.tokenCalls.length, 1, "nothing reached Google after the refusals");
	});
});

test("a changed client id disconnects the four apps; the same id with a new secret keeps them", async () => {
	await withGoogle(async (r) => {
		const grant = (id: string) => r.h.bot.connectors.vault.readOAuth(`app-${id}`, DEFAULT_ACCOUNT);
		for (const id of GOOGLE_IDS) {
			const started = await r.secure("POST", "/api/connectors/oauth/start", {
				body: { presetId: id },
			});
			assert.equal(started.json.kind, "redirect", `${id}: ${started.text}`);
			r.issuer.challenge(started.json.authorizeUrl);
			const state = new URL(started.json.authorizeUrl).searchParams.get("state") as string;
			const done = await r.secure("POST", "/api/connectors/oauth/finish", {
				body: { presetId: id, state, code: "good-code" },
			});
			assert.deepEqual(done.json, { kind: "connected" }, `${id}: ${done.text}`);
		}
		const listed = await r.client();
		assert.deepEqual(
			(await r.h.get("/api/connectors/servers")).json.presets
				.filter((one: { id: string }) => GOOGLE_IDS.includes(one.id))
				.map((one: { id: string; connected: boolean }) => [one.id, one.connected]),
			GOOGLE_IDS.map((id) => [id, true]),
		);
		assert.equal(listed.json.state, "present");

		// The SAME id, a rotated secret: the tokens belong to the same client, so the grants stay and nothing is disconnected.
		const rotated = await r.secure("PUT", "/api/connectors/google-client", {
			body: { clientId: CLIENT_ID, clientSecret: "rotated-secret-77aa" },
		});
		assert.equal(rotated.status, 200, rotated.text);
		assert.deepEqual(rotated.json.disconnected, []);
		assert.deepEqual(rotated.json.secretLast4, "77aa");
		for (const id of GOOGLE_IDS) assert.equal((await grant(id)).state, "present", id);

		// A DIFFERENT id: the refresh tokens belong to the old client (D6, §5), so all four are disconnected.
		const changed = await r.secure("PUT", "/api/connectors/google-client", {
			body: { clientId: OTHER_ID, clientSecret: OTHER_SECRET },
		});
		assert.equal(changed.status, 200, changed.text);
		assert.deepEqual([...changed.json.disconnected].sort(), [...GOOGLE_IDS].sort());
		assert.equal(changed.json.clientId, OTHER_ID);
		for (const id of GOOGLE_IDS) assert.equal((await grant(id)).state, "missing", id);
		const vault = readFileSync(path.join(r.h.dataDir, "state", "vault.json"), "utf8");
		assert.equal(vault.includes(CLIENT_SECRET), false, "the old client is gone from the vault");
		assert.equal(
			(await r.h.get("/api/connectors/servers")).json.presets
				.filter((one: { id: string }) => GOOGLE_IDS.includes(one.id))
				.some((one: { connected: boolean }) => one.connected),
			false,
			"the catalog says not connected",
		);
		assert.equal(r.seen.join("\n").includes(OTHER_SECRET), false);
	});
});

test("a client change rebuilds the bots that use the apps, in the SAME turn: a changed id shows Reconnect and a clear shows 'set up again'", async () => {
	await withGoogle(async (r) => {
		// A bot uses Gmail and the app is signed in: the one state where a client change must reach a bot's status.
		const { conversation } = await createBot(r.h.bot.harness, { slug: "alpha", role: "A." });
		assert.ok(conversation);
		const started = await r.secure("POST", "/api/connectors/oauth/start", {
			body: { presetId: "gmail" },
		});
		assert.equal(started.json.kind, "redirect", started.text);
		r.issuer.challenge(started.json.authorizeUrl);
		const state = new URL(started.json.authorizeUrl).searchParams.get("state") as string;
		const done = await r.secure("POST", "/api/connectors/oauth/finish", {
			body: { presetId: "gmail", state, code: "good-code", iss: "https://accounts.google.com" },
		});
		assert.deepEqual(done.json, { kind: "connected" }, done.text);
		const enabled = await r.h.request("PATCH", "/api/bots/alpha", {
			body: { connectors: [{ server: "app-gmail", tools: {} }] },
		});
		assert.equal(enabled.status, 200, enabled.text);
		assert.equal(enabled.json.bot.connectors[0].status, "ready", enabled.text);
		const status = async () =>
			(await r.h.get("/api/bots")).json.bots.find((bot: { slug: string }) => bot.slug === "alpha")
				.connectors[0].status;

		// A DIFFERENT client id: the grant is gone, so the bot's app needs a sign-in again — and it says so at once, without
		// waiting for a read that would open a client under a grant nobody has (review: the rebuild is part of the save).
		const changed = await r.secure("PUT", "/api/connectors/google-client", {
			body: { clientId: OTHER_ID, clientSecret: OTHER_SECRET },
		});
		assert.equal(changed.status, 200, changed.text);
		assert.equal(await status(), "reconnect", "a changed client id reaches the bot's status");

		// DELETE: no client at all, so the app is "set up Google again", never a sign-in the owner cannot complete (§5, D6).
		const cleared = await r.secure("DELETE", "/api/connectors/google-client");
		assert.equal(cleared.status, 200, cleared.text);
		assert.equal(await status(), "needs-setup", "a cleared client reaches the bot's status");
	});
});

test("DELETE clears the client and disconnects the four apps", async () => {
	await withGoogle(async (r) => {
		const started = await r.secure("POST", "/api/connectors/oauth/start", {
			body: { presetId: "google-drive" },
		});
		assert.equal(started.json.kind, "redirect", started.text);
		r.issuer.challenge(started.json.authorizeUrl);
		const state = new URL(started.json.authorizeUrl).searchParams.get("state") as string;
		await r.secure("POST", "/api/connectors/oauth/finish", {
			body: { presetId: "google-drive", state, code: "good-code" },
		});
		const cleared = await r.secure("DELETE", "/api/connectors/google-client");
		assert.equal(cleared.status, 200, cleared.text);
		assert.deepEqual(cleared.json, { state: "missing", disconnected: [...GOOGLE_IDS] });
		assert.equal((await r.h.bot.connectors.vault.readGoogleClient()).state, "missing");
		assert.equal(
			(await r.h.bot.connectors.vault.readOAuth("app-google-drive", DEFAULT_ACCOUNT)).state,
			"missing",
		);
		// Idempotent: a second clear is a 200 with the same answers and nothing to disconnect again.
		assert.deepEqual((await r.secure("DELETE", "/api/connectors/google-client")).json, {
			state: "missing",
			disconnected: [...GOOGLE_IDS],
		});
		// The CSRF guard is the router's, as for every mutation.
		assert.equal(
			(
				await r.h.request("DELETE", "/api/connectors/google-client", {
					headers: { Origin: "https://evil.example" },
				})
			).status,
			403,
		);
	});
});

test("POST check: the server's own address, every step, and never a secret or a token", async () => {
	await withGoogle(async (r) => {
		const checked = await r.secure("POST", "/api/connectors/google-client/check", { body: {} });
		assert.equal(checked.status, 200, checked.text);
		// The address step is the request's own (https, a public name): it passes.
		assert.deepEqual(
			checked.json.steps.map((step: { id: string; title: string; ok: boolean }) => [
				step.id,
				step.title,
				step.ok,
			]),
			[
				["address", "Your address", true],
				["client", "Your Google client", true],
				...GOOGLE_IDS.map((id) => [
					"app",
					CONNECTOR_PRESETS.find((one) => one.id === id)?.label,
					false,
				]),
			],
		);
		// No app has signed in yet, so each app step says to sign in, and the whole check is not ok.
		assert.equal(checked.json.ok, false);
		for (const step of checked.json.steps)
			if (step.id === "app") assert.match(step.fix, /^Sign in to .* in Connect apps\.$/);
		// A plain-http / IP address is exactly what the address step refuses, in §5's sentence.
		const loopback = await r.h.request("POST", "/api/connectors/google-client/check", {
			body: {},
		});
		assert.equal(loopback.status, 200, loopback.text);
		assert.equal(loopback.json.steps.find((s: { id: string }) => s.id === "address").ok, false);
		assert.match(
			loopback.json.steps.find((s: { id: string }) => s.id === "address").fix,
			/Google only signs in to an https address with a public name/,
		);
		// The whole answer, and every response before it, is free of the secret and of a token.
		const all = r.seen.join("\n");
		assert.equal(all.includes(CLIENT_SECRET), false);
		assert.equal(all.includes("access-"), false);
	});
});

test("Connect with no saved client says 'Set up Google first' and starts nothing", async () => {
	await withGoogle(
		async (r) => {
			for (const id of GOOGLE_IDS) {
				const started = await r.secure("POST", "/api/connectors/oauth/start", {
					body: { presetId: id },
				});
				assert.equal(started.status, 200, started.text);
				assert.deepEqual(
					started.json,
					{ kind: "failed", reason: "client", message: GOOGLE_CLIENT_MISSING_TEXT },
					id,
				);
			}
			assert.equal(r.issuer.tokenCalls.length, 0);
			assert.deepEqual(r.issuer.unexpected, [], "no discovery, no registration");
			assert.deepEqual(r.mcpOrigins, [], "and no MCP request");
		},
		{ withClient: false },
	);
});

test("Connect over plain http, and over an https name Google would refuse, is 'not available here' with pi-bot's words", async () => {
	await withGoogle(async (r) => {
		// Plain http, even on an allowed name: the catalog's own rule (D5, as Todoist).
		const http = await r.h.request("POST", "/api/connectors/oauth/start", {
			body: { presetId: "gmail" },
			headers: { Host: PUBLIC_HOST, Origin: `http://${PUBLIC_HOST}` },
		});
		assert.deepEqual(http.json, { kind: "unavailable" }, http.text);
		// https, but on an address Google refuses: an IP literal, then a private name (both allowed Host names to this server,
		// so the refusal under test is the address pre-check's, not the router's).
		for (const host of ["10.1.2.3", "pibot.local"]) {
			const origin = `https://${host}`;
			const refused = await r.h.request("POST", "/api/connectors/oauth/start", {
				body: { presetId: "gmail" },
				headers: { Host: host, Origin: origin },
			});
			assert.equal(refused.status, 200, refused.text);
			assert.equal(refused.json.kind, "unavailable");
			assert.equal(
				refused.json.message,
				`Google only signs in to an https address with a public name. Yours is ${origin}.`,
			);
		}
		assert.equal(r.issuer.tokenCalls.length, 0);
		assert.deepEqual(r.mcpOrigins, []);
	});
});

test("each app signs in over its own callback path; a bot then sees only that app's readTools as reads", async () => {
	await withGoogle(async (r) => {
		for (const id of GOOGLE_IDS) {
			// The callback is the app shell without a cookie, one whole path per app (`static.ts` OAUTH_CALLBACK_FILES).
			const shell = await r.h.request(
				"GET",
				`/api/connectors/oauth/callback/${id}?code=S&state=T`,
				{
					cookie: false,
				},
			);
			assert.equal(shell.status, 200, `${id}: ${shell.text}`);
			assert.match(String(shell.headers["content-type"]), /^text\/html/, id);
			assert.equal(shell.headers["content-security-policy"], HTML_CSP, id);
			assert.match(shell.text, /<script[^>]*src="\/app\.js"/, id);
			// Start: Google's authorize page, the owner's client, the app's scope and its own redirect.
			const started = await r.secure("POST", "/api/connectors/oauth/start", {
				body: { presetId: id },
			});
			assert.equal(started.json.kind, "redirect", `${id}: ${started.text}`);
			const url = new URL(started.json.authorizeUrl);
			assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
			assert.equal(url.searchParams.get("client_id"), CLIENT_ID);
			assert.equal(
				url.searchParams.get("redirect_uri"),
				`${SECURE}/api/connectors/oauth/callback/${id}`,
			);
			const preset = CONNECTOR_PRESETS.find((one) => one.id === id);
			assert.equal(url.searchParams.get("scope"), preset?.scope);
			assert.equal(url.searchParams.get("access_type"), "offline");
			assert.equal(url.searchParams.get("prompt"), "select_account consent");
			r.issuer.challenge(started.json.authorizeUrl);
			const state = url.searchParams.get("state") as string;
			const done = await r.secure("POST", "/api/connectors/oauth/finish", {
				body: { presetId: id, state, code: "good-code", iss: "https://accounts.google.com" },
			});
			assert.deepEqual(done.json, { kind: "connected" }, `${id}: ${done.text}`);
			assert.equal(
				(await r.h.bot.connectors.vault.readOAuth(`app-${id}`, DEFAULT_ACCOUNT)).state,
				"present",
				id,
			);
		}
		assert.deepEqual(r.issuer.unexpected, [], "discovery and registration never ran");

		// A bot on Gmail: the catalog's read list decides, so the server's hinted read that the catalog does not list is a
		// WRITE for the bot, and Google's write tool is one too.
		const { conversation } = await createBot(r.h.bot.harness, { slug: "alpha", role: "A." });
		assert.ok(conversation);
		const groups = await r.secure("GET", "/api/connectors/servers/app-gmail/tools");
		assert.equal(groups.status, 200, groups.text);
		assert.deepEqual(
			[groups.json.read, groups.json.write].map((group: { name: string }[]) =>
				group.map((tool) => tool.name).sort(),
			),
			// `get_thread` is in Gmail's readTools; `send_message` and the catalog-unlisted `list_filters` are writes.
			[["get_thread"], ["list_filters", "send_message"]],
		);
		// The MCP fetch of each app went to a Google MCP host and nowhere else (one origin per app): the transport's own gate,
		// built from the preset's `url`, is what confines it.
		assert.ok(r.mcpOrigins.length > 0, "the tools were listed through the grant");
		for (const origin of new Set(r.mcpOrigins))
			assert.ok(Object.values(MCP_HOSTS).includes(origin), `${origin} is a Google MCP host`);
		const enabled = await r.h.request("PATCH", "/api/bots/alpha", {
			body: { connectors: [{ server: "app-gmail", tools: {} }] },
		});
		assert.equal(enabled.status, 200, enabled.text);
		assert.equal(enabled.json.bot.connectors[0].status, "ready", enabled.text);
		// Only the app, and only a real read, reaches a bot as `read`; the rest is refused the same way Linear's is.
		const hinted = await r.h.request("PATCH", "/api/bots/alpha", {
			body: { connectors: [{ server: "app-gmail", tools: { list_filters: "read" } }] },
		});
		assert.equal(hinted.status, 400, hinted.text);
		assert.match(hinted.json.error, /"list_filters" is not read-only/);
		const write = await r.h.request("PATCH", "/api/bots/alpha", {
			body: { connectors: [{ server: "app-gmail", tools: { send_message: "read" } }] },
		});
		assert.equal(write.status, 400, write.text);
		const read = await r.h.request("PATCH", "/api/bots/alpha", {
			body: { connectors: [{ server: "app-gmail", tools: { get_thread: "read" } }] },
		});
		assert.equal(read.status, 200, read.text);
	});
});

test("Google's access_denied is the owner pressing Cancel: the attempt is burnt through cancel(), nothing exchanged", async () => {
	await withGoogle(async (r) => {
		const started = await r.secure("POST", "/api/connectors/oauth/start", {
			body: { presetId: "google-calendar" },
		});
		assert.equal(started.json.kind, "redirect", started.text);
		const url = new URL(started.json.authorizeUrl);
		const state = url.searchParams.get("state") as string;
		const cancelled = await r.secure("POST", "/api/connectors/oauth/finish", {
			body: { presetId: "google-calendar", state, error: "access_denied" },
		});
		assert.deepEqual(cancelled.json, { kind: "cancelled" }, cancelled.text);
		assert.equal(r.issuer.tokenCalls.length, 0, "nothing was exchanged");
		// Burnt, once: the same state answers "expired" to a code, and no grant was written.
		assert.deepEqual(
			(
				await r.secure("POST", "/api/connectors/oauth/finish", {
					body: { presetId: "google-calendar", state, code: "good-code" },
				})
			).json,
			{ kind: "expired" },
		);
		assert.equal(
			(await r.h.bot.connectors.vault.readOAuth("app-google-calendar", DEFAULT_ACCOUNT)).state,
			"missing",
		);
		// The §5 sentence is core's, and the route's answer stays a fixed word.
		assert.equal(GOOGLE_CANCEL_TEXT, "You pressed Cancel on Google. Try again.");
		// An error that is NOT a cancel is also just a cancelled attempt, never an exchange.
		const other = await r.secure("POST", "/api/connectors/oauth/start", {
			body: { presetId: "google-calendar" },
		});
		const otherState = new URL(other.json.authorizeUrl).searchParams.get("state") as string;
		const weird = await r.secure("POST", "/api/connectors/oauth/finish", {
			body: { presetId: "google-calendar", state: otherState, error: "temporarily_unavailable" },
		});
		assert.deepEqual(weird.json, { kind: "cancelled" }, weird.text);
		assert.equal(r.issuer.tokenCalls.length, 0);
	});
});

test("a finish answer carries only kind/reason/message: core's internal `google` row never leaves the route", async () => {
	await withGoogle(async (r) => {
		// Google refuses the CLIENT at the token endpoint: core's answer holds its own `google` row for the refusal (the
		// §5 table). The route answers with the fixed words only, so a later UI change cannot leak a row that is ours.
		r.issuer.fail = () =>
			new Response(JSON.stringify({ error: "invalid_client" }), { status: 401 });
		const started = await r.secure("POST", "/api/connectors/oauth/start", {
			body: { presetId: "gmail" },
		});
		assert.equal(started.json.kind, "redirect", started.text);
		r.issuer.challenge(started.json.authorizeUrl);
		const state = new URL(started.json.authorizeUrl).searchParams.get("state") as string;
		const failed = await r.secure("POST", "/api/connectors/oauth/finish", {
			body: { presetId: "gmail", state, code: "good-code" },
		});
		assert.equal(failed.status, 200, failed.text);
		assert.deepEqual(Object.keys(failed.json).sort(), ["kind", "message", "reason"]);
		assert.equal(failed.json.kind, "failed");
		assert.equal(failed.json.reason, "setup");
		assert.equal(failed.json.message, GOOGLE_INVALID_CLIENT_TEXT);
		assert.equal("google" in failed.json, false, "the internal row stays inside");
		// No value, no token: the answer is pi-bot's own sentence, and the secret is nowhere in it.
		assert.equal(failed.text.includes(CLIENT_SECRET), false);
	});
});

test("a restart keeps the saved client and the app's grant: no new sign-in, and the check still says set up", async () => {
	const issuer = new GoogleIssuer();
	issuer.client = { id: CLIENT_ID, secret: CLIENT_SECRET };
	const dataDir = tempDir();
	const mcp = await startFakeMcpServer({ accepted: [], tools: GOOGLE_TOOLS });
	issuer.onToken = (access) => mcp.accepted.push(access);
	/** Open the web server over `dataDir` (kept between the two passes) and run `run` against it. */
	const pass = (run: (h: Harnessed) => Promise<void>): Promise<void> =>
		withServer(run, {
			dataDir,
			uiDir,
			allowedHosts: [PUBLIC_HOST],
			connectors: {
				metadata: googleTestMetadata,
				oauthFetch: { fetch: issuer.socket, resolveDns: PUBLIC_DNS },
				fetch: async (_input: string | URL | Request, init?: RequestInit) => fetch(mcp.url, init),
			},
		});
	const secure = (h: Harnessed, method: string, p: string, body?: unknown): Promise<Reply> =>
		h.request(method, p, {
			...(body === undefined ? {} : { body }),
			headers: { Host: PUBLIC_HOST, Origin: SECURE },
		});
	try {
		// First run: the owner saves the client and signs Google Sheets in.
		await pass(async (h) => {
			const saved = await secure(h, "PUT", "/api/connectors/google-client", {
				clientId: CLIENT_ID,
				clientSecret: CLIENT_SECRET,
			});
			assert.equal(saved.status, 200, saved.text);
			const started = await secure(h, "POST", "/api/connectors/oauth/start", {
				presetId: "google-sheets",
			});
			assert.equal(started.json.kind, "redirect", started.text);
			issuer.challenge(started.json.authorizeUrl);
			const state = new URL(started.json.authorizeUrl).searchParams.get("state") as string;
			const done = await secure(h, "POST", "/api/connectors/oauth/finish", {
				presetId: "google-sheets",
				state,
				code: "good-code",
				iss: "https://accounts.google.com",
			});
			assert.deepEqual(done.json, { kind: "connected" }, done.text);
		});
		const vaultBefore = readFileSync(path.join(dataDir, "state", "vault.json"), "utf8");
		assert.equal(vaultBefore.includes(CLIENT_SECRET), true, "the client is in the vault (D6)");
		assert.equal(vaultBefore.includes("connector-oauth:app-google-sheets:default"), true);

		// Second run over the same files: the client and the grant ARE the state; no new sign-in is needed.
		await pass(async (h) => {
			const client = await secure(h, "GET", "/api/connectors/google-client");
			assert.deepEqual(client.json, {
				state: "present",
				clientId: CLIENT_ID,
				secretLast4: "9f3a",
			});
			assert.equal(
				(await h.bot.connectors.vault.readOAuth("app-google-sheets", DEFAULT_ACCOUNT)).state,
				"present",
			);
			const tokenCalls = issuer.tokenCalls.length;
			const token = await h.bot.connectors.oauth
				.authProvider("app-google-sheets", DEFAULT_ACCOUNT)
				.token();
			assert.match(String(token), /^access-\d+$/);
			assert.equal(issuer.tokenCalls.length, tokenCalls, "the stored token is used as it is");
			// The check derives "worked" from the stored grant: the app step is ok with no memory of the last run.
			const checked = await secure(h, "POST", "/api/connectors/google-client/check");
			assert.equal(checked.status, 200, checked.text);
			const sheets = checked.json.steps.find(
				(step: { app?: string }) => step.app === "app-google-sheets",
			);
			assert.equal(sheets?.ok, true);
			assert.equal(checked.json.steps.find((s: { id: string }) => s.id === "client").ok, true);
		});
	} finally {
		issuer.releaseAll();
		await mcp.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});
