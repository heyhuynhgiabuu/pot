// Conversational App Pack builder (docs/app-packs-and-extensions-design.md Slice 4):
// the `propose_app` tool, context-gated to a bot's 1:1 owner chat (never rooms, routines, jobs, or sub-bot turns).
//
// Flow:
//  1. Validates `manifest` (`app.json`), optional `skill` (`SKILL.md`), and optional `handler` (`handler.js` for
//     `http-script` only), refusing to shadow bundled packs.
//  2. When `dryRun` is provided for `http-declarative` or `http-script`, runs the named read tool in a temporary
//     read-only sandbox (`GET`/`HEAD` only) against the owner's real Vault credential (never asking the user to paste
//     secrets into chat). Dry-run failures return `{ ok: false, phase: "dry-run" }` with NO card raised so the bot
//     can auto-repair before proposing.
//  3. Raises an `Approval.kind: "app"` card with a plain-language summary and a collapsible technical preview
//     (`app.json` + optional `SKILL.md` + optional `handler.js` + optional dry-run sample). Nothing is written to disk
//     until the owner clicks Allow.
//  4. On Allow (`onAllowed`), re-verifies the canonical SHA-256 hash, writes `<dataDir>/apps/<id>/` atomically, pins
//     the hash in `app-pack-pins.json`, and calls `connectors.reloadAppPacks()` live without restarting the harness.
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
	ConversationId,
	Harness,
	JsonObject,
	ToolExecutionApi,
	ToolExecutionResult,
} from "@earendil-works/pi-durable";
import {
	defineDocFamily,
	defineExtension,
	defineTool,
	LiveDoc,
	UserEntry,
} from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import {
	APP_PACK_HANDLER_MAX_BYTES,
	APP_PACK_MANIFEST_MAX_BYTES,
	type AppPackManifest,
	type HttpDeclarativeAppPackManifest,
	type HttpScriptAppPackManifest,
} from "../shared/app-pack-types.ts";
import { presetServerName } from "../shared/connector-presets.ts";
import {
	executeAppHttpRequest,
	formatUntrustedAppData,
	interpolateJsonBody,
	interpolatePathTemplate,
	interpolateQueryTemplate,
	pickJsonPath,
} from "./app-http.ts";
import {
	AppPackError,
	type AppPackStore,
	computeAppPackHash,
	type LoadedAppPack,
	parseAppPackManifest,
} from "./app-packs.ts";
import { createAppWorkerPool, runAppScriptTool } from "./app-script.ts";
import type { Approval } from "./approval-store.ts";
import type { Approvals } from "./approvals.ts";
import { botForConversation } from "./bots.ts";
import { redactWithAll } from "./connector-auth.ts";
import type { ConnectorSecret } from "./connector-vault.ts";
import { DEFAULT_ACCOUNT, isValidAccount } from "./connector-vault.ts";
import type { Connectors } from "./connectors.ts";
import { JobMetaDoc } from "./job-store.ts";
import { RoutineRunDoc } from "./routine-store.ts";
import { ASK_ENTRY_KIND, ASK_NOTE_ENTRY_KIND, ASK_REPLY_ENTRY_KIND } from "./team.ts";
import { USER_ENTRY_KIND } from "./user-input.ts";
import type { DnsResolver, WebFetchFn } from "./web.ts";

const ctx = BACKGROUND_CONTEXT;

/** The tool's name. */
export const PROPOSE_APP_TOOL = "propose_app";

const DRY_RUN_SAMPLE_MAX_CHARS = 1500;

/** Durable proposal stored behind an `Approval.kind: "app"` card. */
export type AppProposal = {
	id: string;
	packId: string;
	manifestJson: string;
	skillText?: string;
	handlerCode?: string;
	expectedHash: string;
	dryRunSummary?: string;
	task: number;
	installed: boolean;
};

const checkpointWhen = (_value: unknown, _ops: unknown, info: { deltasSinceBase: number }) =>
	info.deltasSinceBase >= 16;

/** Conversation doc family keyed by approval id: the proposal behind an `app` card. */
export const AppProposalDoc = defineDocFamily<AppProposal, string>({
	kind: "pibot.app-proposal",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	family: true,
	initial: (id) => ({
		id,
		packId: "",
		manifestJson: "",
		expectedHash: "",
		task: 0,
		installed: false,
	}),
	checkpointWhen,
});

/** Refusal when applying an allowed `app` card (missing proposal or hash mismatch). */
export class AppProposalError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AppProposalError";
	}
}

