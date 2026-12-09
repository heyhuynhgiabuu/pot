// Skills HTTP CRUD API (Phase A+ Slice 2b): GET/PUT/DELETE across bundled/shared/bot scopes,
// refusing bundled writes/deletes, path traversal, bad names, bundled-name shadowing, symlink escapes,
// and atomic write persistence across server restart.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createBot } from "../../src/core/bots.ts";
import { fileCredentialStore } from "../../src/core/credentials.ts";
import { openBotHarness } from "../../src/core/harness.ts";
import { createBotModels } from "../../src/core/models.ts";
import { listBundledSkills } from "../../src/core/skills.ts";
import { startWebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { httpRequest, signIn, withServer } from "./helpers.ts";

test("skills API: GET/PUT/DELETE across bundled, shared, and bot scopes", async () => {
	await withServer(async (h) => {
		await createBot(h.bot.harness, { slug: "scout", role: "Scout." });
		const bundled = listBundledSkills();
		assert.ok(bundled.length > 0, "at least one bundled skill exists");
		const bundledName = bundled[0]?.name as string;

		// 1. Read bundled skill (readOnly: true)
		const gotBundled = await h.get(`/api/skills/bundled/${encodeURIComponent(bundledName)}`);
		assert.equal(gotBundled.status, 200);
		assert.equal(gotBundled.json.name, bundledName);
		assert.equal(gotBundled.json.scope, "bundled");
		assert.equal(gotBundled.json.readOnly, true);
		assert.ok(typeof gotBundled.json.content === "string" && gotBundled.json.content.length > 0);
		assert.ok(typeof gotBundled.json.body === "string" && gotBundled.json.body.length > 0);

		// 2. Create & update shared skill via structured { description, body }
		const putShared = await h.request("PUT", "/api/skills/shared/daily-digest", {
			body: { description: "Morning summary", body: "## Steps\n1. Check inbox." },
		});
		assert.equal(putShared.status, 200);
		assert.equal(putShared.json.name, "daily-digest");
		assert.equal(putShared.json.scope, "shared");
		assert.equal(putShared.json.readOnly, false);
		assert.match(putShared.json.content, /name: daily-digest/);

		// 3. Create bot skill via raw SKILL.md { content }
		const rawContent = [
			"---",
			"name: scout-focus",
			'description: "Focused research"',
			"---",
			"",
			"Use web_search carefully.",
			"",
		].join("\n");
		const putBot = await h.request("PUT", "/api/skills/scout/scout-focus", {
			body: { content: rawContent },
		});
		assert.equal(putBot.status, 200);
		assert.equal(putBot.json.scope, "scout");
		assert.equal(putBot.json.description, "Focused research");
		assert.equal(putBot.json.body, "Use web_search carefully.");

		// 4. GET /api/skills?include=all returns bundled, shared, and per-bot own skills
		const lib = await h.get("/api/skills?include=all");
		assert.equal(lib.status, 200);
		assert.ok(lib.json.bundled.some((s: { name: string }) => s.name === bundledName));
		assert.deepEqual(lib.json.shared, [
			{ name: "daily-digest", description: "Morning summary", scope: "shared" },
		]);
		assert.deepEqual(lib.json.bots.scout, [
			{ name: "scout-focus", description: "Focused research", scope: "bot" },
		]);
		assert.deepEqual(lib.json.bots.pi, []);

		// 5. Scope isolation: GET /api/skills/pi/daily-digest is 404 (it is in shared, not pi)
		assert.equal((await h.get("/api/skills/pi/daily-digest")).status, 404);
		assert.equal((await h.get("/api/skills/scout/scout-focus")).status, 200);

		// 6. Update shared skill
		const updatedShared = await h.request("PUT", "/api/skills/shared/daily-digest", {
			body: { description: "Updated summary", body: "## Steps\n1. Check mail.\n2. Summarize." },
		});
		assert.equal(updatedShared.status, 200);
		assert.equal(updatedShared.json.description, "Updated summary");

		// 7. Delete shared and bot skills
		const delShared = await h.request("DELETE", "/api/skills/shared/daily-digest", { body: {} });
		assert.equal(delShared.status, 200);
		assert.deepEqual(delShared.json, { ok: true });
		assert.equal((await h.get("/api/skills/shared/daily-digest")).status, 404);
		assert.equal(
			(await h.request("DELETE", "/api/skills/shared/daily-digest", { body: {} })).status,
			404,
		);

		const delBot = await h.request("DELETE", "/api/skills/scout/scout-focus", { body: {} });
		assert.equal(delBot.status, 200);
		assert.equal((await h.get("/api/skills/scout/scout-focus")).status, 404);
	});
});

test("skills API: refuses bundled writes/deletes, reserved bundled names, traversal, bad content, and symlink escapes", async () => {
	await withServer(async (h) => {
		const bundled = listBundledSkills();
		assert.ok(bundled.length > 0);
		const bundledName = bundled[0]?.name as string;

		// Bundled writes & deletes strictly refused (403)
		assert.equal(
			(
				await h.request("PUT", `/api/skills/bundled/${encodeURIComponent(bundledName)}`, {
					body: { description: "x", body: "y" },
				})
			).status,
			403,
		);
		assert.equal(
			(
				await h.request("PUT", "/api/skills/bundled/custom-skill", {
					body: { description: "x", body: "y" },
				})
			).status,
			403,
		);
		assert.equal(
			(
				await h.request("DELETE", `/api/skills/bundled/${encodeURIComponent(bundledName)}`, {
					body: {},
				})
			).status,
			403,
		);

		// Shadowing a bundled name in shared or bot scope is refused (400)
		assert.equal(
			(
				await h.request("PUT", `/api/skills/shared/${encodeURIComponent(bundledName)}`, {
					body: { description: "Shadow", body: "No" },
				})
			).status,
			400,
		);
		assert.equal(
			(
				await h.request("PUT", `/api/skills/pi/${encodeURIComponent(bundledName)}`, {
					body: { description: "Shadow", body: "No" },
				})
			).status,
			400,
		);

		// Path traversal & invalid names/scopes refused
		for (const bad of [".hidden", "..%2Fetc", "UPPER", "-bad", "bad%20name", "a.b"]) {
			assert.equal((await h.get(`/api/skills/shared/${bad}`)).status, 400, `GET ${bad}`);
			assert.equal(
				(
					await h.request("PUT", `/api/skills/shared/${bad}`, {
						body: { description: "x", body: "y" },
					})
				).status,
				400,
				`PUT ${bad}`,
			);
			assert.equal(
				(await h.request("DELETE", `/api/skills/shared/${bad}`, { body: {} })).status,
				400,
				`DELETE ${bad}`,
			);
		}
		assert.equal((await h.get("/api/skills/unknown-bot/my-skill")).status, 404);
		assert.equal((await h.get("/api/skills/INVALID/my-skill")).status, 400);

		// Invalid markdown content / mismatched frontmatter name refused (400)
		assert.equal(
			(
				await h.request("PUT", "/api/skills/shared/good-name", {
					body: { content: "---\nname: other-name\ndescription: d\n---\n\nbody\n" },
				})
			).status,
			400,
		);
		assert.equal(
			(
				await h.request("PUT", "/api/skills/shared/good-name", {
					body: { description: "", body: "body" },
				})
			).status,
			400,
		);

		// Symlink escape refused on GET, PUT, DELETE
		const outside = path.join(h.dataDir, "outside-skill");
		mkdirSync(outside, { recursive: true });
		writeFileSync(
			path.join(outside, "SKILL.md"),
			'---\nname: sym-skill\ndescription: "escape"\n---\n\nsecret\n',
		);
		const sharedDir = path.join(h.dataDir, "skills", "shared");
		mkdirSync(sharedDir, { recursive: true });
		symlinkSync(outside, path.join(sharedDir, "sym-skill"));

		assert.equal((await h.get("/api/skills/shared/sym-skill")).status, 404);
		assert.equal(
			(
				await h.request("PUT", "/api/skills/shared/sym-skill", {
					body: { description: "d", body: "b" },
				})
			).status,
			400,
		);
		assert.equal(
			(await h.request("DELETE", "/api/skills/shared/sym-skill", { body: {} })).status,
			400,
		);
		assert.equal(existsSync(path.join(outside, "SKILL.md")), true);
	});
});

test("skills API: atomic writes persist across server and harness restart", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-skills-restart-"));
	try {
		const models1 = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
		const h1 = await openBotHarness({ models: models1, dataDir, sandbox: false });
		const auth1 = new Auth(loadOwnerKey(dataDir), new SessionStore(dataDir));
		const web1 = await startWebServer({ bot: h1, auth: auth1, host: "127.0.0.1", port: 0 });
		const cookie1 = await signIn(web1);
		const putRes = await httpRequest(
			`${web1.url}/api/skills/pi/morning-routine`,
			"PUT",
			{ Cookie: cookie1, Origin: web1.url, "Content-Type": "application/json" },
			JSON.stringify({ description: "Run morning checks", body: "## Steps\n- Check mail" }),
		);
		assert.equal(putRes.status, 200);
		await web1.close();
		await h1.close();

		const models2 = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
		const h2 = await openBotHarness({ models: models2, dataDir, sandbox: false });
		const auth2 = new Auth(loadOwnerKey(dataDir), new SessionStore(dataDir));
		const web2 = await startWebServer({ bot: h2, auth: auth2, host: "127.0.0.1", port: 0 });
		const cookie2 = await signIn(web2);
		const got = await httpRequest(`${web2.url}/api/skills/pi/morning-routine`, "GET", {
			Cookie: cookie2,
		});
		assert.equal(got.status, 200);
		assert.equal(got.json.description, "Run morning checks");
		assert.equal(got.json.body, "## Steps\n- Check mail");

		await web2.close();
		await h2.close();
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
