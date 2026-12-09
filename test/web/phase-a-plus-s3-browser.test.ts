// Real-browser E2E/DOM test for Phase A+ Slice 3 (Group Chat Lifecycle: Rename + Add/Remove Members) against an
// ephemeral in-test server in Light & Dark themes (plus 390px mobile zero horizontal overflow).
// Skipped when Chrome is not installed.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { buildUiCss } from "../../scripts/build-ui.ts";
import { createBot } from "../../src/core/bots.ts";
import { startWebServer, type WebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { dumpDom, findChromeOrSkip, removeTempDir } from "../helpers/chrome-dom.ts";
import { newScript, openRoomsBot, type RoomsBot } from "../helpers/rooms-bot.ts";
import { signIn } from "./helpers.ts";

const root = path.resolve(import.meta.dirname, "../..");

const entry = `
import { createElement, useCallback, useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { api } from "./web/src/api.ts";
import { RoomInfoPane } from "./web/src/InfoPane.tsx";
import { RoomChat } from "./web/src/RoomChat.tsx";
import { Sidebar } from "./web/src/Sidebar.tsx";
import { PrimaryContext } from "./web/src/icons.tsx";

const out = [];
const note = (value) => out.push(value);
const wait = async (predicate, timeoutMs = 6000) => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return false;
};

function setNativeValue(el, value) {
	const proto = el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
	const desc = Object.getOwnPropertyDescriptor(proto, "value");
	desc.set.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
}

const noop = () => {};

function HarnessApp() {
	const [bots, setBots] = useState([]);
	const [rooms, setRooms] = useState();
	const [openRoom, setOpenRoom] = useState();
	const [entries, setEntries] = useState([]);
	const [loaded, setLoaded] = useState(false);
	const [infoOpen, setInfoOpen] = useState(false);

	const reloadRooms = useCallback(async () => {
		const list = await api.rooms();
		setRooms(list);
	}, []);

	const refreshMessages = useCallback(async (roomId) => {
		const page = await api.roomMessages(roomId);
		setEntries(page.entries);
		setLoaded(true);
	}, []);

	useEffect(() => {
		void api.bots().then((list) => setBots(list));
		void reloadRooms();
	}, [reloadRooms]);

	const room = rooms?.find((r) => r.id === (openRoom ?? rooms[0]?.id));
	const roomId = room?.id;

	useEffect(() => {
		if (roomId) void refreshMessages(roomId);
	}, [roomId, refreshMessages]);

	const afterRoomUpdated = useCallback((updated) => {
		setRooms((prev) => (prev ? prev.map((r) => (r.id === updated.id ? updated : r)) : [updated]));
	}, []);

	const handle = {
		log: { entries, nextBefore: undefined, cursor: entries.at(-1)?.id ?? 0, needsRefetch: false, loaded },
		status: "live",
		error: undefined,
		loadingOlder: false,
		loadOlder: async () => {},
		refresh: async () => {
			if (roomId) await refreshMessages(roomId);
		},
	};

	useEffect(() => {
		if (new URLSearchParams(location.search).get("info") === "1") setInfoOpen(true);
	}, []);

	if (!room || bots.length === 0) return createElement("div", { className: "app" }, "Loading");

	return createElement(
		PrimaryContext.Provider,
		{ value: "pi" },
		createElement(
			"div",
			{ className: "app" },
			createElement(Sidebar, {
				bots,
				rooms,
				selectedRoom: room.id,
				width: 240,
				busyOf: (b) => b.busy,
				seen: {},
				now: Date.now(),
				onSelect: noop,
				onSelectRoom: (id) => setOpenRoom(id),
				onRoomMembers: (id) => {
					setOpenRoom(id);
					setInfoOpen(true);
				},
				onRoomChanged: afterRoomUpdated,
				onNewBot: noop,
				onConnectApps: noop,
				onLogout: noop,
			}),
			createElement(
				"main",
				{ className: "main" },
				createElement(
					"div",
					{ className: "workspace" },
					createElement(RoomChat, {
						room,
						bots,
						busyOf: (b) => b.busy,
						handle,
						onUnauthorized: noop,
						onActivity: () => void reloadRooms(),
						infoOpen,
						onToggleInfo: () => setInfoOpen((v) => !v),
					}),
					infoOpen
						? createElement(RoomInfoPane, {
								room,
								roles: (slug) => bots.find((b) => b.slug === slug)?.role ?? "",
								bots,
								busyOf: (b) => b.busy,
								onClose: () => setInfoOpen(false),
								onRoomChanged: (updated) => {
									afterRoomUpdated(updated);
									void refreshMessages(updated.id);
								},
								onUnauthorized: noop,
							})
						: null,
				),
			),
		),
	);
}

void (async () => {
	const rootEl = document.querySelector("#root");
	try {
		const mode = new URLSearchParams(location.search).get("mode");
		const appRoot = createRoot(rootEl);
		flushSync(() => appRoot.render(createElement(HarnessApp)));

		// Wait for initial load
		const loaded = await wait(
			() =>
				rootEl.querySelector(".room-chat .pill-name") !== null &&
				rootEl.querySelector(".room-rows .row") !== null,
		);
		if (mode === "mobile") {
			const infoShown = await wait(() => rootEl.querySelector("#info-pane .info-rename-btn") !== null);
			const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
			note("mobile=" + (loaded && infoShown && !overflow));
			document.body.dataset.report = out.join(" | ");
			return;
		}

		// 1. Rename from sidebar "..." menu
		const moreBtn = rootEl.querySelector('.room-rows button[aria-label^="More options"]');
		moreBtn?.click();
		const menuRename = await wait(() =>
			[...document.querySelectorAll('[role="menuitem"]')].some((b) => b.textContent === "Rename"),
		);
		const renameMenuItem = [...document.querySelectorAll('[role="menuitem"]')].find(
			(b) => b.textContent === "Rename",
		);
		renameMenuItem?.click();
		const modalShown = await wait(() => document.querySelector("#rename-room-title") !== null);
		const renameInput = document.querySelector("#rename-room-name");
		setNativeValue(renameInput, "Sprint Planning");
		document.querySelector('#rename-room-title')?.closest("dialog")?.querySelector('button[type="submit"]')?.click();
		const sidebarRenamed = await wait(
			() =>
				document.querySelector("#rename-room-title") === null &&
				rootEl.querySelector(".room-chat .pill-name")?.textContent === "Sprint Planning" &&
				(rootEl.querySelector(".room-rows .row")?.textContent ?? "").includes("Sprint Planning"),
		);

		// 2. Open RoomInfoPane and rename via its Rename button
		rootEl.querySelector(".chat-head .bot-pill")?.click();
		const infoOpened = await wait(() => rootEl.querySelector("#info-pane .info-rename-btn") !== null);
		rootEl.querySelector("#info-pane .info-rename-btn")?.click();
		await wait(() => document.querySelector("#rename-room-title") !== null);
		setNativeValue(document.querySelector("#rename-room-name"), "Alpha Squad");
		document.querySelector('#rename-room-title')?.closest("dialog")?.querySelector('button[type="submit"]')?.click();
		const infoRenamed = await wait(
			() =>
				document.querySelector("#rename-room-title") === null &&
				rootEl.querySelector("#info-pane-title")?.textContent === "Alpha Squad" &&
				rootEl.querySelector(".room-chat .pill-name")?.textContent === "Alpha Squad",
		);

		// 3. Add Kairos via Add bot control in RoomInfoPane
		const addSelect = rootEl.querySelector("#room-add-bot");
		setNativeValue(addSelect, "kairos");
		rootEl.querySelector('.member-add-form button[type="submit"]')?.click();
		const kairosAdded = await wait(
			() =>
				rootEl.querySelectorAll("#info-pane .member-list li").length === 3 &&
				rootEl.querySelector(".chat-head .group-count")?.textContent === "3" &&
				[...rootEl.querySelectorAll(".room-chat .notice")].some((n) =>
					n.textContent?.includes("Kairos joined this chat"),
				),
		);

		// 4. Remove Scout and Kairos down to 1 active member via Cancel-first <Modal>
		const removeByName = async (name) => {
			const btn = rootEl.querySelector('#info-pane button[aria-label="Remove ' + name + '"]');
			btn?.click();
			await wait(() => document.querySelector("#remove-member-title") !== null);
			const cancelFocused = document.activeElement?.textContent === "Cancel";
			const dialog = document.querySelector("#remove-member-title")?.closest("dialog");
			const confirmBtn = [...(dialog?.querySelectorAll(".modal-actions button") ?? [])].find(
				(b) => b.textContent === "Remove",
			);
			confirmBtn?.click();
			const done = await wait(
				() =>
					document.querySelector("#remove-member-title") === null &&
					[...rootEl.querySelectorAll(".room-chat .notice")].some((n) =>
						n.textContent?.includes(name + " left this chat"),
					),
			);
			return cancelFocused && done;
		};
		const scoutRemoved = await removeByName("Scout");
		const kairosRemoved = await removeByName("Kairos");

		// Verify 1 active member state: Remove button disabled, min-1 hint visible, and 1-member Group Badge Frame across surfaces
		const lastRemoveBtn = rootEl.querySelector("#info-pane .member-remove");
		const oneMemberLocked =
			rootEl.querySelectorAll("#info-pane .member-list li").length === 1 &&
			lastRemoveBtn?.disabled === true &&
			(rootEl.querySelector("#info-pane .member-min-hint")?.textContent ?? "").includes("at least 1 bot");

		const badgeCounts = [...rootEl.querySelectorAll(".group-badge .group-count")].map(
			(el) => el.textContent,
		);
		const oneBadgeFrame =
			badgeCounts.length >= 3 &&
			badgeCounts.every((c) => c === "1") &&
			rootEl.querySelectorAll(".chat-head .group-badge .stack-item").length === 1 &&
			rootEl.querySelectorAll("#info-pane .group-badge .stack-item").length === 1;

		// 5. Light & Dark theme checks + zero horizontal overflow
		document.documentElement.dataset.theme = "light";
		const lightBg = getComputedStyle(document.body).backgroundColor;
		const lightOverflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
		document.documentElement.dataset.theme = "dark";
		const darkBg = getComputedStyle(document.body).backgroundColor;
		const darkOverflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
		const themesOk = lightBg !== darkBg && !lightOverflow && !darkOverflow;

		note(
			"s3=" +
				(loaded &&
					menuRename &&
					modalShown &&
					sidebarRenamed &&
					infoOpened &&
					infoRenamed &&
					kairosAdded &&
					scoutRemoved &&
					kairosRemoved &&
					oneMemberLocked &&
					oneBadgeFrame &&
					themesOk),
		);
	} catch (error) {
		note("ERROR=" + String(error?.stack ?? error).slice(0, 400));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

async function startAuthProxy(
	targetPort: number,
	cookie: string,
): Promise<{ port: number; close(): Promise<void> }> {
	const proxy = http.createServer((req, res) => {
		const headers: Record<string, string> = {};
		for (const [k, v] of Object.entries(req.headers)) {
			if (typeof v === "string") headers[k] = v;
		}
		headers.host = `127.0.0.1:${targetPort}`;
		headers.cookie = cookie;
		if (headers.origin) headers.origin = `http://127.0.0.1:${targetPort}`;
		const upstream = http.request(
			{ hostname: "127.0.0.1", port: targetPort, path: req.url, method: req.method, headers },
			(upRes) => {
				res.writeHead(upRes.statusCode ?? 500, upRes.headers);
				upRes.pipe(res);
			},
		);
		upstream.on("error", (err) => {
			res.writeHead(502);
			res.end(String(err));
		});
		req.pipe(upstream);
	});
	await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve()));
	const addr = proxy.address();
	if (!addr || typeof addr === "string") throw new Error("proxy bind failed");
	return {
		port: addr.port,
		close: () => new Promise<void>((resolve) => proxy.close(() => resolve())),
	};
}

