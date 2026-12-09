// Slice K (docs/share-plan.md): the per-browser "Send with ⌘↵" choice and the rule the composer's key press goes
// through (web/src/send-key.ts). Pure, like web/src/detail.ts: the store is injected, so a node test needs no DOM.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
	loadSendKey,
	macBrowser,
	parseSendKey,
	SEND_KEY_STORE,
	type SendKey,
	type SendKeyEvent,
	saveSendKey,
	sendKeyLabel,
	shouldSend,
} from "../../web/src/send-key.ts";

const root = path.resolve(import.meta.dirname, "../..");

/** A localStorage stand-in: the entries, and a store whose reads and writes throw (a blocked one). */
function fakeStore(initial: Record<string, string> = {}, blocked = false) {
	const data = new Map(Object.entries(initial));
	return {
		data,
		getItem: (key: string): string | null => {
			if (blocked) throw new Error("blocked");
			return data.get(key) ?? null;
		},
		setItem: (key: string, value: string): void => {
			if (blocked) throw new Error("blocked");
			data.set(key, value);
		},
	};
}

/** An Enter key press; the overrides are what the rule reads. */
const enter = (extra: Partial<SendKeyEvent> = {}): SendKeyEvent => ({
	key: "Enter",
	shiftKey: false,
	metaKey: false,
	ctrlKey: false,
	isComposing: false,
	keyCode: 13,
	...extra,
});

// ───────────────────────────── the stored choice ─────────────────────────────

test("send key: the default is Enter, and only 'mod-enter' means the chord; junk, a missing store and a blocked one are all Enter", () => {
	assert.equal(SEND_KEY_STORE, "pibot.send-key");
	assert.equal(parseSendKey("mod-enter"), "mod-enter");
	for (const raw of ["enter", "", "MOD-ENTER", "mod_enter", "mod-enter ", null, undefined, "1"])
		assert.equal(parseSendKey(raw), "enter", String(raw));

	const empty = fakeStore();
	assert.equal(loadSendKey(empty), "enter", "nothing stored yet");
	saveSendKey("mod-enter", empty);
	assert.equal(empty.data.get(SEND_KEY_STORE), "mod-enter", "stored under the one key");
	assert.equal(loadSendKey(empty), "mod-enter", "remembered across a reload");
	saveSendKey("enter", empty);
	assert.equal(loadSendKey(empty), "enter", "and back");

	assert.equal(loadSendKey(fakeStore({ [SEND_KEY_STORE]: "nonsense" })), "enter");
	const blocked = fakeStore({}, true);
	assert.equal(loadSendKey(blocked), "enter", "a blocked store is the default");
	assert.doesNotThrow(() => saveSendKey("mod-enter", blocked), "a write that throws is swallowed");
	assert.equal(
		loadSendKey(undefined),
		"enter",
		"no localStorage at all (a node import) is the default",
	);
	assert.doesNotThrow(() => saveSendKey("mod-enter", undefined));
});

test("send key: the label is ⌘↵ on a Mac and Ctrl+Enter everywhere else", () => {
	assert.equal(sendKeyLabel(true), "⌘↵");
	assert.equal(sendKeyLabel(false), "Ctrl+Enter");
	assert.equal(
		macBrowser(),
		false,
		"no window in node: never a Mac (a server-side render says Ctrl+Enter)",
	);
});

// ───────────────────────────── which Enter sends ─────────────────────────────

test("Enter mode (the default): Enter sends, Shift+Enter starts a line, and the chords send as Enter always did", () => {
	assert.equal(shouldSend(enter(), "enter"), true);
	assert.equal(shouldSend(enter({ metaKey: true }), "enter"), true, "⌘↵ still sends");
	assert.equal(shouldSend(enter({ ctrlKey: true }), "enter"), true, "Ctrl+↵ still sends");
	assert.equal(
		shouldSend(enter({ shiftKey: true }), "enter"),
		false,
		"Shift+Enter is the new line",
	);
	assert.equal(shouldSend(enter({ shiftKey: true, metaKey: true }), "enter"), false);
	// Anything that is not Enter is the browser's: typing, Backspace, an arrow, Tab, Esc.
	for (const key of ["a", "Tab", "Escape", "Backspace", "ArrowLeft", "Process"])
		assert.equal(shouldSend(enter({ key }), "enter"), false, key);
});

