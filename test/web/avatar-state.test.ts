// The chat avatar's state mapping (web/src/avatar.ts `avatarState`): Chat.tsx and Timeline.tsx feed it the facts
// the UI already knows and the answer picks which pose/animation app.css plays. Priority: a failure reads first,
// then a retry, a wanted decision, the finished beat, then the run's own phases; a running tool outranks streaming
// and thinking even before the first token — matching `workingPhrase` in turns.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { avatarState, doneBeatNext } from "../../web/src/avatar.ts";

test("avatarState: nothing running is idle, even with leftover facts unset", () => {
	assert.equal(avatarState({}), "idle");
	assert.equal(avatarState({ busy: false, partial: false, toolRunning: false }), "idle");
});

test("avatarState: a failure reads first, even while the stream still says busy", () => {
	assert.equal(avatarState({ failed: true }), "error");
	assert.equal(
		avatarState({ failed: true, busy: true, partial: true, toolRunning: true }),
		"error",
	);
});

test("avatarState: retrying outranks approval, running tools and streaming", () => {
	assert.equal(avatarState({ busy: true, retrying: true }), "retrying");
	assert.equal(
		avatarState({ busy: true, retrying: true, approval: true, toolRunning: true, partial: true }),
		"retrying",
	);
});

test("avatarState: a pending approval outranks the run's own phases", () => {
	assert.equal(avatarState({ approval: true }), "approval");
	assert.equal(avatarState({ approval: true, busy: true, partial: true }), "approval");
});

test("avatarState: the done beat plays after a run closed well", () => {
	assert.equal(avatarState({ done: true }), "done");
	// The beat never hides a failure, retry, or a wanted decision (priority above).
	assert.equal(avatarState({ done: true, failed: true }), "error");
	assert.equal(avatarState({ done: true, retrying: true }), "retrying");
	assert.equal(avatarState({ done: true, approval: true }), "approval");
});

test("avatarState: busy with nothing streamed and no step is thinking", () => {
	assert.equal(avatarState({ busy: true }), "thinking");
	assert.equal(avatarState({ busy: true, partial: false, toolRunning: false }), "thinking");
});

test("avatarState: a running tool is the tool pose, even before the first token", () => {
	assert.equal(avatarState({ busy: true, toolRunning: true }), "tool");
	assert.equal(avatarState({ busy: true, partial: true, toolRunning: true }), "tool");
});

test("avatarState: streamed text with no step running is streaming", () => {
	assert.equal(avatarState({ busy: true, partial: true }), "streaming");
});

// The beat decision itself (web/src/avatar.ts `doneBeatNext`): Chat.tsx calls it on an open↔closed transition and
// times the ~1 s it allows. A clean close beats, a failure — any reason, an abort included — never does, and a
// turn reopening inside the beat clears it (a leftover "done" must not sit over the next turn's phases).

test("doneBeatNext: a turn that closed well starts the beat", () => {
	assert.equal(doneBeatNext({ wasOpen: true, open: false }), true);
});

test("doneBeatNext: a closing failure — aborted included — skips the beat", () => {
	assert.equal(doneBeatNext({ wasOpen: true, open: false, failure: { reason: "aborted" } }), false);
	assert.equal(doneBeatNext({ wasOpen: true, open: false, failure: { reason: "error" } }), false);
});

test("doneBeatNext: a turn reopening inside the beat clears it", () => {
	assert.equal(doneBeatNext({ wasOpen: false, open: true }), false);
	assert.equal(doneBeatNext({ wasOpen: true, open: true }), false);
});

test("doneBeatNext: anything else keeps what there is (no transition, no beat)", () => {
	assert.equal(doneBeatNext({ wasOpen: false, open: false }), false);
});
