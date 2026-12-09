#!/usr/bin/env node
import {
	appendFileSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
// A real, standalone streamable-HTTP MCP server over this repo's docs/ folder, for the connectors live check
// (docs/connectors-design.md slice 4). It is a SEPARATE PROCESS on purpose: the harness talks to it over real HTTP on
// 127.0.0.1, the same way it would talk to a server on the internet, and nothing leaves this machine.
//
// Tools (all of them over `docs/` only):
//   - `list_docs`   read   the markdown files under docs/, with their sizes;
//   - `read_doc`    read   one file's text, or its first `maxBytes` bytes;
//   - `search_docs` read   files whose text contains a word or phrase, with one matching line each;
//   - `append_note` WRITE  append a line to a note file in the directory given by --notes (a temp dir), which is what
//                          makes the approval card real: the tool changes something, the gate stops it until the owner
//                          allows it once, and the retry then really writes.
// Nothing else is exposed: no shell, no write into docs/, no outbound request.
//
//   node scripts/connectors-mcp-server.ts [--port <n>] [--token <secret>] [--notes <dir>] [--docs <dir>]
//        [--url-file <path>]
//
// `--port 0` (the default) picks a free port; the chosen URL is printed on stdout as `listening on http://...` and, with
// `--url-file`, written there once — which is how a parent process waits for the port. `--token` makes the server require
// `Authorization: Bearer <secret>` on every request (401 otherwise), so the credential path is real too. The token is
// never printed. SIGINT/SIGTERM close the listener. Speaks MCP 2025-11-25 over plain JSON responses: initialize,
// notifications/initialized, tools/list, tools/call, and a DELETE for the session teardown. Not part of `npm test`.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { CallToolResult, Tool } from "@earendil-works/pi-mcp";

const repo = path.resolve(import.meta.dirname, "..");

/** What one line of `--help` says. */
const USAGE =
	"usage: connectors-mcp-server.ts [--port <n>] [--token <secret>] [--notes <dir>] [--docs <dir>] [--url-file <path>]";

type Options = { port: number; token?: string; notes: string; docs: string; urlFile?: string };

function parseArgs(argv: readonly string[]): Options {
	const options: Options = {
		port: 0,
		notes: path.join(repo, "state", "connector-notes"),
		docs: path.join(repo, "docs"),
	};
	for (let index = 0; index < argv.length; index += 1) {
		const flag = argv[index];
		const value = argv[index + 1];
		if (flag === "--help" || flag === "-h") {
			process.stdout.write(`${USAGE}\n`);
			process.exit(0);
		}
		if (value === undefined) throw new Error(`missing value for ${flag}\n${USAGE}`);
		index += 1;
		if (flag === "--port") options.port = Number(value);
		else if (flag === "--token") options.token = value;
		else if (flag === "--notes") options.notes = path.resolve(value);
		else if (flag === "--docs") options.docs = path.resolve(value);
		else if (flag === "--url-file") options.urlFile = path.resolve(value);
		else throw new Error(`unknown flag ${flag}\n${USAGE}`);
	}
	if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535)
		throw new Error("--port must be 0 to 65535");
	return options;
}

const TOOLS: Tool[] = [
	{
		name: "list_docs",
		title: "List documents",
		description:
			"List the markdown files in this repository's docs/ folder, newest first, with their sizes.",
		inputSchema: { type: "object", properties: {} },
		annotations: { readOnlyHint: true, openWorldHint: false },
	},
	{
		name: "read_doc",
		title: "Read a document",
		description: "Read one document from docs/ by its file name, or its first `maxBytes` bytes.",
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string", description: 'The file name, such as "connectors-design.md".' },
				maxBytes: {
					type: "number",
					description: "How much to read; the default is the whole file.",
				},
			},
			required: ["name"],
		},
		annotations: { readOnlyHint: true, openWorldHint: false },
	},
	{
		name: "search_docs",
		title: "Search the documents",
		description:
			"Find documents in docs/ whose text contains a phrase, with one matching line each.",
		inputSchema: {
			type: "object",
			properties: {
				query: { type: "string", description: "The phrase to look for (case-insensitive)." },
				limit: { type: "number", description: "How many files to report; the default is 10." },
			},
			required: ["query"],
		},
		annotations: { readOnlyHint: true, openWorldHint: false },
	},
	{
		name: "append_note",
		title: "Append a note",
		description: "Append one line to a note file (in the server's notes folder, not in docs/).",
		inputSchema: {
			type: "object",
			properties: {
				key: { type: "string", description: 'The note\'s name: letters, digits, "-" or "_".' },
				text: { type: "string", description: "The line to append." },
			},
			required: ["key", "text"],
		},
		// No readOnlyHint: a NEW connector record pre-fills "write" and the call needs the owner's approval.
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
	},
];

