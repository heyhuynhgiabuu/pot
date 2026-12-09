// The app sign-in's return page script (docs/app-catalog-design.md §5, PR C, web/src/oauth-callback.ts) with a fake browser:
// the query leaves the address bar BEFORE anything is sent, only code/state/iss/error are posted (never error_description),
// and every outcome is one fixed sentence.
import assert from "node:assert/strict";
import test from "node:test";
import {
	callbackPresetId,
	clearReturn,
	finishOAuthCallback,
	OAUTH_CALLBACK_TEXT,
	OAUTH_LAUNCH_KEY,
	type OAuthCallbackNav,
	peekReturn,
	rememberLaunch,
	rememberReturn,
	takeLaunchBot,
} from "../../web/src/oauth-callback.ts";

const PATH = "/api/connectors/oauth/callback/todoist";

function fakeNav(
	search: string,
	reply: () => Promise<{ status: number; json(): Promise<unknown> }>,
) {
	const events: string[] = [];
	const posted: { url: string; body: string }[] = [];
	const nav: OAuthCallbackNav = {
		pathname: PATH,
		search,
		replace: (url) => events.push(`replace ${url}`),
		post: async (url, body) => {
			events.push("post");
			posted.push({ url, body });
			return reply();
		},
	};
	return { nav, events, posted };
}
const answer =
	(status: number, body: unknown = {}) =>
	async () => ({ status, json: async () => body });

test("the query is stripped from the address before the POST, and only the four fields are sent", async () => {
	const t = fakeNav(
		"?code=C&state=S&iss=I&error_description=CANARY-x",
		answer(200, { kind: "connected" }),
	);
	assert.equal(await finishOAuthCallback(t.nav), "connected");
	assert.deepEqual(t.events, [`replace ${PATH}`, "post"], "bare path first, then the request");
	assert.deepEqual(JSON.parse(t.posted[0]?.body ?? ""), {
		presetId: "todoist",
		state: "S",
		code: "C",
		iss: "I",
	});
	assert.equal(t.posted[0]?.body.includes("CANARY"), false);
	assert.equal(t.posted[0]?.url, "/api/connectors/oauth/finish");
});

test("a denied sign-in posts the error code only; every outcome is a fixed sentence", async () => {
	const denied = fakeNav(
		"?error=access_denied&error_description=CANARY&state=S",
		answer(200, { kind: "cancelled" }),
	);
	assert.equal(await finishOAuthCallback(denied.nav), "cancelled");
	assert.deepEqual(JSON.parse(denied.posted[0]?.body ?? ""), {
		presetId: "todoist",
		state: "S",
		error: "access_denied",
	});
	const cases: [string, () => Promise<{ status: number; json(): Promise<unknown> }>, string][] = [
		["?code=C&state=S", answer(200, { kind: "expired" }), "expired"],
		["?code=C&state=S", answer(200, { kind: "failed", reason: "CANARY" }), "failed"],
		["?code=C&state=S", answer(401), "signedOut"],
		["?code=C&state=S", answer(403), "unavailable"],
		["?code=C&state=S", answer(500, { error: "CANARY" }), "failed"],
		["?code=C&state=S", async () => Promise.reject(new Error("CANARY")), "failed"],
		["?code=C", answer(200, { kind: "connected" }), "failed"],
		["?code=C&error=e&state=S", answer(200, { kind: "connected" }), "failed"],
	];
	for (const [search, reply, expected] of cases) {
		const t = fakeNav(search, reply);
		const outcome = await finishOAuthCallback(t.nav);
		assert.equal(outcome, expected, search);
		assert.equal(t.events[0], `replace ${PATH}`, "the query is gone whatever happens");
		assert.equal(
			JSON.stringify(OAUTH_CALLBACK_TEXT[outcome ?? "failed"]).includes("CANARY"),
			false,
		);
	}
	assert.equal(
		await finishOAuthCallback({ ...fakeNav("", answer(200)).nav, pathname: "/" }),
		undefined,
	);
	assert.equal(callbackPresetId("/api/connectors/oauth/callback/../x"), undefined);
	for (const id of ["gmail", "google-calendar", "google-drive", "google-sheets"]) {
		assert.equal(callbackPresetId(`/api/connectors/oauth/callback/${id}`), id);
	}
	for (const bad of ["google-", "-google", "google--drive", "google-calendar/extra", "123"]) {
		assert.equal(callbackPresetId(`/api/connectors/oauth/callback/${bad}`), undefined, bad);
	}
});

