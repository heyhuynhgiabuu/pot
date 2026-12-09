// The owner's server list (docs/connectors-design.md slice 4, src/core/connector-servers.ts): what a server entry may hold
// (a name, an https or loopback URL, HOW it authenticates — never a secret) and the file it lives in.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	ConnectorServerError,
	createConnectorServerStore,
	DEFAULT_API_KEY_HEADER,
	hostKind,
	parseServerEntry,
	serverConfigOf,
} from "../src/core/connector-servers.ts";

const tempDir = () => mkdtempSync(path.join(os.tmpdir(), "pibot-servers-"));

test("parseServerEntry: a name, an https URL (http on this machine), and how it authenticates — nothing else", () => {
	// No credential at all: `kind` absent.
	assert.deepEqual(parseServerEntry({ name: "docs", url: "https://docs.example/mcp" }), {
		name: "docs",
		url: "https://docs.example/mcp",
	});
	// A bearer server, and a loopback one over plain http (how a local server is reached): an IP literal is refused unless
	// the owner accepts it, and the acceptance is recorded on the entry (review M1).
	assert.throws(
		() => parseServerEntry({ name: "notes", url: "http://127.0.0.1:9000/mcp", kind: "bearer" }),
		ConnectorServerError,
	);
	assert.deepEqual(
		parseServerEntry({
			name: "notes",
			url: "http://127.0.0.1:9000/mcp",
			kind: "bearer",
			allowPrivate: true,
		}),
		{
			name: "notes",
			url: "http://127.0.0.1:9000/mcp",
			kind: "bearer",
			allowPrivate: true,
		},
	);
	// The api-key header is a NAME, and the default fills in when the owner names none.
	assert.deepEqual(
		parseServerEntry({ name: "keys", url: "https://k.example/mcp", kind: "api-key" }),
		{
			name: "keys",
			url: "https://k.example/mcp",
			kind: "api-key",
			header: DEFAULT_API_KEY_HEADER,
		},
	);
	assert.equal(
		parseServerEntry({
			name: "keys",
			url: "https://k.example/mcp",
			kind: "api-key",
			header: "X-Team-Key",
		}).header,
		"X-Team-Key",
	);
	// The owner's acceptance is recorded, and a hostname is never refused for being an address it might resolve to.
	assert.deepEqual(
		parseServerEntry({ name: "local", url: "https://10.0.0.5/mcp", allowPrivate: true }),
		{
			name: "local",
			url: "https://10.0.0.5/mcp",
			allowPrivate: true,
		},
	);
	assert.deepEqual(parseServerEntry({ name: "docs", url: "https://example.com/mcp" }), {
		name: "docs",
		url: "https://example.com/mcp",
	});

	// The URL is trimmed.
	assert.equal(
		parseServerEntry({ name: "docs", url: "  https://docs.example/mcp  " }).url,
		"https://docs.example/mcp",
	);

	const refused: [string, unknown][] = [
		["not an object", "docs"],
		["an array", []],
		[
			"an unknown field (a static header object is a secret)",
			{ name: "docs", url: "https://d.example", headers: { Authorization: "Bearer x" } },
		],
		["a secret field", { name: "docs", url: "https://d.example", secret: "sk-1" }],
		["no name", { url: "https://d.example" }],
		["an empty name", { name: "", url: "https://d.example" }],
		["an uppercase name", { name: "Docs", url: "https://d.example" }],
		["a name with a space", { name: "my docs", url: "https://d.example" }],
		["a name with a colon (a vault key part)", { name: "a:b", url: "https://d.example" }],
		["a 33-character name", { name: `a${"b".repeat(32)}`, url: "https://d.example" }],
		["no url", { name: "docs" }],
		["an empty url", { name: "docs", url: "  " }],
		["not a URL", { name: "docs", url: "docs.example" }],
		["plain http off this machine", { name: "docs", url: "http://d.example/mcp" }],
		["a userinfo password", { name: "docs", url: "https://user:pw@d.example/mcp" }],
		[
			"a query string (a token belongs in the vault)",
			{ name: "docs", url: "https://d.example/mcp?key=1" },
		],
		["a fragment", { name: "docs", url: "https://d.example/mcp#x" }],
		["an over-long URL", { name: "docs", url: `https://d.example/${"a".repeat(2100)}` }],
		["an unknown kind", { name: "docs", url: "https://d.example", kind: "oauth" }],
		[
			"a header without api-key",
			{ name: "docs", url: "https://d.example", kind: "bearer", header: "x-k" },
		],
		[
			"a header that is not a token",
			{ name: "docs", url: "https://d.example", kind: "api-key", header: "x k" },
		],
		[
			"a header with a value in it",
			{ name: "docs", url: "https://d.example", kind: "api-key", header: "x-k: sk-1" },
		],
		[
			"the transport's own header",
			{ name: "docs", url: "https://d.example", kind: "api-key", header: "authorization" },
		],
		[
			"a reserved header",
			{ name: "docs", url: "https://d.example", kind: "api-key", header: "Cookie" },
		],
	];
	for (const [what, value] of refused) {
		assert.throws(
			() => parseServerEntry(value),
			(error: unknown) => error instanceof ConnectorServerError,
			what,
		);
	}
});