test("⌘↵ mode: only ⌘↵ / Ctrl+↵ sends — a plain Enter is left to the browser and starts a new line", () => {
	assert.equal(shouldSend(enter({ metaKey: true }), "mod-enter"), true, "⌘↵ on a Mac");
	assert.equal(shouldSend(enter({ ctrlKey: true }), "mod-enter"), true, "Ctrl+↵ elsewhere");
	assert.equal(shouldSend(enter(), "mod-enter"), false, "a plain Enter adds a line");
	assert.equal(
		shouldSend(enter({ shiftKey: true }), "mod-enter"),
		false,
		"Shift+Enter still adds a line",
	);
	assert.equal(
		shouldSend(enter({ shiftKey: true, metaKey: true }), "mod-enter"),
		false,
		"⌘⇧↵ is not the send chord",
	);
	assert.equal(shouldSend(enter({ key: "Tab" }), "mod-enter"), false);
});

test("an IME's Enter never sends, in either mode: isComposing, and Safari's keyCode 229 after compositionend", () => {
	for (const pref of ["enter", "mod-enter"] as SendKey[]) {
		assert.equal(shouldSend(enter({ isComposing: true }), pref), false, `${pref}: composing`);
		assert.equal(
			shouldSend(enter({ isComposing: true, metaKey: true, ctrlKey: true }), pref),
			false,
			`${pref}: a composing chord too (Vietnamese)`,
		);
		assert.equal(shouldSend(enter({ keyCode: 229 }), pref), false, `${pref}: keyCode 229`);
		assert.equal(
			shouldSend(enter({ keyCode: 229, metaKey: true }), pref),
			false,
			`${pref}: keyCode 229 with ⌘`,
		);
		// Someone typing with an IME: the Enter that ends a word arrives with keyCode 229 and isComposing false.
		assert.equal(
			shouldSend(enter({ isComposing: false, keyCode: 229 }), pref),
			false,
			`${pref}: the Vietnamese Enter`,
		);
	}
});

// ───────────────────────────── the composer uses it (source text) ─────────────────────────────

test("composer: one send rule, asked of send-key.ts with the live choice; the mention picker's Enter returns above it", () => {
	const composer = readFileSync(path.join(root, "web", "src", "Composer.tsx"), "utf8");
	// The key press goes through the pure rule, with the four modifiers and both IME signals read off the event.
	assert.match(
		composer,
		/!shouldSend\(\s*\{[\s\S]*?key: event\.key,[\s\S]*?shiftKey: event\.shiftKey,[\s\S]*?metaKey: event\.metaKey,[\s\S]*?ctrlKey: event\.ctrlKey,[\s\S]*?isComposing: event\.nativeEvent\.isComposing,[\s\S]*?keyCode: event\.keyCode,[\s\S]*?\},[\s\S]*?loadSendKey\(\),\s*\)\s*\)\s*return;/,
		"the composer asks send-key.ts rather than keeping its own copy of the rule",
	);
	// The choice is read on the key press itself: a change in Settings applies without a reload.
	assert.equal([...composer.matchAll(/loadSendKey\(\)/g)].length, 1, "read live, once");
	assert.doesNotMatch(composer, /localStorage/, "the storage rules live in send-key.ts only");
	assert.doesNotMatch(composer, /event\.key !== "Enter"/, "the old inline Enter rule is gone");
	// The rule decides, then preventDefault + submit: a key left to the browser is never prevented.
	assert.match(
		composer,
		/\t+\)\n\t+\)\n\t+return;\n\t+event\.preventDefault\(\);\n\t+void submit\(\);/,
	);
	// The @ picker's Enter picks — before the send rule sees it — and an IME's Enter does not pick either.
	const pickerAt = composer.indexOf('if ((key === "Enter" && !event.shiftKey) || key === "Tab") {');
	const ruleAt = composer.indexOf("!shouldSend(");
	assert.ok(pickerAt > 0 && ruleAt > pickerAt, "the picker's Enter returns before the send rule");
	assert.match(
		composer,
		/matches\.length > 0 && !event\.nativeEvent\.isComposing && event\.keyCode !== 229/,
	);
	// Chat, RoomChat and NewRoom share this one composer, so all three get the choice.
	for (const file of ["Chat.tsx", "RoomChat.tsx", "NewRoom.tsx"])
		assert.match(readFileSync(path.join(root, "web", "src", file), "utf8"), /<Composer\b/, file);
});
