// Jobs S5: browser-independent refresh controller for jobs, active counts and open work receipts.
import { UnauthorizedError } from "./api.ts";
import type { EntryDto } from "./state.ts";

const ACTIVE_MS = 3_000;
const IDLE_MS = 30_000;

/** Jobs that still occupy the queue or can continue working. */
export function activeJob(status: string): boolean {
	return status === "queued" || status === "running" || status === "needs-you";
}

/** Whether the active-job count dropped from a previously observed count (a job settled). */
export function activeJobsFell(previous: number | undefined, next: number | undefined): boolean {
	return previous !== undefined && next !== undefined && next < previous;
}

/** Stream entries that can change a job's state and the sidebar count. */
export function jobEntriesChanged(entries: readonly EntryDto[]): boolean {
	return entries.some((entry) => {
		switch (entry.kind) {
			case "job-started":
			case "job-result":
				return true;
			case "approval":
			case "approval-update":
				return entry.approval.jobId !== undefined;
			default:
				return false;
		}
	});
}

/** A published resource snapshot, without its refresh action. */
export type JobSnapshot<T> = { data?: T; error?: string; loading: boolean };

/** Poll for job activity, an open receipt, or a resource at a fixed or data-dependent interval. */
export type JobPollMode<T> =
	| { kind: "jobs"; active: (data: T | undefined) => boolean }
	| { kind: "receipt"; active: boolean }
	| { kind: "every"; ms: number }
	| {
			kind: "dynamic";
			ms: (data: T | undefined, polling: boolean) => number | undefined;
			retryMs: number;
	  };

type JobWatch<T> = {
	read: () => Promise<T>;
	publish: (snapshot: JobSnapshot<T>) => void;
	onUnauthorized: () => void;
	visible: () => boolean;
	onVisibility: (listener: () => void) => () => void;
	after: (listener: () => void, ms: number) => () => void;
};

/** Start polling a visible resource. Timers, reads and visibility are supplied by the caller. */
export function watchJobs<T>(watch: JobWatch<T>, mode: JobPollMode<T>) {
	let stopped = false;
	let inFlight = false;
	let pending = false;
	let stopTimer: (() => void) | undefined;
	let snapshot: JobSnapshot<T> = { loading: true };
	let previous = "";
	let receiptActive = mode.kind === "receipt" ? mode.active : undefined;
	let polling = true;

	const clearTimer = () => {
		stopTimer?.();
		stopTimer = undefined;
	};
	const nextDelay = (): number | undefined => {
		if (receiptActive === false) return undefined;
		if (mode.kind === "dynamic") {
			return snapshot.error === undefined ? mode.ms(snapshot.data, polling) : mode.retryMs;
		}
		const idle = mode.kind === "jobs" && !mode.active(snapshot.data);
		const delay = mode.kind === "every" ? mode.ms : idle ? IDLE_MS : ACTIVE_MS;
		if (!polling && snapshot.error === undefined) return undefined;
		return delay;
	};
	const schedule = () => {
		clearTimer();
		if (stopped || inFlight || !watch.visible()) return;
		const delay = nextDelay();
		if (delay !== undefined) stopTimer = watch.after(reload, delay);
	};
	const publish = (next: JobSnapshot<T>) => {
		const serialized = JSON.stringify(next);
		if (serialized === previous) return;
		previous = serialized;
		snapshot = next;
		watch.publish(next);
	};
	const stop = () => {
		if (stopped) return;
		stopped = true;
		clearTimer();
		unlisten();
	};
	const load = async () => {
		if (stopped) return;
		clearTimer();
		pending = true;
		if (inFlight || !watch.visible()) return;
		pending = false;
		inFlight = true;
		try {
			const data = await watch.read();
			if (!stopped) publish({ data, loading: false });
		} catch (cause) {
			if (stopped) return;
			if (cause instanceof UnauthorizedError) {
				stop();
				watch.onUnauthorized();
			} else {
				publish({
					data: snapshot.data,
					error: cause instanceof Error ? cause.message : String(cause),
					loading: false,
				});
			}
		} finally {
			inFlight = false;
			if (!stopped && watch.visible()) {
				if (pending) reload();
				else schedule();
			}
		}
	};
	const reload = () => void load();
	const unlisten = watch.onVisibility(() => {
		if (!watch.visible()) clearTimer();
		else if (pending || (polling && receiptActive !== false)) reload();
	});
	reload();
	return {
		reload,
		stop,
		setReceiptActive(active: boolean) {
			if (receiptActive === undefined || receiptActive === active) return;
			receiptActive = active;
			reload();
		},
		setPolling(enabled: boolean) {
			if (polling === enabled) return;
			polling = enabled;
			if (!snapshot.loading) schedule();
		},
	};
}
