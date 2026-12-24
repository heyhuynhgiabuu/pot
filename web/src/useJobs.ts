// Jobs S5: refresh visible job data without resetting the UI on background reads.
import { useCallback, useEffect, useRef, useState } from "react";
import type { RunReceipt } from "../../src/core/run-receipt.ts";
import type { SyncTopic } from "../../src/shared/sync.ts";
import { api, type JobInfo, type RunningNow } from "./api.ts";
import { activeJob, type JobPollMode, type JobSnapshot, watchJobs } from "./job-poll.ts";
import type { Loaded } from "./Panels.tsx";
import type { SyncBus } from "./useSyncStream.ts";

/** Refresh the bot's jobs promptly while work is active and more slowly while idle. */
export function useJobs(
	slug: string,
	onUnauthorized: () => void,
	sync?: SyncBus,
): Loaded<JobInfo[]> {
	return useJobResource(
		slug,
		() => api.jobs(slug),
		{ kind: "jobs", active: (jobs) => jobs?.some((job) => activeJob(job.status)) ?? false },
		onUnauthorized,
		sync ? { bus: sync, topic: "jobs" } : undefined,
	);
}

/** The global count and the running list also poll during idle time to discover activity in unopened chats. */
export function useJobCount(
	active: boolean,
	onUnauthorized: () => void,
	sync?: SyncBus,
): Loaded<RunningNow> {
	return useJobResource(
		active ? "count" : undefined,
		api.runningNow,
		{ kind: "jobs", active: (now) => Boolean(now?.active) },
		onUnauthorized,
		sync ? { bus: sync, topic: "jobs" } : undefined,
	);
}

/** Read an open receipt once more when the job becomes terminal. */
export function useJobReceipt(
	slug: string,
	id: string,
	active: boolean,
	onUnauthorized: () => void,
): Loaded<RunReceipt> {
	return useJobResource(
		`${slug}/${id}`,
		() => api.jobReceipt(slug, id),
		{ kind: "receipt", active },
		onUnauthorized,
	);
}

/** Refresh jobs and the Needs you inbox according to their polling mode while the tab is visible. */
export function useJobResource<T>(
	key: string | undefined,
	read: () => Promise<T>,
	mode: JobPollMode<T>,
	onUnauthorized: () => void,
	sync?: { bus: SyncBus; topic: SyncTopic },
): Loaded<T> {
	const [state, setState] = useState<{ key: string; snapshot: JobSnapshot<T> }>();
	const inputs = useRef({ read, mode, onUnauthorized });
	inputs.current = { read, mode, onUnauthorized };
	const poll = useRef<ReturnType<typeof watchJobs<T>>>(undefined);
	const reload = useCallback(() => poll.current?.reload(), []);
	const receiptActive = mode.kind === "receipt" ? mode.active : undefined;
	const syncLive = sync?.bus.live === true;
	const syncLiveRef = useRef(syncLive);
	syncLiveRef.current = syncLive;
	const syncSubscribe = sync?.bus.subscribe;
	const syncTopic = sync?.topic;

	useEffect(() => {
		if (key === undefined) {
			setState(undefined);
			return;
		}
		const watcher = watchJobs(
			{
				read: () => inputs.current.read(),
				publish: (snapshot) => setState({ key, snapshot }),
				onUnauthorized: () => inputs.current.onUnauthorized(),
				visible: () => !document.hidden,
				onVisibility: (listener) => {
					document.addEventListener("visibilitychange", listener);
					return () => document.removeEventListener("visibilitychange", listener);
				},
				after: (listener, ms) => {
					const timer = setTimeout(listener, ms);
					return () => clearTimeout(timer);
				},
			},
			inputs.current.mode,
		);
		watcher.setPolling(!syncLiveRef.current);
		poll.current = watcher;
		return () => {
			watcher.stop();
			poll.current = undefined;
		};
	}, [key]);

	useEffect(() => {
		poll.current?.setPolling(!syncLive);
	}, [syncLive]);

	useEffect(() => {
		if (key === undefined || !syncSubscribe || !syncTopic) return;
		return syncSubscribe(syncTopic, reload);
	}, [key, syncSubscribe, syncTopic, reload]);

	useEffect(() => {
		if (receiptActive !== undefined) poll.current?.setReceiptActive(receiptActive);
	}, [receiptActive]);

	return {
		...(state?.key === key && state ? state.snapshot : { loading: key !== undefined }),
		reload,
	};
}
