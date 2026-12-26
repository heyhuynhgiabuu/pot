// The connectors routes (docs/connectors-design.md slice 4, src/web/connectors-api.ts): the owner's servers, the credential
// behind an account, a server's tools, and a bot's connectors through PATCH. A real server over the faux bot, with a local
// fake MCP server for the catalog: every route is checked for the session, the CSRF guard, strict bodies, an unknown
// server / account / tool, and — the one that matters most — that a stored credential never comes back out.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { mock, test } from "node:test";
import { botBySlug, createBot, setBotConnectors } from "../../src/core/bots.ts";
import {
	createConnectorServerStore,
	MAX_CONNECTOR_SERVERS,
	parseServerEntry,
} from "../../src/core/connector-servers.ts";
import { createConnectorVault, normalizeSecret } from "../../src/core/connector-vault.ts";
import { CONNECTOR_PRESETS } from "../../src/shared/connector-presets.ts";
import { FAKE_MCP_TOOLS, startFakeMcpServer } from "../helpers/fake-mcp-server.ts";
import { Issuer, PUBLIC_DNS } from "../helpers/fake-oauth-issuer.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { type Harnessed, type Reply, tempDir, withServer } from "./helpers.ts";

/** The credential every test stores: a value grep-able enough that a leak cannot hide in a longer line. */
const SENTINEL = "sk-sentinel-9f3a-LEAK-CANARY";

/** The four Google apps (docs/google-design.md D1/D3): catalog entries of their own, and servers of every install. */
const GOOGLE_PRESET_IDS = ["gmail", "google-calendar", "google-drive", "google-sheets"];

test("PATCH connectors refuses safe read replay for write-group tools, preserving the whole bot on failure", async () => {
	const server = await startFakeMcpServer();
	try {
		await withServer(async (h) => {
			await h.post("/api/connectors/servers", {
				name: "notes",
				url: server.url,
				allowPrivate: true,
			});
			const initial = [{ server: "notes", tools: { lookup: "read", append_note: "allow" } }];
			const saved = await h.request("PATCH", "/api/bots/pi", { body: { connectors: initial } });
			assert.equal(saved.status, 200, saved.text);
			for (const tool of ["append_note", "send_mail"]) {
				const refused = await h.request("PATCH", "/api/bots/pi", {
					body: {
						name: "Should not be renamed",
						connectors: [{ server: "notes", tools: { [tool]: "read" } }],
					},
				});
				assert.equal(refused.status, 400, refused.text);
				assert.match(refused.json.error, /is not read-only.*"allow"/);
				const current = (await h.get("/api/bots")).json.bots.find(
					(bot: { slug: string }) => bot.slug === "pi",
				);
				assert.equal(current.name, saved.json.bot.name);
				assert.deepEqual(current.connectors, saved.json.bot.connectors);
			}
			const empty = await h.request("PATCH", "/api/bots/pi", { body: { connectors: [] } });
			assert.equal(empty.status, 200, empty.text);
			await h.post("/api/connectors/servers", {
				name: "locked",
				url: server.url,
				kind: "bearer",
				allowPrivate: true,
			});
			const intent = await h.request("PATCH", "/api/bots/pi", {
				body: { connectors: [{ server: "locked", tools: { append_note: "read" } }] },
			});
			assert.equal(intent.status, 409, intent.text);
			assert.match(intent.json.error, /Cannot verify.*read-only.*could not be listed/);
		});
	} finally {
		await server.close();
	}
});

test("PATCH connectors retains already-read tools without a catalog but refuses new safe replay settings atomically", async () => {
	const server = await startFakeMcpServer({ accepted: [SENTINEL] });
	let unavailable = false;
	try {
		await withServer(
			async (h) => {
				await h.post("/api/connectors/servers", {
					name: "notes",
					url: server.url,
					kind: "bearer",
					allowPrivate: true,
				});
				assert.equal(
					(
						await h.request("PUT", "/api/connectors/credentials/notes/default", {
							body: { secret: SENTINEL },
						})
					).status,
					200,
				);
				const connectors = [{ server: "notes", tools: { lookup: "read" } }];
				assert.equal(
					(await h.request("PATCH", "/api/bots/pi", { body: { connectors } })).status,
					200,
				);
				assert.equal(
					(await h.request("DELETE", "/api/connectors/credentials/notes/default")).status,
					200,
				);
				const retained = await h.request("PATCH", "/api/bots/pi", { body: { connectors } });
				assert.equal(retained.status, 200, retained.text);
				assert.equal(retained.json.bot.connectors[0].tools.lookup, "read");
				assert.equal(retained.json.bot.connectors[0].status, "needs-credential");
				for (const proposed of [
					[{ server: "notes", tools: { lookup: "read", append_note: "read" } }],
					[{ server: "notes", account: "other", tools: { lookup: "read" } }],
				]) {
					const refused = await h.request("PATCH", "/api/bots/pi", {
						body: { name: "Not renamed", connectors: proposed },
					});
					assert.equal(refused.status, 409, refused.text);
					assert.match(refused.json.error, /Cannot verify.*read-only.*"allow"/);
					const current = (await h.get("/api/bots")).json.bots.find(
						(bot: { slug: string }) => bot.slug === "pi",
					);
					assert.equal(current.name, retained.json.bot.name);
					assert.deepEqual(current.connectors, retained.json.bot.connectors);
				}
				await createBot(h.bot.harness, { slug: "other", role: "Another bot." });
				assert.equal(
					(await h.request("PATCH", "/api/bots/other", { body: { connectors } })).status,
					409,
				);
				const ask = await h.request("PATCH", "/api/bots/other", {
					body: { connectors: [{ server: "notes", tools: { lookup: "write" } }] },
				});
				assert.equal(ask.status, 200, ask.text);
				assert.equal(ask.json.bot.connectors[0].status, "needs-credential");
				unavailable = true;
				assert.equal(
					(
						await h.request("PUT", "/api/connectors/credentials/notes/default", {
							body: { secret: SENTINEL },
						})
					).status,
					200,
				);
				const offline = await h.request("PATCH", "/api/bots/pi", { body: { connectors } });
				assert.equal(offline.status, 502, offline.text);
				assert.match(offline.json.error, /did not answer/);
				const unverified = await h.request("PATCH", "/api/bots/pi", {
					body: { connectors: [{ server: "notes", tools: { append_note: "read" } }] },
				});
				assert.equal(unverified.status, 409, unverified.text);
				assert.equal(
					(await h.request("PATCH", "/api/bots/pi", { body: { connectors: [] } })).status,
					200,
				);
			},
			{
				connectors: {
					fetch: async (input: string | URL | Request, init?: RequestInit) => {
						if (unavailable) throw new Error("Test catalog unavailable");
						return globalThis.fetch(input, init);
					},
				},
			},
		);
	} finally {
		await server.close();
	}
});

/** Every file under `dir`, recursively (the data dir's SQLite file and its WAL included). */
function filesUnder(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...filesUnder(full));
		else out.push(full);
	}
	return out;
}

/**
 * Fail if the sentinel is anywhere in the data dir except the vault — which is the ONE place it belongs: not the bot
 * record (the SQLite file and its WAL), not a status, not a log line the server wrote.
 */
function assertNoSecretOnDisk(dataDir: string): void {
	const vault = path.join(dataDir, "state", "vault.json");
	for (const file of filesUnder(dataDir)) {
		if (file === vault) continue;
		const text = readFileSync(file).toString("latin1");
		assert.equal(
			text.includes(SENTINEL),
			false,
			`the secret reached ${path.relative(dataDir, file)}`,
		);
	}
}