const HELPER_ENTRY_KINDS: readonly string[] = [
	ASK_ENTRY_KIND,
	ASK_REPLY_ENTRY_KIND,
	ASK_NOTE_ENTRY_KIND,
	"pibot.job-wake",
];

const TOOL_DESCRIPTION =
	"Propose installing or updating a custom App Pack (MCP, REST http-declarative, or QuickJS http-script). " +
	"Available only in a 1:1 owner chat. Prefer http-declarative over http-script whenever a REST API needs no custom " +
	"pagination or aggregation. Optionally pass dryRun to verify a read-only call against the owner's Vault credential " +
	"before raising an approval card (never ask the owner to paste API keys in chat). Nothing is written to disk until " +
	"the owner clicks Allow on the card.";

function textResult(
	text: string,
	options?: { isError?: boolean; structuredOutput?: JsonObject },
): ToolExecutionResult {
	return {
		output: [{ type: "text" as const, text }],
		...(options?.isError ? { isError: true } : {}),
		...(options?.structuredOutput ? { structuredOutput: options.structuredOutput } : {}),
	};
}

function summarizeProposal(
	manifest: AppPackManifest,
	action: "install" | "update",
	dryRunPassed: boolean,
): string {
	const driverLabel =
		manifest.driver === "mcp"
			? "MCP"
			: manifest.driver === "http-declarative"
				? "REST (no script)"
				: "Scripted HTTP";
	const origins = manifest.origins.join(", ");
	const auth = manifest.auth.kind === "none" ? "no login" : manifest.auth.kind;
	let toolsPart = "";
	if (manifest.driver === "http-declarative" || manifest.driver === "http-script") {
		const reads = manifest.tools.filter((t) => t.access === "read").length;
		const writes = manifest.tools.filter((t) => t.access === "write").length;
		toolsPart = `; ${reads} read, ${writes} write tool${reads + writes === 1 ? "" : "s"}`;
	}
	const readPostWarn =
		manifest.driver === "http-script" && manifest.allowReadPostPaths?.length
			? `; read-mode POST allowed on: ${manifest.allowReadPostPaths.join(", ")}`
			: "";
	const dryPart = dryRunPassed ? "; read-only test passed" : "";
	return `${action === "update" ? "Update" : "Install"} ${manifest.label} (${driverLabel}) for ${origins} (${auth}${toolsPart}${readPostWarn}${dryPart}).`;
}

function buildTechnicalPreview(
	manifest: AppPackManifest,
	skillText?: string,
	handlerCode?: string,
	dryRunSample?: string,
): string {
	const sections: string[] = [];
	if (dryRunSample) {
		sections.push(`=== Live read-only sample ===\n${dryRunSample}`);
	}
	sections.push(`=== app.json ===\n${JSON.stringify(manifest, null, 2)}`);
	if (skillText !== undefined) {
		sections.push(`=== SKILL.md ===\n${skillText}`);
	}
	if (handlerCode !== undefined) {
		sections.push(`=== handler.js ===\n${handlerCode}`);
	}
	return sections.join("\n\n");
}

