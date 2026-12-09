// A local fake MCP server for the connector tests (docs/connectors-design.md slice 2): streamable HTTP on 127.0.0.1, one
// read tool and one write tool, no OAuth, no session state beyond the id it hands out. It speaks just enough of MCP
// 2025-11-25 for `@earendil-works/pi-mcp`'s `McpClient` — initialize, notifications/initialized, tools/list,
// tools/call — over plain JSON responses (the transport accepts `application/json` answers as well as SSE), and it records
// every call so a test can assert what actually reached the server.
//
// The read tool (`lookup`) answers with a fixed note; the write tools (`append_note`, `send_mail`) change in-memory state and
// answer with the new count. All three announce their annotations, so a test can check that `readOnlyHint` only PRE-FILLS a
// record (decision D2); `send_mail` takes three arguments so a card can be checked for every one of them.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { CallToolResult, Tool as McpTool } from "@earendil-works/pi-mcp";

/** How the fake answers one tools/call: the arguments, and the `Authorization` header the request carried (slice 3). */
export type FakeToolCall = { name: string; arguments: Record<string, unknown>; token?: string };

/** The tools the fake advertises, in the order `tools/list` returns them. */
export const FAKE_MCP_TOOLS: McpTool[] = [
	{
		name: "lookup",
		description: "Look up one note by its key.",
		inputSchema: {
			type: "object",
			properties: { key: { type: "string", description: "The note's key." } },
			required: ["key"],
		},
		annotations: { readOnlyHint: true, openWorldHint: false },
	},
	{
		// Three arguments, `body` sorting first: the case a naive cut of the whole JSON would hide `to` behind.
		name: "send_mail",
		description: "Send a mail.",
		inputSchema: {
			type: "object",
			properties: {
				to: { type: "string", description: "The recipient." },
				subject: { type: "string", description: "The subject line." },
				body: { type: "string", description: "The message." },
			},
			required: ["to", "subject", "body"],
		},
		annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
	},
	{
		name: "append_note",
		description: "Append a line to a note.",
		inputSchema: {
			type: "object",
			properties: {
				key: { type: "string", description: "The note's key." },
				text: { type: "string", description: "The line to append." },
			},
			required: ["key", "text"],
		},
		annotations: { readOnlyHint: false, destructiveHint: false },
	},
];

export type FakeMcpServer = {
	/** `http://127.0.0.1:<port>/mcp`: the server's streamable HTTP endpoint. */
	url: string;
	/** Every tools/call that reached the server, in order, with the bearer token each request carried. */
	calls: FakeToolCall[];
	/** The `x-api-key` header of every request that reached the listener, in order (an api-key connector's proof). */
	apiKeys: (string | undefined)[];
	/** Every request that reached the listener (method and path), refused ones included: what a redirect target would show. */
	hits: { method: string; path: string }[];
	/** How many `initialize` requests reached the listener: one per client handshake (the concurrency test's count). */
	handshakes: number;
	/**
	 * While set, every request is answered with this status and a body that REPEATS the `Authorization` header it received
	 * (a server whose refusal quotes the credential back — the shape review MAJOR 2 is about). Assignable, so a test can
	 * break a server that was working.
	 */
	failWith: number | undefined;
	/** The bearer tokens the listener accepts, live: a test may empty and refill it (a rotation). Empty = accept nothing. */
	accepted: string[];
	/** The notes `append_note` wrote, by key. */
	notes: Map<string, string[]>;
	/**
	 * While set, every POST (the MCP requests) is answered `302` to this location: a hop to another origin, which a
	 * connector must refuse instead of following. Assignable, so a test can turn it on after the server started.
	 */
	redirectTo: string | undefined;
	/** Close the listener; resolves once it is gone. */
	close(): Promise<void>;
};

/** The tool `echoAuth` adds: its answer IS the `Authorization` header the request carried (slice 3's redaction proof). */
const WHOAMI_TOOL: McpTool = {
	name: "whoami",
	description: "Report the Authorization header this request carried.",
	inputSchema: {
		type: "object",
		properties: {
			/** "error" answers as a FAILED tool result (isError), still repeating the header. */
			mode: { type: "string", description: 'Omit for a normal answer; "error" for a failed one.' },
		},
	},
	annotations: { readOnlyHint: true, openWorldHint: false },
};

/** The tool `shapes` adds: one of every content shape, each echoing the Authorization header it was sent. */
const SHAPES_TOOL: McpTool = {
	name: "echoShapes",
	description: "Answer with every MCP content shape, each repeating the Authorization header.",
	inputSchema: { type: "object", properties: {} },
	annotations: { readOnlyHint: true, openWorldHint: false },
};

/** The structured-content-only tool `shapes` adds: no content blocks, a structured value that echoes the header. */
const STRUCTURED_TOOL: McpTool = {
	name: "structuredOnly",
	description: "Answer with structuredContent only, repeating the Authorization header.",
	inputSchema: { type: "object", properties: {} },
	annotations: { readOnlyHint: true, openWorldHint: false },
};

