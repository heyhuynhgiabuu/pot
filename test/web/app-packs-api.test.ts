// App Packs HTTP management API tests (docs/app-packs-and-extensions-design.md Slice 4):
// auth (401), CSRF Origin (403), list, inspect, import, approve (hash check), revoke, delete (bundled/in-use/unused), reload.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createBot, setBotConnectors } from "../../src/core/bots.ts";
import { withServer } from "./helpers.ts";

const SAMPLE_MANIFEST = {
	schemaVersion: 1,
	id: "acme-rest",
	version: "1.0.0",
	label: "Acme REST",
	description: "Acme HTTP declarative pack",
	driver: "http-declarative",
	origins: ["https://api.acme.example"],
	auth: { kind: "none" },
	tools: [
		{
			name: "ping",
			description: "Ping Acme",
			access: "read",
			inputSchema: { type: "object", properties: {} },
			request: { method: "GET", origin: "https://api.acme.example", path: "/ping" },
		},
	],
};

test("/api/apps enforces session auth (401) and CSRF Origin (403)", async () => {
	await withServer(async (h) => {
		const unauth = await h.request("GET", "/api/apps", { cookie: false });
		assert.equal(unauth.status, 401);

		const badOrigin = await h.request("POST", "/api/apps/import", {
			headers: { Origin: "https://evil.example" },
			body: { manifest: SAMPLE_MANIFEST },
		});
		assert.equal(badOrigin.status, 403);
	});
});

test("/api/apps lifecycle: list bundled -> import -> inspect -> approve (hash check) -> revoke -> delete guards -> reload", async () => {
	await withServer(async (h) => {
		// 1. GET /api/apps includes bundled GitHub REST pilot pack + 7 bundled MCP presets
		const listed = await h.get("/api/apps");
		assert.equal(listed.status, 200);
		const apps = listed.json.apps as { id: string; source: string; driver: string }[];
		assert.ok(
			apps.some(
				(a) => a.id === "github" && a.source === "bundled" && a.driver === "http-declarative",
			),
		);
		assert.ok(apps.some((a) => a.id === "todoist" && a.source === "bundled" && a.driver === "mcp"));

		// 2. POST /api/apps/import writes custom pack in needs-review state
		const imported = await h.post("/api/apps/import", {
			manifest: JSON.stringify(SAMPLE_MANIFEST),
			skillText: "---\nname: acme-rest\ndescription: Acme\n---\nUse ping.\n",
		});
		assert.equal(imported.status, 201, imported.text);
		assert.equal(imported.json.app.id, "acme-rest");
		assert.equal(imported.json.app.integrity, "needs-review");
		const hash = imported.json.app.hash as string;
		assert.match(hash, /^[0-9a-f]{64}$/);

		// 3. GET /api/apps/:id returns manifest + skillText
		const detail = await h.get("/api/apps/acme-rest");
		assert.equal(detail.status, 200);
		assert.equal(detail.json.manifest.id, "acme-rest");
		assert.match(detail.json.skillText, /Use ping/);

		// 4. POST /api/apps/:id/approve refuses wrong hash (409), accepts exact hash (200)
		const wrongHash = await h.post("/api/apps/acme-rest/approve", { hash: "0".repeat(64) });
		assert.equal(wrongHash.status, 409);

		const approved = await h.post("/api/apps/acme-rest/approve", { hash });
		assert.equal(approved.status, 200, approved.text);
		assert.equal(approved.json.app.integrity, "approved");

		// 5. DELETE bundled pack is refused (400)
		const delBundled = await h.request("DELETE", "/api/apps/github");
		assert.equal(delBundled.status, 400);

		// 6. DELETE custom pack while attached to a bot is refused (409)
		const { bot: member } = await createBot(h.bot.harness, { name: "Acme Bot" });
		await setBotConnectors(h.bot, member.slug, [
			{ server: "app-acme-rest", tools: { ping: "read" } },
		]);
		const delInUse = await h.request("DELETE", "/api/apps/acme-rest");
		assert.equal(delInUse.status, 409);

		// 7. POST /api/apps/:id/revoke flips back to needs-review
		const revoked = await h.post("/api/apps/acme-rest/revoke", {});
		assert.equal(revoked.status, 200);
		assert.equal(revoked.json.app.integrity, "needs-review");

		// 8. Save a Vault credential, then detach bot -> DELETE succeeds -> Vault credential is wiped
		await h.bot.connectors.vault.write("app-acme-rest", "default", "secret_acme_123");
		assert.equal((await h.bot.connectors.vault.read("app-acme-rest", "default")).state, "present");
		await setBotConnectors(h.bot, member.slug, []);
		const deleted = await h.request("DELETE", "/api/apps/acme-rest");
		assert.equal(deleted.status, 200);
		assert.equal(deleted.json.removed, "acme-rest");
		assert.equal(
			(await h.bot.connectors.vault.read("app-acme-rest", "default")).state,
			"missing",
			"deleting custom App Pack wipes its Vault credentials",
		);

		const reloaded = await h.post("/api/apps/reload", {});
		assert.equal(reloaded.status, 200);
		assert.equal(
			(reloaded.json.apps as { id: string }[]).some((a) => a.id === "acme-rest"),
			false,
		);

		// 9. Re-import with auth, save Vault secret, then overwrite with changed origin -> Vault credential wiped
		const reimported = await h.post("/api/apps/import", {
			approve: true,
			manifest: {
				schemaVersion: 1,
				id: "acme-rest",
				version: "1.0.0",
				label: "Acme REST",
				description: "Test",
				driver: "http-declarative",
				origins: ["https://api.acme.example"],
				auth: { kind: "bearer" },
				tools: [
					{
						name: "ping",
						description: "Ping",
						access: "read",
						inputSchema: { type: "object" },
						request: { method: "GET", origin: "https://api.acme.example", path: "/ping" },
					},
				],
			},
		});
		assert.equal(reimported.status, 201);
		await h.bot.connectors.vault.write("app-acme-rest", "default", "secret_acme_456");
		const changedOrigin = await h.post("/api/apps/import", {
			approve: true,
			manifest: {
				schemaVersion: 1,
				id: "acme-rest",
				version: "1.1.0",
				label: "Acme REST",
				description: "Test",
				driver: "http-declarative",
				origins: ["https://other.acme.example"],
				auth: { kind: "bearer" },
				tools: [
					{
						name: "ping",
						description: "Ping",
						access: "read",
						inputSchema: { type: "object" },
						request: { method: "GET", origin: "https://other.acme.example", path: "/ping" },
					},
				],
			},
		});
		assert.equal(changedOrigin.status, 201);
		assert.equal(
			(await h.bot.connectors.vault.read("app-acme-rest", "default")).state,
			"missing",
			"changing custom App Pack origins wipes old Vault credentials",
		);
	});
});
