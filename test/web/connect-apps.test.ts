// The Connect apps dialog (docs/connectors-design.md slice 5a): its pure rules (web/src/connectors.ts) and its views,
// server-rendered through esbuild like the other web tests. The rules cover the states, the search, the account ids, the
// secret's lifetime in the form's state and the two forms' reducers; the views cover the empty list, the list with the app
// catalog above it (docs/app-catalog-design.md PR A: three rows, no action, each with its own logo), Manage, the
// detail (with its tools) and the needs-a-key state, plus the two acceptance rules that matter most here:
//
//  - a secret is never rendered and never survives in the form's state (the reducer empties it in the step that says
//    "Stored", and the input is a password field that is never prefilled);
//  - a server's own text (a tool's title, its description, a server's name) is drawn as text: no markup, no link.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { KEY_REFUSED_PHRASE, keyRefusedText } from "../../src/core/connector-words.ts";
import {
	CONNECTOR_PRESETS,
	type ConnectorPreset,
	type ConnectorPresetId,
} from "../../src/shared/connector-presets.ts";
import { GOOGLE_CLIENT_MISSING_TEXT } from "../../src/shared/google-errors.ts";
import {
	ApiError,
	type BotConnectorInfo,
	type BotConnectorPatch,
	type BotInfo,
	type ConnectorPresetInfo,
	type ConnectorServerInfo,
	type ConnectorServersInfo,
	type ConnectorStatusInfo,
	type ConnectorToolInfo,
	UnauthorizedError,
} from "../../web/src/api.ts";
import { APP_LOGOS, type AppLogoMark } from "../../web/src/app-logos.ts";
import type { ServerCheck } from "../../web/src/connectors.ts";
import {
	ADD_START,
	accountLabel,
	accountProblem,
	addBody,
	addReducer,
	BOT_GONE,
	BOT_STATUS_WORDS,
	botConnectorStatus,
	botConnectorTargets,
	botStatusText,
	type CatalogLoadResult,
	CONNECTED_APPS_START,
	CREDENTIAL_START,
	canRemoveKey,
	checkFailed,
	checkKey,
	clearRememberedServers,
	commitBotConnectors,
	commitOptimisticBotConnectors,
	connectedAppsReducer,
	connectedCount,
	connectedIcons,
	connectorAccount,
	connectPreset,
	countEnabledTools,
	createBotCatalogLoader,
	createConnectorChecks,
	createConnectorListLoader,
	createConnectorWrites,
	credentialReducer,
	credentialSubmit,
	DEFAULT_ACCOUNT,
	defaultConnectorTools,
	disconnectQuestion,
	failureText,
	formatToolCount,
	ipLiteralRefused,
	isToolEnabled,
	keyRefused,
	listedAccounts,
	listPhase,
	loadRememberedServers,
	mergeConnectedApps,
	parseRememberedServers,
	pendingConnectedKeys,
	presetNote,
	presetOutcomes,
	presetProblem,
	presetStateText,
	presetView,
	REMEMBERED_SERVERS_KEY,
	resolveConnectTarget,
	rowButton,
	SERVER_STATE_WORDS,
	STALE_AFTER_KEY_NOTE,
	STALE_LIST_NOTE,
	saveRememberedServers,
	serverStateText,
	shouldEnableForCard,
	toConnectorPatches,
	toggleBotServerAndCommit,
	toggleBotToolAndCommit,
	toggleServerConnector,
	toggleToolGroupMode,
	toggleToolMode,
	toolGroups,
	UNREACHABLE_PI_BOT,
	visibleServers,
	withoutServerKeys,
} from "../../web/src/connectors.ts";
import { shownToolName } from "../../web/src/tool-labels.ts";
import { uiCss } from "../helpers/ui-css.ts";
import { readConnectAppsSources } from "./helpers.ts";

const root = path.resolve(import.meta.dirname, "../..");

// ───────────────────────────── the pure rules ─────────────────────────────

const server = (extra: Partial<ConnectorServerInfo> & { name: string }): ConnectorServerInfo => ({
	origin: `https://${extra.name}.example.com`,
	requiresCredential: true,
	kind: "bearer",
	...extra,
});

test("states: four of them, each with its plain words, and the row's own button", () => {
	assert.deepEqual(Object.keys(SERVER_STATE_WORDS).sort(), [
		"checking",
		"connected",
		"needs-credential",
		"unavailable",
	]);
	// The three the owner's screenshots name, in their words.
	assert.equal(SERVER_STATE_WORDS.connected, "Connected");
	assert.equal(SERVER_STATE_WORDS["needs-credential"], "Needs a key");
	assert.equal(SERVER_STATE_WORDS.unavailable, "Unavailable");
	// "Connect" where a key is what is missing; "Manage" everywhere else (there is nothing to sign into).
	assert.equal(rowButton("needs-credential"), "Connect");
	assert.equal(rowButton("connected"), "Manage");
	assert.equal(rowButton("unavailable"), "Manage");
	assert.equal(rowButton("checking"), "Manage");
	// A row whose local permission is missing opens the system settings instead (Grok Bot's Mac apps; nothing sets it
	// today, because pi-bot has no local apps yet: the rule is here and tested for the day one arrives).
	assert.equal(rowButton("needs-credential", true), "Open settings");
	assert.equal(rowButton("connected", true), "Open settings");
});

test("connected count: the servers that answer with their tools, on their default account, and only those", () => {
	const servers = [server({ name: "docs" }), server({ name: "notes" }), server({ name: "mail" })];
	const checks: Record<string, ServerCheck> = {
		[checkKey("docs", DEFAULT_ACCOUNT)]: { state: "connected", catalog: { read: [], write: [] } },
		[checkKey("notes", DEFAULT_ACCOUNT)]: { state: "needs-credential" },
		[checkKey("mail", DEFAULT_ACCOUNT)]: { state: "unavailable" },
		// A second account of notes works, but the row (and so the count) is about the default account.
		[checkKey("notes", "work")]: { state: "connected", catalog: { read: [], write: [] } },
	};
	assert.equal(connectedCount(servers, checks), 1);
	assert.equal(connectedCount([], {}), 0);
	// A server with no answer yet is not "connected": the count never runs ahead of the checks.
	const pending: Record<string, ServerCheck> = {
		[checkKey("docs", DEFAULT_ACCOUNT)]: { state: "checking" },
	};
	assert.equal(connectedCount(servers, pending), 0);
	// The key of a pair cannot be forged out of another: a server name has no "@" and no account may have one.
	assert.equal(checkKey("docs", "work"), "docs@work");
});

test("search: the name or the address, ignoring case and surrounding space; everything on an empty search", () => {
	const servers = [
		server({ name: "docs", origin: "http://127.0.0.1:9000" }),
		server({ name: "notes" }),
		server({ name: "mail", origin: "https://imap.example.com" }),
	];
	assert.deepEqual(
		visibleServers(servers, "").map((one) => one.name),
		["docs", "notes", "mail"],
	);
	assert.deepEqual(
		visibleServers(servers, "   ").map((one) => one.name),
		["docs", "notes", "mail"],
	);
	assert.deepEqual(
		visibleServers(servers, " NOTE ").map((one) => one.name),
		["notes"],
	);
	assert.deepEqual(
		visibleServers(servers, "example.com").map((one) => one.name),
		["notes", "mail"],
	);
	assert.deepEqual(
		visibleServers(servers, "127").map((one) => one.name),
		["docs"],
	);
	assert.deepEqual(visibleServers(servers, "zzz"), []);
	assert.deepEqual(
		visibleServers([server({ name: "google-drive" })], "Google Drive").map((one) => one.name),
		["google-drive"],
		"the label the row shows also matches",
	);
	assert.notEqual(
		visibleServers(servers, ""),
		servers,
		"a copy: filtering never hands the caller its own array",
	);
});

test("accounts: the default one says so; another id follows the server's rule and cannot repeat one", () => {
	assert.equal(accountLabel("default"), "Default account");
	assert.equal(accountLabel("work"), "work");
	assert.equal(accountProblem("work", [DEFAULT_ACCOUNT]), undefined);
	assert.equal(
		accountProblem("  work  ", [DEFAULT_ACCOUNT]),
		undefined,
		"trimmed before it is checked",
	);
	assert.match(accountProblem("", []) ?? "", /name/i);
	assert.match(accountProblem("   ", []) ?? "", /name/i);
	assert.match(accountProblem("has space", []) ?? "", /letters, digits/);
	assert.match(accountProblem("-leading", []) ?? "", /letters, digits/);
	assert.match(accountProblem("a:b", []) ?? "", /letters, digits/);
	assert.match(accountProblem("x".repeat(65), []) ?? "", /letters, digits/);
	assert.match(
		accountProblem("work", [DEFAULT_ACCOUNT, "work"]) ?? "",
		/already in the list/,
		"the same account twice would be one vault key",
	);
	assert.equal(
		accountProblem("x".repeat(64), []),
		undefined,
		"64 characters is the server's own limit",
	);
});

test("tools: grouped Reads then Writes, no empty group, and a name that prefers the server's title", () => {
	const read = [
		{ name: "list_docs", title: "List documents" },
		{ name: "read_doc", title: "Read a document" },
	];
	const write = [{ name: "append_note", title: "Append a note" }];
	assert.deepEqual(
		toolGroups({ read, write }).map((group) => [group.id, group.title, group.tools.length]),
		[
			["read", "Reads", 2],
			["write", "Writes", 1],
		],
	);
	assert.deepEqual(
		toolGroups({ read: [], write }).map((group) => group.title),
		["Writes"],
		"an empty group is not drawn",
	);
	assert.deepEqual(toolGroups({ read: [], write: [] }), []);
	assert.equal(shownToolName({ name: "read_doc", title: "Read a document" }), "Read a document");
	assert.equal(
		shownToolName({ name: "read_doc", title: "   " }),
		"Read document",
		"a blank title falls back to a plain-English conversion of the tool name",
	);
	assert.equal(shownToolName({ name: "read_doc" }), "Read document");
});

test("the add form: an empty field is a sentence under it and no request; a refused IP address asks for the tick", () => {
	// A submit with nothing typed only says what is missing.
	const emptyName = addReducer(ADD_START, { type: "submit" });
	assert.equal(emptyName.busy, false);
	assert.deepEqual(emptyName.problem, { field: "name", message: "Give it a name." });

	const named = addReducer(ADD_START, { type: "field", field: "name", value: "docs" });
	const emptyUrl = addReducer(named, { type: "submit" });
	assert.equal(emptyUrl.busy, false);
	assert.deepEqual(emptyUrl.problem, { field: "url", message: "Add the app's address." });

	const filled = addReducer(
		addReducer(named, { type: "field", field: "url", value: "http://127.0.0.1:9000/mcp" }),
		{ type: "submit" },
	);
	assert.equal(filled.busy, true);
	assert.equal(filled.problem, undefined);

	// A second press while one is in flight changes nothing at all: the same state comes back, which is what the form
	// checks before it sends (so the same server cannot be added twice).
	assert.equal(
		addReducer(filled, { type: "submit" }),
		filled,
		"a submit while busy returns the very same state",
	);

	// Typing clears what was said about the last try.
	assert.equal(
		addReducer(filled, { type: "field", field: "url", value: "http://127.0.0.1:9000/mcp" }).problem,
		undefined,
	);
	assert.equal(
		addReducer(emptyName, { type: "field", field: "name", value: "d" }).problem,
		undefined,
	);

	// The IP-literal refusal is the only one that shows the tick (the server waits for the owner's own acceptance).
	const refused = addReducer(filled, {
		type: "refused",
		message:
			'"url" may not name an IP address (127.0.0.1) unless the request allows it: send "allowPrivate": true to use a server on this machine or a private network',
		ipLiteral: true,
	});
	assert.equal(refused.busy, false);
	assert.equal(refused.askPrivate, true, "the tick and its warning appear");
	assert.match(refused.problem?.message ?? "", /IP address/);
	assert.equal(
		refused.allowPrivate,
		false,
		"and it starts unticked: the owner has to say so themselves",
	);
	const other = addReducer(filled, {
		type: "refused",
		message: '"name" must be a lowercase letter, then lowercase letters, digits or "-"',
		ipLiteral: false,
	});
	assert.equal(other.askPrivate, false, "another refusal does not ask about private addresses");
	// Once asked, a second refusal keeps the tick in sight (it does not blink away between tries).
	const again = addReducer(refused, { type: "refused", message: "bad", ipLiteral: false });
	assert.equal(again.askPrivate, true);

	// The body that is sent: trimmed, the header only for an api-key server, allowPrivate only when ticked.
	assert.deepEqual(addBody({ ...filled, header: "  x-notes-key  ", kind: "api-key" }), {
		name: "docs",
		url: "http://127.0.0.1:9000/mcp",
		kind: "api-key",
		header: "x-notes-key",
	});
	assert.deepEqual(addBody({ ...filled, header: "x-notes-key", kind: "bearer" }), {
		name: "docs",
		url: "http://127.0.0.1:9000/mcp",
		kind: "bearer",
	});
	assert.deepEqual(addBody({ ...filled, allowPrivate: true, kind: "api-key", header: "" }), {
		name: "docs",
		url: "http://127.0.0.1:9000/mcp",
		kind: "api-key",
		allowPrivate: true,
	});
	// "done" forgets everything, so the next open is a blank form.
	assert.deepEqual(
		addReducer({ ...filled, allowPrivate: true, askPrivate: true }, { type: "done" }),
		ADD_START,
	);
	// The refusal is recognised from the server's own sentence, which is the only place that rule is worded.
	assert.equal(ipLiteralRefused(refused.problem?.message ?? ""), true);
	assert.equal(ipLiteralRefused(other.problem?.message ?? ""), false);
});

// ───────────────── the review fixes: the ordering of a check, a key that can be revoked, a failed load ─────────────────

/** A promise a test resolves when it likes (the slow handshake of M2). */
function controlled<T>() {
	let resolve!: (value: T) => void;
	let reject!: (cause: unknown) => void;
	const promise = new Promise<T>((ok, no) => {
		resolve = ok;
		reject = no;
	});
	return { promise, resolve, reject };
}

const CATALOG = { read: [], write: [] };

test("a forced check supersedes one in flight: the slow handshake begun before the save cannot overrule it", async () => {
	const slow = controlled<{ read: ConnectorToolInfo[]; write: ConnectorToolInfo[] }>();
	const quick = controlled<{ read: ConnectorToolInfo[]; write: ConnectorToolInfo[] }>();
	const calls: string[] = [];
	const states: Record<string, ServerCheck> = {};
	let handshakes = 0;
	const checks = createConnectorChecks(
		() => {
			handshakes += 1;
			return handshakes === 1 ? slow.promise : quick.promise;
		},
		(key, check) => {
			states[key] = check;
			calls.push(`${key}=${check.state}`);
		},
		() => assert.fail("no session was lost"),
	);

	// 1. The dialog opens on a server with no key: the handshake starts and sits in flight.
	const first = checks.check("docs", DEFAULT_ACCOUNT);
	assert.equal(calls.at(-1), "docs@default=checking");

	// 2. The key is saved: a second, forced attempt starts while the first is still in flight (not skipped by the guard).
	const second = checks.check("docs", DEFAULT_ACCOUNT, true);
	assert.equal(handshakes, 2, "a forced check is not refused by the one already running");

	// 3. The NEW answer lands first: the dialog is connected.
	quick.resolve(CATALOG);
	await second;
	assert.equal(states["docs@default"].state, "connected");

	// 4. The OLD answer (about the key before it was saved) lands afterwards — and is DROPPED, not written.
	slow.reject(new ApiError(409, 'no key for account "default"'));
	await first;
	assert.equal(
		states["docs@default"].state,
		"connected",
		"the answer of the superseded attempt never reaches the dialog",
	);
	assert.equal(
		calls.filter((line) => line.endsWith("needs-credential")).length,
		0,
		"and the dialog never says it needs the key it just stored",
	);

	// A plain check of a pair with nothing in flight still just runs, and a second one while it runs is skipped: one
	// handshake per pair, which is what the guard is for (the force is the only way past it).
	const pending = controlled<{ read: ConnectorToolInfo[]; write: ConnectorToolInfo[] }>();
	let started = 0;
	const single = createConnectorChecks(
		() => {
			started += 1;
			return pending.promise;
		},
		(key, check) => {
			states[key] = check;
		},
		() => {},
	);
	void single.check("notes", DEFAULT_ACCOUNT);
	void single.check("notes", DEFAULT_ACCOUNT);
	assert.equal(started, 1, "a second plain check does not start a second handshake");
	pending.resolve(CATALOG);
	await Promise.resolve();
	await Promise.resolve();
});

test("a save and a removal both look again FORCED, and the removal is quiet about a key that is already gone", async () => {
	const log: string[] = [];
	let stored = false;
	const writes = createConnectorWrites(
		{
			servers: () => Promise.resolve({ servers: [] }),
			putCredential: (_server, _account, secret) => {
				log.push(`put:${secret.length}`);
				stored = true;
				return Promise.resolve();
			},
			deleteCredential: () => {
				log.push("delete");
				return Promise.reject(new ApiError(404, "no credential is stored for account"));
			},
			removeServer: () => Promise.resolve(),
		},
		{
			check: (server, account, force) => {
				log.push(`check:${server}@${account}:${force ? "forced" : "plain"}`);
				return Promise.resolve();
			},
			known: (_server, _account, isThere) => log.push(`known:${isThere}`),
			reload: () => Promise.resolve([]),
			dropped: () => {},
			note: () => {},
		},
	);
	await writes.saveSecret("docs", DEFAULT_ACCOUNT, "sk-1234");
	assert.deepEqual(
		log,
		[
			"put:7",
			"known:true",
			"check:docs@default:forced",
			"a save's check is forced: it must beat the handshake already in flight",
		].slice(0, 3),
	);

	// A 404 on the remove is not an error: nothing was stored, which is what the form asked for.
	log.length = 0;
	await writes.removeSecret("docs", DEFAULT_ACCOUNT);
	assert.deepEqual(log, ["delete", "known:false", "check:docs@default:forced"]);
	assert.equal(stored, true);
});

test("a removal drops the server locally, and its failed reload is a note — not a sentence saying it was not removed", async () => {
	const dropped: string[] = [];
	const notes: (string | undefined)[] = [];
	const writes = createConnectorWrites(
		{
			servers: () => Promise.resolve({ servers: [] }),
			putCredential: () => Promise.resolve(),
			deleteCredential: () => Promise.resolve(),
			removeServer: () => Promise.resolve(),
		},
		{
			check: () => Promise.resolve(),
			known: () => {},
			// The reload fails: `undefined` is what the dialog's load answers with when it could not read the list.
			reload: () => Promise.resolve(undefined),
			dropped: (server) => dropped.push(server),
			note: (message) => notes.push(message),
		},
	);
	await writes.removeServer("docs");
	assert.deepEqual(dropped, ["docs"], "the row goes whether or not the list can be read again");
	assert.deepEqual(notes, [undefined, STALE_LIST_NOTE]);
	assert.match(STALE_LIST_NOTE, /Removed\./, "the note keeps the removal true and blames the list");
	assert.doesNotMatch(STALE_LIST_NOTE, /couldn't remove/i);

	// And a reload that works says nothing at all.
	const fine: (string | undefined)[] = [];
	const ok = createConnectorWrites(
		{
			servers: () => Promise.resolve({ servers: [] }),
			putCredential: () => Promise.resolve(),
			deleteCredential: () => Promise.resolve(),
			removeServer: () => Promise.resolve(),
		},
		{
			check: () => Promise.resolve(),
			known: () => {},
			reload: () => Promise.resolve([]),
			dropped: () => {},
			note: (message) => fine.push(message),
		},
	);
	await ok.removeServer("docs");
	assert.deepEqual(fine, [undefined]);
});

test("a removed server leaves no state behind (a server added later under its name starts clean)", () => {
	const states = {
		"docs@default": { state: "connected" } as ServerCheck,
		"docs@work": { state: "needs-credential" } as ServerCheck,
		"notes@default": { state: "unavailable" } as ServerCheck,
	};
	assert.deepEqual(Object.keys(withoutServerKeys(states, "docs")), ["notes@default"]);
	assert.deepEqual(withoutServerKeys(states, "nothing"), states);
	// A name that merely starts with another's is a different server.
	assert.deepEqual(Object.keys(withoutServerKeys(states, "doc")), [
		"docs@default",
		"docs@work",
		"notes@default",
	]);
});

test("a key that answers offers Remove, so a key saved before the dialog opened can be revoked", () => {
	const connected: ServerCheck = { state: "connected", catalog: { read: [], write: [] } };
	// A key this dialog stored: Remove is there whatever the state.
	assert.equal(canRemoveKey({ stored: true, requiresCredential: true, check: undefined }), true);
	// A server that takes a key AND answers: a key is in the vault, even though this dialog did not put it there.
	assert.equal(canRemoveKey({ stored: false, requiresCredential: true, check: connected }), true);
	// It answers without taking a key: there is nothing to revoke.
	assert.equal(canRemoveKey({ stored: false, requiresCredential: false, check: connected }), false);
	// It wants a key and has none.
	assert.equal(
		canRemoveKey({ stored: false, requiresCredential: true, check: { state: "needs-credential" } }),
		false,
	);
	assert.equal(
		canRemoveKey({ stored: false, requiresCredential: true, check: { state: "checking" } }),
		false,
	);
});

test("a failure says whose failure it is: pi-bot unreachable is not the app failing to answer", () => {
	// A fetch that never reached pi-bot throws a TypeError; nothing is known about the app then.
	const unreachable = checkFailed(new TypeError("Failed to fetch"));
	assert.equal(unreachable.state, "unavailable");
	assert.equal(
		"reach" in unreachable ? unreachable.reach : undefined,
		"pi-bot",
		"the detail view says pi-bot could not be reached, not that the app did not answer",
	);
	assert.equal(failureText(new TypeError("Failed to fetch")).message, UNREACHABLE_PI_BOT);
	assert.match(UNREACHABLE_PI_BOT, /Pi-bot could not be reached/);
	assert.doesNotMatch(UNREACHABLE_PI_BOT, /app/i);
	// A server that answered with a 502 did answer, in the only sense that matters here: it is the app's silence.
	const down = checkFailed(new ApiError(502, "docs did not answer"));
	assert.equal(down.state, "unavailable");
	assert.equal("reach" in down ? down.reach : undefined, undefined);
	assert.equal(
		failureText(new ApiError(502, "docs did not answer")).message,
		"docs did not answer",
	);
	// A 409 is still the key.
	assert.equal(checkFailed(new ApiError(409, "no key")).state, "needs-credential");
});

test("the key form: the typed secret is gone from the state the save renders (the whole point of the reducer)", () => {
	const typed = credentialReducer(CREDENTIAL_START, { type: "type", value: "sk-sentinel-9f3a" });
	assert.equal(typed.secret, "sk-sentinel-9f3a");
	const { send, next } = credentialSubmit(typed);
	assert.equal(send, "sk-sentinel-9f3a", "the value goes to the request and nowhere else");
	assert.equal(next.secret, "", "the state the save renders holds no secret");
	assert.equal(next.busy, true);
	assert.equal(
		JSON.stringify(next).includes("sk-sentinel"),
		false,
		"and nothing of it is in that state at all",
	);

	// The answer of the server: "Stored", still with no secret in the state.
	const saved = credentialReducer(next, { type: "saved" });
	assert.deepEqual(saved, { secret: "", busy: false, stored: true });
	assert.equal(JSON.stringify(saved).includes("sk-sentinel"), false);

	// A refusal: the sentence is shown, the value is NOT kept for a retry (there is nothing left to submit by accident).
	const failed = credentialReducer(next, {
		type: "failed",
		message: "a connector credential cannot be empty",
	});
	assert.equal(
		credentialSubmit(failed).send,
		undefined,
		"the box is empty, so a second press sends nothing",
	);
	assert.equal(failed.secret, "");
	assert.equal(failed.problem, "a connector credential cannot be empty");
	assert.equal(failed.stored, false, "a refusal is not a stored key");

	// An empty or whitespace-only field sends nothing at all.
	assert.deepEqual(credentialSubmit(CREDENTIAL_START), { next: CREDENTIAL_START });
	assert.deepEqual(credentialSubmit({ ...CREDENTIAL_START, secret: "   " }), {
		next: { ...CREDENTIAL_START, secret: "   " },
	});
	// Neither does a second press while one is in flight.
	const inFlight = credentialReducer(typed, { type: "save" });
	assert.equal(inFlight.secret, "");
	assert.equal(credentialSubmit(inFlight).send, undefined);

	// Remove forgets the stored state, so the form says nothing about a key any more.
	assert.deepEqual(credentialReducer(saved, { type: "removed" }), CREDENTIAL_START);
});

// ───────────────────────────── the views ─────────────────────────────

const ENTRY = `
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import {
	AddForm,
	AppDetail,
	appPresetView,
	PresetRows,
	ConnectedSummary,
	CredentialForm,
	DetailView,
	ListView,
	LoadFailure,
	ManageView,
	SearchView,
	ServerStateLine,
	ToolsCard,
} from "./web/src/ConnectApps.tsx";
import { BotConnectorsSection } from "./web/src/BotConnectors.tsx";
import { SidebarFoot } from "./web/src/SidebarFoot.tsx";
import { ToolPermissionsGroups } from "./web/src/ToolPermissions.tsx";
// The hook-driven lists are rendered through their own views (the dialog itself fetches on mount, which a server render
// must not do): the fixtures stand in for what GET /api/connectors/servers and GET .../tools answered.
const noop = () => {};
const later = () => Promise.resolve();
export function renderList(props) {
	return renderToString(createElement(ListView, { servers: [], presets: [], checks: {}, onOpen: noop, onManage: noop, onAdded: later, onUnauthorized: noop, ...props }));
}
export function renderSearch(props) {
	return renderToString(createElement(SearchView, { servers: [], checks: {}, query: "", onOpen: noop, ...props }));
}
export function renderLoadFailure(props) {
	return renderToString(createElement(LoadFailure, { onRetry: noop, ...props }));
}
export function renderManage(props) {
	return renderToString(createElement(ManageView, { servers: [], checks: {}, onOpen: noop, ...props }));
}
export function renderDetail(props) {
	const server = props.server ?? { name: "docs", origin: "http://127.0.0.1:9000", requiresCredential: true, kind: "bearer" };
	return renderToString(createElement(DetailView, { server, account: "default", accounts: ["default"], check: undefined, stored: false, onPick: noop, onAddAccount: noop, onSave: later, onRemoveSecret: later, onRemoveServer: later, onUnauthorized: noop, ...props }));
}
export function renderRows(props) {
	return renderToString(createElement(PresetRows, props));
}
export function renderApp(props) {
	return renderToString(createElement(AppDetail, { onConnect: later, onDisconnect: later, onUnauthorized: noop, ...props }));
}
export function renderAppView(preset, context) {
	return appPresetView(preset, context);
}
export function renderSummary(props) {
	return renderToString(createElement(ConnectedSummary, { servers: [], checks: {}, onOpen: noop, ...props }));
}
export function renderState(props) {
	return renderToString(createElement(ServerStateLine, props));
}
export function renderAdd(props) {
	return renderToString(createElement(AddForm, { onAdded: later, onUnauthorized: noop, ...props }));
}
export function renderForm(props) {
	return renderToString(createElement(CredentialForm, { server: "docs", account: "default", onSave: later, onRemove: later, onUnauthorized: noop, ...props }));
}
export function renderBotConnectors(props) {
	return renderToString(createElement(BotConnectorsSection, { botName: "Pi", onChanged: noop, onUnauthorized: noop, ...props }));
}
export function renderToolsCard(props) {
	return renderToString(createElement(ToolsCard, { server: "docs", account: "default", ...props }));
}
export function renderToolGroups(props) {
	return renderToString(createElement(ToolPermissionsGroups, { idPrefix: "tools-docs", onSetToolMode: noop, onSetGroupMode: noop, ...props }));
}
export function renderSidebarFoot(props) {
	return renderToString(createElement(SidebarFoot, { rail: false, onAddBot: noop, onConnectApps: noop, accountOpen: false, accountRef: null, onAccount: noop, ...props }));
}
`;

type Ssr = {
	renderList(props?: Record<string, unknown>): string;
	renderSearch(props?: Record<string, unknown>): string;
	renderLoadFailure(props?: Record<string, unknown>): string;
	renderManage(props?: Record<string, unknown>): string;
	renderDetail(props?: Record<string, unknown>): string;
	renderRows(props: Record<string, unknown>): string;
	renderApp(props: Record<string, unknown>): string;
	renderAppView(
		preset: ConnectorPresetInfo,
		context: Record<string, unknown>,
	): {
		text: string;
		tone: string;
		action?: string;
	};
	renderSummary(props?: Record<string, unknown>): string;
	renderState(props: { check?: unknown }): string;
	renderAdd(props?: Record<string, unknown>): string;
	renderForm(props?: Record<string, unknown>): string;
	renderBotConnectors(props: Record<string, unknown>): string;
	renderToolsCard(props: Record<string, unknown>): string;
	renderToolGroups(props: Record<string, unknown>): string;
	renderSidebarFoot(props?: Record<string, unknown>): string;
};

async function withSsr(use: (ssr: Ssr) => void): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-connect-ssr-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: ENTRY, resolveDir: root, loader: "ts", sourcefile: "connect-ssr.ts" },
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		use(createRequire(import.meta.url)(outfile));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const clean = (html: string): string => html.replaceAll("<!-- -->", "");

