// Wait for a bot's live run to clear, or for an absolute deadline (scheduled routines and ask_bot).
// TaskRuntime watches end with the invocation (pi-durable dist/types.d.ts:230-233).
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, LiveDoc, type TaskRuntime } from "@earendil-works/pi-durable";

type ClockAndWatch = Pick<
	TaskRuntime<unknown, unknown, unknown, object>,
	"now" | "setTimer" | "watchDoc"
>;

/** Wake on idle, deadline or cancellation. The caller must recheck both time and busy state at admission. */
export async function waitForIdle(
	runtime: ClockAndWatch,
	conversation: ConversationId,
	deadline: number,
	context: Context,
): Promise<void> {
	if (runtime.now() >= deadline) return;
	const watch = await runtime.watchDoc(LiveDoc, conversation, context);
	if (!watch) return;
	let disarm: (() => void) | undefined;
	try {
		if (!watch.value.run || runtime.now() >= deadline) return;
		const ready = new Promise<void>((resolve) => {
			disarm = runtime.setTimer(resolve, Math.max(0, deadline - runtime.now()));
			watch.start(async (call) => {
				if (call.kind === "value" && (call.retired || !call.value.run)) resolve();
			});
		});
		await Promise.race([ready, watch.closed]);
	} finally {
		disarm?.();
		await watch.stop();
	}
}
