// Permissions wave 4 HTTP boundary: owner auth, strict patches, stored permissions and safe server information.
import assert from "node:assert/strict";
import test from "node:test";
import { readPermissions } from "../../src/core/permissions-store.ts";
import { formatVersion, gitShortCommit, packageVersion } from "../../src/core/version.ts";
import { startFakeMcpServer } from "../helpers/fake-mcp-server.ts";
import { withServer } from "./helpers.ts";

const permissionsPath = "/api/settings/permissions";
const version = formatVersion(packageVersion(), gitShortCommit());

test("rule API validates input, trims text, limits lists and removes by server id", async () => {
	await withServer(async (h) => {
		const route = `${permissionsPath}/rules`;
		for (const body of [
			{ list: "other", text: "hello" },
			{ list: "ask", text: "  " },
			{ list: "allow", text: "x".repeat(1001) },
			{ list: "ask", text: 3 },
			{ list: "ask", text: "hi", id: "mine" },
		]) {
			const reply = await h.request("POST", route, { body });
			assert.equal(reply.status, 400, reply.text);
			assert.equal(typeof reply.json.error, "string");
		}
		const saved = await h.request("POST", route, {
			body: { list: "ask", text: "  Purchases over $50  " },
		});
		assert.equal(saved.status, 200, saved.text);
		assert.equal(saved.json.askRules[0].text, "Purchases over $50");
		assert.equal(typeof saved.json.askRules[0].id, "string");
		assert.equal(typeof saved.json.askRules[0].createdAt, "number");
		for (let i = 1; i < 50; i++)
			assert.equal(
				(await h.request("POST", route, { body: { list: "ask", text: `Rule ${i}` } })).status,
				200,
			);
		assert.equal(
			(await h.request("POST", route, { body: { list: "ask", text: "Overflow" } })).status,
			400,
		);
		const removed = await h.request("DELETE", `${route}/${saved.json.askRules[0].id}`);
		assert.equal(removed.status, 200);
		assert.equal(removed.json.askRules.length, 49);
		assert.equal(removed.json.allowRules.length, 0);
	});
});

test("permissions, rule and server routes require the owner session; writes require same Origin and JSON", async () => {
	await withServer(async (h) => {
		for (const [method, path] of [
			["GET", permissionsPath],
			["PUT", permissionsPath],
			["POST", `${permissionsPath}/rules`],
			["DELETE", `${permissionsPath}/rules/x`],
			["GET", "/api/server"],
		]) {
			const reply = await h.request(method, path as string, {
				cookie: false,
				body: { mode: "ask" },
			});
			assert.equal(reply.status, 401, `${method} ${path}`);
		}
		const writes = [
			["PUT", permissionsPath, { computer: "never" }],
			["POST", `${permissionsPath}/rules`, { list: "ask", text: "Purchases" }],
			["DELETE", `${permissionsPath}/rules/x`, {}],
		] as const;
		for (const [method, path, body] of writes) {
			for (const origin of [undefined, "https://other.example"]) {
				const reply = await h.request(method, path, { body, headers: { Origin: origin } });
				assert.equal(reply.status, 403, `${method} ${path} ${reply.text}`);
			}
			const notJson = await h.request(method, path, {
				body,
				headers: { "Content-Type": "text/plain" },
			});
			assert.equal(notJson.status, 415, `${method} ${path} ${notJson.text}`);
		}
		assert.deepEqual(await readPermissions(h.bot.harness), {
			mode: "auto",
			computer: "allow",
			askRules: [],
			allowRules: [],
		});
	});
});

test("PUT permissions returns and stores each mode and Computer rule, preserving omitted fields", async () => {
	await withServer(async (h) => {
		const initial = await h.get(permissionsPath);
		assert.equal(initial.status, 200);
		assert.deepEqual(initial.json, {
			mode: "auto",
			computer: "allow",
			askRules: [],
			allowRules: [],
		});
		for (const mode of ["ask", "allow-all", "auto"]) {
			for (const computer of ["never", "ask", "allow"]) {
				const expected = { mode, computer, askRules: [], allowRules: [] };
				const saved = await h.request("PUT", permissionsPath, { body: { mode, computer } });
				assert.equal(saved.status, 200, saved.text);
				assert.deepEqual(saved.json, expected);
				const read = await h.get(permissionsPath);
				assert.equal(read.status, 200);
				assert.deepEqual(read.json, expected);
				assert.deepEqual(await readPermissions(h.bot.harness), expected);
			}
		}
		assert.deepEqual(
			(await h.request("PUT", permissionsPath, { body: { computer: "never" } })).json,
			{ mode: "auto", computer: "never", askRules: [], allowRules: [] },
		);
		assert.deepEqual((await h.request("PUT", permissionsPath, { body: { mode: "ask" } })).json, {
			mode: "ask",
			computer: "never",
			askRules: [],
			allowRules: [],
		});
		assert.deepEqual(await readPermissions(h.bot.harness), {
			mode: "ask",
			computer: "never",
			askRules: [],
			allowRules: [],
		});
	});
});