/** The markup, with the apostrophes React escapes put back: the sentences below are read as a person reads them. */
const shown = (html: string): string => clean(html).replaceAll("&#x27;", "'");

/** The app catalog as `GET /api/connectors/servers` lists it on an install where no server holds an app's name. */
const PRESETS: ConnectorPresetInfo[] = (
	[
		[
			"todoist",
			"Todoist",
			"Find tasks and see what's due.",
			"Doist",
			"Productivity",
			"todoist.com",
			true,
		],
		[
			"notion",
			"Notion",
			"Find and read pages in your workspace.",
			"Notion",
			"Productivity",
			"notion.so",
			true,
		],
		[
			"linear",
			"Linear",
			"Find issues and check project progress.",
			"Linear",
			"Productivity",
			"linear.app",
			false,
		],
	] as const
).map(([id, label, description, developer, category, website, allowWrite]) => ({
	id,
	label,
	description,
	developer,
	category,
	website,
	// Each app's own logo key, as the server lists it (never the globe).
	icon: id,
	allowWrite,
	// Todoist, Notion and Linear sign in on a grant that follows the resource; a static-client app's is read-only (D4).
	readOnlyGrant: false,
	state: "not-connected",
	connected: false,
}));
/** An app whose `app-<id>` name a server of the install already holds, as the server then lists it. */
const TAKEN: ConnectorPresetInfo = {
	...PRESETS[2],
	state: "unavailable",
	reason: "This app is already set up as a custom connection.",
};

/** What the catalog's own list holds (undefined when the view drew none). */
function catalogHtml(html: string): string | undefined {
	return /<ul class="connect-rows presets" aria-label="Apps to connect">([\s\S]*?)<\/ul>/.exec(
		html,
	)?.[1];
}

/** Each catalog row as [label, stateClass, words]. */
function catalogRows(html: string): string[][] {
	return [
		...html.matchAll(
			/<li class="connect-row preset"[^>]*>.*?<span class="connect-row-name">([^<]*)<\/span>.*?<span class="connect-state ([^"]*)">([^<]*)<\/span>/g,
		),
	].map((match) => [match[1], match[2], match[3]]);
}

const DOCS: ConnectorServerInfo = {
	name: "docs",
	origin: "http://127.0.0.1:9000",
	requiresCredential: true,
	kind: "bearer",
};

const CONNECTED: ServerCheck = {
	state: "connected",
	catalog: {
		read: [
			{
				name: "list_docs",
				title: "List documents",
				description: "List the markdown files in docs/.",
			},
			{ name: "search_docs", title: "Search the documents" },
		],
		write: [{ name: "append_note", title: "Append a note", description: "Append one line." }],
	},
};

test("list (SSR): empty — a sentence, the search, the connected summary at zero, and the way to add one", async () => {
	await withSsr((ssr) => {
		const html = clean(ssr.renderList());
		assert.match(html, /<label class="sr-only" for="connect-search">Search apps<\/label>/);
		assert.match(html, /placeholder="Search apps"/);
		// "N connected ›" is a button, and the way into Manage never moves: it is there at zero.
		assert.match(
			html,
			/<button type="button" class="connected-summary"><span class="connected-count">0 connected<\/span><svg class="icon"/,
		);
		assert.doesNotMatch(html, /icon-stack/, "no icons of connected apps when none is connected");
		assert.match(html, /No apps yet\. Add your own app below/);
		assert.match(html, /<span>Add your own app<\/span>/);
		assert.doesNotMatch(html, /connect-row|connect-rows/, "no rows, no list");
		// Everything a person reads is plain: no markup, no link, no picture.
		assert.doesNotMatch(html, /<a |<img|<strong|<em|role="link"/);
	});
});

test("list (SSR): the rows — name, address, the state and Connect/Manage — and the summary with its icon stack", async () => {
	await withSsr((ssr) => {
		const html = clean(
			ssr.renderList({
				servers: [
					DOCS,
					{
						name: "notes",
						origin: "https://notes.example.com",
						requiresCredential: true,
						kind: "bearer",
					},
					{
						name: "mail",
						origin: "https://mail.example.com",
						requiresCredential: false,
						kind: null,
					},
				],
				checks: {
					"docs@default": CONNECTED,
					"notes@default": { state: "needs-credential", detail: "no key yet" },
					"mail@default": { state: "unavailable", detail: "didn't answer" },
				},
			}),
		);
		const rows = [
			...html.matchAll(
				/<li class="connect-row(?:\s+has-state)?" data-server="[^"]*">.*?<span class="connect-row-name">([^<]*)<\/span><span class="connect-row-origin">([^<]*)<\/span>.*?<span class="connect-state ([^"]*)">([^<]*)<\/span><button type="button" class="ghost small" aria-label="[^"]*">([^<]*)<\/button>/g,
			),
		].map((match) => [match[1], match[2], match[3], match[4], match[5]]);
		assert.match(
			html,
			/<li class="connect-row has-state" data-server="notes">.*?Notes/,
			"visible-state hand-added rows carry has-state",
		);
		assert.match(
			html,
			/<li class="connect-row" data-server="docs">.*?Docs/,
			"plain Connected hand-added row omits has-state",
		);
		// The row's name is the app's label (appLabel), not the raw id; plain Connected is sr-only.
		assert.deepEqual(rows, [
			["Docs", "http://127.0.0.1:9000", "connected sr-only", "Connected", "Manage"],
			["Notes", "https://notes.example.com", "needs-credential", "Needs a key", "Connect"],
			["Mail", "https://mail.example.com", "unavailable", "Unavailable", "Manage"],
		]);
		// The summary counts what answers and shows those apps' icons.
		assert.match(
			html,
			/<button type="button" class="connected-summary"><span class="icon-stack" aria-hidden="true"><span class="connector-icon" aria-hidden="true"><svg class="icon"/,
		);
		assert.match(html, /<span class="connected-count">1 connected<\/span>/);
		assert.match(
			html,
			/<span class="sr-only">Manage apps<\/span>/,
			"the button says where it goes",
		);
		// The address is shown as text, and it is never a link (nothing here navigates off the dialog).
		assert.doesNotMatch(html, /<a |href=/);
	});
});

test("the catalog's words (pure): \"Not connected\", or the server's one sentence for an app that cannot be", () => {
	assert.equal(presetStateText(PRESETS[0]), "Not connected");
	assert.equal(presetStateText(TAKEN), "This app is already set up as a custom connection.");
	assert.equal(presetStateText({ ...TAKEN, reason: undefined }), "Not available");
});

test('list (SSR): the app catalog — three leaner rows with logo, name and sr-only "Not connected", no description, no button; a taken name says so', async () => {
	await withSsr((ssr) => {
		// An empty install: the catalog is listed, and "No apps yet" is not said over it.
		const empty = shown(clean(ssr.renderList({ presets: PRESETS })));
		const list = catalogHtml(empty);
		assert.ok(list, "the catalog is a list of its own");
		assert.deepEqual(catalogRows(list), [
			["Todoist", "not-connected sr-only", "Not connected"],
			["Notion", "not-connected sr-only", "Not connected"],
			["Linear", "not-connected sr-only", "Not connected"],
		]);
		assert.doesNotMatch(list, /connect-row-origin/, "catalog rows drop the description subline");
		// No Connect, no Manage, no action of any kind on a catalog row (PR A: the sign-in is not built); the mark is the
		// app's own logo from the local set, never a picture (the next test reads it).
		assert.doesNotMatch(list, /<button|<a |role="button"|<img/);
		assert.equal(
			[...list.matchAll(/<span class="connector-icon" aria-hidden="true"><svg/g)].length,
			3,
		);
		assert.doesNotMatch(empty, /No apps yet|>Connect<\/button>/);
		assert.match(empty, /<span>Add your own app<\/span>/, "the way to add a custom one stays");
		// Above the owner's rows, which keep their own button; the summary counts servers, as before.
		const both = clean(
			ssr.renderList({ presets: PRESETS, servers: [DOCS], checks: { "docs@default": CONNECTED } }),
		);
		assert.match(both, /<\/ul><ul class="connect-rows" aria-label="Apps">/);
		assert.match(
			both,
			/<button type="button" class="ghost small" aria-label="Manage Docs">Manage<\/button>/,
		);
		assert.match(both, /<span class="connected-count">1 connected<\/span>/);
		// A taken name: the server's sentence in place of the state, and still no button.
		const taken = catalogHtml(
			shown(clean(ssr.renderList({ presets: [PRESETS[0], PRESETS[1], TAKEN] }))),
		);
		assert.ok(taken);
		assert.match(
			taken,
			/<span class="connect-state unavailable">This app is already set up as a custom connection\.<\/span>/,
		);
		assert.doesNotMatch(taken, /<button/);
	});
});

test("the catalog's logos (SSR): each app's own mark in its colour on the tile, 14px, decorative — never the globe or a picture; custom servers keep the globe", async () => {
	await withSsr((ssr) => {
		const html = clean(ssr.renderList({ presets: PRESETS }));
		const list = catalogHtml(html);
		assert.ok(list, "the catalog is a list of its own");
		// Each row's tile holds that app's path, verbatim from the logo set, with the fill the set gives it.
		const marks = [
			...list.matchAll(
				/<span class="connector-icon" aria-hidden="true"><svg([^>]*)><path d="([^"]*)"><\/path><\/svg><\/span><span class="connect-row-text"><span class="connect-row-name">([^<]*)<\/span>/g,
			),
		].map((match) => [match[3], match[1], match[2]] as const);
		assert.deepEqual(
			marks.map(([name]) => name),
			["Todoist", "Notion", "Linear"],
		);
		for (const [name, attrs, path] of marks) {
			const preset = CONNECTOR_PRESETS.find((one) => one.label === name);
			assert.ok(preset, `${name}: a catalog app`);
			const logo = APP_LOGOS[preset.icon];
			assert.ok("path" in logo, `${name}: single-path mark`);
			assert.equal(path, logo.path, `${name}: its own path, verbatim`);
			assert.ok(attrs.startsWith(' class="app-logo"'), `${name}: named: ${attrs}`);
			assert.ok(
				attrs.includes(' viewBox="0 0 24 24" width="14" height="14"'),
				`${name}: the globe's 14px, kept: ${attrs}`,
			);
			assert.ok(attrs.includes(` fill="${logo.fill}"`), `${name}: filled with ${logo.fill}`);
			assert.ok(
				attrs.endsWith(' aria-hidden="true"'),
				`${name}: decorative — the row names the app`,
			);
		}
		// The colours as decided: the two brand colours, and currentColor for Notion's black.
		assert.deepEqual(
			marks.map(([, attrs]) => / fill="([^"]*)"/.exec(attrs)?.[1]),
			["#E44332", "currentColor", "#5E6AD2"],
		);
		// Not the globe; and nothing fetched — no picture, no SVG <image>, no address anywhere in the list.
		assert.doesNotMatch(list, /<svg class="icon"/);
		assert.doesNotMatch(html, /<img|<image\b|href=|src=|https?:\/\//);
		// A custom server keeps the globe: the summary's stack and its row at 14px, Manage's tile at 20px; no logo anywhere.
		const custom = clean(
			ssr.renderList({ servers: [DOCS], checks: { "docs@default": CONNECTED } }),
		);
		assert.equal(
			[...custom.matchAll(/<span class="connector-icon" aria-hidden="true"><svg class="icon"/g)]
				.length,
			2,
			"the stack and the row",
		);
		assert.doesNotMatch(custom, /app-logo/);
		assert.match(
			clean(ssr.renderManage({ servers: [DOCS], checks: { "docs@default": CONNECTED } })),
			/<span class="connector-icon big" aria-hidden="true"><svg class="icon"/,
		);
	});
});