test("the return is left for the app page: connected, cancelled and expired only; read without removing; cleared on request", () => {
	const kept = new Map<string, string>();
	const storage = {
		getItem: (key: string) => kept.get(key) ?? null,
		setItem: (key: string, value: string) => void kept.set(key, value),
		removeItem: (key: string) => void kept.delete(key),
	};
	for (const outcome of ["failed", "signedOut", "unavailable", undefined] as const)
		assert.equal(rememberReturn(storage, "notion", outcome), false, String(outcome));
	assert.equal(peekReturn(storage), undefined);
	assert.equal(rememberReturn(storage, "notion", "cancelled"), true);
	assert.deepEqual(peekReturn(storage), { presetId: "notion", outcome: "cancelled" });
	assert.deepEqual(
		peekReturn(storage),
		{ presetId: "notion", outcome: "cancelled" },
		"peek keeps it",
	);
	clearReturn(storage);
	assert.equal(peekReturn(storage), undefined);
	// A store that refuses (or no store at all) is survivable: the shell then shows its own sentence.
	assert.equal(rememberReturn(undefined, "notion", "connected"), false);
	const refusing = {
		...storage,
		setItem: () => {
			throw new Error("full");
		},
	};
	assert.equal(rememberReturn(refusing, "notion", "connected"), false);
});

test("a stored return that is not JSON or has the wrong shape is ignored", () => {
	const at = (raw: string) => peekReturn({ getItem: () => raw, setItem() {}, removeItem() {} });
	for (const raw of [
		"not json",
		"null",
		"[]",
		'{"presetId":1,"outcome":"connected"}',
		'{"presetId":"notion"}',
		"",
	])
		assert.equal(at(raw), undefined, raw);
	assert.deepEqual(at('{"presetId":"notion","outcome":"connected","extra":1}'), {
		presetId: "notion",
		outcome: "connected",
	});
});

test("a card's launch (the bot that sent the tab to the sign-in) is read once, for its own app and a connected return only; stale, unrelated, cancelled, expired, malformed or unreadable entries give no bot", () => {
	const kept = new Map<string, string>();
	const storage = {
		getItem: (key: string) => kept.get(key) ?? null,
		setItem: (key: string, value: string) => void kept.set(key, value),
		removeItem: (key: string) => void kept.delete(key),
	};
	const returned = { presetId: "todoist", outcome: "connected" };
	const launch = { presetId: "todoist", bot: "alpha", expiresAt: 600_000 };
	assert.equal(takeLaunchBot(storage, returned, 1_000), undefined, "nothing stored");
	// The card's bot, once; the read removes it, so no later visit inherits it.
	assert.equal(rememberLaunch(storage, launch), true);
	assert.equal(takeLaunchBot(storage, returned, 599_999), "alpha");
	assert.equal(kept.has(OAUTH_LAUNCH_KEY), false, "removed by the read");
	assert.equal(takeLaunchBot(storage, returned, 599_999), undefined, "one shot");
	// Another app's return never takes it, and the stale launch does not linger.
	rememberLaunch(storage, launch);
	assert.equal(takeLaunchBot(storage, { presetId: "notion", outcome: "connected" }, 1), undefined);
	assert.equal(kept.has(OAUTH_LAUNCH_KEY), false);
	// A sign-in that did not connect gives no bot.
	for (const ret of [
		{ presetId: "todoist", outcome: "cancelled" },
		{ presetId: "todoist", outcome: "expired" },
		undefined,
	]) {
		rememberLaunch(storage, launch);
		assert.equal(takeLaunchBot(storage, ret, 1), undefined);
		assert.equal(kept.has(OAUTH_LAUNCH_KEY), false);
	}
	// Past the attempt's end.
	rememberLaunch(storage, launch);
	assert.equal(takeLaunchBot(storage, returned, 600_000), undefined);
	// An unrelated later attempt (no card) replaces the card's launch.
	rememberLaunch(storage, launch);
	rememberLaunch(storage, { presetId: "notion", expiresAt: 700_000 });
	assert.equal(takeLaunchBot(storage, { presetId: "notion", outcome: "connected" }, 1), undefined);
	assert.equal(kept.has(OAUTH_LAUNCH_KEY), false);
	// A launch the sidebar made (no card) carries no bot, and is still consumed.
	rememberLaunch(storage, { presetId: "todoist", expiresAt: 700_000 });
	assert.equal(takeLaunchBot(storage, returned, 1), undefined);
	assert.equal(kept.has(OAUTH_LAUNCH_KEY), false);
	// Malformed entries.
	for (const raw of [
		"not json",
		"null",
		'{"presetId":"todoist","bot":"alpha"}',
		'{"presetId":"todoist","bot":1,"expiresAt":5}',
		'{"presetId":"todoist","expiresAt":"5"}',
		'{"bot":"alpha","expiresAt":5}',
		'{"presetId":1,"bot":"alpha","expiresAt":5}',
		'{"presetId":"todoist","bot":"","expiresAt":5}',
	]) {
		kept.set(OAUTH_LAUNCH_KEY, raw);
		assert.equal(takeLaunchBot(storage, returned, 1), undefined, raw);
	}
	// A store that refuses, or none at all, is survivable.
	const refused = (): never => {
		throw new Error("blocked");
	};
	const refusing = { ...storage, getItem: refused, setItem: refused, removeItem: refused };
	assert.equal(rememberLaunch(refusing, launch), false);
	assert.equal(takeLaunchBot(refusing, returned, 1), undefined);
	assert.equal(rememberLaunch(undefined, launch), false);
	assert.equal(takeLaunchBot(undefined, returned, 1), undefined);
});
