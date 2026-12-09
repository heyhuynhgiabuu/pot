// A child-process helper for crash tests: SIGKILL exactly after the Nth commit matching a predicate is stored.
//
// Why an observer and not a timer: pi-durable publishes a stored commit to `observeCommits()` observers only once
// Storage stored it, and the dispatch runs "a microtask later, before every wait the commit resolves"
// (node_modules/@earendil-works/pi-durable/dist/types.d.ts:1124-1135, `Session.observeCommits`; `CommitPublication` at
// :926-935 is "Every immutable change one Session storage transaction stored, with its `seq`"). So a kill inside
// `advance` lands after the commit is durable and before the code that follows `commit()` in the caller can run — the
// crash window a test wants (a decision stored, its grant file not written). `advance` must stay synchronous and must
// not call the Session (same doc comment); killing the process is neither.
import type {
	CommitObservation,
	CommitPublication,
	DocumentCommitChange,
	Harness,
} from "@earendil-works/pi-durable";

/** What a crash point looks for in one stored commit. Synchronous: it runs on the Session's dispatch, not a task. */
export type CommitMatch = (publication: Readonly<CommitPublication>) => boolean;

/** A document change that created or updated a document (never a retirement or a child copy). */
export type StoredDocumentChange = Extract<DocumentCommitChange, { kind: "change" }>;

/**
 * Kill this process with SIGKILL right after the `times`-th commit `match` accepts (default the first).
 * Returns the observation, so a caller that never crashes (a test of the matcher itself) can detach it.
 */
export function crashAfterCommit(
	harness: Pick<Harness, "observeCommits">,
	match: CommitMatch,
	options: { times?: number; beforeKill?: (publication: Readonly<CommitPublication>) => void } = {},
): CommitObservation {
	const times = options.times ?? 1;
	let seen = 0;
	return harness.observeCommits({
		advance: (publication) => {
			if (!match(publication)) return;
			seen += 1;
			if (seen < times) return;
			options.beforeKill?.(publication);
			process.kill(process.pid, "SIGKILL");
		},
		end: () => {},
	});
}

/**
 * The first stored document change of `docKind` (e.g. `pibot.approval`) that `accept` takes, or undefined. A retired
 * document publishes as its retirement only, so this never reports one.
 */
export function documentChange(
	publication: Readonly<CommitPublication>,
	docKind: string,
	accept: (change: StoredDocumentChange) => boolean,
): StoredDocumentChange | undefined {
	for (const change of publication.changes) {
		if (change.type !== "document" || change.kind !== "change") continue;
		if (change.record.kind !== docKind) continue;
		if (accept(change)) return change;
	}
	return undefined;
}