/** A document name that is one plain file name inside docs/ (no path, no dot-dot): nothing outside can be read. */
function docPath(docs: string, name: unknown): string {
	const text = String(name ?? "");
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(text))
		throw new Error(`"name" must be a file name in docs/, such as "design.md"`);
	const file = path.join(docs, text);
	if (path.dirname(file) !== docs) throw new Error(`"name" must stay inside docs/`);
	return file;
}

/** The markdown files of docs/, newest first. */
function docsList(docs: string): { name: string; bytes: number; modified: string }[] {
	const entries = readdirSync(docs, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
		.map((entry) => {
			const stats = statSync(path.join(docs, entry.name));
			return { name: entry.name, bytes: stats.size, modified: stats.mtime.toISOString() };
		});
	return entries.sort((a, b) => (a.name < b.name ? -1 : 1));
}

function callTool(options: Options, name: string, args: Record<string, unknown>): CallToolResult {
	if (name === "list_docs") {
		const files = docsList(options.docs);
		const lines = files.map((file) => `${file.name} (${file.bytes} bytes)`);
		return {
			content: [
				{ type: "text", text: `${files.length} document(s) in docs/:\n${lines.join("\n")}` },
			],
			structuredContent: { count: files.length, files },
		};
	}
	if (name === "read_doc") {
		const file = docPath(options.docs, args.name);
		const text = readFileSync(file, "utf8");
		const limit =
			typeof args.maxBytes === "number" ? Math.max(0, Math.trunc(args.maxBytes)) : undefined;
		const shown = limit === undefined ? text : text.slice(0, limit);
		return {
			content: [
				{
					type: "text",
					text: `docs/${path.basename(file)} (${text.length} characters${limit === undefined ? "" : `, first ${shown.length}`}):\n${shown}`,
				},
			],
		};
	}
	if (name === "search_docs") {
		const query = String(args.query ?? "").trim();
		if (query === "") throw new Error('"query" must not be empty');
		const limit = typeof args.limit === "number" ? Math.max(1, Math.trunc(args.limit)) : 10;
		const needle = query.toLowerCase();
		const hits: { name: string; line: string }[] = [];
		for (const file of docsList(options.docs)) {
			const lines = readFileSync(path.join(options.docs, file.name), "utf8").split("\n");
			const found = lines.find((line) => line.toLowerCase().includes(needle));
			if (found !== undefined && hits.length < limit)
				hits.push({ name: file.name, line: found.trim().slice(0, 200) });
		}
		return {
			content: [
				{
					type: "text",
					text:
						hits.length === 0
							? `no document in docs/ contains ${JSON.stringify(query)}`
							: `${hits.length} document(s) contain ${JSON.stringify(query)}:\n` +
								hits.map((hit) => `${hit.name}: ${hit.line}`).join("\n"),
				},
			],
			structuredContent: { query, hits },
		};
	}
	if (name === "append_note") {
		const key = String(args.key ?? "");
		if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(key))
			throw new Error('"key" must be letters, digits, "-" or "_"');
		const text = String(args.text ?? "");
		if (text === "") throw new Error('"text" must not be empty');
		mkdirSync(options.notes, { recursive: true, mode: 0o700 });
		appendFileSync(path.join(options.notes, `${key}.txt`), `${text}\n`, { mode: 0o600 });
		const lines = readFileSync(path.join(options.notes, `${key}.txt`), "utf8")
			.split("\n")
			.filter((line) => line !== "").length;
		return { content: [{ type: "text", text: `${lines} line(s) in note ${key}` }] };
	}
	return { content: [{ type: "text", text: `unknown tool ${name}` }], isError: true };
}