/** The app-designer extension: `propose_app` tool + Allow handler that writes, pins, and live-reloads the pack. */
export function createAppDesigner(options: {
	dataDir: string;
	approvals: Approvals;
	appPacks: AppPackStore;
	connectors: Connectors;
	fetch?: WebFetchFn;
	resolveDns?: DnsResolver;
}) {
	const { approvals, appPacks, connectors } = options;
	const dryRunPool = createAppWorkerPool(2);
	let harness: Harness | undefined;
	const open = (): Harness => {
		if (!harness) throw new Error("the app designer is not attached to a harness");
		return harness;
	};

	async function refusal(api: ToolExecutionApi, context: Context): Promise<string | undefined> {
		const bot = await botForConversation(api, api.conversationId);
		if (!bot) return "an app pack can only be proposed inside a bot's 1:1 chat with the owner";
		if (Number(api.conversationId) !== Number(bot.conversationId))
			return "an app pack can only be proposed in the owner's 1:1 chat (not in a group room or job)";
		const meta = await api.snapshot(JobMetaDoc, api.conversationId, ctx);
		if (meta?.jobId) return "a background job cannot propose an app pack";
		const live = await api.snapshot(LiveDoc, api.conversationId, ctx);
		const rawInputs = live?.run?.inputs ?? [];
		const inputs = rawInputs.map(Number);
		const routine = await api.snapshot(RoutineRunDoc, api.conversationId, ctx);
		if (routine && inputs.some((input) => routine.submissions.includes(input)))
			return "an automatic routine run cannot propose an app pack";
		const kinds = await api.commit(async (tx) => {
			const out: string[] = [];
			if (live?.run?.first !== undefined) {
				const first = await tx.entry(live.run.first);
				if (first) out.push(first.kind);
			}
			for (const id of rawInputs) {
				const sub = await tx.submission(id);
				if (sub?.type === "input" && sub.entry !== undefined) {
					const entry = await tx.entry(sub.entry);
					if (entry) out.push(entry.kind);
				}
			}
			return out;
		}, context);
		const hasUser = kinds.some((kind) => kind === USER_ENTRY_KIND || kind === UserEntry.kind);
		const hasHelper = kinds.some((kind) => HELPER_ENTRY_KINDS.includes(kind));
		if (!hasUser || hasHelper)
			return "an app pack can only be proposed directly in response to the owner's message";
		return undefined;
	}

	function sameOriginSet(a: readonly string[], b: readonly string[]): boolean {
		if (a.length !== b.length) return false;
		const setA = new Set(a);
		return b.every((origin) => setA.has(origin));
	}

	function shouldWipeVaultOnUpdate(
		prev: LoadedAppPack | undefined,
		next: AppPackManifest,
	): boolean {
		if (prev?.source !== "custom") return false;
		if (!prev.manifest) return true;
		return (
			!sameOriginSet(prev.manifest.origins, next.origins) ||
			JSON.stringify(prev.manifest.auth) !== JSON.stringify(next.auth)
		);
	}

	async function runDryRun(
		manifest: HttpDeclarativeAppPackManifest | HttpScriptAppPackManifest,
		handlerCode: string | undefined,
		dryRun: { tool: string; argsJson?: string; account?: string },
		existing: LoadedAppPack | undefined,
	): Promise<
		| { ok: true; sample: string }
		| { ok: false; phase: "needs-credential" | "dry-run"; error: string }
	> {
		const account = dryRun.account ?? DEFAULT_ACCOUNT;
		if (!isValidAccount(account)) {
			return {
				ok: false,
				phase: "dry-run",
				error: `invalid account name ${JSON.stringify(account)}`,
			};
		}
		let parsedArgs: Record<string, unknown> = {};
		if (dryRun.argsJson !== undefined && dryRun.argsJson.trim() !== "") {
			let raw: unknown;
			try {
				raw = JSON.parse(dryRun.argsJson);
			} catch (error) {
				return {
					ok: false,
					phase: "dry-run",
					error: `dryRun.argsJson is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
				};
			}
			if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
				return { ok: false, phase: "dry-run", error: "dryRun.argsJson must be a JSON object" };
			}
			parsedArgs = raw as Record<string, unknown>;
		}

		const serverName = presetServerName(manifest.id);
		let allowedOrigins: readonly string[] = manifest.origins;
		let getAuth: () => Promise<ConnectorSecret> = async () => ({ state: "missing" });
		let getRedactionSecrets: () => Promise<readonly ConnectorSecret[]> = async () => [];

		if (manifest.auth.kind !== "none") {
			// Never read or send Vault credentials during an unapproved dry-run unless the pack is already an
			// approved custom pack with matching auth kind and every requested origin was already approved.
			if (
				existing?.source !== "custom" ||
				existing.integrity !== "approved" ||
				!existing.manifest ||
				existing.manifest.auth.kind === "none" ||
				existing.manifest.auth.kind !== manifest.auth.kind
			) {
				return {
					ok: false,
					phase: "dry-run",
					error:
						"dry-run with saved credentials is only allowed for already-approved custom app packs; propose the pack without dryRun first so the owner can approve it and save credentials",
				};
			}
			const approvedOrigins = new Set(existing.manifest.origins);
			if (!manifest.origins.every((origin) => approvedOrigins.has(origin))) {
				return {
					ok: false,
					phase: "dry-run",
					error:
						"dry-run with saved credentials is only allowed for already-approved origins of an installed custom app pack",
				};
			}
			allowedOrigins = existing.manifest.origins;
			getAuth = () => connectors.vault.read(serverName, account);
			getRedactionSecrets = async () => [await connectors.vault.read(serverName, account)];

			const secret = await getAuth();
			if (secret.state === "missing") {
				return {
					ok: false,
					phase: "needs-credential",
					error: `No credential is saved in Vault for ${serverName} yet. Ask the owner to save their key in Connect Apps (never paste secrets in chat), then retry.`,
				};
			}
			if (secret.state === "error") {
				return { ok: false, phase: "dry-run", error: secret.detail };
			}
		}

		if (manifest.driver === "http-declarative") {
			const spec = manifest.tools.find((t) => t.name === dryRun.tool);
			if (!spec) {
				return {
					ok: false,
					phase: "dry-run",
					error: `dryRun.tool "${dryRun.tool}" is not declared in manifest.tools`,
				};
			}
			if (spec.access !== "read" || spec.request.method !== "GET") {
				return {
					ok: false,
					phase: "dry-run",
					error: `dryRun only allows read-only GET endpoints (got access=${spec.access}, method=${spec.request.method})`,
				};
			}
			try {
				const resolvedPath = interpolatePathTemplate(spec.request.path, parsedArgs);
				const resolvedQuery = spec.request.query
					? interpolateQueryTemplate(spec.request.query, parsedArgs)
					: undefined;
				const resolvedBody =
					spec.request.jsonBody !== undefined
						? interpolateJsonBody(spec.request.jsonBody, parsedArgs)
						: undefined;
				const res = await executeAppHttpRequest({
					serverName,
					origins: allowedOrigins,
					auth: manifest.auth,
					request: {
						method: spec.request.method,
						origin: spec.request.origin,
						path: resolvedPath,
						...(resolvedQuery ? { query: resolvedQuery } : {}),
						...(spec.request.headers ? { headers: spec.request.headers } : {}),
						...(resolvedBody !== undefined ? { jsonBody: resolvedBody } : {}),
					},
					getAuth,
					getRedactionSecrets,
					allowedMethods: ["GET", "HEAD"],
					allowLoopback: false,
					...(spec.response?.maxBytes !== undefined ? { maxBytes: spec.response.maxBytes } : {}),
					...(options.fetch ? { fetch: options.fetch } : {}),
					...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
				});
				if (res.status >= 400) {
					return {
						ok: false,
						phase: "dry-run",
						error: `dry-run received HTTP ${res.status}: ${res.text.slice(0, 400)}`,
					};
				}
				let bodyText = res.text;
				if (spec.response?.pick && res.json !== undefined) {
					bodyText = JSON.stringify(pickJsonPath(res.json, spec.response.pick), null, 2) ?? "null";
				}
				const redacted = redactWithAll(bodyText, await getRedactionSecrets());
				const sample = formatUntrustedAppData(
					{ app: manifest.id, tool: spec.name, status: res.status },
					redacted,
					DRY_RUN_SAMPLE_MAX_CHARS,
				);
				return { ok: true, sample };
			} catch (error) {
				const rawMsg = error instanceof Error ? error.message : String(error);
				return {
					ok: false,
					phase: "dry-run",
					error: redactWithAll(rawMsg, await getRedactionSecrets()),
				};
			}
		}

		// http-script dry-run: strictly read-only (`dryRun: true` + `mode: "read"`).
		const spec = manifest.tools.find((t) => t.name === dryRun.tool);
		if (!spec) {
			return {
				ok: false,
				phase: "dry-run",
				error: `dryRun.tool "${dryRun.tool}" is not declared in manifest.tools`,
			};
		}
		if (spec.access !== "read") {
			return {
				ok: false,
				phase: "dry-run",
				error: `dryRun only allows read-only tools (got access=${spec.access})`,
			};
		}
		const tempPack: LoadedAppPack & { manifest: HttpScriptAppPackManifest } = {
			id: manifest.id,
			source: "custom",
			dir: "",
			integrity: "needs-review",
			hash: "",
			manifest: { ...manifest, origins: [...allowedOrigins] },
			...(handlerCode !== undefined ? { handlerCode } : {}),
		};
		const res = await runAppScriptTool({
			pack: tempPack,
			serverName,
			toolName: spec.name,
			args: parsedArgs,
			mode: "read",
			dryRun: true,
			appPacks,
			getAuth,
			getRedactionSecrets,
			workerPool: dryRunPool,
			...(options.fetch ? { fetch: options.fetch } : {}),
			...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
		});
		if (!res.ok) {
			return { ok: false, phase: "dry-run", error: res.error };
		}
		const sample = formatUntrustedAppData(
			{ app: manifest.id, tool: spec.name, status: 200 },
			res.text,
			DRY_RUN_SAMPLE_MAX_CHARS,
		);
		return { ok: true, sample };
	}

	const tool = defineTool({
		name: PROPOSE_APP_TOOL,
		description: TOOL_DESCRIPTION,
		parameters: obj({
			manifest: str({
				description: "Full JSON string of app.json (schemaVersion: 1).",
			}),
			skill: opt(str({ description: "Optional SKILL.md guidance for using the app pack." })),
			handler: opt(
				str({
					description:
						"Optional handler.js source code (required for http-script packs, forbidden for mcp/http-declarative).",
				}),
			),
			dryRun: opt(
				obj({
					tool: str({
						description: "Read-only tool name from manifest.tools to test live before proposing.",
					}),
					argsJson: opt(
						str({ description: "Optional JSON object string of arguments for the dry-run tool." }),
					),
					account: opt(
						str({ description: "Optional Vault account name (defaults to 'default')." }),
					),
				}),
			),
		}),
		execute: async (rawArgs, api, context): Promise<ToolExecutionResult> => {
			const whyNot = await refusal(api, context);
			if (whyNot) {
				return textResult(whyNot, {
					isError: true,
					structuredOutput: { ok: false, phase: "refused", error: whyNot },
				});
			}
			const bot = await botForConversation(api, api.conversationId);
			if (!bot) {
				return textResult("cannot identify bot for this conversation", { isError: true });
			}

			if (Buffer.byteLength(rawArgs.manifest, "utf8") > APP_PACK_MANIFEST_MAX_BYTES) {
				return textResult(`manifest exceeds ${APP_PACK_MANIFEST_MAX_BYTES} bytes`, {
					isError: true,
				});
			}
			let rawParsed: unknown;
			try {
				rawParsed = JSON.parse(rawArgs.manifest);
			} catch (error) {
				const msg = `invalid JSON in manifest: ${error instanceof Error ? error.message : String(error)}`;
				return textResult(msg, {
					isError: true,
					structuredOutput: { ok: false, phase: "validation", error: msg },
				});
			}
			const rawId =
				typeof rawParsed === "object" && rawParsed !== null && "id" in rawParsed
					? String((rawParsed as { id?: unknown }).id ?? "")
					: "";
			let manifest: AppPackManifest;
			try {
				manifest = parseAppPackManifest(rawParsed, rawId);
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				return textResult(msg, {
					isError: true,
					structuredOutput: { ok: false, phase: "validation", error: msg },
				});
			}

			const existing = appPacks.get(manifest.id);
			if (existing?.source === "bundled") {
				const msg = `cannot overwrite bundled app pack "${manifest.id}"; choose a different id`;
				return textResult(msg, {
					isError: true,
					structuredOutput: { ok: false, phase: "validation", error: msg },
				});
			}
			const serverName = presetServerName(manifest.id);
			if (connectors.servers().some((s) => s.name === serverName && s.appPack !== manifest.id)) {
				const msg = `app pack id "${manifest.id}" collides with existing connector server "${serverName}"; choose a different id`;
				return textResult(msg, {
					isError: true,
					structuredOutput: { ok: false, phase: "validation", error: msg },
				});
			}

			const skillText = rawArgs.skill;
			if (
				skillText !== undefined &&
				Buffer.byteLength(skillText, "utf8") > APP_PACK_MANIFEST_MAX_BYTES
			) {
				return textResult(`skill exceeds ${APP_PACK_MANIFEST_MAX_BYTES} bytes`, { isError: true });
			}

			const handlerCode = rawArgs.handler;
			if (manifest.driver === "http-script") {
				if (handlerCode === undefined || handlerCode.trim() === "") {
					const msg = "http-script packs require handler.js source code";
					return textResult(msg, {
						isError: true,
						structuredOutput: { ok: false, phase: "validation", error: msg },
					});
				}
				if (Buffer.byteLength(handlerCode, "utf8") > APP_PACK_HANDLER_MAX_BYTES) {
					const msg = `handler exceeds ${APP_PACK_HANDLER_MAX_BYTES} bytes`;
					return textResult(msg, {
						isError: true,
						structuredOutput: { ok: false, phase: "validation", error: msg },
					});
				}
			} else if (handlerCode !== undefined) {
				const msg = `${manifest.driver} packs must not include handler.js`;
				return textResult(msg, {
					isError: true,
					structuredOutput: { ok: false, phase: "validation", error: msg },
				});
			}

			// Live read-only dry-run verification when requested
			let dryRunSample: string | undefined;
			if (rawArgs.dryRun) {
				if (manifest.driver === "mcp") {
					const msg = "dryRun is only supported for http-declarative and http-script packs";
					return textResult(msg, {
						isError: true,
						structuredOutput: { ok: false, phase: "validation", error: msg },
					});
				}
				const dry = await runDryRun(manifest, handlerCode, rawArgs.dryRun, existing);
				if (!dry.ok) {
					return textResult(dry.error, {
						isError: true,
						structuredOutput: { ok: false, phase: dry.phase, error: dry.error },
					});
				}
				dryRunSample = dry.sample;
			}

			const expectedHash = computeAppPackHash(manifest, skillText, handlerCode);
			const action: "install" | "update" = existing?.source === "custom" ? "update" : "install";
			const summary = summarizeProposal(manifest, action, dryRunSample !== undefined);
			const body = buildTechnicalPreview(manifest, skillText, handlerCode, dryRunSample);

			const outcome = await approvals.raiseApp({
				bot,
				conversationId: api.conversationId,
				task: Number(api.taskId),
				callId: api.callId,
				packId: manifest.id,
				action,
				summary,
				hash: expectedHash,
				body,
			});
			if (outcome.kind === "capped") {
				const msg = `${outcome.pendingCards} app pack proposals are already waiting for approval. Ask the owner to decide them first.`;
				return textResult(msg, {
					isError: true,
					structuredOutput: { ok: false, phase: "capped", error: msg },
				});
			}

			const approvalId = outcome.approval.id;
			await api.commit(async (tx) => {
				const doc = await tx.doc(AppProposalDoc, api.conversationId, approvalId, approvalId);
				doc.packId = manifest.id;
				doc.manifestJson = JSON.stringify(manifest);
				if (skillText !== undefined) doc.skillText = skillText;
				if (handlerCode !== undefined) doc.handlerCode = handlerCode;
				doc.expectedHash = expectedHash;
				if (dryRunSample !== undefined) doc.dryRunSummary = dryRunSample;
				doc.task = Number(api.taskId);
			}, context);

			const outData: JsonObject = {
				ok: true,
				status: "pending_approval",
				approvalId,
				packId: manifest.id,
				action,
				hash: expectedHash,
				...(dryRunSample !== undefined ? { dryRunSample } : {}),
			};
			return textResult(
				`Approval card raised to ${action} app pack "${manifest.id}" (${approvalId}). Nothing has been written to disk yet — wait for the owner to click Allow.`,
				{ structuredOutput: outData },
			);
		},
	});

	async function onAllowed(approval: Readonly<Approval>): Promise<void> {
		const convId = approval.conversation as ConversationId;
		const proposal = await open().snapshot(AppProposalDoc, convId, approval.id, ctx);
		if (!proposal || proposal.packId === "") {
			throw new AppProposalError(`app proposal for approval ${approval.id} is missing`);
		}
		if (proposal.installed) return;

		let manifest: AppPackManifest;
		try {
			manifest = parseAppPackManifest(JSON.parse(proposal.manifestJson), proposal.packId);
		} catch (error) {
			throw new AppProposalError(
				`stored app proposal is invalid: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const computedHash = computeAppPackHash(manifest, proposal.skillText, proposal.handlerCode);
		if (computedHash !== approval.argsHash) {
			throw new AppProposalError(
				`stored app proposal hash mismatch for "${proposal.packId}" (refusing to install)`,
			);
		}

		const prev = appPacks.get(proposal.packId);
		const wipeVault = shouldWipeVaultOnUpdate(prev, manifest);
		await connectors.exclusive(async () => {
			try {
				appPacks.writeCustomPack({
					manifest,
					...(proposal.skillText !== undefined ? { skillText: proposal.skillText } : {}),
					...(proposal.handlerCode !== undefined ? { handlerCode: proposal.handlerCode } : {}),
				});
				appPacks.approve(proposal.packId, approval.argsHash);
			} catch (error) {
				if (error instanceof AppPackError) throw new AppProposalError(error.message);
				throw error;
			}
			if (wipeVault) {
				await connectors.vault.removeServer(presetServerName(proposal.packId));
				await connectors.vault.removeOAuthClient(proposal.packId);
			}
		});
		await connectors.reloadAppPacks();
		await open().commit(async (tx) => {
			const doc = await tx.doc(AppProposalDoc, convId, approval.id, approval.id);
			doc.installed = true;
		}, ctx);
	}

	return {
		extension: defineExtension({
			name: "pibot-app-designer",
			tools: [tool],
		}),
		attach(h: Harness) {
			harness = h;
		},
		onAllowed,
	};
}