test("Phase A+ Slice 3 (browser E2E): rename group, add/remove members down to 1, 1-member badge frame, Light & Dark, and mobile 390px", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const workDir = mkdtempSync(path.join(os.tmpdir(), "pibot-s3-browser-"));
	const uiDir = path.join(workDir, "ui");
	const dataDir = path.join(workDir, "data");
	let bot: RoomsBot | undefined;
	let web: WebServer | undefined;
	let proxy: Awaited<ReturnType<typeof startAuthProxy>> | undefined;
	try {
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts" },
			bundle: true,
			format: "esm",
			jsx: "automatic",
			outfile: path.join(uiDir, "app.js"),
			logLevel: "silent",
		});
		await buildUiCss(path.join(uiDir, "app.css"));
		writeFileSync(
			path.join(uiDir, "index.html"),
			'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>S3 E2E</title><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>',
		);

		const script = newScript();
		bot = await openRoomsBot(dataDir, { script });
		await createBot(bot.harness, { slug: "scout", name: "Scout", role: "Researcher.", dataDir });
		await createBot(bot.harness, { slug: "kairos", name: "Kairos", role: "Planner.", dataDir });
		await bot.rooms.create({ title: "Trip", members: ["pi", "scout"] });

		const auth = new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir));
		web = await startWebServer({
			bot,
			rooms: bot.rooms,
			auth,
			host: "127.0.0.1",
			port: 0,
			uiDir,
			heartbeatMs: 60_000,
			log: () => {},
		});
		const cookie = await signIn(web);
		proxy = await startAuthProxy(web.port, cookie);

		const stdout = await dumpDom({
			chrome,
			url: `http://127.0.0.1:${proxy.port}/`,
			workDir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--virtual-time-budget=12000", "--window-size=1280,900"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = stdout.match(/data-report="([^"]*)"/)?.[1] ?? "";
		t.diagnostic(`report: ${report}`);
		assert.doesNotMatch(report, /ERROR=/);
		assert.match(report, /s3=true/);

		// Mobile 390px viewport with RoomInfoPane overlay open: zero horizontal overflow
		const mobileStdout = await dumpDom({
			chrome,
			url: `http://127.0.0.1:${proxy.port}/?mode=mobile&info=1`,
			workDir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--virtual-time-budget=8000", "--window-size=390,844"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const mobileReport = mobileStdout.match(/data-report="([^"]*)"/)?.[1] ?? "";
		t.diagnostic(`mobileReport: ${mobileReport}`);
		assert.doesNotMatch(mobileReport, /ERROR=/);
		assert.match(mobileReport, /mobile=true/);

		// Verify server persisted state
		const roomsRes = await fetch(`http://127.0.0.1:${proxy.port}/api/rooms`);
		assert.equal(roomsRes.status, 200);
		const roomsJson = (await roomsRes.json()) as {
			rooms: { id: string; title: string; members: { slug: string; name: string }[] }[];
		};
		assert.equal(roomsJson.rooms[0]?.title, "Alpha Squad");
		assert.deepEqual(
			roomsJson.rooms[0]?.members.map((m) => m.slug),
			["pi"],
		);
	} finally {
		await proxy?.close().catch(() => {});
		await web?.close().catch(() => {});
		await bot?.close().catch(() => {});
		const cleanupWarning = await removeTempDir(workDir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