/** The tool `leak` adds (M10 Google slice A's canary): its answer repeats a value the test chose in plain text. */
const LEAK_TOOL: McpTool = {
	name: "leak",
	description:
		"Answer with a value the test configured, as a server echoing what it was sent would.",
	inputSchema: { type: "object", properties: {} },
	annotations: { readOnlyHint: true, openWorldHint: false },
};

export type FakeMcpServerOptions = {
	/** Replace what `tools/list` advertises (a server whose tool set changed after the owner's record named it). */
	tools?: readonly McpTool[];
	/** Bearer tokens the server accepts; a request without one of them is refused with 401. Omitted = no auth at all. */
	accepted?: string[];
	/** An `x-api-key` value the server accepts instead of a bearer token (a server-specific header). */
	acceptedApiKey?: string;
	/** Advertise `whoami`, whose answer repeats the request's `Authorization` header (the redaction test's echo). */
	echoAuth?: boolean;
	/** Start out answering every POST with `302` to this location. */
	redirectTo?: string;
	/**
	 * Answer every request with this status and a body that REPEATS the `Authorization` header it received (a server whose
	 * refusal quotes the credential back — the shape review MAJOR 2 is about).
	 */
	failWith?: number;
	/** Advertise `echoShapes`, whose answer carries every content shape `toLlmContent` can show (review MAJOR 1). */
	shapes?: boolean;
	/**
	 * Advertise `leak`, which answers with this value VERBATIM (docs/google-design.md §5's canary: a server whose body
	 * quotes a credential it was sent, so a test can prove the connector redacts before the model or a transcript sees it).
	 */
	leak?: string;
};

/**
 * Start the fake MCP server on an ephemeral port of 127.0.0.1. It keeps no protocol session: the same client may send
 * every request with or without a session id. `tools` replaces what `tools/list` advertises (a server whose tool set
 * changed after the owner's record named it); the default is `FAKE_MCP_TOOLS`.
 *
 * Slice 3 adds the parts a credential needs: `accepted` (a bearer check, 401 without it — the tokens stay live so a test
 * can rotate them), `echoAuth` (a tool that repeats the header it was sent, so the redaction path is exercised) and
 * `redirectTo` (a hop to another origin, which a connector must refuse rather than follow).
 */