test("invalid permissions bodies return plain 400 errors without changing any stored field", async () => {
	await withServer(async (h) => {
		const expected = { mode: "ask", computer: "never", askRules: [], allowRules: [] };
		await h.request("PUT", permissionsPath, { body: { mode: "ask", computer: "never" } });
		for (const body of [
			{},
			{ mode: "invalid" },
			{ computer: "off" },
			{ mode: null },
			{ computer: false },
			{ mode: 1 },
			{ computer: [] },
			{ unknown: "ask" },
			{ mode: "auto", extra: true },
			{ mode: "auto", computer: "invalid" },
			{ mode: "invalid", computer: "allow" },
			[],
			null,
		]) {
			const reply = await h.request("PUT", permissionsPath, { body });
			assert.equal(reply.status, 400, JSON.stringify(body));
			assert.equal(typeof reply.json.error, "string");
			assert.ok(reply.json.error.length > 0);
			assert.deepEqual(await readPermissions(h.bot.harness), expected);
			assert.deepEqual((await h.get(permissionsPath)).json, expected);
		}
		const empty = await h.request("PUT", permissionsPath);
		assert.equal(empty.status, 400, empty.text);
		assert.deepEqual(await readPermissions(h.bot.harness), expected);
	});
});

test("GET server reports the bound address and package version without sign-in tokens", async () => {
	await withServer(async (h) => {
		const reply = await h.get("/api/server");
		assert.equal(reply.status, 200);
		assert.deepEqual(reply.json, { online: true, address: h.web.url, version, hosts: [] });
		assert.equal(new URL(reply.json.address).search, "");
		assert.equal(reply.text.includes(h.cookie), false);
	});
});

test("GET server ignores the public template listener and reports only the main app address", async () => {
	await withServer(
		async (h) => {
			const reply = await h.get("/api/server");
			assert.equal(reply.status, 200);
			assert.deepEqual(reply.json, { online: true, address: h.web.url, version, hosts: [] });
		},
		{
			publicUrl: "http://127.0.0.1:8788/templates",
		},
	);
});

test("PATCH bot connectors accepts allow for a write-group tool and returns it in the bot DTO", async () => {
	const server = await startFakeMcpServer();
	try {
		await withServer(
			async (h) => {
				const connectors = [
					{ server: "notes", tools: { lookup: "read", append_note: "allow", send_mail: "off" } },
				];
				const patched = await h.request("PATCH", "/api/bots/pi", { body: { connectors } });
				assert.equal(patched.status, 200, patched.text);
				assert.equal(patched.json.bot.connectors[0].tools.append_note, "allow");
				const listed = await h.get("/api/bots");
				assert.equal(listed.status, 200);
				assert.equal(
					listed.json.bots.find((bot: { slug: string }) => bot.slug === "pi").connectors[0].tools
						.append_note,
					"allow",
				);
				const reviewPatched = await h.request("PATCH", "/api/bots/pi", {
					body: {
						connectors: [
							{
								server: "notes",
								tools: { lookup: "read", append_note: "review", send_mail: "off" },
							},
						],
					},
				});
				assert.equal(reviewPatched.status, 200, reviewPatched.text);
				assert.equal(reviewPatched.json.bot.connectors[0].tools.append_note, "review");
				const invalid = await h.request("PATCH", "/api/bots/pi", {
					body: { connectors: [{ server: "notes", tools: { append_note: "invalid" } }] },
				});
				assert.equal(invalid.status, 400);
				assert.match(invalid.json.error, /"read", "allow", "review", "write" or "off"/);
			},
			{ connectors: { servers: [{ name: "notes", url: server.url }] } },
		);
	} finally {
		await server.close();
	}
});
