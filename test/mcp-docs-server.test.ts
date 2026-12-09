// The example MCP server under scripts/ (docs/connectors-design.md slice 4, review m6): it answers only this machine, takes
// no browser request, compares its token in constant time and reads a bounded body. Run over real HTTP on 127.0.0.1, as
// the integration test runs it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const repo = path.resolve(import.meta.dirname, "..");
const TOKEN = "server-token-1f4d-SENTINEL";

/** The URL the server wrote once listening (it starts on an ephemeral port). */
async function waitForUrl(file: string): Promise<string> {
	for (let attempt = 0; attempt < 400; attempt += 1) {
		if (existsSync(file)) {
			const text = readFileSync(file, "utf8").trim();
			if (text !== "") return text;
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`${file} never appeared`);
}

/** One raw request with the headers a test chooses: the point is what the server does with them. */
function raw(
	url: string,
	options: { method?: string; headers?: Record<string, string | string[]>; body?: string },
): Promise<{ status: number; text: string }> {
	const target = new URL(url);
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				host: target.hostname,
				port: target.port,
				path: target.pathname,
				method: options.method ?? "POST",
				headers: options.headers,
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () =>
					resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
				);
			},
		);
		req.on("error", reject);
		req.end(options.body);
	});
}

test("the example MCP server: loopback Host only, no browser request, constant-time token, bounded body", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-docs-server-"));
	const urlFile = path.join(dir, "url");
	const child = spawn(
		process.execPath,
		[
			path.join(repo, "scripts", "connectors-mcp-server.ts"),
			"--port",
			"0",
			"--token",
			TOKEN,
			"--notes",
			path.join(dir, "notes"),
			"--url-file",
			urlFile,
		],
		{ cwd: repo, stdio: ["ignore", "pipe", "pipe"] },
	);
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		stderr += chunk;
	});
	try {
		const url = await waitForUrl(urlFile);
		const host = new URL(url).host;
		const initialize = JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-11-25",
				capabilities: {},
				clientInfo: { name: "t", version: "1" },
			},
		});
		const auth = { Authorization: `Bearer ${TOKEN}` };

		// The happy path, to prove the rest is the guard and not a broken server.
		const ok = await raw(url, {
			headers: { ...auth, Host: host, "content-type": "application/json" },
			body: initialize,
		});
		assert.equal(ok.status, 200, ok.text);
		assert.match(ok.text, /pi-bot-docs/);

		// A Host that is not this machine: DNS rebinding, the reason the check exists (review m6).
		for (const foreign of ["evil.example", "evil.example:80", "10.0.0.5"]) {
			const reply = await raw(url, {
				headers: { ...auth, Host: foreign, "content-type": "application/json" },
				body: initialize,
			});
			assert.equal(reply.status, 403, foreign);
			assert.match(reply.text, /host not allowed/);
		}
		// A browser request: a cross-site POST always carries an Origin.
		const browser = await raw(url, {
			headers: {
				...auth,
				Host: host,
				Origin: "http://evil.example",
				"content-type": "application/json",
			},
			body: initialize,
		});
		assert.equal(browser.status, 403);
		assert.match(browser.text, /browser/);
		// No token, a wrong token, a token that is a prefix of the right one: all refused.
		for (const token of [undefined, "wrong", `${TOKEN}x`, TOKEN.slice(0, -1)]) {
			const reply = await raw(url, {
				headers: {
					...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
					Host: host,
					"content-type": "application/json",
				},
				body: initialize,
			});
			assert.equal(reply.status, 401, String(token));
		}
		// A body over the cap is 413, by its declared length and by its actual size.
		const declared = await raw(url, {
			headers: {
				...auth,
				Host: host,
				"content-type": "application/json",
				"content-length": String(1024 * 1024),
			},
			body: "{}",
		});
		assert.equal(declared.status, 413, declared.text);
		const huge = await raw(url, {
			headers: { ...auth, Host: host, "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: { x: "a".repeat(400_000) },
			}),
		});
		assert.equal(huge.status, 413, huge.text);
		assert.equal(stderr.includes(TOKEN), false, "the server never prints its token");
	} finally {
		child.kill("SIGTERM");
		await new Promise((resolve) => child.once("exit", resolve));
		rmSync(dir, { recursive: true, force: true });
	}
});