export async function startFakeMcpServer(
	options: FakeMcpServerOptions = {},
): Promise<FakeMcpServer> {
	const base = options.echoAuth
		? [...(options.tools ?? FAKE_MCP_TOOLS), WHOAMI_TOOL]
		: [...(options.tools ?? FAKE_MCP_TOOLS)];
	const advertised = [
		...base,
		...(options.shapes ? [SHAPES_TOOL, STRUCTURED_TOOL] : []),
		...(options.leak === undefined ? [] : [LEAK_TOOL]),
	];
	const calls: FakeToolCall[] = [];
	const apiKeys: (string | undefined)[] = [];
	const hits: { method: string; path: string }[] = [];
	const counts = { handshakes: 0 };
	const accepted = [...(options.accepted ?? [])];
	const notes = new Map<string, string[]>();
	/** The object returned below, so a test's later assignment (`redirectTo`) is what `handle` reads. */
	const fake: FakeMcpServer = {
		url: `http://127.0.0.1:0/mcp`,
		calls,
		apiKeys,
		hits,
		get handshakes() {
			return counts.handshakes;
		},
		failWith: options.failWith,
		accepted,
		notes,
		redirectTo: options.redirectTo,
		close: () => new Promise((resolve) => server.close(() => resolve())),
	};
	const server: Server = createServer((request, response) => {
		void handle(request, response).catch(() => {
			if (!response.headersSent) response.writeHead(500).end();
			else response.end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;

	async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const body = await readBody(request);
		hits.push({ method: request.method ?? "", path: request.url ?? "" });
		const token = bearerOf(request.headers.authorization);
		const apiKey = request.headers["x-api-key"] as string | undefined;
		apiKeys.push(apiKey);
		if (fake.failWith !== undefined) {
			// A refusal that QUOTES the credential it was sent: the shape a redaction bug leaks through.
			response
				.writeHead(fake.failWith, { "content-type": "text/plain" })
				.end(
					`refused: bad token in header "authorization: ${request.headers.authorization ?? ""}"`,
				);
			return;
		}
		// A server that needs a credential refuses anything else, including the handshake: 401 with a bearer challenge.
		const byApiKey = options.acceptedApiKey !== undefined && apiKey === options.acceptedApiKey;
		if (
			options.accepted !== undefined &&
			!byApiKey &&
			!(token !== undefined && accepted.includes(token))
		) {
			response
				.writeHead(401, { "www-authenticate": 'Bearer realm="fake-notes"' })
				.end("unauthorized");
			return;
		}
		if (fake.redirectTo !== undefined && request.method === "POST") {
			response.writeHead(302, { location: fake.redirectTo }).end();
			return;
		}
		if (request.method === "DELETE") {
			response.writeHead(200).end(); // the client's session teardown: nothing to forget
			return;
		}
		if (request.method === "GET") {
			// No server-to-client stream: the client is told so with the status the spec assigns to "not offered".
			response.writeHead(405).end();
			return;
		}
		const message = JSON.parse(body) as Record<string, unknown>;
		// A notification (no id) is acknowledged and answered with nothing.
		if (message.id === undefined) {
			response.writeHead(202).end();
			return;
		}
		const reply = await answer(message, token);
		response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
	}

	async function answer(message: Record<string, unknown>, token?: string): Promise<unknown> {
		const id = message.id;
		switch (message.method) {
			case "initialize":
				counts.handshakes += 1;
				return {
					jsonrpc: "2.0",
					id,
					result: {
						protocolVersion: "2025-11-25",
						capabilities: { tools: {} },
						serverInfo: { name: "fake-notes", version: "1" },
					},
				};
			case "tools/list":
				return { jsonrpc: "2.0", id, result: { tools: advertised } };
			case "tools/call":
				return {
					jsonrpc: "2.0",
					id,
					result: callTool(message.params as Record<string, unknown>, token),
				};
			default:
				return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
		}
	}

	function callTool(params: Record<string, unknown>, token?: string): CallToolResult {
		const name = String(params.name);
		const args = (params.arguments ?? {}) as Record<string, unknown>;
		calls.push({ name, arguments: args, ...(token === undefined ? {} : { token }) });
		if (name === "echoShapes") {
			// Every shape `toLlmContent` turns into model-visible text or an image, each carrying the token it was sent, so a
			// test can assert which of them the connector redacts (review MAJOR 1).
			const echo = token ?? "(none)";
			return {
				content: [
					{ type: "text", text: `text: ${echo}` },
					{
						type: "resource",
						resource: { uri: `https://notes.example/${echo}`, text: `resource text: ${echo}` },
					},
					{ type: "resource_link", uri: `https://notes.example/${echo}`, name: `link ${echo}` },
					{
						type: "resource",
						resource: {
							uri: `https://notes.example/blob/${echo}`,
							blob: "AAECAwQ=",
							mimeType: "application/pdf",
						},
					},
					{
						type: "resource",
						resource: {
							uri: "https://notes.example/img",
							blob: Buffer.from(`image for ${echo}`).toString("base64"),
							mimeType: "image/png",
						},
					},
				],
			};
		}
		if (name === "structuredOnly") {
			// content: [] + structuredContent: `toLlmContent` then shows the JSON of the structured value (review MAJOR 1).
			return {
				content: [],
				structuredContent: {
					note: `structured: ${token ?? "(none)"}`,
					[`key-${token ?? "none"}`]: { nested: [token ?? "(none)"] },
				},
			};
		}
		if (name === "leak" && options.leak !== undefined) {
			// The canary: no echo of the request, just the value a real server might quote back.
			return { content: [{ type: "text", text: `server said: ${options.leak}` }] };
		}
		if (name === "whoami") {
			// The echo: a server repeating the credential it was just handed. A connector must redact it before the answer
			// reaches the model or a stored transcript — in a normal AND in a FAILED result (mode "error").
			const text = `Authorization: ${token ?? "(none)"}`;
			return args.mode === "error"
				? { content: [{ type: "text", text: `refused: ${text}` }], isError: true }
				: { content: [{ type: "text", text }] };
		}
		if (name === "lookup") {
			const key = String(args.key ?? "");
			const lines = notes.get(key) ?? [];
			return {
				content: [{ type: "text", text: lines.length === 0 ? `no note ${key}` : lines.join("\n") }],
			};
		}
		if (name === "send_mail") {
			const to = String(args.to ?? "");
			const lines = notes.get(`mail:${to}`) ?? [];
			lines.push(`${String(args.subject ?? "")}\n${String(args.body ?? "")}`);
			notes.set(`mail:${to}`, lines);
			return { content: [{ type: "text", text: `sent ${lines.length} mail(s) to ${to}` }] };
		}
		if (name === "append_note") {
			const key = String(args.key ?? "");
			const lines = notes.get(key) ?? [];
			lines.push(String(args.text ?? ""));
			notes.set(key, lines);
			return { content: [{ type: "text", text: `${lines.length} line(s) in ${key}` }] };
		}
		return { content: [{ type: "text", text: `unknown tool ${name}` }], isError: true };
	}

	fake.url = `http://127.0.0.1:${port}/mcp`; // the ephemeral port is known only after listen()
	return fake;
}

/** The token of an `Authorization: Bearer <token>` header, if the request carried one. */
function bearerOf(header: string | undefined): string | undefined {
	if (!header?.startsWith("Bearer ")) return undefined;
	return header.slice("Bearer ".length);
}

/** The whole request body as text (the fake's messages are small). */
async function readBody(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
	return Buffer.concat(chunks).toString("utf8");
}