test("GET /api/connectors/servers: the session, the configured servers and each bot's statuses", async () => {
	const server = await startFakeMcpServer();
	try {
		await withServer(async (h) => {
			const anon = await h.request("GET", "/api/connectors/servers", { cookie: false });
			assert.equal(anon.status, 401);

			const empty = await h.get("/api/connectors/servers");
			assert.equal(empty.status, 200);
			// The install starts with none: the list is what the owner added (state/connector-servers.json).
			assert.deepEqual(empty.json.servers, []);
			assert.deepEqual(empty.json.statuses, {});
			// The app catalog (docs/app-catalog-design.md PR A, docs/google-design.md D1/D3): every shipped app, none connected,
			// static Information fields, and not one MCP address in it.
			assert.deepEqual(
				empty.json.presets.map(
					(entry: {
						id: string;
						state: string;
						allowWrite: boolean;
						readOnlyGrant: boolean;
						developer: string;
						category: string;
						website: string;
					}) => [
						entry.id,
						entry.state,
						entry.allowWrite,
						// M10 Google slice C (docs/google-design.md D4): this flag is what an app page's Information card
						// reads to say "Read access", so the four Google apps' sign-in grant must reach the browser, and a
						// false for the apps whose grant follows their resource (Linear's is read-only for another reason).
						entry.readOnlyGrant,
						entry.developer,
						entry.category,
						entry.website,
					],
				),
				[
					["todoist", "not-connected", true, false, "Doist", "Productivity", "todoist.com"],
					["notion", "not-connected", true, false, "Notion", "Productivity", "notion.so"],
					["linear", "not-connected", false, false, "Linear", "Productivity", "linear.app"],
					["gmail", "not-connected", true, true, "Google", "Productivity", "google.com"],
					["google-calendar", "not-connected", true, true, "Google", "Productivity", "google.com"],
					["google-drive", "not-connected", true, true, "Google", "Productivity", "google.com"],
					["google-sheets", "not-connected", true, true, "Google", "Productivity", "google.com"],
				],
			);
			const presetsRaw = JSON.stringify(empty.json.presets);
			assert.equal(presetsRaw.includes("http"), false, "no URL, no origin");
			for (const presetItem of CONNECTOR_PRESETS) {
				assert.equal(presetsRaw.includes(presetItem.url), false, `${presetItem.id}: no MCP url`);
				for (const origin of presetItem.oauthOrigins)
					assert.equal(presetsRaw.includes(origin), false, `${presetItem.id}: no OAuth origin`);
			}

			const added = await h.post("/api/connectors/servers", {
				name: "notes",
				url: server.url,
				kind: "bearer",
				allowPrivate: true,
			});
			assert.equal(added.status, 201);
			assert.deepEqual(added.json.server, {
				name: "notes",
				origin: new URL(server.url).origin,
				requiresCredential: true,
				kind: "bearer",
			});

			const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			assert.ok(conversation);
			const patched = await h.request("PATCH", "/api/bots/alpha", {
				body: { connectors: [{ server: "notes", tools: { lookup: "write" } }] },
			});
			assert.equal(patched.status, 200);

			const listed = await h.get("/api/connectors/servers");
			assert.equal(listed.status, 200);
			assert.deepEqual(
				listed.json.servers.map((entry: { name: string }) => entry.name),
				["notes"],
			);
			// The record was saved (the owner's intent) and the status says what it needs: no tools, no client.
			assert.deepEqual(
				listed.json.statuses.alpha.map((status: { server: string; state: string }) => ({
					server: status.server,
					state: status.state,
				})),
				[{ server: "notes", state: "needs-credential" }],
			);
			assert.match(listed.json.statuses.alpha[0].detail, /needs a key/);
		}, {});
	} finally {
		await server.close();
	}
});

test("the app catalog (docs/app-catalog-design.md PR A): no URL in it, unavailable on a name collision, reserved against custom servers, and never contacted", async () => {
	const server = await startFakeMcpServer();
	const fetched: string[] = [];
	try {
		await withServer(
			async (h) => {
				// An install-supplied server under a preset's registry name: that app is unavailable, in the design's words, and
				// the server itself is as it was (listed, with its own kind) — the opposite of the install-wins rule, for these
				// names only.
				const listed = await h.get("/api/connectors/servers");
				assert.equal(listed.status, 200);
				assert.deepEqual(
					listed.json.presets.map((entry: { id: string; state: string; reason?: string }) => [
						entry.id,
						entry.state,
						entry.reason,
					]),
					[
						["todoist", "not-connected", undefined],
						["notion", "not-connected", undefined],
						["linear", "unavailable", "This app is already set up as a custom connection."],
						...GOOGLE_PRESET_IDS.map((id) => [id, "not-connected", undefined]),
					],
				);
				assert.equal(
					JSON.stringify(listed.json.presets).includes("http"),
					false,
					"the catalog carries no URL",
				);
				assert.deepEqual(listed.json.servers, [
					{
						name: "app-linear",
						origin: new URL(server.url).origin,
						requiresCredential: true,
						kind: "mcp-oauth",
					},
				]);

				// The reserved names: refused in plain words, nothing added. Every other name is as before — one that merely
				// starts with `app-`, and the bare app name, which is a different server (§2 "Collisions").
				for (const [name, app] of [
					["app-todoist", "Todoist"],
					["app-notion", "Notion"],
					["app-linear", "Linear"],
				]) {
					const refused = await h.post("/api/connectors/servers", {
						name,
						url: server.url,
						allowPrivate: true,
					});
					assert.equal(refused.status, 400, name);
					assert.equal(
						refused.json.error,
						`That name is kept for the ${app} app: use another name`,
					);
				}
				for (const name of ["app-todoist-2", "todoist", "linear"])
					assert.equal(
						(await h.post("/api/connectors/servers", { name, url: server.url, allowPrivate: true }))
							.status,
						201,
						name,
					);
				const after = await h.get("/api/connectors/servers");
				assert.deepEqual(
					after.json.presets.map((entry: { id: string; state: string }) => [entry.id, entry.state]),
					[
						["todoist", "not-connected"],
						["notion", "not-connected"],
						["linear", "unavailable"],
						...GOOGLE_PRESET_IDS.map((id) => [id, "not-connected"]),
					],
					"a custom `todoist` is another server: the app is still not connected",
				);

				// The apps are servers of the install (`app-todoist`, `app-notion`; `app-linear` is the install's own above), so a
				// bot may enable one before the sign-in: the status says "reconnect" (§6) and nothing is fetched. The server that
				// holds the colliding name is a real one, so a bot may use it as before (no grant yet: it reports that and installs
				// nothing).
				const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
				assert.ok(conversation);
				const enabled = await h.request("PATCH", "/api/bots/alpha", {
					body: { connectors: [{ server: "app-todoist", tools: {} }] },
				});
				assert.equal(enabled.status, 200, enabled.text);
				const record = enabled.json.bot.connectors[0];
				assert.deepEqual(
					[record.server, record.account, record.tools, record.status],
					["app-todoist", "default", {}, "reconnect"],
				);
				const kept = await h.request("PATCH", "/api/bots/alpha", {
					body: { connectors: [{ server: "app-linear", tools: {} }] },
				});
				assert.equal(kept.status, 200, kept.text);
				assert.equal(kept.json.bot.connectors[0].status, "reconnect");
				// The registry holds the two free apps, flagged, and not the one whose name the install holds; `servers` on the
				// wire lists none of them.
				assert.deepEqual(
					h.bot.connectors
						.servers()
						.filter((known: { preset?: string }) => known.preset !== undefined)
						.map((known: { name: string; preset?: string }) => [known.name, known.preset]),
					[
						["app-todoist", "todoist"],
						["app-notion", "notion"],
						...GOOGLE_PRESET_IDS.map((id) => [`app-${id}`, id]),
					],
				);
				const again = await h.get("/api/connectors/servers");
				// The custom `todoist` and `linear` servers are the owner's; the apps' own `app-todoist` and `app-notion` are not listed.
				assert.deepEqual(
					again.json.servers.map((entry: { name: string }) => entry.name),
					["app-linear", "app-todoist-2", "todoist", "linear"],
				);

				// And nothing reached any server: no tools/list, no handshake, for the catalog or the collision. The collision
				// reaches the sign-in too: while the install holds `app-linear`, Linear's start is unavailable.
				const startLinear = await h.request("POST", "/api/connectors/oauth/start", {
					body: { presetId: "linear" },
					headers: { Origin: h.origin.replace("http:", "https:") },
				});
				assert.deepEqual(startLinear.json, { kind: "unavailable" });
				assert.deepEqual(fetched, []);
				assert.equal(server.handshakes, 0);
			},
			{
				connectors: {
					servers: [{ name: "app-linear", url: server.url, auth: { kind: "mcp-oauth" } }],
					fetch: async (input: string | URL | Request, init?: RequestInit) => {
						fetched.push(String(input));
						return globalThis.fetch(input, init);
					},
				},
			},
		);
	} finally {
		await server.close();
	}
});