test("every preset id has a logo (type and data): the logo set is keyed by exactly the presets' icons, a preset's icon is never the globe, and the set imports no package", () => {
	// The type: `npm run check` typechecks this file, so the day a preset id is not a key of the logo set this assignment
	// fails the build — as `APP_LOGOS` itself does for a key without a logo — and the `@ts-expect-error` fails it the day the
	// globe becomes a legal preset icon.
	const everyId: Record<ConnectorPresetId, AppLogoMark> = APP_LOGOS;
	// @ts-expect-error the globe is a custom server's mark, not a catalog app's
	const globe: ConnectorPreset["icon"] = "globe";
	assert.equal(globe, "globe");
	// The data: each preset's icon is its own id, the set has exactly those keys, and each mark is a drawn path.
	assert.deepEqual(
		CONNECTOR_PRESETS.map((one) => [one.id, one.icon]),
		[
			["todoist", "todoist"],
			["notion", "notion"],
			["linear", "linear"],
			// The four Google apps (docs/google-design.md §6 slice B): a mark each, keyed by its own id like every other app.
			["gmail", "gmail"],
			["google-calendar", "google-calendar"],
			["google-drive", "google-drive"],
			["google-sheets", "google-sheets"],
		],
	);
	assert.deepEqual(Object.keys(everyId), [
		"todoist",
		"notion",
		"linear",
		"gmail",
		"google-calendar",
		"google-drive",
		"google-sheets",
	]);
	for (const logo of Object.values(everyId)) {
		if ("parts" in logo) {
			assert.ok(logo.parts.length >= 3, "multi-colour Google mark has >= 3 parts");
			for (const part of logo.parts) assert.match(part.path, /^M[\s\S]{10,}$/);
		} else {
			assert.match(logo.path, /^M[\s\S]{100,}$/);
		}
	}
	// Single-path brand colours for Todoist, Notion, Linear; official multi-colour palettes for the four Google apps.
	assert.deepEqual(
		{
			todoist: APP_LOGOS.todoist.fill,
			notion: APP_LOGOS.notion.fill,
			linear: APP_LOGOS.linear.fill,
		},
		{
			todoist: "#E44332",
			notion: "currentColor",
			linear: "#5E6AD2",
		},
	);
	assert.deepEqual(
		{
			gmail: APP_LOGOS.gmail.parts.map((part) => part.fill),
			"google-calendar": APP_LOGOS["google-calendar"].parts.map((part) => part.fill),
			"google-drive": APP_LOGOS["google-drive"].parts.map((part) => part.fill),
			"google-sheets": APP_LOGOS["google-sheets"].parts.map((part) => part.fill),
		},
		{
			gmail: ["#4285F4", "#34A853", "#FBBC04", "#EA4335", "#C5221F"],
			"google-calendar": [
				"#FFFFFF",
				"#4285F4",
				"#1967D2",
				"#FBBC04",
				"#34A853",
				"#188038",
				"#EA4335",
			],
			"google-drive": ["#0066DA", "#00AC47", "#EA4335", "#00832D", "#2684FC", "#FFBA00"],
			"google-sheets": ["#0F9D58", "#00662E", "#FFFFFF"],
		},
	);
	// The four Google multi-colour marks are pinned by digest so an accidental edit or redraw fails here.
	const digestParts = (parts: readonly { fill: string; path: string }[]) =>
		createHash("sha256")
			.update(parts.map((part) => `${part.fill}:${part.path}`).join("\n"))
			.digest("hex");
	assert.deepEqual(
		Object.fromEntries(
			(["gmail", "google-calendar", "google-drive", "google-sheets"] as const).map((key) => [
				key,
				digestParts(APP_LOGOS[key].parts),
			]),
		),
		{
			gmail: "2b73d2101df080ac111e7e648cd4b4ac3ce1d478c75f2b447714c3b593cf6fd5",
			"google-calendar": "2ce5a4e717f672235b499f4881fb5d9ba2c2bb3286a19f04cf511097c2ac4e0a",
			"google-drive": "7e5df0f326dd4c1354633e7fba21a1ad55fd2e003cd2aaa31c2678cc0cca0df2",
			"google-sheets": "bd4a919a79189f3a330801e3f45a6e1051ba179859a47ac102d19d00babe3618",
		},
	);
	// No package, no picture: the module's one import is the type of its keys, and the paths are its own.
	const source = readFileSync(path.join(root, "web/src/app-logos.ts"), "utf8");
	assert.doesNotMatch(source, /^import (?!type\b)/m);
	assert.doesNotMatch(source, /require\(|fetch\(|<img|<image|url\(/);
});

test("the catalog is never taken for a server (source): its own state, and the tools/list checks run over the servers alone", () => {
	const hook = readFileSync(path.join(root, "web/src/connect-apps/useConnectors.ts"), "utf8");
	const dialog = readFileSync(
		path.join(root, "web/src/connect-apps/ConnectAppsDialog.tsx"),
		"utf8",
	);
	assert.match(hook, /setServers\(answer\.servers\);\s*setPresets\(answer\.presets\);/);
	// What `load` hands back is the list the loader answers with (`answer.servers`, connectors.ts), and that list — nothing
	// else — is what gets a tools/list check on load, so an unconnected preset is never contacted
	// (docs/app-catalog-design.md §10 A).
	assert.match(hook, /lister\.current\?\.load\(\) \?\? Promise\.resolve\(undefined\)/);
	const pure = readFileSync(path.join(root, "web/src/connectors.ts"), "utf8");
	assert.match(pure, /if \(mine === newest\) owner\.apply\(answer\);\s*return answer\.servers;/);
	assert.match(
		hook,
		/void load\(\)\.then\(\(list\) => \{\s*for \(const server of list \?\? \[\]\) void check\(server\.name, DEFAULT_ACCOUNT\);\s*\}\);/,
	);
	assert.match(dialog, /<ListView\s+servers=\{servers\}\s+presets=\{connector\.presets\}/);
});

test("search (SSR): the results heading, the matching rows, and an honest empty state", async () => {
	await withSsr((ssr) => {
		// The query is the dialog's own state (typing switches to this view), so it is given here directly.
		const rows = clean(
			ssr.renderSearch({
				servers: [DOCS, { ...DOCS, name: "notes", origin: "https://notes.example.com" }],
				checks: { "docs@default": CONNECTED },
				query: "note",
			}),
		);
		// A heading the view's own focus can land on (the dialog moves the focus into a new screen).
		assert.match(
			rows,
			/<h3 class="connect-subtitle" id="connect-results" tabindex="-1">Results<\/h3>/,
			"a heading the dialog can move the focus to",
		);
		assert.match(rows, /<ul class="connect-rows results" aria-labelledby="connect-results">/);
		assert.match(rows, /<span class="connect-row-name">Notes<\/span>/);
		assert.doesNotMatch(rows, />Docs</, "the other server is filtered out");

		// A search that matches nothing hits its own sentence (this used to assert a vacuous empty render).
		const none = clean(ssr.renderSearch({ servers: [DOCS], checks: {}, query: "zzz" }));
		assert.match(shown(none), /No app matches “zzz”\./);
		assert.match(shown(none), /Only the apps you added are searched\./);
		assert.doesNotMatch(none, /connect-rows/);
	});
});

test("the first load (SSR): loading is a skeleton, a failure is the Alert with its Retry — never a skeleton for ever", async () => {
	await withSsr((ssr) => {
		// The rule that decides between the three (listPhase) and the view the failure renders.
		assert.equal(listPhase(undefined, undefined), "loading");
		assert.equal(
			listPhase(undefined, "could not reach pi-bot"),
			"failed",
			"a first load that failed",
		);
		assert.equal(listPhase([], "a stale reason"), "ready", "the list wins once it is there");
		assert.equal(listPhase([DOCS], undefined), "ready");

		const failed = clean(ssr.renderLoadFailure({ reason: "HTTP 500" }));
		assert.match(failed, /<div class="alert" role="alert">/);
		assert.match(shown(failed), /Couldn't load your apps\./);
		// The retry is a real button in the Alert's own action slot, so the first load can be asked again.
		assert.match(failed, /<button type="button" class="ghost small">Try again<\/button>/);
		assert.match(
			failed,
			/<button type="button" class="link" aria-expanded="false">Details<\/button>/,
		);
		// The technical sentence is behind Details, not in the sentence the person reads.
		assert.doesNotMatch(failed, /HTTP 500<\/p>/);
		// And the dialog really uses it: the source decides on `listPhase` and renders this view, not a skeleton.
		const source = readFileSync(
			path.join(root, "web/src/connect-apps/ConnectAppsDialog.tsx"),
			"utf8",
		);
		assert.match(source, /phase === "loading" \? \(\s*<div className="skeleton line" \/>/);
		assert.match(source, /: phase === "failed" \? \(\s*<LoadFailure/);
	});
});

test("manage (SSR): Manage plugins and skills' Installed list — name, one connector, visible green Connected, card button, no .ghost button", async () => {
	await withSsr((ssr) => {
		const html = clean(
			ssr.renderManage({ servers: [DOCS], checks: { "docs@default": CONNECTED } }),
		);
		// The screen's own heading, and the focus can land on it (the dialog moves it there on entering).
		assert.match(
			html,
			/<h3 class="connect-subtitle" id="connect-manage-title" tabindex="-1">Manage plugins and skills<\/h3>/,
		);
		assert.match(html, /<h4 class="connect-section" id="connect-installed">Installed<\/h4>/);
		assert.match(html, /<ul class="connect-rows manage" aria-labelledby="connect-installed">/);
		assert.match(html, /<span class="connector-icon big" aria-hidden="true"><svg class="icon"/);
		assert.match(
			html,
			/<button type="button" class="connect-row-card" aria-label="Docs, Connected"><span class="connect-row-name">Docs<\/span><\/button>/,
		);
		assert.match(html, /<span class="connect-row-origin">Added by you<\/span>/);
		assert.match(html, /<span class="connect-state connected">Connected<\/span>/);
		assert.doesNotMatch(html, /sr-only|class="ghost|Manage<\/button>/);
		assert.equal([...html.matchAll(/<button\b/g)].length, 1, "one button per Manage row");

		const needsKey = clean(
			ssr.renderManage({
				servers: [DOCS],
				checks: { "docs@default": { state: "needs-credential" } },
			}),
		);
		assert.match(
			needsKey,
			/<button type="button" class="connect-row-card" aria-label="Docs, Needs a key"><span class="connect-row-name">Docs<\/span><\/button>/,
		);
		assert.match(needsKey, /<span class="connect-state needs-credential">Needs a key<\/span>/);
		assert.doesNotMatch(needsKey, /class="ghost/);

		// Private skills are Grok Bot's, and pi-bot has none: the section is not drawn at all (not drawn empty either).
		assert.doesNotMatch(html, /Private skills|Created locally/);
		assert.match(clean(ssr.renderManage()), /Nothing installed yet\./);
	});
});

test("detail (SSR): the app, its Accounts, the key form and the tools, grouped Reads then Writes", async () => {
	await withSsr((ssr) => {
		const html = clean(
			ssr.renderDetail({
				accounts: ["default", "work"],
				account: "work",
				check: CONNECTED,
			}),
		);
		// The app: name, address, state.
		assert.match(
			html,
			/<h3 class="connect-app-name" tabindex="-1">Docs<\/h3>/,
			"the app's name is the screen's heading, and the focus lands on it",
		);
		assert.match(html, /<span class="connect-row-origin">http:\/\/127\.0\.0\.1:9000<\/span>/);
		assert.match(html, /<span class="connect-state connected">Connected<\/span>/);
		// Accounts: the default one says so, the other is its id, the current one is marked, and one more can be added.
		assert.match(html, /<h4 id="accounts-docs">Accounts<\/h4>/);
		const accounts = [...html.matchAll(/<span>([^<]*)<\/span>/g)].map((match) => match[1]);
		assert.deepEqual(accounts.slice(0, 2), ["Default account", "work"]);
		assert.match(html, /class="account-row active" aria-current="true"/);
		assert.match(html, /<button type="button" class="link">Add another account<\/button>/);
		// The key form: a password field, empty, with the promise about this computer in the copy.
		assert.match(html, /<h4>Key for work<\/h4>/);
		assert.match(html, /<input id="credential-field-docs-work" type="password" [^>]*value=""/);
		assert.match(html, /kept on this computer/);
		assert.match(html, /never shown to bots/);
		// This server answers while it takes a key, so a key IS stored (even though this dialog watched no save):
		// the status region says so, and Remove is offered — the way to revoke a key saved before the dialog opened.
		assert.match(
			html,
			/<p class="connect-stored" role="status">A key is saved\. It stays on this computer and is never shown to bots\.<\/p>/,
		);
		// The tools: Reads (2), then Writes (1), each with the server's own title and description as text.
		assert.match(html, /<h5 id="tools-docs-read">Reads · 2<\/h5>/);
		assert.match(html, /<h5 id="tools-docs-write">Writes · 1<\/h5>/);
		assert.equal(
			[...html.matchAll(/<span class="tool-name">([^<]*)<\/span>/g)].map((m) => m[1]).join("|"),
			"List documents|Search the documents|Append a note",
			"the server's titles, in the catalog's order",
		);
		assert.match(html, /<span class="tool-text">List the markdown files in docs\/\.<\/span>/);
		assert.match(html, /Each bot chooses which of these it may use\./);
		// Remove is behind a confirm: the dialog itself is not drawn until it is asked for.
		assert.match(html, /<button type="button" class="danger-ghost">Remove this app…<\/button>/);
		assert.doesNotMatch(html, /role="alertdialog"/);
		assert.doesNotMatch(html, /<a |<img |<strong|<em/, "no markup and no link anywhere");
	});
});

test("detail (SSR): an app that wants a key — the state, the sentence about the tools, and no catalog", async () => {
	await withSsr((ssr) => {
		const html = clean(
			ssr.renderDetail({
				check: { state: "needs-credential", detail: 'no key for account "default"' },
			}),
		);
		assert.match(html, /<span class="connect-state needs-credential">Needs a key<\/span>/);
		assert.match(html, /<p class="hint">no key for account &quot;default&quot;<\/p>/);
		assert.match(html, /Add its key above to see the tools it offers\./);
		assert.doesNotMatch(
			html,
			/tool-name|tool-list/,
			"no tools are shown for an app that offers none",
		);
		// The key form is still the way out, and it is a password field.
		assert.match(html, /type="password"/);
		// A server that could not be reached says the other sentence, with the same shape.
		const down = clean(
			ssr.renderDetail({ check: { state: "unavailable", detail: "did not answer" } }),
		);
		assert.match(down, /<span class="connect-state unavailable">Unavailable<\/span>/);
		assert.match(shown(down), /This app didn't answer, so there are no tools to show\./);
		// An app with no credential at all says so instead of offering a box for nothing.
		const open = clean(
			ssr.renderDetail({
				server: {
					name: "mail",
					origin: "https://mail.example.com",
					requiresCredential: false,
					kind: null,
				},
			}),
		);
		assert.match(open, /This app needs no key\./);
		assert.doesNotMatch(open, /type="password"/);
	});
});

test("detail (SSR): a saved key the app refused says so, never asks for a key to be added, and offers Remove and a replacement", async () => {
	await withSsr((ssr) => {
		const detail = "docs did not accept its saved key: HTTP 401";
		const html = clean(ssr.renderDetail({ check: { state: "needs-credential", detail } }));
		assert.match(html, /<span class="connect-state needs-credential">Key not accepted<\/span>/);
		assert.match(html, /<p class="hint">docs did not accept its saved key: HTTP 401<\/p>/);
		assert.match(html, /Replace its key above to see the tools it offers\./);
		assert.doesNotMatch(html, /Add its key above|Needs a key/);
		assert.match(html, /A key is saved\./);
		assert.match(html, />Replace the key<\/label>/);
		assert.match(html, />Remove<\/button>/);
		assert.match(html, /type="password"[^>]*value=""/);
		// No saved key: the old words, no Remove.
		const none = clean(
			ssr.renderDetail({
				check: { state: "needs-credential", detail: "docs needs a key: add it in Connect apps" },
			}),
		);
		assert.match(none, /Needs a key/);
		assert.match(none, /Add its key above/);
		assert.doesNotMatch(none, /A key is saved|>Remove<\/button>/);
		assert.equal(serverStateText({ state: "needs-credential", detail }), "Key not accepted");
		assert.equal(
			botStatusText({ server: "docs", account: "default", state: "needs-credential", detail }),
			"Key not accepted",
		);
		assert.equal(
			botStatusText({ server: "docs", account: "default", state: "needs-credential" }),
			"Needs a key",
		);
	});
});

test("plain words (rendered): the touched screens show no jargon, and the source no longer holds the old strings", async () => {
	const jargon = /credential|connector|header|token|mcp/i;
	await withSsr((ssr) => {
		const shown = (html: string) => clean(html).replace(/<[^>]*>/g, " ");
		const pages = [
			ssr.renderList({}),
			ssr.renderAdd(),
			ssr.renderManage({
				servers: [
					{
						name: "docs",
						origin: "https://docs.example.com",
						requiresCredential: true,
						kind: "bearer",
					},
				],
			}),
			ssr.renderDetail({ check: { state: "needs-credential", detail: keyRefusedText("docs") } }),
			ssr.renderDetail({ check: { state: "needs-credential" } }),
			ssr.renderDetail({ check: CONNECTED, stored: true }),
		];
		for (const html of pages) {
			const text = shown(html);
			assert.ok(text.trim().length > 0);
			assert.doesNotMatch(text, jargon, text);
		}
		assert.match(shown(pages[0]), /No apps yet\. Add your own app below/);
	});
	// The open add form is local state a server render cannot open: its words are pinned from the source.
	const source = readFileSync(path.join(root, "web/src/connect-apps/AddForm.tsx"), "utf8").replace(
		/\s+/g,
		" ",
	);
	const allConnectApps = readConnectAppsSources(root)
		.map((file) => file.text.replace(/\s+/g, " "))
		.join("\n");
	for (const copy of [
		"Name of the key field (optional)",
		"A sign-in key from the app",
		"Leave it empty unless the app tells you a name. Most use x-api-key.",
		"https://example.com/apps/notes",
	]) {
		assert.ok(source.includes(copy), copy);
		assert.doesNotMatch(copy.replace("x-api-key", ""), jargon, copy);
	}
	const bots = readFileSync(path.join(root, "web/src/BotConnectors.tsx"), "utf8");
	const words = readFileSync(path.join(root, "web/src/connectors.ts"), "utf8");
	for (const old of [
		"Needs credential",
		"Header name",
		"A sign-in token",
		"Add a custom connector",
		"1 connector",
		"example.com/mcp",
	])
		assert.ok(!allConnectApps.includes(old) && !bots.includes(old) && !words.includes(old), old);
});

test("the refused-key state is recognised from the server's own sentence", () => {
	const detail = keyRefusedText("docs");
	assert.ok(detail.includes(KEY_REFUSED_PHRASE));
	assert.equal(keyRefused(detail), true);
	assert.equal(keyRefused("docs needs a key: add it in Connect apps"), false);
	assert.equal(serverStateText({ state: "needs-credential", detail }), "Key not accepted");
});

test("layout (source): sub-screens are marked, and the dialog is wide with a grid and quiet pills, on tokens only", () => {
	const source = readFileSync(
		path.join(root, "web/src/connect-apps/ConnectAppsDialog.tsx"),
		"utf8",
	);
	assert.match(source, /"modal connect-apps sub"/);
	const css = uiCss();
	assert.match(
		css,
		/\.connect-apps \{\s*width: min\(1100px, 92vw\);\s*max-height: min\(86vh, 800px\);/,
	);
	assert.match(
		css,
		/\.connect-rows \{[^}]*display: grid;[\s\S]*?grid-template-columns: repeat\(auto-fill, minmax\(min\(100%, 400px\), 1fr\)\);/,
	);
	assert.match(css, /\.connect-row-end \.ghost \{[^}]*background: var\(--hover\);/);
	assert.match(
		css,
		/\.connect-row-end button\.ghost:hover:not\(:disabled\) \{\s*background: var\(--selected\);/,
		"the hovered button gets its own step above the hovered row's tint, at a weight that beats button.ghost:hover",
	);
	assert.match(
		css,
		/\.connect-apps\.sub \.connect-rows \{\s*grid-template-columns: minmax\(0, 1fr\);/,
	);
	assert.match(
		css,
		/\.connect-search-field input:focus-visible \{\s*outline: none;\s*\}/,
		"Search shows no focus ring, as in Grok Bot; the caret marks focus",
	);
});

test("detail (SSR): a stored key says so and offers Remove; the field is still empty and never prefilled", async () => {
	await withSsr((ssr) => {
		const html = clean(ssr.renderDetail({ check: CONNECTED, stored: true }));
		assert.match(
			html,
			/<p class="connect-stored" role="status">A key is saved\. It stays on this computer and is never shown to bots\.<\/p>/,
		);
		assert.match(html, /<button type="button" class="ghost">Remove<\/button>/);
		// The whole point: the box has nothing in it, whatever is stored on the server.
		assert.match(html, /<input id="credential-field-docs-default" type="password" [^>]*value=""/);
	});
});

test("the key form (SSR): a password field, empty, never prefilled from anything a caller passes", async () => {
	await withSsr((ssr) => {
		const html = clean(ssr.renderForm({ stored: false }));
		assert.match(html, /<input id="credential-field-docs-default" type="password" [^>]*value=""/);
		// The field is a password field the browser must not autofill with a saved login: `new-password` is what tells it.
		assert.match(html, /autoComplete="new-password"/);
		assert.match(html, /name="connector-key"/);
		// Nothing is stored, so the status region (always in the page) is empty — no sentence claims a key that is not there.
		assert.match(html, /<p class="connect-stored" role="status"><\/p>/);
		assert.doesNotMatch(html, /A key is saved\. It stays/);
		// A refusal is the existing Alert, and a Save with nothing typed is not pressable.
		const failed = clean(
			ssr.renderForm({
				// `state` is the form's own; a failure is reached by the same reducer, so the markup is checked through
				// `stored` and the disabled Save here, and the reducer above proves the sentence path.
				stored: true,
			}),
		);
		assert.match(failed, /<button type="submit" class="primary" disabled="">Save<\/button>/);
		// The words: what it is, where it stays, and that bots never see it.
		assert.match(shown(failed), /The key this app gave you\./);
		assert.match(shown(failed), /Pot's own file/);
	});
});

test("the add form (SSR): a name, an address, how the key is sent; the private-address tick is not shown until asked", async () => {
	await withSsr((ssr) => {
		const html = clean(ssr.renderAdd());
		assert.match(html, /<span>Add your own app<\/span>/, "closed: one button");
		assert.doesNotMatch(html, /id="add-connector-name"/);
		// The open form is the view's own state; its markup is checked through its source below and in the browser script.
		const source = readFileSync(path.join(root, "web/src/connect-apps/AddForm.tsx"), "utf8");
		assert.match(source, /id="add-connector-name"/);
		assert.match(source, /id="add-connector-url"/);
		assert.match(source, /id="add-connector-header"/);
		assert.match(source, /placeholder="x-api-key"/);
		assert.match(source, /placeholder="https:\/\/example\.com\/apps\/notes"/);
		assert.match(source, /https, or http on this computer\./);
		// `askPrivate` is the reducer's, and only an IP-literal refusal turns it on (tested above): the tick is inside
		// that condition, so it cannot appear before it.
		assert.match(source, /\{state\.askPrivate \? \(/);
		assert.match(source, /It's on this computer or my own network/);
		assert.match(source, /Only for an address you own\./);
	});
});

test("the summary and the state line (SSR): the count, the stack, and the three states in words", async () => {
	await withSsr((ssr) => {
		const summary = clean(
			ssr.renderSummary({
				servers: [
					DOCS,
					{
						name: "notes",
						origin: "https://notes.example.com",
						requiresCredential: false,
						kind: null,
					},
					{
						name: "mail",
						origin: "https://mail.example.com",
						requiresCredential: false,
						kind: null,
					},
					{
						name: "wiki",
						origin: "https://wiki.example.com",
						requiresCredential: false,
						kind: null,
					},
				],
				checks: {
					"docs@default": CONNECTED,
					"notes@default": CONNECTED,
					"mail@default": CONNECTED,
					"wiki@default": CONNECTED,
				},
			}),
		);
		assert.match(summary, /<span class="connected-count">4 connected<\/span>/);
		assert.equal(
			[...summary.matchAll(/<span class="connector-icon" aria-hidden="true">/g)].length,
			3,
			"at most three icons, however many are connected",
		);
		for (const state of ["connected", "needs-credential", "unavailable"] as const)
			assert.match(
				clean(ssr.renderState({ check: { state } })),
				new RegExp(`<span class="connect-state ${state}">${SERVER_STATE_WORDS[state]}</span>`),
			);
		assert.match(
			clean(ssr.renderState({})),
			/Checking…/,
			"a server whose answer has not come yet says so, instead of claiming a state",
		);
	});
});

test("server-supplied text is text: a title or description with markup stays a string, and never becomes a link", async () => {
	await withSsr((ssr) => {
		const hostile: ConnectorServerInfo = {
			name: "docs",
			origin: "https://docs.example.com",
			requiresCredential: false,
			kind: null,
		};
		const html = clean(
			ssr.renderDetail({
				server: hostile,
				check: {
					state: "connected",
					catalog: {
						read: [
							{
								name: "run",
								title: '<img src=x onerror="alert(1)">Run',
								description: 'Read <b>this</b> <a href="https://evil.example">link</a> &amp; more',
							},
						],
						write: [],
					},
				},
			}),
		);
		// The markup is a TEXT NODE: no element is built from it, and no attribute smuggles a link in.
		assert.match(
			html,
			/<span class="tool-name">&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;Run<\/span>/,
		);
		assert.match(
			html,
			/<span class="tool-text">Read &lt;b&gt;this&lt;\/b&gt; &lt;a href=&quot;https:\/\/evil\.example&quot;&gt;link&lt;\/a&gt; &amp;amp; more<\/span>/,
		);
		assert.doesNotMatch(html, /<img|<a [a-z]|href="/, "nothing from the server is a tag or a link");
		// A server's NAME is text too, in the detail and in a row.
		const named = clean(
			ssr.renderList({
				servers: [{ ...hostile, name: "<script>x</script>" }],
				checks: {},
			}),
		);
		assert.match(named, /<span class="connect-row-name">&lt;script&gt;x&lt;\/script&gt;<\/span>/);
		assert.doesNotMatch(named, /<script/);
	});
});

test("the dialog's CSS: the private-address tick is a tick (not a full-width field), and the phone rules give 44px controls", () => {
	const css = uiCss();
	// The base rule gives every input `width: 100%`, which stretched the checkbox across the row (only radios were reset);
	// the screenshots of the Chrome check caught it, and this is the line that keeps it fixed.
	assert.match(css, /\.connect-private input\[type="checkbox"\] \{[^}]*width: auto;/);
	assert.match(
		css,
		/\.connect-private input\[type="checkbox"\] \{[^}]*accent-color: var\(--ink\);/,
	);
	// On a touch screen the dialog is the whole width and its controls are finger-sized; the tick keeps its own size and
	// its label is the 44px control.
	assert.match(css, /\.connect-apps \{[^}]*width: 100%;/);
	assert.match(css, /\.connect-apps button,\s*\.connect-apps input \{[^}]*min-height: 44px;/);
	assert.match(
		css,
		/\.connect-apps input\[type="checkbox"\],\s*\.connect-apps input\[type="radio"\] \{[^}]*min-height: 0;/,
	);
});

test("focus (source; the project's dialogs are tested this way, not in a browser): every screen change lands on the new heading", () => {
	const catalog = readFileSync(path.join(root, "web/src/connect-apps/CatalogViews.tsx"), "utf8");
	const manage = readFileSync(path.join(root, "web/src/connect-apps/ManageView.tsx"), "utf8");
	const appDetail = readFileSync(path.join(root, "web/src/connect-apps/AppDetail.tsx"), "utf8");
	const serverDetail = readFileSync(
		path.join(root, "web/src/connect-apps/ServerDetail.tsx"),
		"utf8",
	);
	const addForm = readFileSync(path.join(root, "web/src/connect-apps/AddForm.tsx"), "utf8");
	const dialog = readFileSync(
		path.join(root, "web/src/connect-apps/ConnectAppsDialog.tsx"),
		"utf8",
	);
	// Each screen's heading can take the focus, and each one is where a screen change puts it.
	assert.ok(
		catalog.includes(
			'<h3 className="connect-subtitle" id="connect-results" ref={headingRef} tabIndex={-1}>',
		),
		'<h3 className="connect-subtitle" id="connect-results" ref={headingRef} tabIndex={-1}> is a heading the focus can land on',
	);
	assert.ok(
		manage.includes(
			'<h3 className="connect-subtitle" id="connect-manage-title" ref={headingRef} tabIndex={-1}>',
		),
		'<h3 className="connect-subtitle" id="connect-manage-title" ref={headingRef} tabIndex={-1}> is a heading the focus can land on',
	);
	for (const part of [appDetail, serverDetail])
		assert.ok(
			part.includes('<h3 className="connect-app-name" ref={headingRef} tabIndex={-1}>'),
			'<h3 className="connect-app-name" ref={headingRef} tabIndex={-1}> is a heading the focus can land on',
		);
	// Going forward starts each screen at the top, then moves the focus to its heading; going back returns to the control
	// that led here, else the same app's new pill, the heading/search/Close.
	assert.match(
		dialog,
		/const forward = \(next: ConnectView\): void => \{[\s\S]*?sheet\.current\?\.scrollTo\(\{ top: 0 \}\);\s*setHistory[\s\S]*?focusAfterCommit\(\(\) => heading\.current\);/,
	);
	assert.match(dialog, /const back = \(\): void => \{[\s\S]*?had\?\.isConnected \? had :/);
	assert.match(
		dialog,
		/\.connect-row\[data-app-id="\$\{CSS\.escape\(view\.id\)\}"\] button`[\s\S]*?\.connect-row\[data-server="\$\{CSS\.escape\(view\.server\)\}"\] button`/,
		"Back finds the app's recreated pill because the old button unmounted with the list",
	);
	// The screens are a stack, so a detail opened in Manage returns to Manage and not to the list.
	assert.match(
		dialog,
		/useState<ConnectView\[\]>\(\(\) =>\s*returned\s*\?\s*\[\s*\{ at: "list" \},\s*\{\s*at: "app",\s*id: returned\.presetId,[\s\S]*?\},\s*\]\s*:\s*initialServer\s*\?\s*\[\{ at: "list" \}, \{ at: "detail", server: initialServer, account: DEFAULT_ACCOUNT \}\]\s*:\s*\[\{ at: "list" \}\],?\s*\)/,
	);
	assert.match(dialog, /current\.length > 1 \? current\.slice\(0, -1\) : current/);
	// The last app removed: the row that opened the detail is gone, so the focus falls back to the first row left, then Close.
	assert.match(dialog, /\.connect-row button"\) \?\?\s*closeButton\.current \?\?\s*undefined/);
	// The removal confirm: its Cancel takes the focus on open, it swallows Esc (so only the confirm closes), and Cancel
	// puts the focus back on the button that asked.
	assert.match(serverDetail, /if \(confirming\) cancelButton\.current\?\.focus\(\);/);
	assert.match(
		serverDetail,
		/event\.key !== "Escape"\) return;\s*event\.preventDefault\(\);\s*event\.stopPropagation\(\);/,
	);
	assert.match(
		serverDetail,
		/const close = \(\): void => \{\s*setConfirming\(false\);\s*focusAfterCommit\(\(\) => trigger\.current\);/,
	);
	// The add form and "Add another account" return the focus to the control that opened them.
	assert.match(addForm, /setOpen\(false\);\s*focusAfterCommit\(\(\) => trigger\.current\);/);
	assert.match(serverDetail, /focusAfterCommit\(\(\) => trigger\.current\);\s*\};/);
});

test("the search view's wiring (source): typing switches the screen, Clear and an empty box return to the list", () => {
	const source = readFileSync(
		path.join(root, "web/src/connect-apps/ConnectAppsDialog.tsx"),
		"utf8",
	);
	// Typing anything is the search screen; emptying the box (or Clear) is the list again, with the field focused.
	assert.match(source, /if \(value === ""\) \{\s*toList\(\);\s*return;\s*\}/);
	assert.match(
		source,
		/if \(view\.at !== "search"\) \{\s*forward\(\{ at: "search" \}\);\s*focusAfterCommit\(\(\) => headerSearch\.current\);/,
	);
	assert.match(
		source,
		/const toList = \(\): void => \{\s*setQuery\(""\);\s*setHistory\(\[\{ at: "list" \}\]\);\s*focusAfterCommit\(\(\) => searchField\.current\);/,
	);
	// The header of that screen: the field where the title was, and Clear at its right end.
	assert.match(
		source,
		/<button type="button" className="ghost small" onClick=\{toList\}>\s*(?:\{tr\(")?Clear(?:"\)\})?\s*<\/button>/,
	);
});

// ───────────────────────────── per-bot tool toggles (slice 5b) ─────────────────────────────

test("per-bot connectors (pure): status words, default tools, list-replaces toggles without mutation", () => {
	assert.deepEqual(BOT_STATUS_WORDS, {
		ready: "Ready",
		"needs-credential": "Needs a key",
		reconnect: "Sign in again",
		// docs/google-design.md §5: a refused client is "set up Google again", never "sign in again".
		"needs-setup": "Set up Google again",
		unavailable: "Unavailable",
	});

	const catalog = {
		read: [{ name: "list_docs", title: "List docs" }, { name: "read_doc" }],
		write: [{ name: "append_note", title: "Append note" }],
	};
	assert.deepEqual(defaultConnectorTools(catalog), {
		list_docs: "read",
		read_doc: "read",
		append_note: "off",
	});
	assert.deepEqual(defaultConnectorTools(undefined), {});

	const dto: BotConnectorInfo[] = [
		{
			server: "docs",
			account: "default",
			tools: { list_docs: "read", read_doc: "off", append_note: "write" },
			status: "ready",
		},
	];
	const patches = toConnectorPatches(dto);
	assert.deepEqual(patches, [
		{
			server: "docs",
			tools: { list_docs: "read", read_doc: "off", append_note: "write" },
		},
	]);
	assert.equal(isToolEnabled(patches[0], "list_docs"), true);
	assert.equal(isToolEnabled(patches[0], "read_doc"), false);
	assert.equal(isToolEnabled(patches[0], "unknown_tool"), false);
	assert.equal(isToolEnabled(undefined, "list_docs"), false);

	// Toggle tool off and back on, without mutating `patches`.
	const afterToolOff = toggleToolMode(patches, "docs", "list_docs", "read", false);
	assert.equal(patches[0]?.tools?.list_docs, "read", "original list is unchanged");
	assert.equal(afterToolOff[0]?.tools?.list_docs, "off");
	const afterToolOn = toggleToolMode(afterToolOff, "docs", "read_doc", "read", true);
	assert.equal(afterToolOn[0]?.tools?.read_doc, "read");
	const afterWriteOff = toggleToolMode(afterToolOn, "docs", "append_note", "write", false);
	assert.equal(afterWriteOff[0]?.tools?.append_note, "off");

	// Toggle server off (list-replaces omits it) and on (pre-fills from catalog).
	const removed = toggleServerConnector(patches, "docs", false);
	assert.deepEqual(removed, []);
	assert.equal(patches.length, 1, "original list is unchanged");
	const added = toggleServerConnector(removed, "docs", true, catalog);
	assert.deepEqual(added, [
		{
			server: "docs",
			tools: { list_docs: "read", read_doc: "read", append_note: "off" },
		},
	]);
	const addedWork = toggleServerConnector([], "notes", true, undefined, "work");
	assert.deepEqual(addedWork, [{ server: "notes", account: "work", tools: {} }]);

	// Multi-server + non-default account preservation: changing one server leaves others (and their accounts) intact.
	const multiDto: BotConnectorInfo[] = [
		{
			server: "docs",
			account: "default",
			tools: { list_docs: "read", read_doc: "read" },
			status: "ready",
		},
		{
			server: "notes",
			account: "work",
			tools: { write_note: "write" },
			status: "ready",
		},
	];
	const multiPatches = toConnectorPatches(multiDto);
	assert.deepEqual(multiPatches, [
		{ server: "docs", tools: { list_docs: "read", read_doc: "read" } },
		{ server: "notes", account: "work", tools: { write_note: "write" } },
	]);
	const afterDocsToolOff = toggleToolMode(multiPatches, "docs", "read_doc", "read", false);
	assert.deepEqual(afterDocsToolOff, [
		{ server: "docs", tools: { list_docs: "read", read_doc: "off" } },
		{ server: "notes", account: "work", tools: { write_note: "write" } },
	]);
	const afterDocsRemoved = toggleServerConnector(afterDocsToolOff, "docs", false);
	assert.deepEqual(afterDocsRemoved, [
		{ server: "notes", account: "work", tools: { write_note: "write" } },
	]);

	// `statuses` from GET /api/connectors/servers wins over botConnectors fallback.
	const statuses: ConnectorStatusInfo[] = [
		{ server: "docs", account: "default", state: "needs-credential", detail: "401" },
	];
	assert.deepEqual(botConnectorStatus("docs", statuses, dto), statuses[0]);
	assert.equal(botConnectorStatus("notes", statuses, dto), undefined);
	assert.deepEqual(botConnectorStatus("docs", undefined, dto), {
		server: "docs",
		account: "default",
		state: "ready",
	});
});

test("per-bot connectors (SSR): empty list, server on/off, per-bot status, grouped Reads/Writes, and hostile text stays text", async () => {
	const baseBot: BotInfo = {
		slug: "pi",
		name: "Pi",
		role: "r",
		busy: false,
		failed: false,
		lastActivityAt: 0,
		preview: "",
		hosts: [],
		hostsSource: "global",
		sandboxed: true,
		primary: true,
		pinned: false,
		pinnedAt: null,
		hidden: false,
		nextRun: null,
		connectors: [
			{
				server: "docs",
				account: "default",
				tools: { list_docs: "read", read_doc: "off", append_note: "write" },
				status: "ready",
			},
		],
	};

	await withSsr((ssr) => {
		const empty = clean(
			ssr.renderBotConnectors({
				bot: { ...baseBot, connectors: [] },
				initial: { servers: [], statuses: [], catalogs: {} },
			}),
		);
		assert.match(empty, /<h2 id="connectors-title">Connected apps<\/h2>/);
		assert.match(empty, /No apps added yet\. Add one in Connect apps\./);

		const html = clean(
			ssr.renderBotConnectors({
				bot: baseBot,
				initial: {
					servers: [DOCS, server({ name: "notes" })],
					statuses: [{ server: "docs", account: "default", state: "ready" }],
					catalogs: {
						"docs@default": {
							server: "docs",
							account: "default",
							read: [
								{
									name: "list_docs",
									title: '<img src=x onerror="alert(1)">List docs',
									description: '<a href="https://evil.example">read</a>',
								},
								{ name: "read_doc", title: "Read a document" },
							],
							write: [{ name: "append_note", title: "Append a note" }],
						},
					},
				},
			}),
		);
		assert.match(html, /Ready/, "per-bot status is shown");
		assert.match(html, /<h3 class="setting-label">Docs<\/h3>/);
		assert.match(html, /class="tool-disclosure" aria-expanded="true"[^>]*>.*?Reads 2<\/button>/);
		assert.match(html, /<ul class="tool-list" id="bot-tools-docs-read-list" aria-label="Reads">/);
		assert.match(html, /class="tool-disclosure" aria-expanded="true"[^>]*>.*?Writes 1<\/button>/);
		assert.match(html, /<ul class="tool-list" id="bot-tools-docs-write-list" aria-label="Writes">/);
		assert.match(
			html,
			/Always allow runs without asking\. Needs approval asks you each time\. Blocked hides the tool from the bot\./,
		);
		assert.match(html, /aria-checked="true" aria-label="Use Docs with Pi"/);
		// Settings' server switch keeps the state in words beside the track (`Switch` `words`).
		assert.match(
			html,
			/aria-checked="true" aria-label="Use Docs with Pi" aria-busy="false"><span class="switch-track" aria-hidden="true"><span class="switch-knob"><\/span><\/span><span class="switch-text">On<\/span><\/button>/,
		);
		assert.match(html, /aria-checked="false" aria-label="Use Notes with Pi"/);
		assert.doesNotMatch(html, /\bbare\b/, "a switch with its words is never bare");
		assert.match(html, /class="perm-mode-btn quiet"[^>]*>.*?Mixed<\/span>/);
		assert.match(html, /class="perm-mode-btn quiet"[^>]*>.*?Always allow<\/span>/);
		assert.match(html, /class="perm-mode-btn quiet"[^>]*>.*?Blocked<\/span>/);
		assert.match(html, /class="perm-mode-btn quiet"[^>]*>.*?Needs approval<\/span>/);
		assert.match(html, /class="tool-text">&lt;a href=/);
		assert.doesNotMatch(
			html,
			/<img\b|<a\b|<script\b/i,
			"hostile server title/description stays plain text",
		);
		assert.ok(html.includes("&lt;img src=x"));
		assert.ok(html.includes("&lt;a href="));

		// Catalog fetch failure state: switch stays off, failure sentence and "Try again" button are rendered.
		const failedHtml = clean(
			ssr.renderBotConnectors({
				bot: { ...baseBot, connectors: [] },
				initial: {
					servers: [DOCS],
					statuses: [],
					catalogs: {},
					catalogErrors: { "docs@default": "docs did not answer" },
				},
			}),
		);
		assert.match(failedHtml, /aria-checked="false" aria-label="Use Docs with Pi"/);
		assert.match(
			failedHtml,
			/<div class="bot-connector-error"><p class="quiet">docs did not answer<\/p><button type="button" class="ghost small">Try again<\/button><\/div>/,
		);
	});
});

// ───────────────────────────── the app page's per-tool switches (slice 5b, in Connect apps) ─────────────────────────────

/** The catalog of `CONNECTED` above, as the app page's Tools card takes it. */
const DOCS_CATALOG = {
	read: [
		{
			name: "list_docs",
			title: "List documents",
			description: "List the markdown files in docs/.",
		},
		{ name: "search_docs", title: "Search the documents" },
	],
	write: [{ name: "append_note", title: "Append a note", description: "Append one line." }],
};

/** `ToolsBot` of ConnectApps.tsx, as the detail view takes it (the root tsconfig cannot import a .tsx for its type). */
type ToolsBotLike = {
	name: string;
	entry: BotConnectorPatch | undefined;
	status: ConnectorStatusInfo | undefined;
	saving: boolean;
	problem: string | undefined;
	onSetToolMode: () => void;
	onSetGroupMode: () => void;
};

/** The open bot as the app page gets it: Pi, using docs with one read tool off and one not yet named. */
const PI_ON_DOCS: ToolsBotLike = {
	name: "Pi",
	entry: { server: "docs", tools: { list_docs: "read", search_docs: "off", append_note: "write" } },
	status: undefined,
	saving: false,
	problem: undefined,
	onSetToolMode: () => {},
	onSetGroupMode: () => {},
};

test("the count of a bot's enabled tools (pure): read, allow and write count; off and unlisted do not", () => {
	assert.deepEqual(countEnabledTools(DOCS_CATALOG, PI_ON_DOCS.entry), { enabled: 2, total: 3 });
	// Switched on before its catalog was known (`tools: {}` is the intent): nothing is enabled until the owner chooses.
	const intent: BotConnectorPatch = { server: "docs", tools: {} };
	assert.deepEqual(countEnabledTools(DOCS_CATALOG, intent), { enabled: 0, total: 3 });
	assert.deepEqual(countEnabledTools(DOCS_CATALOG, undefined), { enabled: 0, total: 3 });
	assert.deepEqual(countEnabledTools({ read: [], write: [] }, PI_ON_DOCS.entry), {
		enabled: 0,
		total: 0,
	});
	// "allow" is enabled too: the same rule as `isToolEnabled`.
	const always: BotConnectorPatch = { server: "x", tools: { a: "allow" } };
	assert.deepEqual(countEnabledTools({ read: [{ name: "a" }], write: [] }, always), {
		enabled: 1,
		total: 1,
	});
});

test("the app page's Tools card (SSR): with no bot open the list is read-only and says to open a bot — no switch, no disclosure", async () => {
	await withSsr((ssr) => {
		const html = shown(clean(ssr.renderDetail({ check: CONNECTED })));
		assert.match(html, /<h4 id="tools-docs">Tools<\/h4>/);
		assert.match(html, /<h5 id="tools-docs-read">Reads · 2<\/h5>/);
		assert.match(html, /Each bot chooses which of these it may use\./);
		assert.match(html, /<p class="quiet">Open a bot to choose its tools\.<\/p>/);
		assert.doesNotMatch(html, /role="switch"|aria-expanded|aria-controls|bot-tool-row|for Pi/);
	});
});

test("the app page's Tools card (SSR): for the open bot, Tool permissions shows collapsed Reads N / Writes N groups with level menus, marked for the bot; a refusal is shown above them", async () => {
	await withSsr((ssr) => {
		const html = shown(clean(ssr.renderDetail({ check: CONNECTED, bot: PI_ON_DOCS })));
		assert.match(
			html,
			/<div class="card-title"><h4 id="tools-docs">Tool permissions<\/h4><span class="card-count">for Pi<\/span><\/div>/,
		);
		assert.match(html, /class="tool-disclosure" aria-expanded="false"[^>]*>.*?Reads 2<\/button>/);
		assert.match(html, /class="tool-disclosure" aria-expanded="false"[^>]*>.*?Writes 1<\/button>/);
		assert.match(html, /class="perm-mode-btn quiet"[^>]*>.*?Mixed<\/span>/);
		assert.match(html, /class="perm-mode-btn quiet"[^>]*>.*?Needs approval<\/span>/);
		assert.match(
			html,
			/Always allow runs without asking\. Needs approval asks you each time\. Blocked hides the tool from the bot\./,
		);
		// Collapsed: no tool rows yet, and no aria-controls pointing at nothing.
		assert.doesNotMatch(html, /aria-controls|role="switch"|bot-tool-row|Open a bot to choose/);
		assert.doesNotMatch(html, /Each bot chooses which of these it may use\./);
		// The server's refusal of the last change is an alert in the card; the menus stay where the server has them.
		const refused = shown(
			clean(
				ssr.renderDetail({
					check: CONNECTED,
					bot: { ...PI_ON_DOCS, problem: "docs refused the change" },
				}),
			),
		);
		assert.match(refused, /<div class="alert" role="alert">[\s\S]*?docs refused the change/);
		assert.match(refused, /Reads 2/);
	});
});

test("the app page's Tools card (SSR): a bot that does not use the app, or whose own state for it is needs-credential / reconnect, gets the read-only list and one reason — no level menus", async () => {
	await withSsr((ssr) => {
		const page = (bot: unknown) => shown(clean(ssr.renderDetail({ check: CONNECTED, bot })));
		const off = page({ ...PI_ON_DOCS, entry: undefined });
		assert.match(
			off,
			/Pi doesn't use Docs yet\. Turn it on for Pi in Settings to choose its tools\./,
		);
		assert.match(
			off,
			/<h5 id="tools-docs-read">Reads · 2<\/h5>/,
			"the tools are still listed, read-only",
		);
		assert.doesNotMatch(off, /role="switch"|aria-expanded|card-count|perm-mode-btn/);
		// The rules of BotConnectors.tsx, in its words: needs a key (or its saved key was refused), or sign in again.
		const needsKey = { server: "docs", account: "default", state: "needs-credential" } as const;
		assert.match(
			page({ ...PI_ON_DOCS, status: needsKey }),
			/Add its key above to choose individual tools\./,
		);
		assert.match(
			page({ ...PI_ON_DOCS, status: { ...needsKey, detail: keyRefusedText("docs") } }),
			/Replace its key above to choose individual tools\./,
		);
		assert.match(
			page({ ...PI_ON_DOCS, status: { ...needsKey, state: "reconnect" } }),
			/Sign in again in Connect apps to choose individual tools\./,
		);
		for (const html of [
			page({ ...PI_ON_DOCS, status: needsKey }),
			page({ ...PI_ON_DOCS, status: { ...needsKey, state: "reconnect" } }),
		])
			assert.doesNotMatch(html, /role="switch"|aria-expanded|perm-mode-btn/);
		// Every other state of the bot (ready, unavailable) shows the tool permission groups, as on the Settings page.
		assert.match(
			page({ ...PI_ON_DOCS, status: { ...needsKey, state: "ready" } }),
			/aria-expanded="false"/,
		);
		assert.match(
			page({ ...PI_ON_DOCS, status: { ...needsKey, state: "unavailable" } }),
			/aria-expanded="false"/,
		);
	});
});

test("the level menu rows (SSR): Reads N then Writes N, quiet level menus, full descriptions, hint line, busy state, hostile text escaped", async () => {
	await withSsr((ssr) => {
		const html = shown(
			clean(
				ssr.renderToolsCard({
					bot: PI_ON_DOCS,
					catalog: DOCS_CATALOG,
					initialOpenGroups: { read: true, write: true },
				}),
			),
		);
		assert.match(html, /<h4 id="tools-docs">Tool permissions<\/h4>/);
		assert.match(html, /class="tool-disclosure" aria-expanded="true"[^>]*>.*?Reads 2<\/button>/);
		assert.match(html, /<ul class="tool-list" id="tools-docs-read-list" aria-label="Reads">/);
		assert.match(
			html,
			/<li class="bot-tool-row"><div class="bot-tool-text"><span id="[^"]+" class="tool-name">List documents<\/span><span class="tool-text">List the markdown files in docs\/\.<\/span><\/div><div class="perm-mode-wrap"><button[^>]*class="perm-mode-btn quiet"[^>]*aria-haspopup="menu" aria-expanded="false"[^>]*><span[^>]*>Always allow<\/span>/,
		);
		// Tool without description renders its plain <span> tool-name alone.
		assert.match(
			html,
			/<span id="[^"]+" class="tool-name">Search the documents<\/span><\/div><div class="perm-mode-wrap"><button[^>]*class="perm-mode-btn quiet"[^>]*><span[^>]*>Blocked<\/span>/,
		);
		assert.match(html, /class="tool-disclosure" aria-expanded="true"[^>]*>.*?Writes 1<\/button>/);
		assert.match(
			html,
			/<span id="[^"]+" class="tool-name">Append a note<\/span>[\s\S]*?class="perm-mode-btn quiet"[^>]*><span[^>]*>Needs approval<\/span>/,
		);
		assert.match(
			html,
			/Always allow runs without asking\. Needs approval asks you each time\. Blocked hides the tool from the bot\./,
		);
		assert.doesNotMatch(html, /role="switch"|Each bot chooses which of these it may use\./);
		// Busy while the save is in flight: the control keeps focusable state and reports aria-busy="true" (not disabled).
		const busyHtml = shown(
			clean(
				ssr.renderToolsCard({
					bot: { ...PI_ON_DOCS, saving: true },
					catalog: DOCS_CATALOG,
					initialOpenGroups: { read: true, write: true },
				}),
			),
		);
		assert.match(busyHtml, /class="perm-mode-btn quiet"[^>]*aria-busy="true"/);
		assert.doesNotMatch(busyHtml, /class="perm-mode-btn quiet"[^>]*disabled=""/);
		// A server's own words are text, never markup — in the row and description alike.
		const hostile = shown(
			clean(
				ssr.renderToolsCard({
					bot: PI_ON_DOCS,
					catalog: {
						read: [
							{
								name: "x",
								title: '<img src=x onerror="alert(1)">Read',
								description: '<a href="https://evil.example">read</a>',
							},
						],
						write: [],
					},
					initialOpenGroups: { read: true },
				}),
			),
		);
		assert.doesNotMatch(hostile, /<img\b|<a\b|<script\b/i);
		assert.ok(hostile.includes("&lt;img src=x"));
		assert.ok(hostile.includes("&lt;a href="));
	});
});

test("the app page's level menus save through the Settings page's own calls (source): setBotToolAndCommit / setBotToolGroupAndCommit over the bot's record as the server has it now, one at a time", () => {
	const dialog = readFileSync(
		path.join(root, "web/src/connect-apps/ConnectAppsDialog.tsx"),
		"utf8",
	);
	const appDetail = readFileSync(path.join(root, "web/src/connect-apps/AppDetail.tsx"), "utf8");
	const serverDetail = readFileSync(
		path.join(root, "web/src/connect-apps/ServerDetail.tsx"),
		"utf8",
	);
	assert.match(dialog, /setBotToolAndCommit\(\{\s*slug,/);
	assert.match(dialog, /setBotToolGroupAndCommit\(\{\s*slug,/);
	// The record App holds is read for what to SHOW, never to build the list a PATCH replaces (it can be behind the server's).
	for (const file of readConnectAppsSources(root))
		assert.doesNotMatch(
			file.text,
			/setAppToolMode\(toConnectorPatches\(openBot\.connectors\)/,
			file.path,
		);
	assert.match(dialog, /if \(openBot === undefined \|\| toolSaveLocked\.current\) return;/);
	assert.match(dialog, /problem: \{ server, message: result\.error \}/);
	assert.match(dialog, /bot=\{toolsBot\(detail\.name\)\}/);
	assert.match(appDetail, /<ToolPermissionsGroups/);
	assert.match(serverDetail, /<ToolPermissionsGroups/);
	// Shared OptionMenu and ToolPermissionsGroups across Permissions, ConnectApps, and BotConnectors.
	const bots = readFileSync(path.join(root, "web/src/BotConnectors.tsx"), "utf8");
	assert.match(bots, /export function Switch\(/);
	assert.match(bots, /import \{ ToolPermissionsGroups \} from "\.\/ToolPermissions\.tsx";/);
	assert.match(appDetail, /import \{ Switch \} from "\.\.\/BotConnectors\.tsx";/);
	assert.match(appDetail, /import \{ ToolPermissionsGroups \} from "\.\.\/ToolPermissions\.tsx";/);
	assert.match(
		serverDetail,
		/import \{ ToolPermissionsGroups \} from "\.\.\/ToolPermissions\.tsx";/,
	);
	const toolPerm = readFileSync(path.join(root, "web/src/ToolPermissions.tsx"), "utf8");
	assert.match(toolPerm, /import \{ OptionMenu \} from "\.\/OptionMenu\.tsx";/);
});

test("per-bot connectors (commit): refused PATCH calls nothing and keeps the server's sentence; accepted PATCH updates and refreshes; 401 calls onUnauthorized", async () => {
	const baseBot: BotInfo = {
		slug: "pi",
		name: "Pi",
		role: "r",
		busy: false,
		failed: false,
		lastActivityAt: 0,
		preview: "",
		hosts: [],
		hostsSource: "global",
		sandboxed: true,
		primary: true,
		pinned: false,
		pinnedAt: null,
		hidden: false,
		nextRun: null,
		connectors: [],
	};
	const next = [{ server: "docs", tools: { list_docs: "read" as const } }];

	// 1. Refused PATCH: `onChanged` and `refreshServers` are NOT called; the server's sentence is returned.
	let changed = 0;
	let refreshed = 0;
	let unauthorized = 0;
	const refused = await commitBotConnectors("pi", next, {
		patchBot: async () => {
			throw new ApiError(400, 'docs has no tool "bad_tool"');
		},
		onChanged: () => {
			changed += 1;
		},
		onUnauthorized: () => {
			unauthorized += 1;
		},
		refreshServers: async () => {
			refreshed += 1;
		},
	});
	assert.deepEqual(refused, { ok: false, error: 'docs has no tool "bad_tool"' });
	assert.equal(changed, 0, "refused PATCH never calls onChanged");
	assert.equal(refreshed, 0, "refused PATCH never refreshes servers");
	assert.equal(unauthorized, 0);

	// 2. Accepted PATCH: `onChanged` gets the updated bot and `refreshServers` runs.
	const updatedBot: BotInfo = {
		...baseBot,
		connectors: [
			{ server: "docs", account: "default", tools: { list_docs: "read" }, status: "ready" },
		],
	};
	let received: BotInfo | undefined;
	const accepted = await commitBotConnectors("pi", next, {
		patchBot: async (_slug, body) => {
			assert.deepEqual(body, { connectors: next });
			return { bot: updatedBot };
		},
		onChanged: (bot) => {
			received = bot;
		},
		onUnauthorized: () => {
			unauthorized += 1;
		},
		refreshServers: async () => {
			refreshed += 1;
		},
	});
	assert.deepEqual(accepted, { ok: true });
	assert.equal(received, updatedBot);
	assert.equal(refreshed, 1);

	// 3. 401: calls `onUnauthorized`, not `onChanged`.
	const unauth = await commitBotConnectors("pi", next, {
		patchBot: async () => {
			throw new UnauthorizedError();
		},
		onChanged: () => {
			changed += 1;
		},
		onUnauthorized: () => {
			unauthorized += 1;
		},
	});
	assert.deepEqual(unauth, { ok: false });
	assert.equal(unauthorized, 1);
	assert.equal(changed, 0);
});

test("per-bot connectors (catalog loader & toggle): dedupes in-flight, stale failure never overwrites later success, failed catalog never sends tools:{}, 401 aborts PATCH, unmount bails out", async () => {
	const docsCatalog = {
		server: "docs",
		account: "default",
		read: [{ name: "list_docs", title: "List docs" }],
		write: [{ name: "append_note", title: "Append note" }],
	};
	const baseBot: BotInfo = {
		slug: "pi",
		name: "Pi",
		role: "r",
		busy: false,
		failed: false,
		lastActivityAt: 0,
		preview: "",
		hosts: [],
		hostsSource: "global",
		sandboxed: true,
		primary: true,
		pinned: false,
		pinnedAt: null,
		hidden: false,
		nextRun: null,
		connectors: [],
	};

	// 1. Dedupe in-flight loadCatalog per server+account key: toggle during mount-time fetch awaits the same request.
	{
		const mountPending = controlled<typeof docsCatalog>();
		let fetchCalls = 0;
		const catalogs: Record<string, typeof docsCatalog> = {};
		const errors: Record<string, string> = {};
		const loader = createBotCatalogLoader({
			fetchTools: () => {
				fetchCalls += 1;
				return mountPending.promise;
			},
			onSuccess: (key, catalog) => {
				catalogs[key] = catalog as typeof docsCatalog;
				delete errors[key];
			},
			onError: (key, msg) => {
				errors[key] = msg;
			},
			onClearError: (key) => {
				delete errors[key];
			},
			onUnauthorized: () => assert.fail("unexpected unauthorized"),
		});

		const mountLoad = loader.load("docs", DEFAULT_ACCOUNT);
		let patchedBody: unknown;
		const togglePromise = toggleBotServerAndCommit({
			slug: "pi",
			readBot: async () => baseBot,
			server: "docs",
			account: DEFAULT_ACCOUNT,
			enabled: true,
			catalog: undefined,
			catalogError: undefined,
			loadCatalog: (s, a) => loader.load(s, a),
			patchBot: async (_slug, change) => {
				patchedBody = change;
				return { bot: baseBot };
			},
			onChanged: () => {},
			onUnauthorized: () => assert.fail("unexpected unauthorized"),
		});
		assert.equal(fetchCalls, 1, "toggle during mount-time fetch must not fire a second request");

		mountPending.resolve(docsCatalog);
		const [mountRes, toggleRes] = await Promise.all([mountLoad, togglePromise]);
		assert.equal(mountRes.ok, true);
		assert.deepEqual(toggleRes, { ok: true });
		assert.deepEqual(patchedBody, {
			connectors: [{ server: "docs", tools: { list_docs: "read", append_note: "off" } }],
		});
		assert.equal(catalogs["docs@default"], docsCatalog);
	}

	// 2. Stale earlier failure must not overwrite a later success.
	{
		const first = controlled<typeof docsCatalog>();
		const second = controlled<typeof docsCatalog>();
		let calls = 0;
		const catalogs: Record<string, typeof docsCatalog> = {};
		const errors: Record<string, string> = {};
		const loader = createBotCatalogLoader({
			fetchTools: () => {
				calls += 1;
				return calls === 1 ? first.promise : second.promise;
			},
			onSuccess: (key, catalog) => {
				catalogs[key] = catalog as typeof docsCatalog;
				delete errors[key];
			},
			onError: (key, msg) => {
				errors[key] = msg;
			},
			onClearError: (key) => {
				delete errors[key];
			},
			onUnauthorized: () => {},
		});

		const p1 = loader.load("docs", DEFAULT_ACCOUNT);
		const p2 = loader.retry("docs", DEFAULT_ACCOUNT);
		second.resolve(docsCatalog);
		await p2;
		assert.equal(catalogs["docs@default"], docsCatalog);
		assert.equal(errors["docs@default"], undefined);

		first.reject(new ApiError(502, "stale failure"));
		await p1;
		assert.equal(catalogs["docs@default"], docsCatalog, "later success stays");
		assert.equal(
			errors["docs@default"],
			undefined,
			"stale earlier failure must not overwrite success",
		);
	}

	// 3. Catalog fetch failed -> switching ON must NOT send tools: {}, keeps switch off, and retry clears error first.
	{
		const events: string[] = [];
		let attempts = 0;
		const catalogs: Record<string, typeof docsCatalog> = {};
		const errors: Record<string, string> = {};
		let patchCalls = 0;
		const loader = createBotCatalogLoader({
			fetchTools: async () => {
				attempts += 1;
				events.push(`fetch:${attempts}`);
				if (attempts === 1) throw new ApiError(502, "docs did not answer");
				return docsCatalog;
			},
			onSuccess: (key, catalog) => {
				catalogs[key] = catalog as typeof docsCatalog;
				delete errors[key];
				events.push("success");
			},
			onError: (key, msg) => {
				errors[key] = msg;
				events.push(`error:${msg}`);
			},
			onClearError: (key) => {
				delete errors[key];
				events.push("clear");
			},
			onUnauthorized: () => assert.fail("unexpected unauthorized"),
		});

		// 3a. Initial load fails during toggle ON -> no PATCH, error recorded.
		const firstToggle = await toggleBotServerAndCommit({
			slug: "pi",
			readBot: async () => baseBot,
			server: "docs",
			account: DEFAULT_ACCOUNT,
			enabled: true,
			catalog: undefined,
			catalogError: undefined,
			loadCatalog: (s, a) => loader.load(s, a),
			patchBot: async () => {
				patchCalls += 1;
				return { bot: baseBot };
			},
			onChanged: () => assert.fail("must not call onChanged"),
			onUnauthorized: () => {},
		});
		assert.equal(firstToggle.ok, false);
		assert.equal(patchCalls, 0, "failed catalog load must never send PATCH with tools: {}");
		assert.equal(errors["docs@default"], "docs did not answer");

		// 3b. Switching ON while catalogError is already set -> no PATCH, no new fetch.
		const secondToggle = await toggleBotServerAndCommit({
			slug: "pi",
			readBot: async () => baseBot,
			server: "docs",
			account: DEFAULT_ACCOUNT,
			enabled: true,
			catalog: undefined,
			catalogError: errors["docs@default"],
			loadCatalog: (s, a) => loader.load(s, a),
			patchBot: async () => {
				patchCalls += 1;
				return { bot: baseBot };
			},
			onChanged: () => {},
			onUnauthorized: () => {},
		});
		assert.deepEqual(secondToggle, {
			ok: false,
			reason: "aborted-catalog-failed",
			error: "docs did not answer",
		});
		assert.equal(patchCalls, 0);
		assert.equal(attempts, 1);

		// 3c. Retry clears error first, re-attempts loadCatalog, and succeeds.
		const retryRes = await loader.retry("docs", DEFAULT_ACCOUNT);
		assert.equal(retryRes.ok, true);
		assert.deepEqual(events, [
			"fetch:1",
			"error:docs did not answer",
			"clear",
			"fetch:2",
			"success",
		]);
		assert.equal(errors["docs@default"], undefined);
		assert.equal(catalogs["docs@default"], docsCatalog);

		// 3d. Now switching ON commits with the loaded catalog.
		let committed: unknown;
		const thirdToggle = await toggleBotServerAndCommit({
			slug: "pi",
			readBot: async () => baseBot,
			server: "docs",
			account: DEFAULT_ACCOUNT,
			enabled: true,
			catalog: catalogs["docs@default"],
			catalogError: errors["docs@default"],
			loadCatalog: (s, a) => loader.load(s, a),
			patchBot: async (_slug, change) => {
				patchCalls += 1;
				committed = change;
				return { bot: baseBot };
			},
			onChanged: () => {},
			onUnauthorized: () => {},
		});
		assert.deepEqual(thirdToggle, { ok: true });
		assert.equal(patchCalls, 1);
		assert.deepEqual(committed, {
			connectors: [{ server: "docs", tools: { list_docs: "read", append_note: "off" } }],
		});
	}

	// 4. 401 during loadCatalog -> onUnauthorized called, commit aborted, no PATCH.
	{
		let unauthorizedCalls = 0;
		let patchCalls = 0;
		let errorCalls = 0;
		const loader = createBotCatalogLoader({
			fetchTools: async () => {
				throw new UnauthorizedError();
			},
			onSuccess: () => {},
			onError: () => {
				errorCalls += 1;
			},
			onClearError: () => {},
			onUnauthorized: () => {
				unauthorizedCalls += 1;
			},
		});
		const res = await toggleBotServerAndCommit({
			slug: "pi",
			readBot: async () => baseBot,
			server: "docs",
			account: DEFAULT_ACCOUNT,
			enabled: true,
			catalog: undefined,
			catalogError: undefined,
			loadCatalog: (s, a) => loader.load(s, a),
			patchBot: async () => {
				patchCalls += 1;
				return { bot: baseBot };
			},
			onChanged: () => {},
			onUnauthorized: () => {
				unauthorizedCalls += 1;
			},
		});
		assert.deepEqual(res, { ok: false, reason: "aborted-unauthorized" });
		assert.equal(unauthorizedCalls, 1);
		assert.equal(errorCalls, 0);
		assert.equal(patchCalls, 0, "401 in loadCatalog must abort commit with no PATCH");
	}

	// 5. Unmount guard: bails out before state updates and before PATCH after unmount.
	{
		const pending = controlled<typeof docsCatalog>();
		let mounted = true;
		let stateUpdates = 0;
		let patchCalls = 0;
		const loader = createBotCatalogLoader({
			fetchTools: () => pending.promise,
			onSuccess: () => {
				stateUpdates += 1;
			},
			onError: () => {
				stateUpdates += 1;
			},
			onClearError: () => {
				stateUpdates += 1;
			},
			onUnauthorized: () => {
				stateUpdates += 1;
			},
			isMounted: () => mounted,
		});
		const togglePromise = toggleBotServerAndCommit({
			slug: "pi",
			readBot: async () => baseBot,
			server: "docs",
			account: DEFAULT_ACCOUNT,
			enabled: true,
			catalog: undefined,
			catalogError: undefined,
			loadCatalog: (s, a) => loader.load(s, a),
			patchBot: async () => {
				patchCalls += 1;
				return { bot: baseBot };
			},
			onChanged: () => {
				stateUpdates += 1;
			},
			onUnauthorized: () => {
				stateUpdates += 1;
			},
			isMounted: () => mounted,
		});
		mounted = false;
		pending.resolve(docsCatalog);
		const res = await togglePromise;
		assert.deepEqual(res, { ok: false, reason: "aborted-unmounted" });
		assert.equal(stateUpdates, 0);
		assert.equal(patchCalls, 0);
	}

	// 6. M1: 409 from tools means needs-credential, NOT a failed catalog: switch ON saves tools: {} with no error.
	{
		let errorCalls = 0;
		let patchedBody: unknown;
		const loader = createBotCatalogLoader({
			fetchTools: async () => {
				throw new ApiError(409, 'no key for account "default"');
			},
			onSuccess: () => assert.fail("409 has no catalog"),
			onError: () => {
				errorCalls += 1;
			},
			onClearError: () => {},
			onUnauthorized: () => assert.fail("409 is not 401"),
		});
		const res = await toggleBotServerAndCommit({
			slug: "pi",
			readBot: async () => baseBot,
			server: "docs",
			account: DEFAULT_ACCOUNT,
			enabled: true,
			catalog: undefined,
			catalogError: undefined,
			loadCatalog: (s, a) => loader.load(s, a),
			patchBot: async (_slug, change) => {
				patchedBody = change;
				return { bot: baseBot };
			},
			onChanged: () => {},
			onUnauthorized: () => {},
		});
		assert.deepEqual(res, { ok: true });
		assert.equal(errorCalls, 0, "409 must not set catalogErrors");
		assert.deepEqual(patchedBody, {
			connectors: [{ server: "docs", tools: {} }],
		});
	}

	// 7. m2: superseded attempt awaits the winning attempt instead of returning a catalog whose onSuccess was skipped.
	{
		const staleCatalog = {
			server: "docs",
			account: "default",
			read: [{ name: "stale_tool", title: "Stale" }],
			write: [],
		};
		const first = controlled<typeof docsCatalog>();
		const second = controlled<typeof docsCatalog>();
		let calls = 0;
		const applied: unknown[] = [];
		const loader = createBotCatalogLoader({
			fetchTools: () => {
				calls += 1;
				return calls === 1 ? first.promise : second.promise;
			},
			onSuccess: (_key, catalog) => {
				applied.push(catalog);
			},
			onError: () => assert.fail("unexpected error"),
			onClearError: () => {},
			onUnauthorized: () => {},
		});

		const p1 = loader.load("docs", DEFAULT_ACCOUNT);
		const p2 = loader.retry("docs", DEFAULT_ACCOUNT);
		first.resolve(staleCatalog);
		// Let p1 run through its try block and await the winning p2.
		await Promise.resolve();
		second.resolve(docsCatalog);

		const [r1, r2] = await Promise.all([p1, p2]);
		assert.deepEqual(applied, [docsCatalog], "only the winning attempt calls onSuccess");
		assert.deepEqual(r2, { ok: true, catalog: docsCatalog });
		assert.deepEqual(
			r1,
			{ ok: true, catalog: docsCatalog },
			"superseded caller gets winning result",
		);
	}

	// 8. m3: 401 from patchBot maps to reason "aborted-unauthorized" instead of "patch-failed".
	{
		let unauthorizedCalls = 0;
		const res = await toggleBotServerAndCommit({
			slug: "pi",
			readBot: async () => baseBot,
			server: "docs",
			account: DEFAULT_ACCOUNT,
			enabled: true,
			catalog: docsCatalog,
			catalogError: undefined,
			loadCatalog: async () => ({ ok: true, catalog: docsCatalog }),
			patchBot: async () => {
				throw new UnauthorizedError();
			},
			onChanged: () => assert.fail("must not call onChanged"),
			onUnauthorized: () => {
				unauthorizedCalls += 1;
			},
		});
		assert.deepEqual(res, { ok: false, reason: "aborted-unauthorized" });
		assert.equal(unauthorizedCalls, 1);
	}
});

test("M4: enableForCard runs from a card-opened dialog only (source): App passes the bot only from a card, the dialog gates on it", () => {
	const root = path.resolve(import.meta.dirname, "../..");
	const app = readFileSync(path.join(root, "web/src/App.tsx"), "utf8");
	// The card path hands the chat's bot to the dialog; the sidebar's and Settings' "Connect apps" open it with the open
	// bot's slug only (`openBot`, for the app page's per-tool switches) — never a card's `bot`, so nothing is enabled for
	// anyone — and the dialog is given that bot's live record (a switch's own save replaces it).
	assert.match(
		app,
		/onConnectApp=\{\(server\) =>\s*setConnectApps\(\{\s*server,\s*bot: \{ slug: current\.slug/,
	);
	// The sidebar's and Settings' entry points name the bot whose chat is ON SCREEN (`chatBot`, below), not the kept `selected`.
	assert.equal(app.match(/setConnectApps\(\{ openBot: chatBot\?\.slug \}\)/g)?.length, 2);
	assert.doesNotMatch(app, /setConnectApps\(\{\}\)/);
	assert.match(
		app,
		/bot: \{ slug: current\.slug, name: displayName\(current\) \},\s*openBot: current\.slug,/,
	);
	assert.match(app, /bot=\{connectApps\.bot\}/);
	assert.match(
		app,
		/openBot=\{\s*connectApps\.openBot === undefined\s*\? undefined\s*: bots\?\.find\(\(one\) => one\.slug === connectApps\.openBot\)\s*\}/,
	);
	assert.match(app, /onBotChanged=\{changed\}/);
	// Both calls of `enableForCard` sit behind `bot` (undefined for the sidebar dialog).
	const dialog = readFileSync(
		path.join(root, "web/src/connect-apps/ConnectAppsDialog.tsx"),
		"utf8",
	);
	assert.match(
		dialog,
		/if \(bot === undefined \|\| cardServer === undefined \|\| cardCheck\?\.state !== "connected"\) return;/,
	);
	assert.match(dialog, /if \(bot\) await connector\.enableForCard\(bot, detail\.name, account\);/);
	const enableForCardCalls = readConnectAppsSources(root).reduce(
		(total, file) => total + (file.text.match(/connector\.enableForCard\(/g)?.length ?? 0),
		0,
	);
	assert.equal(enableForCardCalls, 2, "no third, ungated call");
	// And the pure rule: no bot, no enabling.
	assert.equal(
		shouldEnableForCard({
			bot: undefined,
			server: "gmail",
			check: { state: "connected" } as ServerCheck,
		}),
		false,
	);
	assert.equal(
		shouldEnableForCard({
			bot: { slug: "pi", name: "Pi" },
			server: "gmail",
			check: { state: "connected" } as ServerCheck,
		}),
		true,
	);
});

// ───────────────────────────── app sign-in (docs/app-catalog-design.md §7, PR D1) ─────────────────────────────

const [TODOIST, NOTION, LINEAR] = PRESETS;
const on = (preset: ConnectorPresetInfo): ConnectorPresetInfo => ({ ...preset, connected: true });
const view = (preset: ConnectorPresetInfo, context = {}) => {
	const { text, action } = presetView(preset, context);
	return [text, action];
};

test("every state row of §7 has its exact words and its one button (pure)", () => {
	assert.deepEqual(view(NOTION), ["Not connected", "Connect"]);
	assert.deepEqual(view(NOTION, { outcome: "cancelled" }), [
		"Sign-in was cancelled. Nothing changed.",
		"Connect",
	]);
	assert.deepEqual(view(NOTION, { outcome: "expired" }), [
		"Sign-in took too long. Please try again.",
		"Connect",
	]);
	assert.deepEqual(view(on(NOTION)), ["Connected", "Disconnect"]);
	assert.deepEqual(view(on(NOTION), { problem: "reconnect" }), [
		"Notion needs you to sign in again.",
		"Reconnect",
	]);
	assert.deepEqual(view(on(NOTION), { problem: "unavailable" }), [
		"We couldn't reach Notion. Try again in a moment.",
		"Disconnect",
	]);
	assert.deepEqual(view(NOTION, { outcome: "failed" }), [
		"We couldn't reach Notion. Try again in a moment.",
		"Connect",
	]);
	// A custom connection holds the name, or the address is not secure: a sentence and NO button.
	assert.deepEqual(view(TAKEN), ["This app is already set up as a custom connection.", undefined]);
	const secure = "App sign-in isn't available here. Open Pot through its secure address.";
	assert.deepEqual(view(NOTION, { outcome: "unavailable-here" }), [secure, undefined]);
	assert.deepEqual(view(NOTION, { outcome: "unavailable-here", loopback: true }), [
		`${secure} Ask the person who set up Pot to turn on secure access.`,
		undefined,
	]);
	// A "sign in again" is only about an app that has a sign-in: after Disconnect it is "Not connected".
	assert.deepEqual(view(NOTION, { problem: "reconnect" }), ["Not connected", "Connect"]);
	// Review: pi-bot's OWN sentence wins over the generic "We couldn't reach …" (Connect on Gmail with no client saved says
	// "Set up Google first", never a reachability failure the owner would retry for ever).
	assert.deepEqual(view(NOTION, { outcome: "failed", message: GOOGLE_CLIENT_MISSING_TEXT }), [
		GOOGLE_CLIENT_MISSING_TEXT,
		"Connect",
	]);
	const refusedAddress = "Google only signs in to an https address with a public name. Yours is x.";
	assert.deepEqual(view(NOTION, { outcome: "unavailable-here", message: refusedAddress }), [
		refusedAddress,
		undefined,
	]);
});

test("the honest note: the app's own name for Todoist and Notion, read-only for Linear; no technical words anywhere new", () => {
	assert.equal(
		presetNote(TODOIST),
		"This connection can also change your Todoist data. Writing tools start off; turn them on per bot.",
	);
	assert.equal(
		presetNote(NOTION),
		"This connection can also change your Notion data. Writing tools start off; turn them on per bot.",
	);
	assert.equal(presetNote(LINEAR), "This connection is read-only.");
	// A static-client app's sign-in asks Google for a READ scope (docs/google-design.md D4). D4's stronger sentence ("the
	// sign-in doesn't allow changes") waits for a write-refusal check against the real server, which has NOT been run
	// (google-design.md §8), so the note states only what is known. Pinned HERE, so the claim cannot come back silently.
	const gmail: ConnectorPresetInfo = {
		...TODOIST,
		id: "gmail",
		label: "Gmail",
		icon: "gmail",
		readOnlyGrant: true,
	};
	assert.equal(
		presetNote(gmail),
		"This connection reads your Gmail data. The sign-in asks Google only for read access, and writing tools start off.",
	);
	// The two halves of the old overclaim that must never return.
	assert.doesNotMatch(presetNote(gmail), /doesn't allow changes|can only read/);
	assert.doesNotMatch(presetNote(gmail), /change your Gmail data/);
	const words = [
		presetNote(TODOIST),
		presetNote(LINEAR),
		presetNote(gmail),
		disconnectQuestion(NOTION),
		...[undefined, "cancelled", "expired", "failed", "unavailable-here"].map(
			(outcome) => presetView(NOTION, { outcome: outcome as never }).text,
		),
	].join(" ");
	assert.doesNotMatch(words, /oauth|token|connector/i);
});

test("the bots' reports say which app must be signed in again or cannot be reached", () => {
	const at = (server: string, state: string) =>
		({ pi: [{ server, account: "default", state }] }) as Record<string, ConnectorStatusInfo[]>;
	assert.equal(presetProblem(at("app-notion", "reconnect"), "notion"), "reconnect");
	assert.equal(presetProblem(at("app-notion", "unavailable"), "notion"), "unavailable");
	assert.equal(presetProblem(at("app-notion", "ready"), "notion"), undefined);
	assert.equal(presetProblem(at("app-linear", "reconnect"), "notion"), undefined);
	assert.equal(presetProblem({}, "notion"), undefined);
});

test("connected count and summary (pure + SSR): connected presets count using the row's rule, skip reconnect/unavailable, mix with custom servers, and show preset icons in the stack", async () => {
	const reconnectStatus: Record<string, ConnectorStatusInfo[]> = {
		pi: [{ server: "app-notion", account: "default", state: "reconnect" }],
	};
	const unavailableStatus: Record<string, ConnectorStatusInfo[]> = {
		pi: [{ server: "app-notion", account: "default", state: "unavailable" }],
	};
	const readyStatus: Record<string, ConnectorStatusInfo[]> = {
		pi: [{ server: "app-notion", account: "default", state: "ready" }],
	};

	// One connected preset and no custom server -> count 1.
	assert.equal(connectedCount([], {}, [on(NOTION), TODOIST], {}), 1);
	// Ready status keeps it Connected -> count 1.
	assert.equal(connectedCount([], {}, [on(NOTION)], readyStatus), 1);
	// A preset needing reconnect or unavailable (status or custom collision) does not read "Connected" -> not counted.
	assert.equal(connectedCount([], {}, [on(NOTION)], reconnectStatus), 0);
	assert.equal(connectedCount([], {}, [on(NOTION)], unavailableStatus), 0);
	assert.equal(connectedCount([], {}, [{ ...TAKEN, connected: true }], {}), 0);
	// Mixed preset + custom: counts connected presets + connected custom servers only.
	const notes = server({ name: "notes" });
	assert.equal(
		connectedCount(
			[DOCS, notes],
			{ "docs@default": CONNECTED, "notes@default": { state: "needs-credential" } },
			[on(TODOIST), on(NOTION), LINEAR],
			reconnectStatus,
		),
		2,
	);

	// SSR of ListView and ConnectedSummary: summary text and icon stack match the rows reading "Connected".
	await withSsr((ssr) => {
		const onePresetHtml = clean(
			ssr.renderList({
				servers: [],
				presets: [on(NOTION), TODOIST, LINEAR],
				checks: {},
				statuses: {},
			}),
		);
		assert.match(onePresetHtml, /<span class="connected-count">1 connected<\/span>/);
		const oneStack =
			/<span class="icon-stack" aria-hidden="true">(.*?)<\/span><span class="connected-count">/.exec(
				onePresetHtml,
			)?.[1];
		assert.ok(oneStack, "connected preset renders an icon in the stack");
		assert.ok(
			oneStack.includes(APP_LOGOS.notion.path),
			"the stack uses Notion's own logo, not the globe",
		);
		assert.doesNotMatch(oneStack, /<svg class="icon"/, "no globe when only a preset is connected");

		// Preset needing reconnect: row reads "Notion needs you to sign in again.", summary reads "0 connected" and has no stack.
		const reconnectHtml = clean(
			ssr.renderList({
				servers: [],
				presets: [on(NOTION)],
				checks: {},
				statuses: reconnectStatus,
			}),
		);
		assert.match(reconnectHtml, /<span class="connected-count">0 connected<\/span>/);
		assert.doesNotMatch(reconnectHtml, /icon-stack/);

		// Mixed 2 connected presets + 2 connected custom servers -> "4 connected", stack capped at 3 icons (Todoist, Notion, Docs globe).
		const mixedHtml = clean(
			ssr.renderList({
				servers: [DOCS, notes],
				presets: [on(TODOIST), on(NOTION), LINEAR],
				checks: { "docs@default": CONNECTED, "notes@default": CONNECTED },
				statuses: {},
			}),
		);
		assert.match(mixedHtml, /<span class="connected-count">4 connected<\/span>/);
		const mixedStack =
			/<span class="icon-stack" aria-hidden="true">(.*?)<\/span><span class="connected-count">/.exec(
				mixedHtml,
			)?.[1];
		assert.ok(mixedStack);
		assert.equal(
			[...mixedStack.matchAll(/<span class="connector-icon" aria-hidden="true">/g)].length,
			3,
		);
		assert.ok(mixedStack.includes(APP_LOGOS.todoist.path));
		assert.ok(mixedStack.includes(APP_LOGOS.notion.path));
		assert.match(mixedStack, /<svg class="icon"/, "custom server keeps the globe in the stack");

		// The summary's number equals the rows reading Connected, also when a sign-in outcome sits on an unconnected app.
		const outcomeHtml = clean(
			ssr.renderList({
				servers: [DOCS],
				presets: [on(NOTION), TODOIST, LINEAR],
				checks: { "docs@default": CONNECTED },
				statuses: {},
				outcomes: { todoist: { outcome: "unavailable-here" }, linear: { outcome: "cancelled" } },
			}),
		);
		for (const html of [onePresetHtml, reconnectHtml, mixedHtml, outcomeHtml]) {
			const rowsConnected = [
				...html.matchAll(/class="connect-state connected(?:\s+sr-only)?">Connected</g),
			].length;
			const summary = Number(
				/<span class="connected-count">(\d+) connected<\/span>/.exec(html)?.[1],
			);
			assert.equal(
				summary,
				rowsConnected,
				"the summary's number equals the rows reading Connected",
			);
		}
		assert.match(outcomeHtml, /<span class="connected-count">2 connected<\/span>/);
	});
});

test("Connect asks where to go and sends THIS tab there; anything else tells the person why not (pure)", async () => {
	const seen: string[] = [];
	const go = (answer: { kind: string; authorizeUrl?: string; message?: string; reason?: string }) =>
		connectPreset("notion", { start: async () => answer, navigate: (url) => seen.push(url) });
	assert.equal(
		await go({ kind: "redirect", authorizeUrl: "https://mcp.notion.com/authorize?x=1" }),
		undefined,
	);
	assert.deepEqual(seen, ["https://mcp.notion.com/authorize?x=1"]);
	assert.deepEqual(await go({ kind: "unavailable" }), { outcome: "unavailable-here" });
	assert.deepEqual(await go({ kind: "failed" }), { outcome: "failed" });
	// Review: the server's OWN sentence ("Set up Google first", the refused address) is not dropped on the way to the page.
	assert.deepEqual(
		await go({ kind: "failed", reason: "client", message: GOOGLE_CLIENT_MISSING_TEXT }),
		{ outcome: "failed", message: GOOGLE_CLIENT_MISSING_TEXT },
	);
	assert.deepEqual(
		await go({ kind: "unavailable", message: "Google only signs in to an https address." }),
		{ outcome: "unavailable-here", message: "Google only signs in to an https address." },
	);
	assert.deepEqual(
		await go({ kind: "redirect", authorizeUrl: "http://mcp.notion.com/authorize?x=1" }),
		{ outcome: "failed" },
		"a plain http address is never followed",
	);
	assert.deepEqual(
		await go({ kind: "redirect", authorizeUrl: "javascript:alert(1)" }),
		{ outcome: "failed" },
		"only an https address is followed",
	);
	assert.equal(seen.length, 1);
	// Review M10 slice C: the rows keep pi-bot's own sentence. A row that said only "We couldn't reach Gmail" after the
	// owner went back from the app's page would send them to press Connect again for ever.
	assert.deepEqual(
		presetOutcomes({
			notion: { outcome: "failed", message: GOOGLE_CLIENT_MISSING_TEXT },
			todoist: { outcome: "cancelled" },
		}),
		{
			notion: { outcome: "failed", message: GOOGLE_CLIENT_MISSING_TEXT },
			todoist: { outcome: "cancelled" },
		},
	);
});

test("list rows (SSR): Connect on an app that can be connected, Reconnect and Disconnect by state, no button on a custom connection or an unsecured address", async () => {
	await withSsr((ssr) => {
		const open = () => {};
		const html = (props: Record<string, unknown>) =>
			shown(clean(ssr.renderRows({ onOpen: open, ...props })));
		const fresh = html({ presets: PRESETS });
		assert.equal(
			[
				...fresh.matchAll(
					/<button type="button" class="ghost small" aria-label="Connect [A-Za-z]+">Connect<\/button>/g,
				),
			].length,
			3,
		);
		const mixed = html({
			presets: [on(TODOIST), NOTION, TAKEN],
			statuses: { pi: [{ server: "app-todoist", account: "default", state: "reconnect" }] },
		});
		assert.match(mixed, /Todoist needs you to sign in again\..*?>Reconnect<\/button>/);
		assert.match(mixed, /Not connected<\/span><button[^>]*>Connect<\/button>/);
		const taken = html({ presets: [TAKEN] });
		assert.match(taken, /This app is already set up as a custom connection\./);
		assert.doesNotMatch(taken, /<button/);
		const insecure = html({
			presets: [NOTION],
			outcomes: { notion: { outcome: "unavailable-here" } },
		});
		assert.match(insecure, /App sign-in isn't available here\./);
		assert.doesNotMatch(insecure, /<button/);
		assert.match(
			html({ presets: [on(LINEAR)] }),
			/>Connected<\/span><button[^>]*>Disconnect<\/button>/,
		);
	});
});

test('an app\'s page (SSR): logo, name, one line, the button, Accounts "Default" and the honest note — for Todoist and Notion only', async () => {
	await withSsr((ssr) => {
		const page = (preset: ConnectorPresetInfo, context = {}) =>
			shown(clean(ssr.renderApp({ preset, view: presetView(preset, context) })));
		for (const preset of [TODOIST, NOTION, LINEAR]) {
			const html = page(preset);
			assert.match(html, new RegExp(`<h3[^>]*>${preset.label}</h3>`));
			assert.ok(html.includes(preset.description));
			assert.match(html, /<svg class="app-logo"/);
			assert.match(
				html,
				/<h4 id="app-accounts-[a-z]+">Accounts<\/h4><p class="quiet">Default<\/p>/,
			);
			assert.match(html, />Connect<\/button>/);
			assert.match(
				html,
				new RegExp(`aria-label="Connect ${preset.label}"`),
				"the page's button names the app",
			);
			assert.equal(html.includes("This connection can also change your"), preset.allowWrite);
			assert.equal(html.includes("This connection is read-only."), !preset.allowWrite);
		}
		assert.match(
			page(TODOIST),
			/change your Todoist data\. Writing tools start off; turn them on per bot\./,
		);
		assert.match(page(on(NOTION)), />Disconnect<\/button>/);
		assert.match(page(on(NOTION), { problem: "reconnect" }), />Reconnect<\/button>/);
		// No Connect on a custom connection, and none where sign-in is not available; the note still tells the truth.
		for (const html of [page(TAKEN), page(NOTION, { outcome: "unavailable-here" })]) {
			assert.doesNotMatch(html, /<button/);
			assert.doesNotMatch(html, />(Connect|Reconnect|Disconnect)</);
		}
	});
});

test("a Google app's page (SSR): the read-only note of D4, Access \"Read access\", and pi-bot's own sentence as text after Connect", async () => {
	await withSsr((ssr) => {
		// A `static-oauth` app as `GET /api/connectors/servers` lists it: the grant asks for a read scope (`readOnlyGrant`)
		// while the server still has write tools (`allowWrite`).
		const GMAIL: ConnectorPresetInfo = {
			...TODOIST,
			id: "gmail",
			label: "Gmail",
			icon: "gmail",
			readOnlyGrant: true,
		};
		const page = (context = {}) =>
			shown(clean(ssr.renderApp({ preset: GMAIL, view: presetView(GMAIL, context) })));
		const html = page();
		// Review M10 slice C: only what is known (the sign-in asks for read access; writing tools start off). D4's "the
		// sign-in doesn't allow changes" waits for a write-refusal check against the real server, which has not been run.
		assert.match(
			html,
			/This connection reads your Gmail data\. The sign-in asks Google only for read access, and writing tools start off\./,
		);
		assert.doesNotMatch(html, /doesn't allow changes/);
		assert.doesNotMatch(html, /This connection can also change your/);
		assert.match(html, /<dt>Access<\/dt><dd>Read access<\/dd>/);
		assert.doesNotMatch(html, /<dt>Access<\/dt><dd>(Read only|Can change data)<\/dd>/);
		// Connect with no client saved: the server's sentence (docs/google-design.md §5) is on the page, as React text.
		const refused = page({ outcome: "failed", message: GOOGLE_CLIENT_MISSING_TEXT });
		assert.ok(refused.includes(clean(GOOGLE_CLIENT_MISSING_TEXT)));
		assert.doesNotMatch(refused, /We couldn't reach Gmail/);
		// The refused-address sentence of D5 reaches the page the same way, and no button follows it.
		const address = "Google only signs in to an https address with a public name. Yours is x.";
		const unaddable = page({ outcome: "unavailable-here", message: address });
		assert.ok(unaddable.includes(address));
	});
});

test("an app's page (SSR): Information card at the bottom (before and after connect), website link attrs, optional loaded Tools, and no Availability/Capabilities", async () => {
	await withSsr((ssr) => {
		const page = (preset: ConnectorPresetInfo, extra: Record<string, unknown> = {}) =>
			shown(clean(ssr.renderApp({ preset, view: presetView(preset), ...extra })));

		// Before connecting and after connecting: Developer, Category, Website, Access are shown; section order is
		// Accounts -> Read tools (when not connected) / Tool permissions (when connected) -> Information.
		for (const [preset, expectedAccess] of [
			[{ ...TODOIST, readTools: ["find-tasks", "find-projects"] }, "Can change data"],
			[on({ ...TODOIST, readTools: ["find-tasks", "find-projects"] }), "Can change data"],
			[NOTION, "Can change data"],
			[on(NOTION), "Can change data"],
			[LINEAR, "Read only"],
			[on(LINEAR), "Read only"],
		] as const) {
			const html = page(preset);
			assert.match(html, new RegExp(`<dt>Developer</dt><dd>${preset.developer}</dd>`));
			assert.match(html, new RegExp(`<dt>Category</dt><dd>${preset.category}</dd>`));
			assert.match(
				html,
				new RegExp(
					`<dt>Website</dt><dd><a href="https://${preset.website}" target="_blank" rel="noopener noreferrer">${preset.website}</a></dd>`,
				),
			);
			assert.match(html, new RegExp(`<dt>Access</dt><dd>${expectedAccess}</dd>`));
			assert.doesNotMatch(html, /Availability|Capabilities|Share/);
			assert.doesNotMatch(html, /<dt>Tools<\/dt>/, "Tools row omitted when no tool list is loaded");
			assert.equal(
				[...html.matchAll(/<dl class="info-rows">/g)].length,
				1,
				"Information card appears once",
			);
			const accountsIdx = html.indexOf(`id="app-accounts-${preset.id}"`);
			const middleIdx = preset.connected
				? html.indexOf(`id="app-tool-permissions-${preset.id}"`)
				: html.indexOf(`id="app-tools-${preset.id}"`);
			const infoIdx = html.indexOf(`id="app-info-${preset.id}"`);
			assert.ok(
				accountsIdx > 0 && middleIdx > accountsIdx && infoIdx > middleIdx,
				"section order: Accounts -> Read tools / Tool permissions -> Information",
			);
			// Never leaks MCP url or MCP/OAuth-only origins (`ai.todoist.net`, `mcp.notion.com`, `mcp.linear.app`).
			const sourcePreset = CONNECTOR_PRESETS.find((one) => one.id === preset.id);
			assert.ok(sourcePreset);
			assert.equal(html.includes(sourcePreset.url), false);
			for (const origin of sourcePreset.oauthOrigins) {
				if (origin !== `https://${preset.website}`) assert.equal(html.includes(origin), false);
			}
		}

		// Read tools card shows before connecting, and is replaced by Tool permissions after connecting.
		const todoist = page({ ...TODOIST, readTools: ["find-tasks", "find-projects"] });
		assert.match(
			todoist,
			/<h4 id="app-tools-todoist">Read tools<\/h4><span class="card-count">2<\/span>/,
		);
		assert.match(
			todoist,
			/<span class="tool-name">Find tasks<\/span><span class="tool-kind">Read<\/span>/,
		);
		assert.doesNotMatch(todoist, /Sign in to see the tools/);
		const linear = page(LINEAR);
		assert.match(linear, /Sign in to see the tools it offers\./);
		const connectedLinear = page(on(LINEAR));
		assert.match(connectedLinear, /<h4 id="app-tool-permissions-linear">Tool permissions<\/h4>/);
		assert.doesNotMatch(connectedLinear, /<h4 id="app-tools-linear">Read tools<\/h4>/);
		assert.doesNotMatch(connectedLinear, /Sign in to see the tools/);

		// When a loaded tool list is passed on the page, Information shows Tools count; empty/invalid website fails closed as text.
		const withCatalog = page(on(TODOIST), {
			catalog: {
				read: Array.from({ length: 24 }, (_, i) => ({ name: `r${i}` })),
				write: Array.from({ length: 6 }, (_, i) => ({ name: `w${i}` })),
			},
		});
		assert.match(withCatalog, /<dt>Tools<\/dt><dd>24 read · 6 write<\/dd>/);

		const unsafeSite = page({ ...TODOIST, website: "javascript:alert(1)" });
		assert.doesNotMatch(unsafeSite, /href=/, "unsafe website is never turned into a link");
		assert.match(unsafeSite, /<dt>Website<\/dt><dd>javascript:alert\(1\)<\/dd>/);

		// Tool count formatting across combinations.
		assert.equal(
			formatToolCount({
				read: Array.from({ length: 24 }, (_, i) => ({ name: `r${i}` })),
				write: Array.from({ length: 6 }, (_, i) => ({ name: `w${i}` })),
			}),
			"24 read · 6 write",
		);
		assert.equal(formatToolCount({ read: [{ name: "r1" }], write: [] }), "1 read");
		assert.equal(formatToolCount({ read: [], write: [{ name: "w1" }] }), "1 write");
		assert.equal(formatToolCount({ read: [], write: [] }), "None");
	});
});

test("custom server DetailView (SSR): Information card at the bottom before Remove, Source before/after connect, Tools when loaded, no origin or server self-info", async () => {
	await withSsr((ssr) => {
		const before = shown(
			clean(ssr.renderDetail({ check: { state: "needs-credential", detail: "no key" } })),
		);
		assert.match(before, /<h4 id="server-info-docs">Information<\/h4>/);
		assert.match(before, /<dt>Source<\/dt><dd>Added by you<\/dd>/);
		assert.doesNotMatch(before, /<dt>Tools<\/dt>/);
		assert.doesNotMatch(before, /Availability|Capabilities/);
		assert.equal([...before.matchAll(/<dl class="info-rows">/g)].length, 1);
		const beforeTools = before.indexOf('id="tools-docs"');
		const beforeInfo = before.indexOf('id="server-info-docs"');
		const beforeRemove = before.indexOf("<h4>Remove</h4>");
		assert.ok(beforeTools > 0 && beforeInfo > beforeTools && beforeRemove > beforeInfo);

		const after = shown(clean(ssr.renderDetail({ check: CONNECTED })));
		assert.match(after, /<h4 id="server-info-docs">Information<\/h4>/);
		assert.match(after, /<dt>Source<\/dt><dd>Added by you<\/dd>/);
		assert.match(after, /<dt>Tools<\/dt><dd>2 read · 1 write<\/dd>/);
		assert.doesNotMatch(after, /Availability|Capabilities/);
		const infoSection =
			/<section class="connect-card" aria-labelledby="server-info-docs">([\s\S]*?)<\/section>/.exec(
				after,
			)?.[1];
		assert.ok(infoSection);
		assert.doesNotMatch(infoSection, /127\.0\.0\.1|9000|List documents|Append a note/);
	});
});

test("a long state sentence wraps in the app page's header, clear of the pill (source)", () => {
	const css = uiCss();
	assert.match(css, /\.app-head \.connect-state,[^{]*\{\s*white-space: normal;/);
});

test("the top bar names the app once its title scrolls away (source), and the sheet's bar sticks", () => {
	const source = readFileSync(
		path.join(root, "web/src/connect-apps/ConnectAppsDialog.tsx"),
		"utf8",
	);
	assert.match(source, /new IntersectionObserver\(/);
	assert.match(
		source,
		/<span className="connect-bar-title" aria-hidden="true" hidden=\{!titleGone\}>/,
	);
	const css = uiCss();
	assert.match(css, /\.connect-apps\.sub \.connect-head \{[^}]*position: sticky;/);
	assert.match(css, /\.connect-row \.connect-row-origin \{[^}]*text-overflow: ellipsis;/);
});

test("the app page asks plainly before it disconnects, then calls DELETE and reloads the list (source)", () => {
	const appDetail = readFileSync(path.join(root, "web/src/connect-apps/AppDetail.tsx"), "utf8");
	const dialog = readFileSync(
		path.join(root, "web/src/connect-apps/ConnectAppsDialog.tsx"),
		"utf8",
	);
	assert.match(
		appDetail,
		/view\.action === "Disconnect" \? setConfirming\(true\) : void run\(onConnect\)/,
	);
	assert.match(
		dialog,
		/await api\.disconnectConnectorOAuth\(app\.id, activeAppAccount\);[\s\S]*?await connector\.reload\(\);/,
	);
	assert.match(dialog, /navigate: \(url\) => window\.location\.assign\(url\)/);
	assert.equal(disconnectQuestion(NOTION).startsWith("Disconnect Notion?"), true);
	assert.equal(disconnectQuestion(NOTION, "default").startsWith("Disconnect Notion?"), true);
	assert.equal(disconnectQuestion(NOTION, "work").startsWith("Disconnect Notion (work)?"), true);
});

test("the stored return is read once by the app and cleared (source); the dialog keeps the button busy, labels and refocuses (source)", () => {
	const app = readFileSync(path.join(root, "web/src/App.tsx"), "utf8");
	assert.equal(app.match(/peekReturn\(/g)?.length, 1, "read in one place only");
	assert.match(app, /useEffect\(\(\) => clearReturn\(browserImportStorage\(\)\), \[\]\);/);
	const appDetail = readFileSync(path.join(root, "web/src/connect-apps/AppDetail.tsx"), "utf8");
	const catalog = readFileSync(path.join(root, "web/src/connect-apps/CatalogViews.tsx"), "utf8");
	const dialog = readFileSync(
		path.join(root, "web/src/connect-apps/ConnectAppsDialog.tsx"),
		"utf8",
	);
	assert.match(
		appDetail,
		/if \(\(await work\(\)\) === true\) return;/,
		"a redirect leaves it busy",
	);
	assert.match(catalog, /aria-label=\{`\$\{(?:tr\()?shown\.action\)?\} \$\{preset\.label\}`\}/);
	assert.match(appDetail, /focusAfterCommit\(\(\) => actionButton\.current\)/);
	assert.match(
		dialog,
		/if \(!returned \|\| app === undefined \|\| returnFocused\.current\) return;\s*returnFocused\.current = true;\s*focusAfterCommit\(\(\) => heading\.current\);/,
	);
});

test("rows label their buttons with the app (SSR)", async () => {
	await withSsr((ssr) => {
		const html = shown(clean(ssr.renderRows({ presets: PRESETS, onOpen: () => {} })));
		assert.match(html, /<li class="connect-row preset" data-app-id="todoist">/);
		assert.match(html, /aria-label="Connect Todoist"/);
		assert.match(html, /<li class="connect-row preset" data-app-id="linear">/);
		assert.match(html, /aria-label="Connect Linear"/);
	});
});

// ───────────────────────────── the Devin review of PR 77: which account, which record, which bot ─────────────────────────────

test("a bot's connector has one account per server (pure): an omitted account is the default one; an app's Accounts block lists every account a bot uses there", () => {
	const onDefault: BotConnectorPatch = { server: "docs" };
	assert.equal(connectorAccount(onDefault), DEFAULT_ACCOUNT);
	assert.equal(connectorAccount({ ...onDefault, account: "work" }), "work");
	// A bot's tools are changed only on the page of its own account (the next test), so that account must be listed to be chosen.
	const statuses: Record<string, ConnectorStatusInfo[]> = {
		pi: [
			{ server: "docs", account: "default", state: "ready" },
			{ server: "notes", account: "work", state: "ready" },
		],
		kai: [{ server: "docs", account: "work", state: "ready" }],
	};
	assert.deepEqual(listedAccounts("docs", statuses, []), ["default", "work"]);
	assert.deepEqual(listedAccounts("notes", statuses, []), ["default", "work"]);
	// The ids added in this dialog are kept, in their order; the default one is never repeated.
	assert.deepEqual(listedAccounts("docs", statuses, ["default", "mine"]), [
		"default",
		"mine",
		"work",
	]);
	assert.deepEqual(listedAccounts("docs", statuses, ["work", "default"]), ["work", "default"]);
	assert.deepEqual(listedAccounts("mail", statuses, []), ["default"]);
});

test("the app page's Tools card (SSR): the switches belong to the account the bot's connector uses — on another account of the same app the list is read-only and names that account, so no switch edits the bot's other account", async () => {
	await withSsr((ssr) => {
		const page = (props: Record<string, unknown>) => shown(clean(ssr.renderDetail(props)));
		// Pi uses Docs on its Default account; the page shows "work": read-only, and the sentence names the account Pi uses.
		const other = page({
			check: CONNECTED,
			account: "work",
			accounts: ["default", "work"],
			bot: PI_ON_DOCS,
		});
		assert.match(
			other,
			/Pi uses Docs with the Default account\. Choose that account above to change its tools\./,
		);
		assert.match(other, /<h5 id="tools-docs-read">Reads · 2<\/h5>/, "the tools are still listed");
		assert.doesNotMatch(other, /role="switch"|aria-expanded|card-count/);
		// Back on the Default account (an entry without `account` is the default one): the switches are Pi's.
		assert.match(
			page({ check: CONNECTED, account: DEFAULT_ACCOUNT, bot: PI_ON_DOCS }),
			/aria-expanded="false"/,
		);
		// A bot on a NAMED account: that page has the switches, the Default account's page does not.
		const atWork = {
			...PI_ON_DOCS,
			entry: { server: "docs", account: "work", tools: { list_docs: "read" } },
		};
		assert.match(page({ check: CONNECTED, account: "work", bot: atWork }), /aria-expanded="false"/);
		const onDefault = page({ check: CONNECTED, account: DEFAULT_ACCOUNT, bot: atWork });
		assert.match(
			onDefault,
			/Pi uses Docs with the work account\. Choose that account above to change its tools\./,
		);
		assert.doesNotMatch(onDefault, /role="switch"|aria-expanded/);
		// A bot that does not use the app keeps its own sentence on any account.
		assert.match(
			page({ check: CONNECTED, account: "work", bot: { ...PI_ON_DOCS, entry: undefined } }),
			/Pi doesn't use Docs yet\./,
		);
	});
});

test("a tool's save is built over the bot's record as the server has it NOW (pure): an app a chat card enabled a moment ago, before the bot list's poll, stays in the list; only the one tool changes", async () => {
	const baseBot: BotInfo = {
		slug: "pi",
		name: "Pi",
		role: "r",
		busy: false,
		failed: false,
		lastActivityAt: 0,
		preview: "",
		hosts: [],
		hostsSource: "global",
		sandboxed: true,
		primary: true,
		pinned: false,
		pinnedAt: null,
		hidden: false,
		nextRun: null,
		connectors: [],
	};
	const docs = {
		server: "docs",
		account: "default",
		tools: { list_docs: "read" },
		status: "ready",
	} as const;
	// What App held before a card enabled Notes for Pi, and what the server has now.
	const stale: BotInfo = { ...baseBot, connectors: [docs] };
	const now: BotInfo = {
		...baseBot,
		connectors: [
			docs,
			{ server: "notes", account: "default", tools: { read_notes: "read" }, status: "ready" },
		],
	};
	const sent: BotConnectorPatch[][] = [];
	const changed: BotInfo[] = [];
	let refreshed = 0;
	let read = 0;
	const result = await toggleBotToolAndCommit({
		slug: "pi",
		server: "docs",
		toolName: "list_docs",
		group: "read",
		enabled: false,
		readBot: async (slug) => {
			read += 1;
			assert.equal(slug, "pi");
			return now;
		},
		patchBot: async (_slug, change) => {
			sent.push(change.connectors);
			return { bot: now };
		},
		onChanged: (bot) => changed.push(bot),
		onUnauthorized: () => assert.fail("no session was lost"),
		refreshServers: async () => {
			refreshed += 1;
		},
	});
	assert.deepEqual(result, { ok: true });
	assert.equal(read, 1, "the bot is read once, before the list is built");
	assert.deepEqual(sent, [
		[
			{ server: "docs", tools: { list_docs: "off" } },
			{ server: "notes", tools: { read_notes: "read" } },
		],
	]);
	assert.notDeepEqual(
		sent[0],
		toggleToolMode(toConnectorPatches(stale.connectors), "docs", "list_docs", "read", false),
		"a list built from the record App held would drop Notes, which the server has just added",
	);
	assert.deepEqual(changed, [now]);
	assert.equal(refreshed, 1);
	assert.equal(now.connectors?.[0], docs, "the record is not mutated");

	// A bot that is gone: nothing is sent, and the sentence says so.
	const gone = await toggleBotToolAndCommit({
		slug: "pi",
		server: "docs",
		toolName: "list_docs",
		group: "read",
		enabled: false,
		readBot: async () => undefined,
		patchBot: async () => assert.fail("no PATCH for a bot that is gone"),
		onChanged: () => assert.fail("nothing changed"),
		onUnauthorized: () => assert.fail("no session was lost"),
	});
	assert.deepEqual(gone, { ok: false, error: BOT_GONE });
	assert.equal(BOT_GONE, "This bot is no longer here.");

	// The read itself failing is the same shape: nothing is sent, a 401 signs out, anything else is the sentence shown.
	let signedOut = 0;
	const unreachable = await toggleBotToolAndCommit({
		slug: "pi",
		server: "docs",
		toolName: "list_docs",
		group: "read",
		enabled: false,
		readBot: async () => {
			throw new TypeError("Failed to fetch");
		},
		patchBot: async () => assert.fail("no PATCH when the record could not be read"),
		onChanged: () => assert.fail("nothing changed"),
		onUnauthorized: () => {
			signedOut += 1;
		},
	});
	assert.deepEqual(unreachable, { ok: false, error: UNREACHABLE_PI_BOT });
	const signedOutResult = await toggleBotToolAndCommit({
		slug: "pi",
		server: "docs",
		toolName: "list_docs",
		group: "read",
		enabled: false,
		readBot: async () => {
			throw new UnauthorizedError();
		},
		patchBot: async () => assert.fail("no PATCH without a session"),
		onChanged: () => assert.fail("nothing changed"),
		onUnauthorized: () => {
			signedOut += 1;
		},
	});
	assert.deepEqual(signedOutResult, { ok: false });
	assert.equal(signedOut, 1, "a 401 on the read signs out, once");

	// A refusal is still the server's sentence, and nothing changed locally.
	const REFUSED =
		'Cannot verify that docs\'s tool "list_docs" is read-only because its tools could not be listed.';
	const refused = await toggleBotToolAndCommit({
		slug: "pi",
		server: "docs",
		toolName: "list_docs",
		group: "read",
		enabled: true,
		readBot: async () => now,
		patchBot: async () => {
			throw new ApiError(409, REFUSED);
		},
		onChanged: () => assert.fail("a refused PATCH changes nothing"),
		onUnauthorized: () => assert.fail("no session was lost"),
	});
	assert.deepEqual(refused, { ok: false, error: REFUSED });
});

test("a tool's save takes that path (source): the dialog's commitToolChange reads the bot first and never PATCHes a list built from App's record; a card's save hands its bot back to App", () => {
	const dialog = readFileSync(
		path.join(root, "web/src/connect-apps/ConnectAppsDialog.tsx"),
		"utf8",
	);
	const shared = readFileSync(path.join(root, "web/src/connect-apps/shared.tsx"), "utf8");
	const hook = readFileSync(path.join(root, "web/src/connect-apps/useConnectors.ts"), "utf8");
	const allConnectApps = readConnectAppsSources(root);
	assert.match(
		dialog,
		/setBotToolAndCommit\(\{\s*slug,\s*server,\s*toolName,\s*mode,\s*readBot,\s*patchBot: api\.patchBot,\s*onChanged: \(updated\) => onBotChanged\?\.\(updated\),/,
	);
	assert.match(
		dialog,
		/setBotToolGroupAndCommit\(\{\s*slug,\s*server,\s*tools,\s*mode,\s*readBot,\s*patchBot: api\.patchBot,\s*onChanged: \(updated\) => onBotChanged\?\.\(updated\),/,
	);
	// The same reader as a card's enable (`enableServerForConnectCard`): the server's record, found by slug.
	assert.match(
		shared,
		/export const readBot = async \(slug: string\): Promise<BotInfo \| undefined> =>\s*\(await api\.bots\(\)\)\.find\(\(one\) => one\.slug === slug\);/,
	);
	// A card's save used to be a no-op for App, so App kept the pre-connection record until its next poll.
	assert.match(dialog, /useConnectors\(onUnauthorized, onBotChanged\)/);
	assert.match(
		hook,
		/readBot,\s*patchBot: \(slug, change\) => api\.patchBot\(slug, change\),\s*(?:\/\/[^\n]*\n\s*)+onChanged: \(updated\) => onBotChanged\?\.\(updated\),/,
	);
	for (const file of allConnectApps) {
		assert.doesNotMatch(
			file.text,
			/setAppToolMode\(toConnectorPatches\(openBot\.connectors\)/,
			file.path,
		);
		assert.doesNotMatch(file.text, /onChanged: \(\) => \{\}/, file.path);
	}
});

test("a key write reads the list again (pure): the server rebuilds every bot's connector on a PUT or a DELETE, so the dialog's per-bot statuses must follow — they win over the bot's record, and the old ones keep a bot on \"Add its key above\"", async () => {
	// The mechanism: `statuses` is what ToolsCard reads, and it prefers them over the bot's (polled) record.
	const record: BotConnectorInfo[] = [
		{ server: "docs", account: "default", tools: { list_docs: "read" }, status: "ready" },
	];
	const before: ConnectorStatusInfo[] = [
		{ server: "docs", account: "default", state: "needs-credential" },
	];
	const after: ConnectorStatusInfo[] = [{ server: "docs", account: "default", state: "ready" }];
	assert.equal(
		botConnectorStatus("docs", before, record)?.state,
		"needs-credential",
		"the statuses the dialog read before the save hide the switches, whatever the bot's record says",
	);
	assert.equal(botConnectorStatus("docs", after, record)?.state, "ready");

	const log: string[] = [];
	const writes = createConnectorWrites(
		{
			servers: () => Promise.resolve({ servers: [] }),
			putCredential: () => {
				log.push("put");
				return Promise.resolve();
			},
			deleteCredential: () => {
				log.push("delete");
				return Promise.resolve();
			},
			removeServer: () => Promise.resolve(),
		},
		{
			check: (_server, _account, force) => {
				log.push(`check:${force ? "forced" : "plain"}`);
				return Promise.resolve();
			},
			known: (_server, _account, stored) => log.push(`known:${stored}`),
			reload: () => {
				log.push("reload");
				return Promise.resolve([]);
			},
			dropped: () => {},
			note: (message) => log.push(`note:${message ?? "none"}`),
		},
	);
	await writes.saveSecret("docs", DEFAULT_ACCOUNT, "sk-1234");
	assert.deepEqual(log, ["note:none", "put", "known:true", "check:forced", "reload"]);
	log.length = 0;
	await writes.removeSecret("docs", DEFAULT_ACCOUNT);
	assert.deepEqual(log, ["note:none", "delete", "known:false", "check:forced", "reload"]);

	// A list that could not be read is a note, never an error: the key stands, and the note says the screen may be old.
	const notes: (string | undefined)[] = [];
	const stale = createConnectorWrites(
		{
			servers: () => Promise.resolve({ servers: [] }),
			putCredential: () => Promise.resolve(),
			deleteCredential: () => Promise.resolve(),
			removeServer: () => Promise.resolve(),
		},
		{
			check: () => Promise.resolve(),
			known: () => {},
			reload: () => Promise.resolve(undefined),
			dropped: () => {},
			note: (message) => notes.push(message),
		},
	);
	await stale.saveSecret("docs", DEFAULT_ACCOUNT, "sk-1234");
	assert.deepEqual(notes, [undefined, STALE_AFTER_KEY_NOTE]);
	assert.match(STALE_AFTER_KEY_NOTE, /could not be refreshed/);
	// And the dialog's key form is these two writes.
	const dialog = readFileSync(path.join(root, "web/src/connect-apps/useConnectors.ts"), "utf8");
	assert.match(dialog, /saveSecret: writes\.saveSecret,\s*removeSecret: writes\.removeSecret,/);
});

test("the sidebar's and Settings' Connect apps pass the bot whose chat is ON SCREEN (source), not the bot kept selected for the way back: a group chat, the new-room form or the inbox means no bot, so an app page shows its read-only list", () => {
	const app = readFileSync(path.join(root, "web/src/App.tsx"), "utf8");
	// The same four cases under which the main area renders a bot's Workspace rather than the inbox, NewRoom or a room.
	assert.match(
		app,
		/const chatBot =\s*!newRoom && place\.page !== "inbox" && currentRoom === undefined \? current : undefined;/,
	);
	assert.match(
		app,
		/\) : newRoom \? \([\s*<NewRoom[\s\S]*?\) : currentRoom \? \([\s*<RoomWorkspace[\s\S]*?\) : current \? \(\s*<Workspace/,
	);
	assert.equal(
		app.match(/setConnectApps\(\{ openBot: chatBot\?\.slug \}\)/g)?.length,
		2,
		"the sidebar's pill and Settings' entry point",
	);
	assert.doesNotMatch(app, /setConnectApps\(\{ openBot: current\?\.slug \}\)/);
	// A card is in a bot's chat, so that path still names the open bot.
	assert.match(
		app,
		/bot: \{ slug: current\.slug, name: displayName\(current\) \},\s*openBot: current\.slug,/,
	);
});

// ───────────────────────────── the review minors: the list's ordering, Settings' own saves ─────────────────────────────

test("the list's loader keeps the newest answer (pure): an older, slower GET landing after a newer one writes nothing and still answers its caller; an older failure writes no error; a 401 signs out", async () => {
	const OLDER: ConnectorServersInfo = {
		servers: [DOCS],
		statuses: { pi: [{ server: "docs", account: "default", state: "needs-credential" }] },
		presets: [],
	};
	const NEWER: ConnectorServersInfo = {
		servers: [DOCS, server({ name: "notes" })],
		statuses: { pi: [{ server: "docs", account: "default", state: "ready" }] },
		presets: [],
	};
	const applied: ConnectorServersInfo[] = [];
	const errors: (string | undefined)[] = [];
	// One controlled answer per request, in the order they start.
	const answers = [
		controlled<ConnectorServersInfo>(),
		controlled<ConnectorServersInfo>(),
		controlled<ConnectorServersInfo>(),
		controlled<ConnectorServersInfo>(),
	];
	const queue = [...answers];
	const loader = createConnectorListLoader(
		() => {
			const next = queue.shift();
			if (next === undefined) assert.fail("a fifth request was not expected");
			return next.promise;
		},
		{
			apply: (answer) => applied.push(answer),
			error: (message) => errors.push(message),
			onUnauthorized: () => assert.fail("no session was lost"),
		},
	);

	// 1. Two overlapping requests (the open's load, then a write's reload before it answered): the newer one answers first.
	const open = loader.load();
	const reload = loader.load();
	assert.deepEqual(
		errors,
		[undefined, undefined],
		"each request starts by clearing the error, as before",
	);
	answers[1]?.resolve(NEWER);
	assert.deepEqual(await reload, NEWER.servers);
	answers[0]?.resolve(OLDER);
	assert.deepEqual(
		await open,
		OLDER.servers,
		"the older request still answers its own list: a removal's reload must not be told the list could not be read",
	);
	assert.deepEqual(
		applied,
		[NEWER],
		"only the newest answer reached the dialog: the servers, the bots' states and the accounts are the newer one's",
	);

	// 2. The newer request FAILS and an older one succeeds after it: the failure is the state, the older success writes nothing.
	const stale = loader.load();
	const failing = loader.load();
	answers[3]?.reject(new ApiError(502, "docs did not answer"));
	assert.deepEqual(await failing, undefined);
	answers[2]?.resolve(OLDER);
	assert.deepEqual(await stale, OLDER.servers);
	assert.deepEqual(applied, [NEWER], "an older success never overwrites the newer failure's state");
	assert.deepEqual(
		errors,
		[undefined, undefined, undefined, undefined, "docs did not answer"],
		"the error is the newest request's own",
	);

	// 3. A current failure is the sentence (pi-bot unreachable is never blamed on the app); a 401 signs out.
	const current = controlled<ConnectorServersInfo>();
	const words: (string | undefined)[] = [];
	let signedOut = 0;
	const once = createConnectorListLoader(() => current.promise, {
		apply: () => assert.fail("a failed load applies nothing"),
		error: (message) => words.push(message),
		onUnauthorized: () => {
			signedOut += 1;
		},
	});
	const third = once.load();
	current.reject(new TypeError("Failed to fetch"));
	assert.deepEqual(await third, undefined);
	assert.deepEqual(words, [undefined, UNREACHABLE_PI_BOT]);
	const expired = createConnectorListLoader(() => Promise.reject(new UnauthorizedError()), {
		apply: () => assert.fail("a failed load applies nothing"),
		error: () => {},
		onUnauthorized: () => {
			signedOut += 1;
		},
	});
	assert.deepEqual(await expired.load(), undefined);
	assert.equal(signedOut, 1);
});

test("a server's switch is built over the bot's record as the server has it NOW (pure), like a tool's: turning Docs off keeps Notes; the record is read right before the PATCH; gone or unreadable sends nothing", async () => {
	const baseBot: BotInfo = {
		slug: "pi",
		name: "Pi",
		role: "r",
		busy: false,
		failed: false,
		lastActivityAt: 0,
		preview: "",
		hosts: [],
		hostsSource: "global",
		sandboxed: true,
		primary: true,
		pinned: false,
		pinnedAt: null,
		hidden: false,
		nextRun: null,
		connectors: [],
	};
	const notes = {
		server: "notes",
		account: "default",
		tools: { read_notes: "read" },
		status: "ready",
	} as const;
	const now: BotInfo = {
		...baseBot,
		connectors: [
			{ server: "docs", account: "default", tools: { list_docs: "read" }, status: "ready" },
			notes,
		],
	};
	const sent: BotConnectorPatch[][] = [];
	let reads = 0;
	const deps = {
		readBot: async (slug: string) => {
			reads += 1;
			assert.equal(slug, "pi");
			return now;
		},
		patchBot: async (_slug: string, change: { connectors: BotConnectorPatch[] }) => {
			sent.push(change.connectors);
			return { bot: now };
		},
		onChanged: () => {},
		onUnauthorized: () => assert.fail("no session was lost"),
	};
	const noCatalog = () => assert.fail("turning a server off reads no catalog");

	// Off: the list is the server's without Docs — Notes stays, where a list built from the record a page held (before
	// Notes was added) would have been empty.
	const off = await toggleBotServerAndCommit({
		slug: "pi",
		server: "docs",
		account: DEFAULT_ACCOUNT,
		enabled: false,
		catalog: undefined,
		catalogError: undefined,
		loadCatalog: noCatalog,
		...deps,
	});
	assert.deepEqual(off, { ok: true });
	assert.equal(reads, 1, "the bot is read once, for the PATCH");
	assert.deepEqual(sent, [[{ server: "notes", tools: { read_notes: "read" } }]]);

	// On, while the catalog is still loading: nothing is read until the catalog resolves — the record is read at the last
	// moment before the PATCH, the freshest there is.
	const catalog = controlled<CatalogLoadResult>();
	reads = 0;
	sent.length = 0;
	const turningOn = toggleBotServerAndCommit({
		slug: "pi",
		server: "mail",
		account: DEFAULT_ACCOUNT,
		enabled: true,
		catalog: undefined,
		catalogError: undefined,
		loadCatalog: () => catalog.promise,
		...deps,
	});
	await Promise.resolve();
	assert.equal(reads, 0, "nothing is read while the catalog is still loading");
	catalog.resolve({
		ok: true,
		catalog: { server: "mail", account: "default", read: [{ name: "read_mail" }], write: [] },
	});
	assert.deepEqual(await turningOn, { ok: true });
	assert.equal(reads, 1);
	assert.deepEqual(sent, [
		[
			{ server: "docs", tools: { list_docs: "read" } },
			{ server: "notes", tools: { read_notes: "read" } },
			{ server: "mail", tools: { read_mail: "read" } },
		],
	]);

	// Gone: nothing is sent, and the sentence is the one for a bot that is no longer here.
	const gone = await toggleBotServerAndCommit({
		slug: "pi",
		server: "docs",
		account: DEFAULT_ACCOUNT,
		enabled: false,
		catalog: undefined,
		catalogError: undefined,
		loadCatalog: noCatalog,
		readBot: async () => undefined,
		patchBot: async () => assert.fail("no PATCH for a bot that is gone"),
		onChanged: () => assert.fail("nothing changed"),
		onUnauthorized: () => assert.fail("no session was lost"),
	});
	assert.deepEqual(gone, { ok: false, reason: "aborted-no-record", error: BOT_GONE });

	// Unreadable: a 401 signs out; anything else is the sentence, as a refused PATCH's is.
	let signedOut = 0;
	const unreachable = await toggleBotServerAndCommit({
		slug: "pi",
		server: "docs",
		account: DEFAULT_ACCOUNT,
		enabled: false,
		catalog: undefined,
		catalogError: undefined,
		loadCatalog: noCatalog,
		readBot: async () => {
			throw new TypeError("Failed to fetch");
		},
		patchBot: async () => assert.fail("no PATCH when the record could not be read"),
		onChanged: () => assert.fail("nothing changed"),
		onUnauthorized: () => {
			signedOut += 1;
		},
	});
	assert.deepEqual(unreachable, {
		ok: false,
		reason: "aborted-no-record",
		error: UNREACHABLE_PI_BOT,
	});
	const expired = await toggleBotServerAndCommit({
		slug: "pi",
		server: "docs",
		account: DEFAULT_ACCOUNT,
		enabled: false,
		catalog: undefined,
		catalogError: undefined,
		loadCatalog: noCatalog,
		readBot: async () => {
			throw new UnauthorizedError();
		},
		patchBot: async () => assert.fail("no PATCH without a session"),
		onChanged: () => assert.fail("nothing changed"),
		onUnauthorized: () => {
			signedOut += 1;
		},
	});
	assert.deepEqual(expired, { ok: false, reason: "aborted-unauthorized" });
	assert.equal(signedOut, 1, "a 401 on the read signs out, once");
});

test("Settings' Connected apps save over the server's record too (source): both paths take `readBot`, none builds a list from the bot prop, and a bot that is gone is a sentence", () => {
	const source = readFileSync(path.join(root, "web/src/BotConnectors.tsx"), "utf8");
	assert.match(
		source,
		/const readBot = async \(slug: string\): Promise<BotInfo \| undefined> =>\s*\(await api\.bots\(\)\)\.find\(\(one\) => one\.slug === slug\);/,
	);
	assert.match(
		source,
		/toggleBotServerAndCommit\(\{\s*slug: bot\.slug,\s*readBot,\s*server: server\.name,/,
	);
	assert.match(
		source,
		/setBotToolAndCommit\(\{\s*slug: bot\.slug,\s*server: server\.name,\s*toolName,\s*mode,\s*readBot,\s*patchBot: api\.patchBot,/,
	);
	assert.match(
		source,
		/setBotToolGroupAndCommit\(\{\s*slug: bot\.slug,\s*server: server\.name,\s*tools,\s*mode,\s*readBot,\s*patchBot: api\.patchBot,/,
	);
	// The record the page holds is for what to SHOW (the entries, the count), never for the list a PATCH replaces.
	assert.doesNotMatch(source, /toggleToolMode\(current,/);
	assert.doesNotMatch(source, /setAppToolMode\(current,/);
	assert.doesNotMatch(source, /\n\t+current,\n/);
	assert.match(source, /const current = toConnectorPatches\(bot\.connectors\);\s*\n\s*return \(/);
	assert.match(
		source,
		/res\.reason === "patch-failed" \|\| res\.reason === "aborted-no-record"\s*\n\s*\? \{ ok: false, error: res\.error \}/,
	);
	// And the same wording everywhere a save finds the bot gone.
	assert.equal(source.includes("no longer exists"), false);
	const pure = readFileSync(path.join(root, "web/src/connectors.ts"), "utf8");
	assert.equal(
		pure.includes("no longer exists"),
		false,
		"the old sentence is gone from connectors.ts",
	);
	assert.equal(
		pure.match(/error: BOT_GONE/g)?.length,
		4,
		"the tool, the server, the optimistic commit and the card's enable share it",
	);
});

// ───────────────────────────── the wordless switch's OFF state: 3:1 or more, computed from the stylesheet ─────────────────────────────

/** WCAG 2.x relative luminance of a `#rrggbb` colour. */
function luminance(hex: string): number {
	const [r, g, b] = [1, 3, 5]
		.map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255)
		.map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** The WCAG contrast ratio of two `#rrggbb` colours (1:1 for the same colour, up to 21:1). */
function contrast(first: string, second: string): number {
	const [lighter, darker] = [luminance(first), luminance(second)].sort((a, b) => b - a);
	return (lighter + 0.05) / (darker + 0.05);
}

test("the wordless switch's OFF state keeps 3:1 (computed from app.css): the track's outline against the card and the knob against the track, in light and dark; ON and the 44px target untouched", () => {
	const css = uiCss();
	// The rule the handoff asked for: a 1px border on the bare switch's OFF track, and a knob of its own.
	const rule = /\.switch\.bare:not\(\.on\) \.switch-track \{([^}]*)\}/.exec(css)?.[1];
	assert.ok(rule, "the bare switch's OFF track has its own rule");
	assert.match(rule ?? "", /border: 1px solid var\(--([a-z0-9-]+)\);/);
	const outline = /border: 1px solid var\(--([a-z0-9-]+)\);/.exec(rule ?? "")?.[1];
	assert.ok(outline);
	const knobRule = /\.switch\.bare:not\(\.on\) \.switch-knob \{([^}]*)\}/.exec(css)?.[1];
	assert.match(knobRule ?? "", new RegExp(`background: var\\(--${outline}\\);`));
	// The padding gives the border its pixel: the track stays 32×18 (border-box, as everything), so the knob does not move.
	assert.match(rule ?? "", /padding: 1px;/);
	assert.match(css, /\.switch-track \{[^}]*width: 32px;\s*height: 18px;\s*padding: 2px;/);
	assert.match(css, /\.switch-knob \{[^}]*width: 14px;\s*height: 14px;/);
	// ON is untouched: the bare switch has exactly the two OFF rules above, never one for the ON state.
	const bare = css.match(/\.switch\.bare[^{ ]*/g) ?? [];
	assert.equal(bare.length, 2);
	assert.ok(bare.every((selector) => selector === ".switch.bare:not(.on)"));
	assert.match(css, /\.switch\.on \.switch-track \{\s*background: var\(--ok\);\s*\}/);
	assert.match(css, /\.switch\.on \.switch-knob \{\s*transform: translateX\(14px\);\s*\}/);

	/** A theme's tokens: `--ink-3`, `--line`, `--raised`, `--ok` from its block, every one a `#rrggbb` (what a browser computes). */
	const tokens = (block: RegExp): Record<string, string> => {
		const found = block.exec(css)?.[1] ?? "";
		assert.notEqual(found, "", "the theme's block is in the stylesheet");
		const values: Record<string, string> = {};
		for (const [, name, value] of found.matchAll(/--([a-z0-9-]+): (#[0-9a-f]{6});/g))
			values[name] = value;
		return values;
	};
	const light = tokens(/:root \{([^}]*)\}/);
	const dark = tokens(/:root\[data-theme="dark"\] \{([^}]*)\}/);
	for (const [name, theme] of [
		["light", light],
		["dark", dark],
	] as const) {
		assert.deepEqual(
			Object.keys(theme).filter((key) => ["ink-3", "line", "raised", "ok"].includes(key)).length,
			4,
		);
		// What was weak: the OFF track against the card, the knob against the track.
		assert.ok(
			contrast(theme.line ?? "", theme.raised ?? "") < 1.5,
			`${name}: the plain OFF track alone is weak`,
		);
		// What the rule does: the outline names the control on the card; the knob names the OFF side inside the track.
		const outlineRatio = contrast(theme[outline ?? ""] ?? "", theme.raised ?? "");
		const knobRatio = contrast(theme[outline ?? ""] ?? "", theme.line ?? "");
		assert.ok(
			outlineRatio >= 3,
			`${name}: the OFF track's outline (--${outline}) is ${outlineRatio.toFixed(2)}:1 against the card (--raised)`,
		);
		assert.ok(
			knobRatio >= 3,
			`${name}: the OFF knob (--${outline}) is ${knobRatio.toFixed(2)}:1 against the track's fill (--line)`,
		);
	}
	// The 44px target on a touch screen is for every switch, bare or not.
	assert.match(
		css,
		/@media \(hover: none\), \(max-width: 767px\) \{\s*\.setting-control \.switch,\s*\.setting-control button \{\s*min-height: 44px;/,
	);
});

test("sidebar pill (SSR): 0 connected unchanged, 1 and 4 connected cap at 3 icons (preset logos first, then globe), rail unchanged", async () => {
	await withSsr((ssr) => {
		const none = clean(ssr.renderSidebarFoot({ connectedApps: [] }));
		assert.match(none, /<button type="button" class="ghost connect-pill">Connect apps<\/button>/);
		assert.doesNotMatch(none, /icon-stack/);

		const one = clean(
			ssr.renderSidebarFoot({
				connectedApps: [{ key: "preset:notion", icon: "notion" }],
			}),
		);
		assert.match(one, /class="ghost connect-pill"/);
		assert.match(one, /<span class="icon-stack" aria-hidden="true">/);
		assert.equal([...one.matchAll(/class="connector-icon"/g)].length, 1);
		assert.ok(one.includes(APP_LOGOS.notion.path), "1 connected shows Notion's own logo");
		assert.match(
			one,
			/connect-pill"><span>Connect apps<\/span><span class="icon-stack"/,
			"the words come first, the icons after (as Grok Bot)",
		);

		const four = clean(
			ssr.renderSidebarFoot({
				connectedApps: [
					{ key: "preset:todoist", icon: "todoist" },
					{ key: "preset:notion", icon: "notion" },
					{ key: "server:docs", icon: "globe" },
					{ key: "server:notes", icon: "globe" },
				],
			}),
		);
		const stack =
			/<span>Connect apps<\/span><span class="icon-stack" aria-hidden="true">(.*?)<\/span><\/button>/.exec(
				four,
			)?.[1];
		assert.ok(stack, "4 connected renders an icon stack after Connect apps");
		assert.equal(
			[...stack.matchAll(/<span class="connector-icon" aria-hidden="true">/g)].length,
			3,
			"pill icon stack caps at 3 icons max",
		);
		assert.ok(stack.includes(APP_LOGOS.todoist.path));
		assert.ok(stack.includes(APP_LOGOS.notion.path));
		assert.match(stack, /<svg class="icon"/, "third slot shows custom server globe");

		const rail = clean(
			ssr.renderSidebarFoot({
				rail: true,
				connectedApps: [{ key: "preset:notion", icon: "notion" }],
			}),
		);
		assert.doesNotMatch(rail, /connect-pill|icon-stack/);
	});
});

test("manage (SSR): lists connected catalog apps (own logo, no description, presetView state/tone including reconnect) then hand-added servers; empty only when both are empty", async () => {
	await withSsr((ssr) => {
		// Disconnected presets alone still show the empty state.
		const onlyDisconnected = clean(
			ssr.renderManage({
				servers: [],
				checks: {},
				presets: [TODOIST, NOTION, LINEAR],
				statuses: {},
			}),
		);
		assert.match(onlyDisconnected, /Nothing installed yet\./);

		// Connected preset + hand-added server: preset listed first with its logo, card button, and visible Connected
		// (no description subline, no .ghost button); then hand-added server with Added by you and visible Connected.
		const mixed = shown(
			clean(
				ssr.renderManage({
					servers: [DOCS],
					checks: { "docs@default": CONNECTED },
					presets: [TODOIST, on(NOTION), LINEAR],
					statuses: {},
				}),
			),
		);
		assert.doesNotMatch(mixed, /Nothing installed yet\./);
		const notionIdx = mixed.indexOf('data-app-id="notion"');
		const docsIdx = mixed.indexOf("Added by you");
		assert.ok(notionIdx >= 0, "connected Notion preset is listed in Manage");
		assert.ok(docsIdx > notionIdx, "catalog apps appear before hand-added servers");
		assert.ok(mixed.includes(APP_LOGOS.notion.path), "Notion renders its own logo in Manage");
		assert.doesNotMatch(
			mixed,
			/Find and read pages in your workspace\./,
			"Manage catalog row omits description subline",
		);
		assert.match(
			mixed,
			/data-app-id="notion"[\s\S]*?<span class="connector-icon big" aria-hidden="true">[\s\S]*?<button type="button" class="connect-row-card" aria-label="Notion, Connected"><span class="connect-row-name">Notion<\/span><\/button><\/span><span class="connect-row-end"><span class="connect-state connected">Connected<\/span><\/span>/,
		);
		assert.match(
			mixed,
			/<button type="button" class="connect-row-card" aria-label="Docs, Connected"><span class="connect-row-name">Docs<\/span><\/button><span class="connect-row-origin">Added by you<\/span><\/span><span class="connect-row-end"><span class="connect-state connected">Connected<\/span><\/span>/,
		);
		assert.doesNotMatch(mixed, /class="ghost|sr-only/);
		assert.equal([...mixed.matchAll(/<button\b/g)].length, 2, "one button per Manage row");
		assert.doesNotMatch(mixed, /data-app-id="todoist"|data-app-id="linear"/);

		// Reconnect preset: connected: true with reconnect status still appears in Manage with its reconnect sentence visibly.
		const reconnect = shown(
			clean(
				ssr.renderManage({
					servers: [],
					checks: {},
					presets: [on(NOTION)],
					statuses: { pi: [{ server: "app-notion", account: "default", state: "reconnect" }] },
				}),
			),
		);
		assert.doesNotMatch(reconnect, /Nothing installed yet\./);
		assert.match(
			reconnect,
			/data-app-id="notion"[\s\S]*?aria-label="Notion, Notion needs you to sign in again\."[\s\S]*?<span class="connect-state needs-credential">Notion needs you to sign in again\.<\/span>/,
		);
		assert.doesNotMatch(reconnect, /class="ghost/);

		// Unavailable preset: visible unavailable sentence and accessible name includes state words.
		const unavailable = shown(
			clean(
				ssr.renderManage({
					servers: [],
					checks: {},
					presets: [on(NOTION)],
					statuses: { pi: [{ server: "app-notion", account: "default", state: "unavailable" }] },
				}),
			),
		);
		assert.match(
			unavailable,
			/data-app-id="notion"[\s\S]*?aria-label="Notion, We couldn't reach Notion\. Try again in a moment\."[\s\S]*?<span class="connect-state unavailable">We couldn't reach Notion\. Try again in a moment\.<\/span>/,
		);
	});
});

test("connectedIcons (pure): preset logos first, then custom globes, matching connectedCount", () => {
	assert.deepEqual(connectedIcons([], {}), []);
	const reconnectStatus: Record<string, ConnectorStatusInfo[]> = {
		pi: [{ server: "app-linear", account: "default", state: "reconnect" }],
	};
	const notes = server({ name: "notes" });
	const icons = connectedIcons(
		[DOCS, notes],
		{
			"docs@default": CONNECTED,
			"notes@default": { state: "needs-credential" },
		},
		[TODOIST, on(NOTION), on(LINEAR)],
		reconnectStatus,
	);
	assert.deepEqual(icons, [
		{ key: "preset:notion", icon: "notion" },
		{ key: "server:docs", icon: "globe" },
	]);
	assert.equal(
		icons.length,
		connectedCount(
			[DOCS, notes],
			{ "docs@default": CONNECTED, "notes@default": { state: "needs-credential" } },
			[TODOIST, on(NOTION), on(LINEAR)],
			reconnectStatus,
		),
	);
});

test("preset rows (SSR): plain Connected/Not connected are sr-only with no description, while reconnect shows its sentence visibly", async () => {
	await withSsr((ssr) => {
		const open = () => {};
		const connectedHtml = shown(clean(ssr.renderRows({ presets: [on(NOTION)], onOpen: open })));
		assert.doesNotMatch(connectedHtml, /connect-row-origin/);
		assert.match(
			connectedHtml,
			/<span class="connect-state connected sr-only">Connected<\/span><button type="button" class="ghost small" aria-label="Disconnect Notion">Disconnect<\/button>/,
		);
		const reconnectHtml = shown(
			clean(
				ssr.renderRows({
					presets: [on(TODOIST)],
					statuses: { pi: [{ server: "app-todoist", account: "default", state: "reconnect" }] },
					onOpen: open,
				}),
			),
		);
		assert.match(
			reconnectHtml,
			/<li class="connect-row preset has-state" data-app-id="todoist">[\s\S]*?<span class="connect-state needs-credential">Todoist needs you to sign in again\.<\/span>/,
		);
		assert.doesNotMatch(reconnectHtml, /connect-state[^"]*sr-only/);
	});
});

test("list view with searchInHead (SSR + CSS): renders title in .connect-top without #connect-search inside ListView, and sticky CSS sets scroll-padding-top", async () => {
	await withSsr((ssr) => {
		const html = clean(
			ssr.renderList({
				searchInHead: true,
				presets: PRESETS,
				servers: [DOCS],
				checks: { "docs@default": CONNECTED },
			}),
		);
		assert.match(
			html,
			/<div class="connect-top"><h2 id="connect-apps-title">Connect apps<\/h2><button type="button" class="connected-summary">/,
		);
		assert.doesNotMatch(html, /id="connect-search"|placeholder="Search apps"/);
	});
	const css = uiCss();
	assert.match(css, /\.connect-apps \{[^}]*scroll-padding-top: 84px;/);
	assert.match(css, /\.connect-apps \.connect-head \{[^}]*position: sticky;/);
	assert.match(css, /\.connect-apps \.connect-head \{[^}]*background: var\(--raised\);/);
	assert.doesNotMatch(css, /:has\(/, "rows use has-state class instead of :has()");
});

test("mergeConnectedApps & connectedAppsReducer (pure): reopening before probes settle preserves known globes; late startup is ignored; sign-out resets", () => {
	// Reopening the dialog: servers loaded, checks still undefined or checking.
	const notes = server({ name: "notes" });
	const pending = pendingConnectedKeys([DOCS, notes], {
		"docs@default": { state: "checking" },
		// notes@default is undefined (probe not started/resolved yet)
	});
	assert.deepEqual(pending, ["server:docs", "server:notes"]);

	const previous = [
		{ key: "preset:notion", icon: "notion" as const },
		{ key: "server:docs", icon: "globe" as const },
	];
	// Reopening before probes settle: Notion stays (or updates from presets), docs stays via pendingServerKeys;
	// notes was never connected so it stays absent.
	assert.deepEqual(
		mergeConnectedApps(previous, {
			icons: [{ key: "preset:notion", icon: "notion" }],
			pendingServerKeys: pending,
		}),
		[
			{ key: "preset:notion", icon: "notion" },
			{ key: "server:docs", icon: "globe" },
		],
	);

	// Once docs settles as needs-credential, docs is no longer in pendingServerKeys -> dropped immediately.
	assert.deepEqual(
		mergeConnectedApps(previous, {
			icons: [{ key: "preset:notion", icon: "notion" }],
			pendingServerKeys: ["server:notes"],
		}),
		[{ key: "preset:notion", icon: "notion" }],
	);

	// App reducer lifecycle: startup -> dialog lift -> late startup ignored -> sign-out reset -> fresh startup.
	let state = connectedAppsReducer(CONNECTED_APPS_START, {
		type: "startup",
		presets: [on(NOTION), TODOIST],
		statuses: {},
	});
	assert.equal(state.lifted, false);
	assert.deepEqual(state.icons, [{ key: "preset:notion", icon: "notion" }]);

	state = connectedAppsReducer(state, {
		type: "dialog",
		snapshot: {
			icons: [
				{ key: "preset:notion", icon: "notion" },
				{ key: "server:docs", icon: "globe" },
			],
			pendingServerKeys: [],
		},
	});
	assert.equal(state.lifted, true);
	assert.deepEqual(state.icons, [
		{ key: "preset:notion", icon: "notion" },
		{ key: "server:docs", icon: "globe" },
	]);

	// Reopening before probes finish preserves server:docs.
	state = connectedAppsReducer(state, {
		type: "dialog",
		snapshot: {
			icons: [{ key: "preset:notion", icon: "notion" }],
			pendingServerKeys: ["server:docs"],
		},
	});
	assert.deepEqual(state.icons, [
		{ key: "preset:notion", icon: "notion" },
		{ key: "server:docs", icon: "globe" },
	]);

	// Late startup response arriving after dialog lifted must NOT clobber server:docs.
	state = connectedAppsReducer(state, {
		type: "startup",
		presets: [on(NOTION)],
		statuses: {},
	});
	assert.deepEqual(state.icons, [
		{ key: "preset:notion", icon: "notion" },
		{ key: "server:docs", icon: "globe" },
	]);

	// Sign-out resets both icons and lifted flag so next session's startup works.
	state = connectedAppsReducer(state, { type: "sign-out" });
	assert.deepEqual(state, CONNECTED_APPS_START);
	state = connectedAppsReducer(state, {
		type: "startup",
		presets: [on(TODOIST)],
		statuses: {},
	});
	assert.deepEqual(state.icons, [{ key: "preset:todoist", icon: "todoist" }]);
});

test("startup merge with remembered servers (pure): keeps listed, drops removed, presets authoritative", () => {
	const notes = server({ name: "notes" });
	// Preset + remembered hand-added servers: keeps docs & notes when both are in servers, drops "gone" when absent.
	const mixed = connectedAppsReducer(CONNECTED_APPS_START, {
		type: "startup",
		presets: [on(NOTION), TODOIST],
		statuses: {},
		servers: [DOCS, notes],
		rememberedServerKeys: ["server:docs", "server:gone", "server:notes"],
	});
	assert.deepEqual(mixed.icons, [
		{ key: "preset:notion", icon: "notion" },
		{ key: "server:docs", icon: "globe" },
		{ key: "server:notes", icon: "globe" },
	]);

	// Presets remain authoritative from server (disconnected/reconnect preset is not shown even if anything changed).
	const presetReconnect = connectedAppsReducer(CONNECTED_APPS_START, {
		type: "startup",
		presets: [on(NOTION), TODOIST],
		statuses: { pi: [{ server: "app-notion", account: "default", state: "reconnect" }] },
		servers: [DOCS],
		rememberedServerKeys: ["server:docs"],
	});
	assert.deepEqual(presetReconnect.icons, [{ key: "server:docs", icon: "globe" }]);
});

test("dialog before startup (pure): remembered globes still pending are kept, removed or settled ones are not", () => {
	// An app sign-in coming back opens the dialog on mount, so its first lift can arrive before startup's list.
	const state = connectedAppsReducer(CONNECTED_APPS_START, {
		type: "dialog",
		snapshot: {
			icons: [{ key: "preset:notion", icon: "notion" }],
			pendingServerKeys: ["server:docs", "server:notes"],
		},
		rememberedServerKeys: ["server:docs", "server:gone", "server:docs"],
	});
	assert.equal(state.lifted, true);
	assert.deepEqual(state.icons, [
		{ key: "preset:notion", icon: "notion" },
		{ key: "server:docs", icon: "globe" },
	]);

	// Once lifted, the remembered list no longer applies: the previous icons are the truth.
	const settled = connectedAppsReducer(state, {
		type: "dialog",
		snapshot: {
			icons: [{ key: "preset:notion", icon: "notion" }],
			pendingServerKeys: ["server:notes"],
		},
		rememberedServerKeys: ["server:notes"],
	});
	assert.deepEqual(settled.icons, [{ key: "preset:notion", icon: "notion" }]);
});

test("remembered server storage (pure): stores server:<name> keys only, ignores corrupt/blocked storage, clears on sign-out", () => {
	const bag = new Map<string, string>();
	const store = {
		getItem: (key: string) => bag.get(key) ?? null,
		setItem: (key: string, value: string) => {
			bag.set(key, value);
		},
		removeItem: (key: string) => {
			bag.delete(key);
		},
	};
	assert.deepEqual(loadRememberedServers(store), []);

	saveRememberedServers(
		[
			{ key: "preset:notion", icon: "notion" },
			{ key: "server:docs", icon: "globe" },
			{ key: "server:notes", icon: "globe" },
		],
		store,
	);
	assert.equal(bag.get(REMEMBERED_SERVERS_KEY), '["server:docs","server:notes"]');
	assert.deepEqual(loadRememberedServers(store), ["server:docs", "server:notes"]);

	// Corrupt JSON, non-arrays, non-server entries -> ignored safely.
	assert.deepEqual(parseRememberedServers("{not-json"), []);
	assert.deepEqual(parseRememberedServers('{"a":1}'), []);
	assert.deepEqual(parseRememberedServers('["preset:notion", 42, "server:", "server:docs"]'), [
		"server:docs",
	]);
	bag.set(REMEMBERED_SERVERS_KEY, "{corrupt");
	assert.deepEqual(loadRememberedServers(store), []);

	// Blocked storage throws -> ignored safely.
	const blocked = {
		getItem: () => {
			throw new Error("blocked");
		},
		setItem: () => {
			throw new Error("blocked");
		},
		removeItem: () => {
			throw new Error("blocked");
		},
	};
	assert.deepEqual(loadRememberedServers(blocked), []);
	assert.doesNotThrow(() =>
		saveRememberedServers([{ key: "server:docs", icon: "globe" }], blocked),
	);
	assert.doesNotThrow(() => clearRememberedServers(blocked));

	// Sign-out / empty clear removes the stored key.
	bag.set(REMEMBERED_SERVERS_KEY, '["server:docs"]');
	clearRememberedServers(store);
	assert.equal(bag.has(REMEMBERED_SERVERS_KEY), false);
	saveRememberedServers([{ key: "server:docs", icon: "globe" }], store);
	saveRememberedServers([{ key: "preset:notion", icon: "notion" }], store);
	assert.equal(bag.has(REMEMBERED_SERVERS_KEY), false);
});

test("sidebar pill hover/focus fan (SSR + CSS): transform + transition rules on .connect-pill icons, no layout margin change on hover, reduced-motion override present", async () => {
	await withSsr((ssr) => {
		const three = clean(
			ssr.renderSidebarFoot({
				connectedApps: [
					{ key: "preset:todoist", icon: "todoist" },
					{ key: "preset:notion", icon: "notion" },
					{ key: "server:docs", icon: "globe" },
				],
			}),
		);
		assert.match(
			three,
			/<button type="button" class="ghost connect-pill"><span>Connect apps<\/span><span class="icon-stack" aria-hidden="true">/,
		);
		assert.equal([...three.matchAll(/class="connector-icon"/g)].length, 3);
	});

	const css = uiCss();
	assert.doesNotMatch(css, /:has\(/, "no :has() anywhere in app.css");

	// Base transition on the pill's stacked icons (transform only, short ease-out).
	assert.match(
		css,
		/\.connect-pill \.icon-stack \.connector-icon\s*\{[^}]*transition:\s*transform\s+(?:180|190|200|210|220)ms\s+(?:var\(--ease\)|ease-out)/,
		"pill icons declare a transform transition",
	);

	// Hover + focus-visible fan rules use transform (translate + rotate) and never alter layout margins.
	const fanMatches = [
		...css.matchAll(
			/\.connect-pill:is\(:hover,\s*:focus-visible\)\s+\.icon-stack\s+\.connector-icon[^{]*\{([^}]*)\}/g,
		),
	];
	assert.ok(fanMatches.length >= 3, "fan rules exist for the icons on hover and focus-visible");
	for (const match of fanMatches) {
		const body = match[1] ?? "";
		assert.match(body, /transform:/, "fan rule uses transform");
		assert.doesNotMatch(body, /margin(?:-left)?\s*:/, "fan rule must not change layout margins");
	}
	assert.ok(
		fanMatches.some(
			(match) => /translate/.test(match[1] ?? "") && /rotate\(-/.test(match[1] ?? ""),
		),
		"at least one icon spreads and tilts negatively",
	);
	assert.ok(
		fanMatches.some(
			(match) => /translate/.test(match[1] ?? "") && /rotate\([^-\s0]/.test(match[1] ?? ""),
		),
		"at least one icon spreads and tilts positively",
	);

	// Reduced-motion override resets transform to none inside @media (prefers-reduced-motion: reduce).
	const reducedBlocks = [
		...css.matchAll(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/g),
	].map((m) => m[1] ?? "");
	assert.ok(
		reducedBlocks.some((block) =>
			/\.connect-pill:is\(:hover,\s*:focus-visible\)\s+\.icon-stack\s+\.connector-icon:nth-child\(n\)\s*\{[^}]*transform:\s*none;/.test(
				block,
			),
		),
		"reduced-motion block resets pill icon transform to none",
	);
});

test("manage two-column grid and stretched clickable card (SSR + CSS): Installed renders ul.connect-rows.manage in DOM reading order with one card button per row, CSS sets 2-column grid, ::after stretch, and :focus-visible ring", async () => {
	await withSsr((ssr) => {
		const html = clean(
			ssr.renderManage({
				presets: [
					on(NOTION),
					on({
						...TODOIST,
						label: "Todoist with a remarkably long application name that should truncate",
					}),
				],
				servers: [
					server({ name: "extremely-long-custom-connector-server-name-for-ellipsis-check" }),
				],
				checks: {
					"extremely-long-custom-connector-server-name-for-ellipsis-check@default": CONNECTED,
				},
			}),
		);
		assert.match(html, /<h4 class="connect-section" id="connect-installed">Installed<\/h4>/);
		assert.match(html, /<ul class="connect-rows manage" aria-labelledby="connect-installed">/);
		const items = [...html.matchAll(/<li class="connect-row[^"]*"[^>]*>/g)];
		assert.equal(
			items.length,
			3,
			"odd count renders three list items inside ul.connect-rows.manage",
		);
		assert.equal(
			[...html.matchAll(/<button\b/g)].length,
			3,
			"Manage rows render exactly one button per row",
		);
		assert.doesNotMatch(
			html,
			/class="ghost|sr-only/,
			"Manage rows have no .ghost button or sr-only state",
		);
		assert.equal(
			[...html.matchAll(/<span class="connect-state connected">Connected<\/span>/g)].length,
			3,
			"every connected Manage row shows visible Connected",
		);
		const notionPos = html.indexOf('data-app-id="notion"');
		const todoistPos = html.indexOf('data-app-id="todoist"');
		const customPos = html.indexOf("Added by you");
		assert.ok(
			notionPos >= 0 && todoistPos > notionPos && customPos > todoistPos,
			"DOM order matches reading order",
		);
		assert.match(clean(ssr.renderManage()), /Nothing installed yet\./);
	});
	const css = uiCss();
	assert.match(
		css,
		/\.connect-apps\.sub \.connect-rows\.manage\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fill,\s*minmax\(min\(100%,\s*400px\),\s*1fr\)\);/,
	);
	assert.match(
		css,
		/\.connect-apps\.sub \.connect-rows\.manage \.connect-row\s*\{[^}]*position:\s*relative;/,
	);
	assert.match(css, /\.connect-row-card\s*\{[^}]*cursor:\s*pointer;/);
	assert.match(css, /\.connect-row-card:focus-visible\s*\{\s*outline:\s*none;\s*\}/);
	assert.match(
		css,
		/\.connect-row-card::after\s*\{[^}]*content:\s*"";[^}]*position:\s*absolute;[^}]*inset:\s*0;[^}]*border-radius:\s*10px;[^}]*cursor:\s*pointer;/,
	);
	assert.match(
		css,
		/\.connect-row-card:focus-visible::after\s*\{[^}]*outline:\s*2px solid var\(--ink-3\);[^}]*outline-offset:\s*2px;/,
	);
	assert.match(
		css,
		/\.connect-row-end button\.ghost:hover:not\(:disabled\)\s*\{/,
		"list buttons keep their hover tint rule",
	);
	assert.match(
		css,
		/@media \(hover: none\), \(max-width: 767px\)[\s\S]*?\.connect-apps button\.connect-row-card\s*\{\s*min-height:\s*0;\s*\}/,
	);
	assert.match(
		css,
		/@media \(hover: none\), \(max-width: 767px\)[\s\S]*?\.connect-apps\.sub \.connect-rows\.manage\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/,
	);
	assert.match(
		css,
		/\.connect-apps\.sub \.connect-rows\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/,
		"other sub-screens stay one column",
	);
	assert.doesNotMatch(css, /:has\(/);
});

test("cards background on hover and heading outline (CSS + SSR): transparent .connect-row at rest, @media (hover: hover) + :focus-within, reduced motion, and outline: none on programmatic tabindex=-1 headings", async () => {
	const css = uiCss();
	assert.match(
		css,
		/\.connect-row\s*\{[^}]*background:\s*transparent;[^}]*transition:\s*background-color\s+120ms\s+var\(--ease\);/,
	);
	assert.doesNotMatch(
		css,
		/\.connect-row\s*\{[^}]*background:\s*var\(--sunken\);/,
		".connect-row has no background at rest",
	);
	assert.match(
		css,
		/@media \(hover: hover\)\s*\{\s*\.connect-row:hover\s*\{\s*background:\s*color-mix\(in srgb, var\(--raised\) 92%, var\(--ink\)\);\s*\}\s*\}/,
	);
	assert.match(
		css,
		/\.connect-row:focus-within\s*\{\s*background:\s*color-mix\(in srgb, var\(--raised\) 92%, var\(--ink\)\);\s*\}/,
	);
	assert.match(css, /\.connector-icon\s*\{[^}]*background:\s*var\(--canvas\);/);
	const reduced = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
	assert.match(reduced, /\.connect-row\s*\{\s*transition:\s*none;\s*\}/);
	assert.match(
		css,
		/\.connect-apps \.connect-subtitle\[tabindex="-1"\]:focus,\s*\.connect-apps \.connect-app-name\[tabindex="-1"\]:focus\s*\{\s*outline:\s*none;\s*\}/,
	);
	// SSR check: the four screen-landing headings still carry tabindex="-1" with their expected classes.
	await withSsr((ssr) => {
		assert.match(
			clean(ssr.renderManage()),
			/<h3 class="connect-subtitle" id="connect-manage-title" tabindex="-1">Manage plugins and skills<\/h3>/,
		);
		assert.match(
			clean(ssr.renderDetail({})),
			/<h3 class="connect-app-name" tabindex="-1">Docs<\/h3>/,
		);
	});
});

// ───────────────────────────── slice 2: app tool permissions ─────────────────────────────

test("defaultConnectorTools: reads start 'read' and writes start 'off' (pure)", () => {
	assert.deepEqual(
		defaultConnectorTools({
			read: [{ name: "find-tasks" }, { name: "find-projects" }],
			write: [{ name: "add-tasks" }, { name: "complete-tasks" }],
		}),
		{
			"find-tasks": "read",
			"find-projects": "read",
			"add-tasks": "off",
			"complete-tasks": "off",
		},
	);
	assert.deepEqual(defaultConnectorTools(undefined), {});
});

test("toggleToolGroupMode and commitOptimisticBotConnectors: PATCH body, optimistic apply, rollback + error on failure, 401 signs out", async () => {
	const baseBot: BotInfo = {
		slug: "pi",
		name: "Pi",
		role: "r",
		busy: false,
		failed: false,
		lastActivityAt: 0,
		preview: "",
		hosts: [],
		hostsSource: "global",
		sandboxed: true,
		primary: true,
		pinned: false,
		pinnedAt: null,
		hidden: false,
		nextRun: null,
		connectors: [
			{
				server: "app-todoist",
				account: "default",
				tools: { "find-tasks": "read", "add-tasks": "off", "complete-tasks": "off" },
				status: "ready",
			},
			{
				server: "notes",
				account: "work",
				tools: { read_notes: "read" },
				status: "ready",
			},
		],
	};

	const catalog = {
		read: [{ name: "find-tasks" }],
		write: [{ name: "add-tasks" }, { name: "complete-tasks" }],
	};

	// Pure group toggle sets all writes to "write" or "off" without touching other servers or mutating input.
	const initial = toConnectorPatches(baseBot.connectors);
	const allWritesOn = toggleToolGroupMode(initial, "app-todoist", catalog.write, "write", true);
	assert.deepEqual(allWritesOn[0]?.tools, {
		"find-tasks": "read",
		"add-tasks": "write",
		"complete-tasks": "write",
	});
	assert.equal(initial[0]?.tools?.["add-tasks"], "off", "input list is not mutated");
	assert.deepEqual(allWritesOn[1], {
		server: "notes",
		account: "work",
		tools: { read_notes: "read" },
	});

	const allReadsOff = toggleToolGroupMode(allWritesOn, "app-todoist", catalog.read, "read", false);
	assert.deepEqual(allReadsOff[0]?.tools, {
		"find-tasks": "off",
		"add-tasks": "write",
		"complete-tasks": "write",
	});

	// Optimistic commit applies immediately BEFORE PATCH resolves, then updates via onChanged on success.
	{
		let uiState = toConnectorPatches(baseBot.connectors);
		let rollbacks = 0;
		let refreshed = 0;
		const sent: BotConnectorPatch[][] = [];
		const pending = controlled<{ bot: BotInfo }>();
		const commitPromise = commitOptimisticBotConnectors({
			slug: "pi",
			current: uiState,
			build: (list) => toggleToolMode(list, "app-todoist", "add-tasks", "write", true),
			applyOptimistic: (next) => {
				uiState = next;
			},
			rollback: () => {
				rollbacks += 1;
				uiState = toConnectorPatches(baseBot.connectors);
			},
			readBot: async () => baseBot,
			patchBot: async (_slug, change) => {
				sent.push(change.connectors);
				return pending.promise;
			},
			onChanged: (updated) => {
				uiState = toConnectorPatches(updated.connectors);
			},
			onUnauthorized: () => assert.fail("unexpected unauthorized"),
			refreshServers: async () => {
				refreshed += 1;
			},
		});
		// Immediately optimistic before readBot/patchBot settle.
		assert.equal(uiState[0]?.tools?.["add-tasks"], "write");
		assert.equal(rollbacks, 0);

		const notesConnector = baseBot.connectors?.[1];
		assert.ok(notesConnector);
		const updatedBot: BotInfo = {
			...baseBot,
			connectors: [
				{
					server: "app-todoist",
					account: "default",
					tools: { "find-tasks": "read", "add-tasks": "write", "complete-tasks": "off" },
					status: "ready",
				},
				notesConnector,
			],
		};
		pending.resolve({ bot: updatedBot });
		const res = await commitPromise;
		assert.deepEqual(res, { ok: true });
		assert.equal(rollbacks, 0);
		assert.equal(refreshed, 1);
		assert.deepEqual(sent, [
			[
				{
					server: "app-todoist",
					tools: { "find-tasks": "read", "add-tasks": "write", "complete-tasks": "off" },
				},
				{ server: "notes", account: "work", tools: { read_notes: "read" } },
			],
		]);
		assert.equal(uiState[0]?.tools?.["add-tasks"], "write");
	}

	// Refused PATCH rolls back optimistic state and returns inline error message.
	{
		let uiState = toConnectorPatches(baseBot.connectors);
		let rollbacks = 0;
		const res = await commitOptimisticBotConnectors({
			slug: "pi",
			current: uiState,
			build: (list) => toggleServerConnector(list, "app-todoist", false),
			applyOptimistic: (next) => {
				uiState = next;
			},
			rollback: () => {
				rollbacks += 1;
				uiState = toConnectorPatches(baseBot.connectors);
			},
			readBot: async () => baseBot,
			patchBot: async () => {
				throw new ApiError(502, "server refused the update");
			},
			onChanged: () => assert.fail("must not call onChanged on failure"),
			onUnauthorized: () => assert.fail("502 is not 401"),
		});
		assert.deepEqual(res, { ok: false, error: "server refused the update" });
		assert.equal(rollbacks, 1);
		assert.equal(
			uiState.some((one) => one.server === "app-todoist"),
			true,
			"rolled back",
		);
	}

	// Gone bot or 401 during readBot rolls back too.
	{
		let rollbacks = 0;
		let signedOut = 0;
		const gone = await commitOptimisticBotConnectors({
			slug: "pi",
			current: [],
			build: (list) => toggleServerConnector(list, "app-todoist", true, catalog),
			applyOptimistic: () => {},
			rollback: () => {
				rollbacks += 1;
			},
			readBot: async () => undefined,
			patchBot: async () => assert.fail("no PATCH when bot is gone"),
			onChanged: () => assert.fail("no onChanged"),
			onUnauthorized: () => assert.fail("no 401"),
		});
		assert.deepEqual(gone, { ok: false, error: BOT_GONE });
		assert.equal(rollbacks, 1);

		const unauth = await commitOptimisticBotConnectors({
			slug: "pi",
			current: [],
			build: (list) => toggleServerConnector(list, "app-todoist", true, catalog),
			applyOptimistic: () => {},
			rollback: () => {
				rollbacks += 1;
			},
			readBot: async () => {
				throw new UnauthorizedError();
			},
			patchBot: async () => assert.fail("no PATCH"),
			onChanged: () => assert.fail("no onChanged"),
			onUnauthorized: () => {
				signedOut += 1;
			},
		});
		assert.deepEqual(unauth, { ok: false });
		assert.equal(rollbacks, 2);
		assert.equal(signedOut, 1);
	}

	// (a) readBot returns an extra connector not in the local copy -> PATCH body keeps it.
	{
		const staleLocal = toConnectorPatches([baseBot.connectors?.[0] as BotConnectorInfo]);
		const sent: BotConnectorPatch[][] = [];
		const res = await commitOptimisticBotConnectors({
			slug: "pi",
			current: staleLocal,
			build: (list) => toggleToolMode(list, "app-todoist", "add-tasks", "write", true),
			applyOptimistic: () => {},
			rollback: () => assert.fail("no rollback on success"),
			readBot: async () => baseBot,
			patchBot: async (_slug, change) => {
				sent.push(change.connectors);
				return { bot: baseBot };
			},
			onChanged: () => {},
			onUnauthorized: () => assert.fail("no 401"),
		});
		assert.deepEqual(res, { ok: true });
		assert.deepEqual(sent, [
			[
				{
					server: "app-todoist",
					tools: { "find-tasks": "read", "add-tasks": "write", "complete-tasks": "off" },
				},
				{ server: "notes", account: "work", tools: { read_notes: "read" } },
			],
		]);
	}

	// (b) patchBot throws 401 -> rollback + unauthorized path.
	{
		let uiState = toConnectorPatches(baseBot.connectors);
		let rollbacks = 0;
		let signedOut = 0;
		const res = await commitOptimisticBotConnectors({
			slug: "pi",
			current: uiState,
			build: (list) => toggleToolMode(list, "app-todoist", "add-tasks", "write", true),
			applyOptimistic: (next) => {
				uiState = next;
			},
			rollback: () => {
				rollbacks += 1;
				uiState = toConnectorPatches(baseBot.connectors);
			},
			readBot: async () => baseBot,
			patchBot: async () => {
				throw new UnauthorizedError();
			},
			onChanged: () => assert.fail("must not call onChanged on 401"),
			onUnauthorized: () => {
				signedOut += 1;
			},
		});
		assert.deepEqual(res, { ok: false });
		assert.equal(rollbacks, 1);
		assert.equal(signedOut, 1);
		assert.equal(uiState[0]?.tools?.["add-tasks"], "off", "rolled back to initial state");
	}
});

test("AppDetail Tool permissions card (SSR): connected vs not connected, bot vs picker, groups, Mixed vs common level, Linear read-only & stored write, disabled state", async () => {
	const makeBot = (overrides: Partial<BotInfo> = {}): BotInfo => ({
		slug: "pi",
		name: "Pi",
		role: "r",
		busy: false,
		failed: false,
		lastActivityAt: 0,
		preview: "",
		hosts: [],
		hostsSource: "global",
		sandboxed: true,
		primary: true,
		pinned: false,
		pinnedAt: null,
		hidden: false,
		nextRun: null,
		connectors: [],
		...overrides,
	});
	const primaryBot = makeBot({
		connectors: [
			{
				server: "app-todoist",
				account: "default",
				tools: {
					"find-tasks": "read",
					"find-projects": "off",
					"add-tasks": "write",
					"complete-tasks": "off",
				},
				status: "ready",
			},
			{
				server: "app-linear",
				account: "default",
				tools: { "list-issues": "read", "get-issue": "read" },
				status: "ready",
			},
		],
	});
	const secondaryBot = makeBot({
		slug: "helper",
		name: "Helper",
		primary: false,
		connectors: [],
	});
	const todoistCatalog = {
		read: [{ name: "find-tasks", description: "Search tasks." }, { name: "find-projects" }],
		write: [{ name: "add-tasks", description: "Create a task." }, { name: "complete-tasks" }],
	};
	const linearCatalog = {
		read: [{ name: "list-issues" }, { name: "get-issue" }],
		write: [],
	};

	await withSsr((ssr) => {
		const render = (preset: ConnectorPresetInfo, extra: Record<string, unknown> = {}) =>
			shown(clean(ssr.renderApp({ preset, view: presetView(preset), ...extra })));

		// 1. Not connected: NO Tool permissions card, Read tools shown as before.
		const notConnected = render(
			{ ...TODOIST, readTools: ["find-tasks", "find-projects"] },
			{ openBot: primaryBot },
		);
		assert.doesNotMatch(notConnected, /Tool permissions/);
		assert.match(notConnected, /<h4 id="app-tools-todoist">Read tools<\/h4>/);

		// 2. Connected with openBot: Tool permissions card after Accounts, before Information; Read tools NOT duplicated.
		const connectedCollapsed = render(
			on({ ...TODOIST, readTools: ["find-tasks", "find-projects"] }),
			{
				catalog: todoistCatalog,
				openBot: primaryBot,
			},
		);
		assert.match(
			connectedCollapsed,
			/<h4 id="app-tool-permissions-todoist">Tool permissions<\/h4>/,
		);
		assert.doesNotMatch(connectedCollapsed, /Read tools/);
		assert.doesNotMatch(connectedCollapsed, /<select/);
		const accountsIdx = connectedCollapsed.indexOf('id="app-accounts-todoist"');
		const permIdx = connectedCollapsed.indexOf('id="app-tool-permissions-todoist"');
		const infoIdx = connectedCollapsed.indexOf('id="app-info-todoist"');
		assert.ok(accountsIdx > 0 && permIdx > accountsIdx && infoIdx > permIdx);
		// Information Tools row shows live catalog counts.
		assert.match(connectedCollapsed, /<dt>Tools<\/dt><dd>2 read · 2 write<\/dd>/);
		// "Use with Pi" switch stays a switch and is ON.
		assert.match(
			connectedCollapsed,
			/role="switch" class="switch on bare" aria-checked="true" aria-label="Use with Pi"/,
		);
		// Collapsed by default with Grok group labels ("Reads 2", "Writes 2") and quiet "Mixed" group menus.
		assert.match(connectedCollapsed, /aria-expanded="false"[^>]*>.*?Reads 2<\/button>/);
		assert.match(connectedCollapsed, /aria-expanded="false"[^>]*>.*?Writes 2<\/button>/);
		assert.equal(
			(connectedCollapsed.match(/class="perm-mode-btn quiet"[^>]*>.*?Mixed/g) ?? []).length,
			2,
		);
		assert.match(
			connectedCollapsed,
			/Always allow runs without asking\. Needs approval asks you each time\. Blocked hides the tool from the bot\./,
		);
		// No per-tool rows rendered while collapsed.
		assert.doesNotMatch(connectedCollapsed, /find-tasks|add-tasks/);

		// 3. Expanded groups: per-tool level menus show current level, full description, single hint line.
		const expanded = render(on(TODOIST), {
			catalog: todoistCatalog,
			openBot: primaryBot,
			initialOpenGroups: { read: true, write: true },
		});
		assert.match(expanded, /aria-expanded="true"[^>]*>.*?Reads 2<\/button>/);
		assert.match(expanded, /aria-expanded="true"[^>]*>.*?Writes 2<\/button>/);
		assert.match(expanded, /<span id="[^"]+" class="tool-name">Find tasks<\/span>/);
		assert.match(expanded, /class="tool-text">Search tasks\.<\/span>/);
		assert.match(expanded, /class="perm-mode-btn quiet"[^>]*>.*?Always allow/);
		assert.match(expanded, /class="perm-mode-btn quiet"[^>]*>.*?Needs approval/);
		assert.match(expanded, /class="perm-mode-btn quiet"[^>]*>.*?Blocked/);

		// 4. No openBot: renders a bot picker defaulting to primary bot (Pi), listing all bots.
		const picker = render(on(TODOIST), {
			catalog: todoistCatalog,
			bots: [secondaryBot, primaryBot],
		});
		assert.match(picker, /<select id="app-bot-pick-todoist"/);
		assert.match(picker, /<option value="pi" selected="">Pi<\/option>/);
		assert.match(picker, /<option value="helper">Helper<\/option>/);
		assert.match(picker, /aria-label="Use with Pi"/);

		// 5. App OFF for the bot: "Use with Helper" is false, group and tool level menus are disabled and show Blocked.
		const appOff = render(on(TODOIST), {
			catalog: todoistCatalog,
			openBot: secondaryBot,
			initialOpenGroups: { read: true, write: true },
		});
		assert.match(
			appOff,
			/role="switch" class="switch bare" aria-checked="false" aria-label="Use with Helper"/,
		);
		assert.match(appOff, /Reads 2/);
		assert.match(appOff, /Writes 2/);
		assert.equal(
			(appOff.match(/class="perm-mode-btn quiet"[^>]*disabled=""[^>]*>.*?Blocked/g) ?? []).length,
			6,
		);

		// 6. Linear (allowWrite: false / read-only): NO Writes group at all; uniform Always allow shows on Reads 2.
		const linear = render(on(LINEAR), {
			catalog: linearCatalog,
			openBot: primaryBot,
			initialOpenGroups: { read: true, write: true },
		});
		assert.match(linear, /Reads 2/);
		assert.doesNotMatch(linear, /Writes/);
		assert.equal(
			(linear.match(/class="perm-mode-btn quiet"[^>]*>.*?Always allow/g) ?? []).length,
			3,
		);

		// 6b. Linear with stored `write` on one tool: group shows Mixed, stored tool shows Needs approval.
		const linearWithStoredWrite = makeBot({
			connectors: [
				{
					server: "app-linear",
					account: "default",
					tools: { "list-issues": "write", "get-issue": "read" },
					status: "ready",
				},
			],
		});
		const linearMixed = render(on(LINEAR), {
			catalog: linearCatalog,
			openBot: linearWithStoredWrite,
			initialOpenGroups: { read: true },
		});
		assert.match(linearMixed, /class="perm-mode-btn quiet"[^>]*>.*?Mixed/);
		assert.match(linearMixed, /class="perm-mode-btn quiet"[^>]*>.*?Needs approval/);
		assert.match(linearMixed, /class="perm-mode-btn quiet"[^>]*>.*?Always allow/);

		// 7. Bot picker empty (bots: []) vs loading (bots: undefined) without openBot.
		const emptyBots = render(on(TODOIST), { catalog: todoistCatalog, bots: [] });
		assert.match(emptyBots, /Create a bot to choose its tools\./);
		assert.doesNotMatch(emptyBots, /<select|Use with|skeleton/);

		const loadingBots = render(on(TODOIST), { catalog: todoistCatalog, bots: undefined });
		assert.match(loadingBots, /<div class="skeleton line"><\/div>/);
		assert.doesNotMatch(loadingBots, /Create a bot to choose its tools\.|<select|Use with/);

		// 8. Live check "needs-credential" on app-<id>@default shows Reconnect in header matching Tool permissions text.
		const liveNeedsCredView = ssr.renderAppView(on(TODOIST), {
			statuses: {},
			checks: { [checkKey("app-todoist", DEFAULT_ACCOUNT)]: { state: "needs-credential" } },
		});
		assert.deepEqual(liveNeedsCredView, {
			text: "Todoist needs you to sign in again.",
			tone: "needs-credential",
			action: "Reconnect",
		});
		const liveNeedsCredHtml = shown(
			clean(
				ssr.renderApp({
					preset: on(TODOIST),
					view: liveNeedsCredView,
					toolsState: "needs-credential",
					openBot: primaryBot,
				}),
			),
		);
		assert.match(liveNeedsCredHtml, /aria-label="Reconnect Todoist"[^>]*>Reconnect<\/button>/);
		assert.doesNotMatch(liveNeedsCredHtml, /Disconnect/);
		assert.match(liveNeedsCredHtml, /Sign in again above to choose individual tools\./);
	});
});

test("ConnectAppsDialog live tool fetch (source): fetches app-<id> only when connected, never when disconnected", () => {
	const source = readFileSync(
		path.join(root, "web/src/connect-apps/ConnectAppsDialog.tsx"),
		"utf8",
	);
	assert.match(
		source,
		/isPresetAccountConnected\(app, activeAppAccount\) && app\.state !== "unavailable"[\s\S]*?at === "app" && app !== undefined && appAccountConnected \? `app-\$\{app\.id\}` : undefined/,
	);
	assert.match(
		source,
		/if \(appServer === undefined\) return;[\s\S]*connector\.check\(appServer, activeAppAccount/,
	);
});

test("useFocusAfterCommit focuses the latest connected target after commit without setTimeout", async () => {
	// No zero-delay focus timers remain anywhere in web/src/connect-apps/.
	for (const file of readConnectAppsSources(root)) {
		assert.doesNotMatch(
			file.text,
			/setTimeout\s*\(/,
			`${file.path}: no setTimeout focus hops left`,
		);
	}

	// Behavioral test in a browser-like runtime (window defined -> uses useLayoutEffect).
	const result = await build({
		stdin: {
			contents: `export { useFocusAfterCommit } from "./web/src/connect-apps/useFocusAfterCommit.ts"; export { reset, render, commit, setRenders } from "hooks";`,
			resolveDir: root,
			loader: "ts",
		},
		bundle: true,
		platform: "node",
		format: "cjs",
		write: false,
		plugins: [
			{
				name: "focus-hook-harness",
				setup(buildPlugin) {
					buildPlugin.onResolve({ filter: /^react$/ }, () => ({
						path: "hooks",
						namespace: "hooks",
					}));
					buildPlugin.onResolve({ filter: /^hooks$/ }, () => ({
						path: "hooks",
						namespace: "hooks",
					}));
					buildPlugin.onLoad({ filter: /.*/, namespace: "hooks" }, () => ({
						contents: `
							let refs = [];
							let states = [];
							let refIdx = 0;
							let stateIdx = 0;
							let layoutCallbacks = [];
							let renders = 0;
							let component;
							export const reset = () => { refs = []; states = []; refIdx = 0; stateIdx = 0; layoutCallbacks = []; renders = 0; component = undefined; };
							export const setRenders = (fn) => { component = fn; };
							export const render = () => { refIdx = 0; stateIdx = 0; layoutCallbacks = []; renders += 1; return component(); };
							export const commit = () => { for (const cb of layoutCallbacks) cb(); };
							export const useRef = (init) => { const i = refIdx++; if (!(i in refs)) refs[i] = { current: init }; return refs[i]; };
							export const useState = (init) => {
								const i = stateIdx++;
								if (!(i in states)) states[i] = typeof init === "function" ? init() : init;
								const setState = (next) => { states[i] = typeof next === "function" ? next(states[i]) : next; };
								return [states[i], setState];
							};
							export const useCallback = (fn) => fn;
							export const useEffect = () => { throw new Error("expected useLayoutEffect when window is defined"); };
							export const useLayoutEffect = (cb) => { layoutCallbacks.push(cb); };
						`,
					}));
				},
			},
		],
	});
	const originalWindow = (globalThis as { window?: unknown }).window;
	(globalThis as { window?: unknown }).window = {};
	try {
		const mod = { exports: {} } as {
			exports: {
				useFocusAfterCommit: () => (target: () => HTMLElement | null | undefined) => void;
				reset: () => void;
				setRenders: (fn: () => unknown) => void;
				render: () => (target: () => HTMLElement | null | undefined) => void;
				commit: () => void;
			};
		};
		new Function("require", "module", "exports", result.outputFiles[0]?.text ?? "")(
			createRequire(import.meta.url),
			mod,
			mod.exports,
		);
		const hook = mod.exports;
		hook.reset();
		hook.setRenders(() => hook.useFocusAfterCommit());

		const focused: string[] = [];
		const makeEl = (name: string, isConnected = true) =>
			({
				isConnected,
				focus() {
					focused.push(name);
				},
			}) as unknown as HTMLElement;

		// 1. Initial mount does not focus anything.
		let schedule = hook.render();
		hook.commit();
		assert.deepEqual(focused, []);

		// 2. Scheduling focuses only after the commit runs, and not on subsequent unrelated renders.
		const targetA = makeEl("targetA");
		schedule(() => targetA);
		assert.deepEqual(focused, [], "must not focus before React commits");
		schedule = hook.render();
		hook.commit();
		assert.deepEqual(focused, ["targetA"]);
		schedule = hook.render();
		hook.commit();
		assert.deepEqual(focused, ["targetA"], "unrelated re-renders must not refocus");

		// 3. Scheduling twice before commit focuses only the latest target (no flash onto intermediate target).
		const targetB = makeEl("targetB");
		const targetC = makeEl("targetC");
		schedule(() => targetB);
		schedule(() => targetC);
		schedule = hook.render();
		hook.commit();
		assert.deepEqual(focused, ["targetA", "targetC"]);

		// 4. Disconnected or missing elements are ignored safely.
		const detached = makeEl("detached", false);
		schedule(() => detached);
		schedule = hook.render();
		hook.commit();
		schedule(() => null);
		schedule = hook.render();
		hook.commit();
		assert.deepEqual(focused, ["targetA", "targetC"]);
	} finally {
		if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
		else (globalThis as { window?: unknown }).window = originalWindow;
	}

	// SSR renders components using useFocusAfterCommit with zero console.error warnings.
	const errors: unknown[][] = [];
	const origError = console.error;
	console.error = (...args: unknown[]) => errors.push(args);
	try {
		await withSsr((ssr) => {
			ssr.renderAdd();
			ssr.renderApp({
				preset: PRESETS[0],
				view: { text: "Not connected", tone: "not-connected", action: "Connect" },
			});
			ssr.renderDetail({});
		});
	} finally {
		console.error = origError;
	}
	assert.deepEqual(errors, []);
});

test("botConnectorTargets and resolveConnectTarget handle catalog presets alongside custom servers (S2)", async () => {
	const todoist = { ...PRESETS[0], connected: true };
	const notion = { ...PRESETS[1], connected: false };
	const linear = { ...PRESETS[2], state: "unavailable" as const, reason: "Taken." };
	const presets = [todoist, notion, linear];
	const servers: ConnectorServerInfo[] = [server({ name: "docs" }), server({ name: "app-linear" })];
	const attachedNotion: BotConnectorInfo[] = [
		{
			server: "app-notion",
			account: "default",
			tools: { "notion-search": "read" },
			status: "reconnect",
		},
	];

	const targets = botConnectorTargets(servers, presets, attachedNotion);
	assert.deepEqual(
		targets.map((t) => [t.server.name, t.label, t.server.origin, Boolean(t.preset)]),
		[
			["docs", "Docs", "https://docs.example.com", false],
			["app-linear", "App Linear", "https://app-linear.example.com", false],
			["app-todoist", "Todoist", "todoist.com", true],
			["app-notion", "Notion", "notion.so", true],
		],
		"includes custom servers (including colliding app-linear on custom path), connected presets, and attached disconnected presets; omits unattached disconnected presets",
	);
	assert.equal(
		botConnectorTargets([server({ name: "docs" })], [notion], undefined).some(
			(t) => t.server.name === "app-notion",
		),
		false,
	);

	assert.deepEqual(resolveConnectTarget("docs", servers, presets), {
		kind: "detail",
		server: "docs",
	});
	assert.deepEqual(resolveConnectTarget("app-linear", servers, presets), {
		kind: "detail",
		server: "app-linear",
	});
	assert.deepEqual(resolveConnectTarget("app-todoist", servers, presets), {
		kind: "app",
		id: "todoist",
	});
	assert.deepEqual(resolveConnectTarget("missing", servers, presets), { kind: "none" });

	const dialogSource = readFileSync(
		path.join(root, "web/src/connect-apps/ConnectAppsDialog.tsx"),
		"utf8",
	);
	assert.match(dialogSource, /resolveConnectTarget\(view\.server, servers, connector\.presets\)/);
	const botConnectorsSource = readFileSync(path.join(root, "web/src/BotConnectors.tsx"), "utf8");
	assert.match(botConnectorsSource, /readOnly=\{preset\?\.allowWrite === false\}/);

	const connectedLinear = { ...PRESETS[2], connected: true };
	const bot: BotInfo = {
		slug: "pi",
		name: "Pi",
		role: "r",
		busy: false,
		failed: false,
		lastActivityAt: 0,
		preview: "",
		hosts: [],
		hostsSource: "global",
		sandboxed: true,
		primary: true,
		pinned: false,
		pinnedAt: null,
		hidden: false,
		nextRun: null,
		connectors: [
			{
				server: "app-todoist",
				account: "default",
				tools: { "find-tasks": "read" },
				status: "ready",
			},
			{
				server: "app-linear",
				account: "default",
				tools: { list_issues: "read", search_docs: "write" },
				status: "ready",
			},
			{
				server: "app-notion",
				account: "default",
				tools: { "notion-search": "read" },
				status: "reconnect",
			},
		],
	};

	await withSsr((ssr) => {
		const html = clean(
			ssr.renderBotConnectors({
				bot,
				initial: {
					servers: [],
					presets: [todoist, notion, connectedLinear],
					statuses: [
						{ server: "app-todoist", account: "default", state: "ready" },
						{ server: "app-linear", account: "default", state: "ready" },
						{ server: "app-notion", account: "default", state: "reconnect" },
					],
					catalogs: {
						"app-todoist@default": {
							server: "app-todoist",
							account: "default",
							read: [{ name: "find-tasks", title: "Find tasks" }],
							write: [],
						},
						"app-linear@default": {
							server: "app-linear",
							account: "default",
							read: [
								{ name: "list_issues", title: "List issues" },
								{ name: "search_docs", title: "Search docs" },
							],
							write: [],
						},
					},
				},
			}),
		);
		assert.match(html, /<h3 class="setting-label">Todoist<\/h3>/);
		assert.match(html, /<span class="bot-connector-origin">todoist\.com<\/span>/);
		assert.match(html, /aria-checked="true" aria-label="Use Todoist with Pi"/);
		assert.match(html, /Find tasks/);
		const linearStart = html.indexOf('data-server="app-linear"');
		assert.ok(linearStart >= 0, "app-linear block rendered");
		const nextBlock = html.indexOf('data-server="', linearStart + 1);
		const linearBlock =
			nextBlock >= 0 ? html.slice(linearStart, nextBlock) : html.slice(linearStart);
		assert.match(linearBlock, /<h3 class="setting-label">Linear<\/h3>/);
		assert.match(linearBlock, /<span class="bot-connector-origin">linear\.app<\/span>/);
		assert.match(linearBlock, /List issues/);
		assert.match(
			linearBlock,
			/Search docs[\s\S]*?<button[^>]*class="perm-mode-btn quiet"[^>]*>.*?Needs approval<\/span>/,
			"previously imported write setting on Linear renders as Needs approval on its menu button",
		);
		assert.match(html, /<h3 class="setting-label">Notion<\/h3>/);
		assert.match(html, /Sign in again in Connect apps to choose individual tools\./);
	});
});

test("PR #117, a card's sign-in return: the go-ahead remembers the card's bot once (pure + source), and the app page then offers THAT bot's switches, off — never the primary's, never enabled by the return (SSR)", async () => {
	// (pure) The page is told right before the tab leaves, with the attempt's end; a refusal tells it nothing.
	const told: { authorizeUrl: string; expiresAt?: number }[] = [];
	const seen: string[] = [];
	const go = (start: () => Promise<{ kind: string; authorizeUrl?: string; expiresAt?: number }>) =>
		connectPreset("todoist", {
			start,
			navigate: (url) => seen.push(url),
			onRedirect: (answer) => told.push(answer),
		});
	await go(async () => ({
		kind: "redirect",
		authorizeUrl: "https://todoist.com/oauth/authorize?x=1",
		expiresAt: 123,
	}));
	assert.deepEqual(told, [
		{ authorizeUrl: "https://todoist.com/oauth/authorize?x=1", expiresAt: 123 },
	]);
	await go(async () => ({ kind: "unavailable" }));
	await go(async () => ({ kind: "redirect", authorizeUrl: "http://todoist.com/oauth/authorize" }));
	await go(async () => ({ kind: "failed" }));
	assert.equal(told.length, 1, "nothing is remembered without a go-ahead");
	assert.deepEqual(seen, ["https://todoist.com/oauth/authorize?x=1"]);

	// (source) The dialog remembers the CARD's bot (the `bot` a chat card passes; the sidebar's open chat passes none),
	// for that app, bounded by the attempt's end. App reads it once and hands it to the page as the OPEN bot only: `bot`
	// is what enables an app for a bot (M4), and the return passes none, so nothing is switched on.
	const dialog = readFileSync(
		path.join(root, "web/src/connect-apps/ConnectAppsDialog.tsx"),
		"utf8",
	);
	assert.match(
		dialog,
		/onRedirect: \(go\) =>\s*rememberLaunch\(browserImportStorage\(\), \{\s*presetId: app\.id,\s*\.\.\.\(bot \? \{ bot: bot\.slug \} : \{\}\),\s*expiresAt: go\.expiresAt \?\? Date\.now\(\) \+ OAUTH_LAUNCH_TTL_MS,\s*\}\),/,
	);
	assert.equal(dialog.match(/rememberLaunch\(/g)?.length, 1, "remembered on the go-ahead only");
	const app = readFileSync(path.join(root, "web/src/App.tsx"), "utf8");
	assert.equal(app.match(/takeLaunchBot\(/g)?.length, 1, "read in one place only");
	assert.match(
		app,
		/const openBot = takeLaunchBot\(browserImportStorage\(\), returned, Date\.now\(\)\);\s*return returned \? \{ returned, \.\.\.\(openBot === undefined \? \{\} : \{ openBot \}\) \} : undefined;/,
	);
	assert.match(
		app,
		/\{connectApps \? \(\s*<ConnectAppsDialog\s*initialServer=\{connectApps\.server\}\s*bot=\{connectApps\.bot\}/,
	);
	assert.equal(/connectApps\.returned\??\.bot/.test(app), false, "a return never names a card bot");

	// (SSR) Back on Alpha's card's app page: Todoist connected, Alpha's record has no app connector. The page names
	// Alpha (not the primary), draws no picker, and the "Use with Alpha" switch is OFF with the tools disabled.
	await withSsr((ssr) => {
		const bot = (overrides: Partial<BotInfo>): BotInfo => ({
			slug: "pi",
			name: "Pi",
			role: "r",
			busy: false,
			failed: false,
			lastActivityAt: 0,
			preview: "",
			hosts: [],
			hostsSource: "global",
			sandboxed: true,
			primary: true,
			pinned: false,
			pinnedAt: null,
			hidden: false,
			nextRun: null,
			connectors: [],
			...overrides,
		});
		const alpha = bot({ slug: "alpha", name: "Alpha", primary: false });
		const preset = on({ ...TODOIST, readTools: ["find-tasks", "find-projects"] });
		const html = shown(
			clean(
				ssr.renderApp({
					preset,
					view: presetView(preset),
					catalog: {
						read: [{ name: "find-tasks" }, { name: "find-projects" }],
						write: [{ name: "add-tasks" }],
					},
					openBot: alpha,
					bots: [bot({}), alpha],
				}),
			),
		);
		assert.match(html, /Use with Alpha/);
		assert.doesNotMatch(html, /Use with Pi/);
		assert.doesNotMatch(html, /<select/, "the launch bot is the page's bot: no picker");
		const use = /<[^>]*role="switch"[^>]*aria-label="Use with Alpha"[^>]*>/.exec(html);
		assert.ok(use, "the switch for Alpha");
		assert.match(use[0], /aria-checked="false"/, "the return enables nothing");
		assert.match(
			html,
			/<button[^>]*class="perm-mode-btn quiet"[^>]*disabled=""[^>]*>[\s\S]*?<span[^>]*>Blocked<\/span>/,
			"the tools stay disabled until Alpha's owner switches them on",
		);
		// With no launch (the sidebar's own sign-in) the picker still defaults to the primary, as before.
		const picked = shown(
			clean(
				ssr.renderApp({
					preset,
					view: presetView(preset),
					catalog: { read: [{ name: "find-tasks" }], write: [] },
					bots: [bot({}), alpha],
				}),
			),
		);
		assert.match(
			picked,
			/<select id="app-bot-pick-todoist"><option value="pi"[^>]*>Pi<\/option>/,
			"no launch: the picker still opens on the primary",
		);
	});
});
