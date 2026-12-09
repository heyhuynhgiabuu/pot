// The bot's computer in the info pane (docs/info-pane-plan.md, slice 3): the words for its state and the poll that keeps
// them true. The server knows (GET /api/bots/:slug/computer); the page only asks, ~10 s apart, while the pane is open and
// the tab is visible. No React: the clock, the visibility and the request are injected so a test drives them.
import { UnauthorizedError } from "./api.ts";
import { tr } from "./i18n.ts";

export type ComputerStatus = "awake" | "asleep" | "none";

/** How often the open pane asks. */
export const COMPUTER_POLL_MS = 10_000;

/** The status a reply carries, or undefined for anything the page does not know (the card then stays hidden). */
export function parseComputer(value: unknown): ComputerStatus | undefined {
	return value === "awake" || value === "asleep" || value === "none" ? value : undefined;
}

/** The small grey line under "Bot's computer": the state, or (sandbox off) that there is no separate computer. */
export function computerLine(status: ComputerStatus): string {
	return status === "awake"
		? tr("Awake")
		: status === "asleep"
			? tr("Asleep")
			: tr("Runs directly on this computer");
}

export type ComputerWatch = {
	/** One request for the status (rejects with `UnauthorizedError` on a 401). */
	fetchStatus: () => Promise<{ status: string }>;
	/** The latest truth; `undefined` = unknown or the request failed (hide the card, no banner). */
	onStatus: (status: ComputerStatus | undefined) => void;
	/** The session is gone: the app's own sign-in handling. Polling stops. */
	onUnauthorized: () => void;
	/** Is the tab in front? A hidden tab does not ask (it asks at once when it comes back). */
	visible: () => boolean;
	/** Run `listener` when the tab is shown or hidden; returns the way to stop. */
	onVisibility: (listener: () => void) => () => void;
	every: (tick: () => void, ms: number) => () => void;
};

/** Ask now (if the tab is visible), then every `COMPUTER_POLL_MS` and whenever the tab comes back; returns the stop. */
export function watchComputer(watch: ComputerWatch): () => void {
	let stopped = false;
	let inFlight = false;
	const ask = (): void => {
		if (stopped || inFlight || !watch.visible()) return;
		inFlight = true;
		watch
			.fetchStatus()
			.then(
				(reply) => {
					if (!stopped) watch.onStatus(parseComputer(reply.status));
				},
				(cause: unknown) => {
					if (stopped) return;
					if (cause instanceof UnauthorizedError) {
						stop();
						watch.onUnauthorized();
					} else watch.onStatus(undefined);
				},
			)
			.finally(() => {
				inFlight = false;
			});
	};
	const stopTimer = watch.every(ask, COMPUTER_POLL_MS);
	const stopVisibility = watch.onVisibility(ask);
	const stop = (): void => {
		stopped = true;
		stopTimer();
		stopVisibility();
	};
	ask();
	return stop;
}