test("a catalog app with a grant: its tools follow the catalog's read list, no typed credential (409), Disconnect keeps the bot's record, and no token comes out", async () => {
	// The fake advertises three tools: one the catalog lists as a read, one it merely HINTS read-only (`lookup`), one a write.
	const mcp = await startFakeMcpServer({
		accepted: [],
		tools: [
			{
				name: "find-tasks",
				description: "Find tasks.",
				inputSchema: { type: "object", properties: {} },
				annotations: { readOnlyHint: true, openWorldHint: false },
			},
			{
				name: "lookup",
				description: "Look up one note.",
				inputSchema: { type: "object", properties: { key: { type: "string" } } },
				annotations: { readOnlyHint: true, openWorldHint: false },
			},
			FAKE_MCP_TOOLS[2] as (typeof FAKE_MCP_TOOLS)[number],
		],
	});
	const issuer = new Issuer();
	issuer.onToken = (access) => mcp.accepted.push(access);
	const fetched: string[] = [];
	const stderr: string[] = [];
	const spy = mock.method(process.stderr, "write", (chunk: unknown) => {
		stderr.push(String(chunk));
		return true;
	});
	const dataDir = tempDir();
	try {
		await withServer(
			async (h) => {
				const secure = h.origin.replace("http:", "https:");
				const replies: Reply[] = [];
				const call = async (
					method: string,
					p: string,
					options?: Parameters<Harnessed["request"]>[2],
				) => {
					const reply = await h.request(method, p, options);
					replies.push(reply);
					return reply;
				};
				const connectors = [{ server: "app-todoist", tools: {} }];
				// Before the sign-in: a bot may enable the app. Its status says "reconnect" and nothing is fetched.
				const enabled = await call("PATCH", "/api/bots/pi", { body: { connectors } });
				assert.equal(enabled.status, 200, enabled.text);
				assert.equal(enabled.json.bot.connectors[0].status, "reconnect");
				const noGrant = await call("GET", "/api/connectors/servers/app-todoist/tools");
				assert.equal(noGrant.status, 409, noGrant.text);
				assert.deepEqual(fetched, [], "no grant, no request");
				assert.equal(mcp.handshakes, 0);
				// An app's server takes no typed credential: 409 both ways, and the api-key slot stays empty.
				const stored = await call("PUT", "/api/connectors/credentials/app-todoist/default", {
					body: { secret: SENTINEL },
				});
				assert.equal(stored.status, 409, stored.text);
				const removed = await call("DELETE", "/api/connectors/credentials/app-todoist/default");
				assert.equal(removed.status, 409, removed.text);
				assert.equal(
					(await h.bot.connectors.vault.read("app-todoist", "default")).state,
					"missing",
				);
				// The catalog is where the client sees the apps: `servers` lists none of them, and all three are not connected.
				const listed = await call("GET", "/api/connectors/servers");
				assert.deepEqual(listed.json.servers, []);
				assert.deepEqual(
					listed.json.presets.map((p: { id: string; state: string; connected: boolean }) => [
						p.id,
						p.state,
						p.connected,
					]),
					CONNECTOR_PRESETS.map((one) => [one.id, "not-connected", false]),
				);
				// The sign-in still starts (the app's own registry entry does not take its name).
				const started = await call("POST", "/api/connectors/oauth/start", {
					body: { presetId: "todoist" },
					headers: { Origin: secure },
				});
				assert.equal(started.json.kind, "redirect", started.text);
				issuer.challenge(started.json.authorizeUrl);
				const state = new URL(started.json.authorizeUrl).searchParams.get("state");
				const done = await call("POST", "/api/connectors/oauth/finish", {
					body: { presetId: "todoist", state, code: "good-code" },
					headers: { Origin: secure },
				});
				assert.deepEqual(done.json, { kind: "connected" }, done.text);
				const bot = async () =>
					(await call("GET", "/api/bots")).json.bots.find((b: { slug: string }) => b.slug === "pi");
				// The bot that waited for the grant is ready now, and the tools are grouped by the catalog's read list, not
				// by the server's hints: the listed read is a read, the hinted one is a write.
				assert.equal((await bot()).connectors[0].status, "ready");
				const groups = await call("GET", "/api/connectors/servers/app-todoist/tools");
				assert.equal(groups.status, 200, groups.text);
				assert.deepEqual(
					groups.json.read.map((tool: { name: string }) => tool.name),
					["find-tasks"],
				);
				assert.deepEqual(
					groups.json.write.map((tool: { name: string }) => tool.name),
					["lookup", "append_note"],
				);
				const reads = await call("PATCH", "/api/bots/pi", {
					body: {
						connectors: [
							{ server: "app-todoist", tools: { "find-tasks": "read", lookup: "write" } },
						],
					},
				});
				assert.equal(reads.status, 200, reads.text);
				const hinted = await call("PATCH", "/api/bots/pi", {
					body: { connectors: [{ server: "app-todoist", tools: { lookup: "read" } }] },
				});
				assert.equal(hinted.status, 400, hinted.text);
				assert.match(hinted.json.error, /"lookup" is not read-only/);
				// Disconnect: the grant goes, the bot's record stays as it was, and the same PATCH is still a 200 "reconnect".
				const gone = await call("DELETE", "/api/connectors/oauth/accounts/todoist/default");
				assert.deepEqual(gone.json, {
					presetId: "todoist",
					account: "default",
					disconnected: true,
				});
				const kept = (await bot()).connectors[0];
				assert.equal(kept.tools["find-tasks"], "read");
				assert.equal(kept.status, "reconnect");
				const again = await call("PATCH", "/api/bots/pi", { body: { connectors } });
				assert.equal(again.status, 200, again.text);
				assert.equal(again.json.bot.connectors[0].status, "reconnect");
				// Reopened on the same data: the apps are still servers of the install, and the record still says reconnect.
				await h.web.close().catch(() => {});
				await h.bot.close().catch(() => {});
				const reopened = await openFauxBot(dataDir);
				try {
					assert.deepEqual(
						reopened.connectors
							.servers()
							.filter((known: { preset?: string }) => known.preset !== undefined)
							.map((known: { name: string }) => known.name),
						[
							"app-todoist",
							"app-notion",
							"app-linear",
							...GOOGLE_PRESET_IDS.map((id) => `app-${id}`),
						],
					);
					assert.deepEqual(
						reopened.connectors.status("pi").map((status) => [status.server, status.state]),
						[["app-todoist", "reconnect"]],
					);
				} finally {
					await reopened.close().catch(() => {});
				}
				// Nothing of the token, or of the refused typed secret, is in any response, on stderr or in the vault file.
				const everywhere = [...stderr, ...replies.map((reply) => reply.text)].join("\n");
				for (const secret of ["access-", "refresh-", SENTINEL])
					assert.equal(everywhere.includes(secret), false, secret);
				assert.equal(
					readFileSync(path.join(dataDir, "state", "vault.json"), "utf8").includes(SENTINEL),
					false,
					"no typed secret was written for the app",
				);
				assert.ok(mcp.handshakes > 0, "the tools were listed through the grant");
			},
			{
				dataDir,
				connectors: {
					oauthFetch: { fetch: issuer.socket, resolveDns: PUBLIC_DNS },
					fetch: async (input: string | URL | Request, init?: RequestInit) => {
						fetched.push(String(input));
						return fetch(mcp.url, init);
					},
				},
			},
		);
	} finally {
		spy.mock.restore();
		await mcp.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("Disconnect while two bots use the app: the shared client does not outlive the grant (tools 409, no connection), so an import drops the app", async () => {
	// Devin's finding on slice 1 (PR 75): `refresh` rebuilt each bot's extension one at a time, and while the other bot still
	// counted the shared `app-todoist@default` client, `connect` handed it back before the vault check. Both bots then said
	// "ready", the catalog listed a signed-out app's tools, and a template import attached the app to a new bot.
	const mcp = await startFakeMcpServer({
		accepted: [],
		tools: [
			{
				name: "find-tasks",
				description: "Find tasks.",
				inputSchema: { type: "object", properties: {} },
				annotations: { readOnlyHint: true, openWorldHint: false },
			},
		],
	});
	const issuer = new Issuer();
	issuer.onToken = (access) => mcp.accepted.push(access);
	const dataDir = tempDir();
	try {
		await withServer(
			async (h) => {
				const secure = h.origin.replace("http:", "https:");
				const statusOf = async (slug: string) =>
					(await h.get("/api/bots")).json.bots.find((b: { slug: string }) => b.slug === slug)
						?.connectors?.[0]?.status;
				const started = await h.request("POST", "/api/connectors/oauth/start", {
					body: { presetId: "todoist" },
					headers: { Origin: secure },
				});
				assert.equal(started.json.kind, "redirect", started.text);
				issuer.challenge(started.json.authorizeUrl);
				const state = new URL(started.json.authorizeUrl).searchParams.get("state");
				const done = await h.request("POST", "/api/connectors/oauth/finish", {
					body: { presetId: "todoist", state, code: "good-code" },
					headers: { Origin: secure },
				});
				assert.deepEqual(done.json, { kind: "connected" }, done.text);
				// Two bots use the app on the default account: both ready, through ONE shared client.
				await createBot(h.bot.harness, { slug: "alpha", role: "A." });
				for (const slug of ["pi", "alpha"]) {
					const enabled = await h.request("PATCH", `/api/bots/${slug}`, {
						body: { connectors: [{ server: "app-todoist", tools: { "find-tasks": "read" } }] },
					});
					assert.equal(enabled.status, 200, enabled.text);
					assert.equal(enabled.json.bot.connectors[0].status, "ready");
				}
				assert.deepEqual(h.bot.connectors.connected(), ["app-todoist@default"]);
				// Disconnect: both bots keep their record and say "sign in again", and NO client is left for the account — not the
				// one the second bot still counted.
				const gone = await h.request("DELETE", "/api/connectors/oauth/accounts/todoist/default");
				assert.equal(gone.status, 200, gone.text);
				assert.deepEqual(await Promise.all(["pi", "alpha"].map(statusOf)), [
					"reconnect",
					"reconnect",
				]);
				assert.deepEqual(
					h.bot.connectors.connected(),
					[],
					"the client another bot still counted does not outlive the grant",
				);
				// So the catalog has nothing to hand out: the tools route is the 409 of an app nobody is signed in to.
				const tools = await h.get("/api/connectors/servers/app-todoist/tools");
				assert.equal(tools.status, 409, tools.text);
				assert.deepEqual(h.bot.connectors.connected(), []);
				// And an import cannot attach the signed-out app to a new bot: the record is dropped with its note.
				const imported = await h.post("/api/templates/import", {
					template: {
						format: "pibot.template",
						version: 1,
						name: "Third Bot",
						description: "Uses Todoist.",
						instructions: "You are Third Bot.",
						memories: [],
						permissions: {
							connectors: [{ server: "app-todoist", tools: { "find-tasks": "read" } }],
						},
					},
				});
				assert.equal(imported.status, 201, imported.text);
				assert.equal(
					(await botBySlug(h.bot.harness, imported.json.bot.slug))?.connectors,
					undefined,
					"no app is attached to the imported bot",
				);
				const notes: string[] = imported.json.bot.permissionNotes;
				assert.ok(
					notes.includes(
						"app-todoist is not signed in — dropped. Connect the app first, then add it to this bot.",
					),
					JSON.stringify(notes),
				);
			},
			{
				dataDir,
				connectors: {
					oauthFetch: { fetch: issuer.socket, resolveDns: PUBLIC_DNS },
					fetch: async (_input: string | URL | Request, init?: RequestInit) => fetch(mcp.url, init),
				},
			},
		);
	} finally {
		await mcp.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a tools request still in its handshake at Disconnect lands on nothing: 409, no client kept, and the next ask is 409 too", async () => {
	// The other half of the PR 75 finding: a `catalog` that passed the vault check BEFORE the grant went, and is still
	// handshaking when Disconnect lands, must not cache the client it opened under the old grant for the next caller.
	const mcp = await startFakeMcpServer({
		accepted: [],
		tools: [
			{
				name: "find-tasks",
				description: "Find tasks.",
				inputSchema: { type: "object", properties: {} },
				annotations: { readOnlyHint: true, openWorldHint: false },
			},
		],
	});
	const issuer = new Issuer();
	issuer.onToken = (access) => mcp.accepted.push(access);
	const dataDir = tempDir();
	// The handshake's LAST request (`tools/list`) waits until Disconnect has landed: the earlier ones already carried the
	// grant, so this is the window in which a connection made under it could still be cached.
	let landDisconnect: () => void = () => {};
	const disconnected = new Promise<void>((resolve) => {
		landDisconnect = resolve;
	});
	let inHandshake: () => void = () => {};
	const handshaking = new Promise<void>((resolve) => {
		inHandshake = resolve;
	});
	let hold = true;
	try {
		await withServer(
			async (h) => {
				const secure = h.origin.replace("http:", "https:");
				const started = await h.request("POST", "/api/connectors/oauth/start", {
					body: { presetId: "todoist" },
					headers: { Origin: secure },
				});
				issuer.challenge(started.json.authorizeUrl);
				const state = new URL(started.json.authorizeUrl).searchParams.get("state");
				const done = await h.request("POST", "/api/connectors/oauth/finish", {
					body: { presetId: "todoist", state, code: "good-code" },
					headers: { Origin: secure },
				});
				assert.deepEqual(done.json, { kind: "connected" }, done.text);
				const pending = h.get("/api/connectors/servers/app-todoist/tools");
				await handshaking;
				const gone = await h.request("DELETE", "/api/connectors/oauth/accounts/todoist/default");
				assert.equal(gone.status, 200, gone.text);
				landDisconnect();
				const reply = await pending;
				assert.equal(reply.status, 409, reply.text);
				assert.deepEqual(
					h.bot.connectors.connected(),
					[],
					"the client made under the old grant is not kept",
				);
				const again = await h.get("/api/connectors/servers/app-todoist/tools");
				assert.equal(again.status, 409, again.text);
			},
			{
				dataDir,
				connectors: {
					oauthFetch: { fetch: issuer.socket, resolveDns: PUBLIC_DNS },
					fetch: async (_input: string | URL | Request, init?: RequestInit) => {
						if (hold && typeof init?.body === "string" && init.body.includes("tools/list")) {
							hold = false;
							inHandshake();
							await disconnected;
						}
						return fetch(mcp.url, init);
					},
				},
			},
		);
	} finally {
		await mcp.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("removing a legacy custom `app-linear` puts the app back in the registry at once: not connected, and a bot may name it", async () => {
	// The owner's file from before the reserved names: a custom server under Linear's registry key (test/connector-presets.test.ts
	// covers the start-up rule). Removing it frees the name, and the app takes it NOW — not at the next start, when a bot
	// naming it would hear "unknown server".
	const dataDir = tempDir();
	createConnectorServerStore(path.join(dataDir, "state", "connector-servers.json")).save([
		parseServerEntry({ name: "app-linear", url: "https://notes.example/mcp", kind: "bearer" }),
	]);
	try {
		await withServer(
			async (h) => {
				const listed = await h.get("/api/connectors/servers");
				assert.deepEqual(
					listed.json.presets.map((p: { id: string; state: string }) => [p.id, p.state]),
					[
						["todoist", "not-connected"],
						["notion", "not-connected"],
						["linear", "unavailable"],
						...GOOGLE_PRESET_IDS.map((id) => [id, "not-connected"]),
					],
				);
				const gone = await h.request("DELETE", "/api/connectors/servers/app-linear");
				assert.equal(gone.status, 200, gone.text);
				assert.deepEqual(
					h.bot.connectors
						.servers()
						.filter((known: { preset?: string }) => known.preset !== undefined)
						.map((known: { name: string; url: string; preset?: string }) => [
							known.name,
							known.url,
							known.preset,
						]),
					[
						["app-todoist", "https://ai.todoist.net/mcp", "todoist"],
						["app-notion", "https://mcp.notion.com/mcp", "notion"],
						...CONNECTOR_PRESETS.filter((one) => GOOGLE_PRESET_IDS.includes(one.id)).map((one) => [
							`app-${one.id}`,
							one.url,
							one.id,
						]),
						// Linear's entry was freed by the removal above and is pushed back at the end (connectors.ts
						// `removeServer`), not in its catalog position.
						["app-linear", "https://mcp.linear.app/mcp/readonly", "linear"],
					],
				);
				const after = await h.get("/api/connectors/servers");
				assert.deepEqual(
					after.json.servers,
					[],
					"the app's entry is not the owner's to see in `servers`",
				);
				assert.equal(
					after.json.presets.find((p: { id: string }) => p.id === "linear").state,
					"not-connected",
				);
				// The same PATCH that was a 400 "unknown server" before the restart is a 200 "reconnect" now.
				const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
				assert.ok(conversation);
				const enabled = await h.request("PATCH", "/api/bots/alpha", {
					body: { connectors: [{ server: "app-linear", tools: {} }] },
				});
				assert.equal(enabled.status, 200, enabled.text);
				assert.equal(enabled.json.bot.connectors[0].status, "reconnect");
			},
			{ dataDir },
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("POST /api/connectors/servers: CSRF, strict bodies, the URL rules; a taken name is 409", async () => {
	const server = await startFakeMcpServer();
	try {
		await withServer(async (h) => {
			// The CSRF guard: no Origin, and a foreign one.
			for (const headers of [
				{ Origin: undefined },
				{ Origin: "http://evil.example" },
				{ Origin: "null" },
			]) {
				const reply = await h.request("POST", "/api/connectors/servers", {
					body: { name: "notes", url: server.url, allowPrivate: true },
					headers,
				});
				assert.equal(reply.status, 403, `refused: ${JSON.stringify(headers)}`);
			}
			const noCookie = await h.request("POST", "/api/connectors/servers", {
				body: { name: "notes", url: server.url, allowPrivate: true },
				cookie: false,
			});
			assert.equal(noCookie.status, 401);
			const notJson = await h.request("POST", "/api/connectors/servers", {
				raw: JSON.stringify({ name: "notes", url: server.url, allowPrivate: true }),
				headers: { "Content-Type": "text/plain" },
			});
			assert.equal(notJson.status, 415);

			const bad: [string, Record<string, unknown>][] = [
				[
					"a static header object (a secret) is refused, not dropped",
					{
						name: "notes",
						url: server.url,
						headers: { Authorization: "Bearer x" },
						allowPrivate: true,
					},
				],
				["an unknown field", { name: "notes", url: server.url, extra: 1, allowPrivate: true }],
				["a missing name", { url: server.url }],
				["an uppercase name", { name: "Notes", url: server.url }],
				["a name with a colon", { name: "a:b", url: server.url }],
				["a long name", { name: `a${"b".repeat(40)}`, url: server.url }],
				["a missing url", { name: "notes" }],
				["not a URL", { name: "notes", url: "not a url" }],
				["plain http off this machine", { name: "notes", url: "http://notes.example/mcp" }],
				["credentials in the URL", { name: "notes", url: "https://user:pw@notes.example/mcp" }],
				["a query string", { name: "notes", url: `${server.url}?token=abc` }],
				["a fragment", { name: "notes", url: `${server.url}#x` }],
				["an unknown kind", { name: "notes", url: server.url, kind: "oauth" }],
				// The catalog's own kind and flag are not the owner's to claim: an app is registered by the install, never added.
				["the catalog's sign-in kind", { name: "notes", url: server.url, kind: "mcp-oauth" }],
				["a preset flag", { name: "notes", url: server.url, preset: "todoist" }],
				[
					"a header with kind bearer",
					{ name: "notes", url: server.url, kind: "bearer", header: "x-api-key" },
				],
				[
					"a header that is not a name",
					{ name: "notes", url: server.url, kind: "api-key", header: "x key" },
				],
				[
					"a header the connection owns",
					{ name: "notes", url: server.url, kind: "api-key", header: "Authorization" },
				],
				[
					"a header value",
					{ name: "notes", url: server.url, kind: "api-key", header: "x-api-key: sk-1" },
				],
			];
			for (const [what, body] of bad) {
				const reply = await h.post("/api/connectors/servers", body);
				assert.equal(reply.status, 400, what);
				assert.ok(reply.json.error.length > 0, what);
				assert.equal(reply.text.includes(SENTINEL), false, what);
			}
			const nothingWasAdded = await h.get("/api/connectors/servers");
			assert.deepEqual(nothingWasAdded.json.servers, [], "no refusal added a server");

			// An api-key server names the header the secret goes in, and the default is x-api-key.
			const apiKey = await h.post("/api/connectors/servers", {
				name: "keys",
				url: server.url,
				kind: "api-key",
				header: "x-notes-key",
				allowPrivate: true,
			});
			assert.equal(apiKey.status, 201);
			assert.equal(apiKey.json.server.kind, "api-key");
			assert.equal(apiKey.json.server.header, "x-notes-key");
			const defaultHeader = await h.post("/api/connectors/servers", {
				name: "keys2",
				url: server.url,
				kind: "api-key",
				allowPrivate: true,
			});
			assert.equal(defaultHeader.status, 201);
			assert.equal(defaultHeader.json.server.header, "x-api-key");
			// No credential needed: `requiresCredential` is false and no kind is sent.
			const open = await h.post("/api/connectors/servers", {
				name: "open",
				url: server.url,
				allowPrivate: true,
			});
			assert.equal(open.status, 201);
			assert.deepEqual(open.json.server, {
				name: "open",
				origin: new URL(server.url).origin,
				requiresCredential: false,
				kind: null,
			});

			const taken = await h.post("/api/connectors/servers", {
				name: "open",
				url: server.url,
				allowPrivate: true,
			});
			assert.equal(taken.status, 409);
			assert.match(taken.json.error, /already a server named/);

			// The owner's file holds all three, and nothing about them is a secret.
			const stored = readFileSync(path.join(h.dataDir, "state", "connector-servers.json"), "utf8");
			assert.equal(stored.includes(SENTINEL), false);
			assert.deepEqual(
				JSON.parse(stored).servers.map((entry: { name: string }) => entry.name),
				["keys", "keys2", "open"],
			);
		}, {});
	} finally {
		await server.close();
	}
});

test("DELETE /api/connectors/servers/:server: 404 unknown, 409 while a bot uses it, and it takes the credentials with it", async () => {
	const server = await startFakeMcpServer();
	try {
		await withServer(async (h) => {
			assert.equal((await h.get("/api/connectors/servers")).status, 200);
			assert.equal(
				(await h.request("DELETE", "/api/connectors/servers/notes", { cookie: false })).status,
				401,
			);
			const noOrigin = await h.request("DELETE", "/api/connectors/servers/notes", {
				headers: { Origin: undefined },
			});
			assert.equal(noOrigin.status, 403, "a DELETE is a state change: the CSRF guard applies");
			assert.equal((await h.request("DELETE", "/api/connectors/servers/notes")).status, 404);
			// An install-level server is not the owner's to remove (this harness has none, so 404 twice over).
			assert.equal((await h.request("DELETE", "/api/connectors/servers/pi")).status, 404);

			await h.post("/api/connectors/servers", {
				name: "notes",
				url: server.url,
				kind: "bearer",
				allowPrivate: true,
			});
			const stored = await h.request("PUT", "/api/connectors/credentials/notes/default", {
				body: { secret: SENTINEL },
			});
			assert.equal(stored.status, 200);

			const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			assert.ok(conversation);
			const patched = await h.request("PATCH", "/api/bots/alpha", {
				body: { connectors: [{ server: "notes", tools: { lookup: "read" } }] },
			});
			assert.equal(patched.status, 200);

			const used = await h.request("DELETE", "/api/connectors/servers/notes");
			assert.equal(used.status, 409, "a bot still names it");
			assert.match(used.json.error, /alpha/);

			const cleared = await h.request("PATCH", "/api/bots/alpha", { body: { connectors: [] } });
			assert.equal(cleared.status, 200);
			const removed = await h.request("DELETE", "/api/connectors/servers/notes");
			assert.equal(removed.status, 200);
			assert.deepEqual(removed.json, { removed: "notes" });
			// Its secrets went with it: a server of the same name at another address must not inherit them.
			const vault = JSON.parse(readFileSync(path.join(h.dataDir, "state", "vault.json"), "utf8"));
			assert.equal(JSON.stringify(vault).includes(SENTINEL), false);
			assert.deepEqual((await h.get("/api/connectors/servers")).json.servers, []);
			assert.equal(
				(
					await h.post("/api/connectors/servers", {
						name: "notes",
						url: server.url,
						allowPrivate: true,
					})
				).status,
				201,
				"the name is free again",
			);
		}, {});
	} finally {
		await server.close();
	}
});

test("PUT/DELETE /api/connectors/credentials: strict bodies, never echoed, and the bot record keeps only the account", async () => {
	const server = await startFakeMcpServer({ accepted: [SENTINEL] });
	try {
		await withServer(async (h) => {
			await h.post("/api/connectors/servers", {
				name: "notes",
				url: server.url,
				kind: "bearer",
				allowPrivate: true,
			});
			await h.post("/api/connectors/servers", {
				name: "open",
				url: server.url,
				allowPrivate: true,
			});
			const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			assert.ok(conversation);
			await h.request("PATCH", "/api/bots/alpha", {
				body: { connectors: [{ server: "notes", tools: { lookup: "write" } }] },
			});

			const bodies: [string, Record<string, unknown>][] = [
				["a missing secret", {}],
				["a number", { secret: 5 }],
				["an empty secret", { secret: "   " }],
				["a secret with a space inside", { secret: "sk 1" }],
				["an unknown field", { secret: "sk-1", account: "other" }],
				["a too long secret", { secret: "x".repeat(5000) }],
			];
			for (const [what, body] of bodies) {
				const reply = await h.request("PUT", "/api/connectors/credentials/notes/default", {
					body,
				});
				assert.equal(reply.status, 400, what);
				assert.equal(reply.text.includes("sk 1"), false, what);
			}
			assert.equal(
				(
					await h.request("PUT", "/api/connectors/credentials/notes/default", {
						body: { secret: "x" },
						cookie: false,
					})
				).status,
				401,
			);
			assert.equal(
				(
					await h.request("PUT", "/api/connectors/credentials/notes/default", {
						body: { secret: "x" },
						headers: { Origin: undefined },
					})
				).status,
				403,
			);
			assert.equal(
				(
					await h.request("PUT", "/api/connectors/credentials/nope/default", {
						body: { secret: "x" },
					})
				).status,
				404,
			);
			assert.equal(
				(
					await h.request("PUT", "/api/connectors/credentials/notes/bad account", {
						body: { secret: "x" },
					})
				).status,
				400,
				"the account is a vault key part",
			);
			assert.equal(
				(
					await h.request("PUT", "/api/connectors/credentials/open/default", {
						body: { secret: "x" },
					})
				).status,
				409,
				"a server that takes no credential",
			);
			assert.equal(
				(await h.request("DELETE", "/api/connectors/credentials/notes/default")).status,
				404,
				"nothing was stored by the refusals",
			);
			assert.equal(
				(await h.request("DELETE", "/api/connectors/credentials/nope/default")).status,
				404,
			);

			// The store itself: the answer names the account, never the value.
			const stored = await h.request("PUT", "/api/connectors/credentials/notes/default", {
				body: { secret: `  ${SENTINEL}  ` },
			});
			assert.equal(stored.status, 200);
			assert.deepEqual(stored.json, { server: "notes", account: "default", stored: true });
			assert.equal(stored.text.includes(SENTINEL), false, "the reply never echoes the secret");

			// refresh() ran: the connector that was waiting for a credential now lists and installs its tools.
			const bots = await h.get("/api/bots");
			assert.deepEqual(
				bots.json.bots.find((b: { slug: string }) => b.slug === "alpha").connectors,
				[{ server: "notes", account: "default", tools: { lookup: "write" }, status: "ready" }],
			);
			assert.equal(bots.text.includes(SENTINEL), false, "the bot DTO carries no secret");
			assert.ok(server.handshakes >= 1, "the credential made the connector connect");

			// Every other route's body, too.
			const everything = [
				await h.get("/api/connectors/servers"),
				await h.get("/api/connectors/servers/notes/tools"),
				await h.get("/api/bots"),
				await h.get("/api/approvals"),
			];
			for (const reply of everything) {
				assert.equal(reply.text.includes(SENTINEL), false, reply.text.slice(0, 200));
			}
			// And the bot's stored record: the account id, never the secret.
			assertNoSecretOnDisk(h.dataDir);

			// A removal: the tools go, the status says why, and the vault is clean.
			const cleared = await h.request("DELETE", "/api/connectors/credentials/notes/default");
			assert.equal(cleared.status, 200);
			assert.deepEqual(cleared.json, { server: "notes", account: "default", removed: true });
			const after = await h.get("/api/bots");
			const entry = after.json.bots.find((b: { slug: string }) => b.slug === "alpha").connectors[0];
			assert.equal(entry.status, "needs-credential");
			assert.match(entry.detail, /needs a key/);
			assert.equal(
				JSON.parse(readFileSync(path.join(h.dataDir, "state", "vault.json"), "utf8"))?.[
					"connector:notes:default"
				],
				undefined,
			);
			// A second removal has nothing to remove.
			assert.equal(
				(await h.request("DELETE", "/api/connectors/credentials/notes/default")).status,
				404,
			);
		}, {});
	} finally {
		await server.close();
	}
});

test("GET /api/connectors/servers/:server/tools: read/write groups, unknown server, bad account, no credential, unreachable", async () => {
	const server = await startFakeMcpServer({ accepted: [SENTINEL] });
	try {
		await withServer(async (h) => {
			await h.post("/api/connectors/servers", {
				name: "notes",
				url: server.url,
				kind: "bearer",
				allowPrivate: true,
			});
			const toolsPath = "/api/connectors/servers/notes/tools";
			assert.equal((await h.request("GET", toolsPath, { cookie: false })).status, 401);
			assert.equal((await h.get("/api/connectors/servers/nope/tools")).status, 404);
			assert.equal(
				(await h.get("/api/connectors/servers/notes/tools?account=bad%20account")).status,
				400,
			);
			const noCredential = await h.get(toolsPath);
			assert.equal(noCredential.status, 409, "fail closed: a list nobody could call is not shown");
			assert.match(noCredential.json.error, /needs a key/);

			await h.request("PUT", "/api/connectors/credentials/notes/default", {
				body: { secret: SENTINEL },
			});
			const listed = await h.get(toolsPath);
			assert.equal(listed.status, 200);
			assert.equal(listed.json.server, "notes");
			assert.equal(listed.json.account, "default");
			// readOnlyHint pre-fills "read"; unknown, destructive and open-world tools are "write" (decision D2).
			assert.deepEqual(
				listed.json.read.map((tool: { name: string }) => tool.name),
				["lookup"],
			);
			assert.deepEqual(listed.json.write.map((tool: { name: string }) => tool.name).sort(), [
				"append_note",
				"send_mail",
			]);
			assert.equal(listed.json.read[0].description, "Look up one note by its key.");
			assert.equal(listed.text.includes(SENTINEL), false);

			// An account with nothing stored is 409 too.
			assert.equal((await h.get(`${toolsPath}?account=other`)).status, 409);

			// A server that cannot be reached is 502, and its text carries no secret.
			await h.post("/api/connectors/servers", {
				name: "dead",
				url: "http://127.0.0.1:9/mcp",
				kind: "bearer",
				allowPrivate: true,
			});
			await h.request("PUT", "/api/connectors/credentials/dead/default", {
				body: { secret: SENTINEL },
			});
			const dead = await h.get("/api/connectors/servers/dead/tools");
			assert.equal(dead.status, 502);
			assert.equal(dead.text.includes(SENTINEL), false);
		}, {});
	} finally {
		await server.close();
	}
});

test("PATCH /api/bots/:slug { connectors }: strict list, known server and tool only, and the DTO says what each can do", async () => {
	const server = await startFakeMcpServer({ accepted: [SENTINEL] });
	try {
		await withServer(async (h) => {
			await h.post("/api/connectors/servers", {
				name: "notes",
				url: server.url,
				kind: "bearer",
				allowPrivate: true,
			});
			await h.request("PUT", "/api/connectors/credentials/notes/default", {
				body: { secret: SENTINEL },
			});
			const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			assert.ok(conversation);

			assert.equal(
				(await h.request("PATCH", "/api/bots/alpha", { body: { connectors: [] }, cookie: false }))
					.status,
				401,
			);
			assert.equal(
				(
					await h.request("PATCH", "/api/bots/alpha", {
						body: { connectors: [] },
						headers: { Origin: undefined },
					})
				).status,
				403,
			);
			assert.equal(
				(await h.request("PATCH", "/api/bots/nope", { body: { connectors: [] } })).status,
				404,
			);

			const bad: [string, unknown][] = [
				["not a list", { server: "notes" }],
				["an unknown server", [{ server: "nope", tools: {} }]],
				["an unknown tool", [{ server: "notes", tools: { nope: "read" } }]],
				["a bad mode", [{ server: "notes", tools: { lookup: "always" } }]],
				["a secret in the entry", [{ server: "notes", tools: {}, secret: SENTINEL }]],
				["an unknown field", [{ server: "notes", tools: {}, header: "x" }]],
				["a bad account", [{ server: "notes", tools: {}, account: "bad account" }]],
				[
					"two entries for one server",
					[
						{ server: "notes", tools: {} },
						{ server: "notes", tools: {} },
					],
				],
				[
					"two tools that become one name",
					[{ server: "notes", tools: { "a-b": "read", a_b: "read" } }],
				],
			];
			for (const [what, connectors] of bad) {
				const reply = await h.request("PATCH", "/api/bots/alpha", { body: { connectors } });
				assert.equal(reply.status, 400, what);
				assert.equal(reply.text.includes(SENTINEL), false, what);
			}
			const after = await h.get("/api/bots");
			assert.deepEqual(
				after.json.bots.find((b: { slug: string }) => b.slug === "alpha").connectors,
				[],
				"no refusal stored a connector",
			);

			const ok = await h.request("PATCH", "/api/bots/alpha", {
				body: {
					connectors: [
						{ server: "notes", tools: { lookup: "read", append_note: "off" }, account: "default" },
					],
				},
			});
			assert.equal(ok.status, 200);
			assert.deepEqual(ok.json.bot.connectors, [
				{
					server: "notes",
					account: "default",
					tools: { lookup: "read", append_note: "off" },
					status: "ready",
				},
			]);
			assert.equal(ok.text.includes(SENTINEL), false);

			// Alongside another field: both are applied.
			const both = await h.request("PATCH", "/api/bots/alpha", {
				body: { name: "Alpha", connectors: [{ server: "notes", tools: { lookup: "read" } }] },
			});
			assert.equal(both.status, 200);
			assert.equal(both.json.bot.name, "Alpha");
			assert.equal(both.json.bot.connectors.length, 1);
			// The list REPLACES: [] turns them all off.
			const cleared = await h.request("PATCH", "/api/bots/alpha", { body: { connectors: [] } });
			assert.deepEqual(cleared.json.bot.connectors, []);
		}, {});
	} finally {
		await server.close();
	}
});

// ── review fixes (M1 SSRF, M2 half-applied PATCH, m1/m2 serialisation, m3 500, m4 the cap) ──────────────────────────

test("(M1) a server URL that is an IP literal is refused unless the owner accepts it, and the acceptance is recorded", async () => {
	await withServer(async (h) => {
		const literals: [string, string][] = [
			["10.0.0.5", "https://10.0.0.5/mcp"],
			["172.16.9.9", "https://172.16.9.9/mcp"],
			["192.168.0.10", "https://192.168.0.10/mcp"],
			["127.0.0.1", "https://127.0.0.1/mcp"],
			["169.254.169.254", "https://169.254.169.254/latest"],
			["100.64.3.4", "https://100.64.3.4/mcp"],
			["0.0.0.0", "https://0.0.0.0/mcp"],
			["::1", "https://[::1]/mcp"],
			["fd00::1", "https://[fd00::1]/mcp"],
			["fe80::1", "https://[fe80::1]/mcp"],
			["::ffff:10.0.0.1", "https://[::ffff:10.0.0.1]/mcp"],
		];
		for (const [what, url] of literals) {
			const refused = await h.post("/api/connectors/servers", { name: "a", url });
			assert.equal(refused.status, 400, what);
			assert.match(refused.json.error, /IP address/, what);
		}
		// A public IP literal too: the owner must say so, it is not the parser's judgement.
		assert.equal(
			(await h.post("/api/connectors/servers", { name: "a", url: "https://93.184.216.34/mcp" }))
				.status,
			400,
		);
		// A hostname is not resolved here, so it is accepted (docs/connectors-design.md: DNS is not pinned).
		assert.equal(
			(await h.post("/api/connectors/servers", { name: "host", url: "https://notes.example/mcp" }))
				.status,
			201,
		);
		// The owner's own acceptance: accepted, and recorded on the entry (so the file says who allowed it).
		const allowed = await h.post("/api/connectors/servers", {
			name: "local",
			url: "http://127.0.0.1:9000/mcp",
			allowPrivate: true,
		});
		assert.equal(allowed.status, 201, allowed.text);
		const stored = JSON.parse(
			readFileSync(path.join(h.dataDir, "state", "connector-servers.json"), "utf8"),
		);
		assert.deepEqual(
			stored.servers.map((entry: { name: string; allowPrivate?: boolean }) => [
				entry.name,
				entry.allowPrivate ?? false,
			]),
			[
				["host", false],
				["local", true],
			],
		);
		// Only `true` is an acceptance.
		assert.equal(
			(
				await h.post("/api/connectors/servers", {
					name: "x",
					url: "https://10.0.0.5/mcp",
					allowPrivate: "yes",
				})
			).status,
			400,
		);
	});
});

test("(M1) a server that fails is a generic 502 to the owner: no remote body, the detail goes to stderr only", async () => {
	const server = await startFakeMcpServer({ accepted: [SENTINEL], failWith: 500 });
	const written: string[] = [];
	const original = process.stderr.write.bind(process.stderr);
	process.stderr.write = ((chunk: string | Uint8Array) => {
		written.push(String(chunk));
		return true;
	}) as typeof process.stderr.write;
	try {
		await withServer(async (h) => {
			await h.post("/api/connectors/servers", {
				name: "bad",
				url: server.url,
				kind: "bearer",
				allowPrivate: true,
			});
			await h.request("PUT", "/api/connectors/credentials/bad/default", {
				body: { secret: SENTINEL },
			});
			const reply = await h.get("/api/connectors/servers/bad/tools");
			assert.equal(reply.status, 502);
			// The fake server's refusal QUOTES the Authorization header it was sent: none of that may reach the client.
			assert.equal(reply.text.includes(SENTINEL), false, reply.text);
			assert.equal(reply.text.includes("refused: bad token"), false, reply.text);
			assert.match(reply.json.error, /did not answer/);
			assert.equal(reply.json.error.includes("500"), false, "not even the remote status is echoed");
			// It is on the owner's own stderr, redacted, where the log already lives.
			const logged = written.join("");
			assert.match(logged, /could not read the tools of bad/);
			assert.equal(logged.includes(SENTINEL), false, "the redacted detail never holds the secret");
		});
	} finally {
		process.stderr.write = original;
		await server.close();
	}
});

test("(M2) a bad connectors value leaves the other fields unapplied: nothing is half-done", async () => {
	const server = await startFakeMcpServer();
	try {
		await withServer(async (h) => {
			await h.post("/api/connectors/servers", {
				name: "notes",
				url: server.url,
				allowPrivate: true,
			});
			const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			assert.ok(conversation);
			const before = (await h.get("/api/bots")).json.bots.find(
				(b: { slug: string }) => b.slug === "alpha",
			);
			assert.equal(before.name, "alpha");
			assert.equal(before.pinned, false);

			// A rename and a pin that are perfectly valid, next to a connector list that is not.
			const refused = await h.request("PATCH", "/api/bots/alpha", {
				body: {
					name: "Renamed",
					pinned: true,
					connectors: [{ server: "notes", tools: { nope: "read" } }],
				},
			});
			assert.equal(refused.status, 400, refused.text);
			assert.match(refused.json.error, /unknown server|no tool/);
			const after = (await h.get("/api/bots")).json.bots.find(
				(b: { slug: string }) => b.slug === "alpha",
			);
			assert.equal(after.name, "alpha", "the name is unchanged");
			assert.equal(after.pinned, false, "the pin is unchanged");
			assert.deepEqual(after.connectors, [], "and no connector was stored");

			// A list naming a server that is gone is refused the same way (review m2).
			await h.request("DELETE", "/api/connectors/servers/notes");
			const gone = await h.request("PATCH", "/api/bots/alpha", {
				body: { name: "Renamed", connectors: [{ server: "notes", tools: {} }] },
			});
			assert.equal(gone.status, 400);
			assert.match(gone.json.error, /unknown server/);
			const still = (await h.get("/api/bots")).json.bots.find(
				(b: { slug: string }) => b.slug === "alpha",
			);
			assert.equal(still.name, "alpha", "still unchanged");
		});
	} finally {
		await server.close();
	}
});

test("(m1/m2) server and connector changes wait in ONE queue: a held change holds a credential write, a PATCH and a removal", async () => {
	const server = await startFakeMcpServer();
	try {
		await withServer(async (h) => {
			await h.post("/api/connectors/servers", {
				name: "notes",
				url: server.url,
				kind: "bearer",
				allowPrivate: true,
			});
			const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			assert.ok(conversation);

			// Hold the queue, then let every request arrive while it is held.
			let release!: () => void;
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			const holder = h.bot.connectors.exclusive(() => held);
			const settled: string[] = [];
			const patch = h
				.request("PATCH", "/api/bots/alpha", {
					body: { connectors: [{ server: "notes", tools: { lookup: "write" } }] },
				})
				.then((reply) => {
					settled.push("patch");
					return reply;
				});
			const put = h
				.request("PUT", "/api/connectors/credentials/notes/default", {
					body: { secret: SENTINEL },
				})
				.then((reply) => {
					settled.push("put");
					return reply;
				});
			const remove = h.request("DELETE", "/api/connectors/servers/notes").then((reply) => {
				settled.push("remove");
				return reply;
			});
			// Nothing got past the held change, in any of the three (the queue is the one gate for all of them).
			await new Promise((resolve) => setTimeout(resolve, 60));
			assert.deepEqual(settled, [], "no change ran while the queue was held");
			release();
			await holder;
			const [patched, stored, removed] = await Promise.all([patch, put, remove]);
			assert.deepEqual(settled, ["patch", "put", "remove"], "in the order they arrived");
			assert.equal(patched.status, 200, patched.text);
			assert.equal(stored.status, 200, stored.text);
			// The removal comes last and is refused, because the bot now names the server: it cannot be pulled out from
			// under the connector that was stored before it.
			assert.equal(removed.status, 409, removed.text);
			assert.match(removed.json.error, /alpha/);

			// And the connector is NOT dark: the credential was stored after the record existed, so refresh rebuilt it.
			const bots = await h.get("/api/bots");
			const alpha = bots.json.bots.find((b: { slug: string }) => b.slug === "alpha");
			assert.deepEqual(alpha.connectors, [
				{ server: "notes", account: "default", tools: { lookup: "write" }, status: "ready" },
			]);
			assert.equal((await h.get("/api/connectors/servers/notes/tools")).status, 200);
		});
	} finally {
		await server.close();
	}
});

test("(m2) a credential write is serialised with a removal too, and both answers are consistent", async () => {
	const server = await startFakeMcpServer();
	try {
		await withServer(async (h) => {
			await h.post("/api/connectors/servers", {
				name: "notes",
				url: server.url,
				kind: "bearer",
				allowPrivate: true,
			});
			const [stored, removed] = await Promise.all([
				h.request("PUT", "/api/connectors/credentials/notes/default", {
					body: { secret: SENTINEL },
				}),
				h.request("DELETE", "/api/connectors/servers/notes"),
			]);
			// One order wins: either the credential was stored and the server then removed (its secret wiped), or the
			// server was removed first and the credential write failed. Never a credential left behind for a server that
			// no longer exists.
			if (stored.status === 200) assert.equal(removed.status, 200);
			else assert.equal(stored.status, 404);
			const vault = readFileSync(path.join(h.dataDir, "state", "vault.json"), "utf8");
			assert.equal(vault.includes(SENTINEL), false, "no secret survives its server");
			assert.deepEqual((await h.get("/api/connectors/servers")).json.servers, []);
		});
	} finally {
		await server.close();
	}
});

test("(m3) a vault write that fails for any other reason is a 500, not the owner's 400", async () => {
	const server = await startFakeMcpServer();
	const failure = new Error("the vault file could not be written");
	const brokenVault = {
		file: "<broken>",
		read: async () => ({ state: "missing" as const }),
		write: async (_server: string, _account: string, secret: string) => {
			// The real vault validates first and only then touches the file: this one does the same, so a bad VALUE is
			// still the owner's 400 and a store failure is the 500 below.
			normalizeSecret(secret);
			throw failure;
		},
		remove: async () => {},
		removeServer: async () => {},
		readOAuth: async () => ({ state: "missing" as const }),
		writeOAuth: async () => {},
		replaceOAuth: async () => false,
		removeOAuth: async () => {},
		listOAuthAccounts: async () => [],
		readGoogleClient: async () => ({ state: "missing" as const }),
		writeGoogleClient: async () => {},
		removeGoogleClient: async () => {},
		readOAuthClient: async () => ({ state: "missing" as const }),
		writeOAuthClient: async () => {},
		removeOAuthClient: async () => {},
		listSecrets: async () => [],
		readSecrets: async () => new Map(),
		writeSecret: async () => {},
		removeSecret: async () => {},
	};
	const written: string[] = [];
	const original = process.stderr.write.bind(process.stderr);
	process.stderr.write = ((chunk: string | Uint8Array) => {
		written.push(String(chunk));
		return true;
	}) as typeof process.stderr.write;
	try {
		await withServer(
			async (h) => {
				await h.post("/api/connectors/servers", {
					name: "notes",
					url: server.url,
					kind: "bearer",
					allowPrivate: true,
				});
				// A refused VALUE is still the owner's 400 (with the vault's own sentence)…
				const empty = await h.request("PUT", "/api/connectors/credentials/notes/default", {
					body: { secret: "  " },
				});
				assert.equal(empty.status, 400, empty.text);
				// …but a store that cannot be written is ours, not theirs: 500, and a generic sentence.
				const failed = await h.request("PUT", "/api/connectors/credentials/notes/default", {
					body: { secret: SENTINEL },
				});
				assert.equal(failed.status, 500, failed.text);
				assert.equal(failed.text.includes(SENTINEL), false);
				assert.match(written.join(""), /could not store the credential for notes/);
			},
			{ connectors: { vault: brokenVault } },
		);
	} finally {
		process.stderr.write = original;
		await server.close();
	}
});

test("(m4) at most 50 servers: the 51st is refused, and nothing is written for it", async () => {
	const server = await startFakeMcpServer();
	try {
		await withServer(async (h) => {
			for (let index = 0; index < MAX_CONNECTOR_SERVERS; index += 1)
				assert.equal(
					(
						await h.post("/api/connectors/servers", {
							name: `s${index}`,
							url: `http://127.0.0.1:${9000 + index}/mcp`,
							allowPrivate: true,
						})
					).status,
					201,
					`server ${index}`,
				);
			const over = await h.post("/api/connectors/servers", {
				name: "one-too-many",
				url: "http://127.0.0.1:9999/mcp",
				allowPrivate: true,
			});
			assert.equal(over.status, 409, over.text);
			assert.match(over.json.error, /at most 50 servers/);
			const listed = await h.get("/api/connectors/servers");
			assert.equal(listed.json.servers.length, MAX_CONNECTOR_SERVERS);
			assert.equal(
				listed.json.servers.some((entry: { name: string }) => entry.name === "one-too-many"),
				false,
			);
		});
	} finally {
		await server.close();
	}
});

test("(m2) a removal re-checks its users after the vault wipe and puts the server back if a bot appeared", async () => {
	const server = await startFakeMcpServer();
	// A vault whose wipe can be held: the window in which another change could name the server.
	const gate: { release: () => void } = { release: () => {} };
	const held = new Promise<void>((resolve) => {
		gate.release = resolve;
	});
	const dataDirHolder: { file?: string } = {};
	try {
		await withServer(
			async (h) => {
				const real = createConnectorVault(path.join(h.dataDir, "state", "vault.json"));
				dataDirHolder.file = real.file;
				await h.post("/api/connectors/servers", {
					name: "notes",
					url: server.url,
					kind: "bearer",
					allowPrivate: true,
				});
				const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
				assert.ok(conversation);

				const removal = h.bot.connectors.removeServer("notes");
				// A connector change that names the server while the wipe is in flight. It goes through the core call
				// (`setBotConnectors`) rather than the route, i.e. exactly the interleaving the queue cannot see.
				await setBotConnectors(h.bot, "alpha", [{ server: "notes", tools: {} }]);
				gate.release();
				await assert.rejects(removal, /alpha/);
				// The server is still there (its file entry was written back), so the bot's record points at something.
				const listed = await h.get("/api/connectors/servers");
				assert.deepEqual(
					listed.json.servers.map((entry: { name: string }) => entry.name),
					["notes"],
				);
				// And a PATCH naming it still works: nothing was left dangling.
				const patched = await h.request("PATCH", "/api/bots/alpha", {
					body: { connectors: [{ server: "notes", tools: {} }] },
				});
				assert.equal(patched.status, 200, patched.text);
			},
			{
				connectors: {
					vault: {
						file: "<gated>",
						read: async () => ({ state: "missing" as const }),
						write: async () => {},
						remove: async () => {},
						removeServer: async () => {
							await held;
						},
						readOAuth: async () => ({ state: "missing" as const }),
						writeOAuth: async () => {},
						replaceOAuth: async () => false,
						removeOAuth: async () => {},
						listOAuthAccounts: async () => [],
						readGoogleClient: async () => ({ state: "missing" as const }),
						writeGoogleClient: async () => {},
						removeGoogleClient: async () => {},
						readOAuthClient: async () => ({ state: "missing" as const }),
						writeOAuthClient: async () => {},
						removeOAuthClient: async () => {},
						listSecrets: async () => [],
						readSecrets: async () => new Map(),
						writeSecret: async () => {},
						removeSecret: async () => {},
					},
				},
			},
		);
	} finally {
		await server.close();
		void dataDirHolder;
	}
});

test("PATCH connectors rejects write and allow modes for read-only catalog presets (app-linear), keeping existing records intact and allowing read/off", async () => {
	const mcp = await startFakeMcpServer({
		accepted: [],
		tools: [
			{
				name: "list-issues",
				description: "List Linear issues.",
				inputSchema: { type: "object", properties: {} },
				annotations: { readOnlyHint: true, openWorldHint: false },
			},
		],
	});
	const issuer = new Issuer();
	issuer.onToken = (access) => mcp.accepted.push(access);
	const dataDir = tempDir();
	try {
		await withServer(
			async (h) => {
				const secure = h.origin.replace("http:", "https:");
				// Before sign-in: write, allow and review are still rejected 400 on a read-only preset.
				for (const mode of ["write", "allow", "review"] as const) {
					const pre = await h.request("PATCH", "/api/bots/pi", {
						body: {
							name: "Should not rename before sign-in",
							connectors: [{ server: "app-linear", tools: { "list-issues": mode } }],
						},
					});
					assert.equal(pre.status, 400, `${mode} before sign-in: ${pre.text}`);
					assert.match(pre.json.error, /read-only/);
				}
				const beforeSignInBot = (await h.get("/api/bots")).json.bots.find(
					(bot: { slug: string }) => bot.slug === "pi",
				);
				assert.notEqual(beforeSignInBot.name, "Should not rename before sign-in");
				assert.deepEqual(beforeSignInBot.connectors, []);

				// Sign in to Linear so tools can be listed and saved.
				const started = await h.request("POST", "/api/connectors/oauth/start", {
					body: { presetId: "linear" },
					headers: { Origin: secure },
				});
				assert.equal(started.json.kind, "redirect", started.text);
				issuer.challenge(started.json.authorizeUrl);
				const state = new URL(started.json.authorizeUrl).searchParams.get("state");
				const finished = await h.request("POST", "/api/connectors/oauth/finish", {
					body: { presetId: "linear", state, code: "good-code" },
					headers: { Origin: secure },
				});
				assert.deepEqual(finished.json, { kind: "connected" }, finished.text);

				// Read mode works.
				const saved = await h.request("PATCH", "/api/bots/pi", {
					body: { connectors: [{ server: "app-linear", tools: { "list-issues": "read" } }] },
				});
				assert.equal(saved.status, 200, saved.text);
				assert.equal(saved.json.bot.connectors[0].tools["list-issues"], "read");

				// Write, allow and review modes are rejected 400 and leave the saved bot record untouched.
				for (const mode of ["write", "allow", "review"] as const) {
					const refused = await h.request("PATCH", "/api/bots/pi", {
						body: {
							name: "Should not be renamed",
							connectors: [{ server: "app-linear", tools: { "list-issues": mode } }],
						},
					});
					assert.equal(refused.status, 400, `${mode} while connected: ${refused.text}`);
					assert.match(refused.json.error, /read-only/);
					const current = (await h.get("/api/bots")).json.bots.find(
						(bot: { slug: string }) => bot.slug === "pi",
					);
					assert.equal(current.name, saved.json.bot.name);
					assert.deepEqual(current.connectors, saved.json.bot.connectors);
				}

				// A mode already stored (e.g. "write" or "review") is resent unchanged by every save:
				// saving it again succeeds, while switching that tool to another non-read/off mode is still refused.
				for (const storedMode of ["write", "review"] as const) {
					await setBotConnectors(h.bot, "pi", [
						{ server: "app-linear", tools: { "list-issues": storedMode } },
					]);
					const resent = await h.request("PATCH", "/api/bots/pi", {
						body: {
							name: `Renamed with stored ${storedMode} resent`,
							connectors: [{ server: "app-linear", tools: { "list-issues": storedMode } }],
						},
					});
					assert.equal(resent.status, 200, `stored ${storedMode} resent: ${resent.text}`);
					assert.equal(resent.json.bot.connectors[0].tools["list-issues"], storedMode);
					const changed = await h.request("PATCH", "/api/bots/pi", {
						body: { connectors: [{ server: "app-linear", tools: { "list-issues": "allow" } }] },
					});
					assert.equal(
						changed.status,
						400,
						`stored ${storedMode} changed to allow: ${changed.text}`,
					);
					assert.match(changed.json.error, /read-only/);
				}

				// Off mode also still works.
				const turnedOff = await h.request("PATCH", "/api/bots/pi", {
					body: { connectors: [{ server: "app-linear", tools: { "list-issues": "off" } }] },
				});
				assert.equal(turnedOff.status, 200, turnedOff.text);
				assert.equal(turnedOff.json.bot.connectors[0].tools["list-issues"], "off");
			},
			{
				dataDir,
				connectors: {
					oauthFetch: {
						fetch: async (input, init) => {
							const url = new URL(input.toString());
							if (url.host === "mcp.linear.app") {
								if (url.pathname.includes("oauth-protected-resource"))
									return new Response(
										JSON.stringify({
											resource: "https://mcp.linear.app/mcp/readonly",
											authorization_servers: ["https://mcp.linear.app"],
										}),
										{ status: 200, headers: { "content-type": "application/json" } },
									);
								if (url.pathname.includes("oauth-authorization-server"))
									return new Response(
										JSON.stringify({
											issuer: "https://mcp.linear.app",
											authorization_endpoint: "https://mcp.linear.app/oauth/authorize",
											token_endpoint: "https://mcp.linear.app/oauth/access_token",
											registration_endpoint: "https://mcp.linear.app/oauth/register",
											response_types_supported: ["code"],
											code_challenge_methods_supported: ["S256"],
											token_endpoint_auth_methods_supported: ["none"],
										}),
										{ status: 200, headers: { "content-type": "application/json" } },
									);
							}
							return issuer.socket(input, init);
						},
						resolveDns: PUBLIC_DNS,
					},
					fetch: async (_input: string | URL | Request, init?: RequestInit) => fetch(mcp.url, init),
				},
			},
		);
	} finally {
		await mcp.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});