test("serverConfigOf: what connectors.ts connects with, and it holds no secret", () => {
	assert.deepEqual(serverConfigOf({ name: "docs", url: "https://d.example/mcp" }), {
		name: "docs",
		url: "https://d.example/mcp",
	});
	assert.deepEqual(
		serverConfigOf({ name: "notes", url: "https://n.example/mcp", kind: "bearer" }),
		{ name: "notes", url: "https://n.example/mcp", auth: { kind: "bearer" } },
	);
	assert.deepEqual(
		serverConfigOf({ name: "keys", url: "https://k.example/mcp", kind: "api-key", header: "x-k" }),
		{ name: "keys", url: "https://k.example/mcp", auth: { kind: "apiKey", header: "x-k" } },
	);
});

test("the store: 0600, atomic, an absent file is none, a broken one throws, and one bad entry is skipped", () => {
	const dir = tempDir();
	try {
		const file = path.join(dir, "state", "connector-servers.json");
		const store = createConnectorServerStore(file);
		assert.deepEqual(store.load(), [], "nothing stored yet");

		const entries = [
			{ name: "docs", url: "https://docs.example/mcp" },
			{ name: "keys", url: "https://k.example/mcp", kind: "api-key" as const, header: "x-k" },
		];
		store.save(entries);
		assert.equal(statSync(file).mode & 0o777, 0o600, "the file is the owner's own");
		assert.match(readFileSync(file, "utf8"), /"name": "docs"/);
		assert.deepEqual(store.load(), [
			{ name: "docs", url: "https://docs.example/mcp" },
			{ name: "keys", url: "https://k.example/mcp", kind: "api-key", header: "x-k" },
		]);

		// A hand-edited entry that is no longer valid is reported and skipped: the harness still opens on the rest.
		writeFileSync(
			file,
			JSON.stringify({
				servers: [
					{ name: "docs", url: "https://docs.example/mcp" },
					{ name: "Bad Name", url: "https://d.example" },
				],
			}),
			{ mode: 0o600 },
		);
		chmodSync(file, 0o600);
		assert.deepEqual(
			store.load().map((entry) => entry.name),
			["docs"],
		);

		// A file that is not JSON, or not the shape, is an error (never read as "no servers").
		writeFileSync(file, "{not json", { mode: 0o600 });
		assert.throws(() => store.load(), /not valid JSON/);
		writeFileSync(file, "[]", { mode: 0o600 });
		assert.throws(() => store.load(), /must hold/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("hostKind: what counts as an IP literal, and which literals are private (review M1)", () => {
	for (const host of ["example.com", "docs.example", "localhost"])
		assert.deepEqual(hostKind(host), { literal: false, private: false }, host);
	for (const host of [
		"10.1.2.3",
		"172.20.0.1",
		"192.168.0.5",
		"127.0.0.1",
		"169.254.169.254",
		"100.100.0.1",
		"0.0.0.0",
	])
		assert.deepEqual(hostKind(host), { literal: true, private: true }, host);
	// A public literal is still a literal: it is the owner's call, not the parser's.
	assert.deepEqual(hostKind("93.184.216.34"), { literal: true, private: false });
	for (const host of ["[::1]", "[fd12::1]", "[fe80::1]", "[::ffff:192.168.0.1]"])
		assert.equal(hostKind(host).private, true, host);
	assert.deepEqual(hostKind("[2606:4700::1111]"), { literal: true, private: false });
});