function main(): void {
	const options = parseArgs(process.argv.slice(2));
	const server: Server = createServer((request, response) => {
		void handle(request, response).catch((error: unknown) => {
			if (error instanceof HttpError413) {
				if (!response.headersSent)
					response.writeHead(413, { connection: "close" }).end("body too large");
				else response.end();
				return;
			}
			const detail = error instanceof Error ? error.message : String(error);
			if (!response.headersSent)
				response.writeHead(500, { "content-type": "text/plain" }).end(detail);
			else response.end();
		});
	});

	async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		// A server on this machine answers only to this machine and takes no browser request (review m6): a foreign Host is
		// DNS rebinding, and an Origin means a web page (a cross-site POST) rather than an MCP client.
		const host = (request.headers.host ?? "").toLowerCase();
		const hostName = /^(\[[0-9a-f:.]+\]|[^:]+)(:\d+)?$/.exec(host)?.[1] ?? "";
		if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(hostName)) {
			response.writeHead(403).end("host not allowed");
			return;
		}
		if (request.headers.origin !== undefined) {
			response.writeHead(403).end("browser requests are not accepted");
			return;
		}
		if (
			options.token !== undefined &&
			!tokenMatches(request.headers.authorization, options.token)
		) {
			response
				.writeHead(401, { "www-authenticate": 'Bearer realm="pi-bot-docs"' })
				.end("unauthorized");
			return;
		}
		if (request.method === "DELETE") {
			response.writeHead(200).end(); // the client's session teardown: nothing is kept between requests
			return;
		}
		if (request.method === "GET") {
			response.writeHead(405).end(); // no server-to-client stream, as the spec allows
			return;
		}
		const body = await readBody(request);
		let message: Record<string, unknown>;
		try {
			message = JSON.parse(body) as Record<string, unknown>;
		} catch {
			response.writeHead(400).end("body is not JSON");
			return;
		}
		if (message.id === undefined) {
			response.writeHead(202).end(); // a notification (notifications/initialized)
			return;
		}
		const id = message.id;
		const reply = (result: unknown) =>
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
		try {
			switch (message.method) {
				case "initialize":
					reply({
						protocolVersion: "2025-11-25",
						capabilities: { tools: {} },
						serverInfo: { name: "pi-bot-docs", version: "1" },
					});
					return;
				case "tools/list":
					reply({ tools: TOOLS });
					return;
				case "tools/call": {
					const params = (message.params ?? {}) as Record<string, unknown>;
					const name = String(params.name);
					const args = (params.arguments ?? {}) as Record<string, unknown>;
					// A bad argument is a FAILED tool result (isError), not a protocol error: the model reads the sentence.
					reply(
						(() => {
							try {
								return callTool(options, name, args);
							} catch (error) {
								return {
									content: [
										{
											type: "text" as const,
											text: error instanceof Error ? error.message : "the call failed",
										},
									],
									isError: true,
								};
							}
						})(),
					);
					return;
				}
				default:
					response.writeHead(200, { "content-type": "application/json" }).end(
						JSON.stringify({
							jsonrpc: "2.0",
							id,
							error: { code: -32601, message: "Method not found" },
						}),
					);
			}
		} catch (error) {
			response.writeHead(200, { "content-type": "application/json" }).end(
				JSON.stringify({
					jsonrpc: "2.0",
					id,
					error: { code: -32603, message: error instanceof Error ? error.message : "failed" },
				}),
			);
		}
	}

	server.listen(options.port, "127.0.0.1", () => {
		const { port } = server.address() as AddressInfo;
		const url = `http://127.0.0.1:${port}/mcp`;
		if (options.urlFile !== undefined) writeFileSync(options.urlFile, `${url}\n`, { mode: 0o600 });
		process.stdout.write(
			`listening on ${url}${options.token === undefined ? "" : " (bearer token required)"}\n`,
		);
	});
	const shutdown = () => {
		server.close(() => process.exit(0));
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}

/** How much of one request the server reads: an MCP call is a few kilobytes, and a body is not a place to waste memory. */
const MAX_BODY_BYTES = 256 * 1024;

/**
 * The whole request body as text, refusing anything over `MAX_BODY_BYTES` (review m6): the declared length first, then the
 * running total, since a client can lie about or omit its length.
 */
async function readBody(request: IncomingMessage): Promise<string> {
	const declared = Number(request.headers["content-length"]);
	if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new HttpError413();
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const buffer = Buffer.from(chunk as Uint8Array);
		size += buffer.length;
		if (size > MAX_BODY_BYTES) throw new HttpError413();
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** Thrown by `readBody` for a body over the cap; `handle` answers 413. */
class HttpError413 extends Error {
	constructor() {
		super("body too large");
		this.name = "HttpError413";
	}
}

/**
 * Whether the request's `Authorization` header is `Bearer <the token>`, compared in constant time (review m6): a client
 * that sends many tokens must not be able to learn one from how long a comparison takes.
 */
function tokenMatches(header: string | undefined, token: string): boolean {
	const expected = `Bearer ${token}`;
	const given = header ?? "";
	const length = Math.max(expected.length, given.length);
	let difference = expected.length === given.length ? 0 : 1;
	for (let index = 0; index < length; index += 1)
		difference |= (expected.charCodeAt(index) || 0) ^ (given.charCodeAt(index) || 0);
	return difference === 0;
}

main();
