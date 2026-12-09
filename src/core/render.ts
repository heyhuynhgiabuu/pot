// Renders conversation.watch() values as terminal output: streamed partials, tool one-liners, final answers.
// The first update only marks state as seen, so a restart does not reprint history.
import type { ConversationView, LiveState, ToolDiagnostic } from "@earendil-works/pi-durable";
import { AssistantEntry, ResetEntry, ToolResultEntry, UserEntry } from "@earendil-works/pi-durable";
import {
	ROUTINE_ENTRY_KIND,
	ROUTINE_MISSED_ENTRY_KIND,
	ROUTINE_PAUSED_ENTRY_KIND,
} from "./routine-store.ts";
import { isQuietAnswer } from "./routines.ts";
import { ASK_ENTRY_KIND } from "./team.ts";
import { answerText, firstLine, messageText } from "./text.ts";
import {
	MONTHLY_WARNING_ENTRY_KIND,
	SPEND_LIMIT_ENTRY_KIND,
	WEEKLY_LIMIT_ENTRY_KIND,
	WEEKLY_WARNING_ENTRY_KIND,
} from "./usage.ts";
import { USER_ENTRY_KIND, userEntryExcerpt } from "./user-input.ts";

/** Text of a result's output, without the rendered diagnostics block (`<harness>…</harness>`). */
export function resultOutputText(message: { content: unknown }): string {
	const blocks = Array.isArray(message.content) ? message.content : [];
	return blocks
		.filter(
			(block) =>
				block.type === "text" &&
				!(block.text.startsWith("<harness>") && block.text.endsWith("</harness>")),
		)
		.map((block) => block.text)
		.join("\n");
}

/** The real failure text of an error result: its error diagnostics, else its output. */
export function resultFailureText(diagnostics: readonly ToolDiagnostic[], output: string): string {
	const errors = diagnostics.filter((diagnostic) => diagnostic.severity === "error");
	if (errors.length > 0) return errors.map((diagnostic) => diagnostic.message).join("; ");
	return output || "failed";
}

/** Turns `conversation.watch()` values into printable text deltas, without reprinting what it already showed. */
export class LiveRenderer {
	private readonly write: (text: string) => void;
	private readonly seen = new Set<number>();
	private readonly slots = new Map<string, string>();
	private started = false;
	/** What of the current streamed partial is already on screen ("" when no partial line is open). */
	private printedPartial = "";
	/** The failure line already shown, so it prints once and clears when the failure does. */
	private printedFailure = "";
	/**
	 * The current run was started by a routine: its streamed text is held back and an answer that says "nothing new"
	 * (`NOTHING_NEW`) is not printed at all — the user never sees the sentinel (routines.ts `isQuietAnswer`).
	 */
	private quiet = false;

	constructor(write: (text: string) => void = (text) => process.stdout.write(text)) {
		this.write = write;
	}

	update(view: ConversationView): void {
		const live = view.docs["pi.live"] as LiveState | undefined;
		if (!this.started) {
			this.started = true;
			for (const entry of view.entries) this.seen.add(entry.id);
			for (const slot of live?.tools ?? []) this.slots.set(slot.callId, slot.status);
			this.printedFailure = failureText(live);
			return;
		}
		this.printEntries(view, live);
		this.printPartial(live);
		this.printTools(view, live);
		this.printFailure(live);
	}

	private printEntries(view: ConversationView, live: LiveState | undefined): void {
		for (const entry of view.entries) {
			if (this.seen.has(entry.id)) continue;
			this.seen.add(entry.id);
			if (
				entry.kind === "job-started" ||
				entry.kind === "pibot.job-result" ||
				entry.kind === ROUTINE_MISSED_ENTRY_KIND
			) {
				const data = (entry.data ?? {}) as {
					title?: string;
					status?: string;
					summary?: string;
					text?: string;
					hideIfQuiet?: boolean;
					routineNotify?: string;
					silent?: boolean;
					name?: string;
					at?: number;
					routine?: boolean;
					test?: boolean;
				};
				if (entry.kind === "job-started" && data.routine && !data.test) continue;
				if (
					entry.kind === "pibot.job-result" &&
					(data.silent === true ||
						(data.routineNotify === "silent" && data.hideIfQuiet !== false) ||
						(data.hideIfQuiet && data.status === "done" && isQuietAnswer(data.summary ?? "")))
				)
					continue;
				this.closePartial();
				if (entry.kind === "job-started")
					this.line(`Started background job: ${data.title ?? "Job"}`);
				else if (entry.kind === ROUTINE_MISSED_ENTRY_KIND)
					this.line(
						`! routine ${JSON.stringify(data.name ?? "Routine")} missed a run${data.at ? ` at ${new Date(data.at).toLocaleString()}` : ""}; choose Run now or Skip in its chat`,
					);
				else
					this.line(
						`${data.title ?? "Background job"} (${data.status ?? "finished"}): ${data.summary ?? data.text ?? ""}`,
					);
			} else if (entry.kind === "pibot.job-wake") {
				this.closePartial();
				this.quiet = false;
			} else if (entry.kind === ROUTINE_ENTRY_KIND) {
				this.closePartial();
				// Only a scheduled run can be quiet: a test run's answer is why the user asked for it.
				this.quiet = !isTestRun(entry.data);
			} else if (entry.kind === SPEND_LIMIT_ENTRY_KIND) {
				this.closePartial();
				this.line("! monthly spend limit reached: new work waits (Settings › Usage)");
			} else if (entry.kind === MONTHLY_WARNING_ENTRY_KIND) {
				this.closePartial();
				this.line("! reached 80% of the monthly spend limit");
			} else if (entry.kind === WEEKLY_LIMIT_ENTRY_KIND) {
				this.closePartial();
				const bot =
					entry.data && typeof entry.data === "object" && "botName" in entry.data
						? String((entry.data as { botName?: unknown }).botName ?? "")
						: "";
				this.line(`! weekly limit reached${bot ? ` for ${bot}` : ""}: new work waits (Settings)`);
			} else if (entry.kind === WEEKLY_WARNING_ENTRY_KIND) {
				this.closePartial();
				const bot =
					entry.data && typeof entry.data === "object" && "botName" in entry.data
						? String((entry.data as { botName?: unknown }).botName ?? "")
						: "";
				this.line(`! ${bot || "bot"} reached 80% of its weekly spend limit`);
			} else if (entry.kind === ROUTINE_PAUSED_ENTRY_KIND) {
				this.closePartial();
				this.line(
					`! routine ${JSON.stringify(routineName(entry.data))} paused itself after repeated failures`,
				);
			} else if (
				UserEntry.is(entry) ||
				entry.kind === ASK_ENTRY_KIND ||
				entry.kind === USER_ENTRY_KIND
			) {
				this.closePartial();
				this.quiet = false;
				// A stamped user message shows the text as typed, not the time line the model got.
				this.line(`» ${firstLine(userEntryExcerpt(entry) ?? messageText(entry.model?.[0]), 200)}`);
			} else if (AssistantEntry.is(entry)) {
				const message = entry.model?.[0];
				if (message?.role !== "assistant") continue;
				const text = messageText(message);
				if (text) {
					if (this.quiet) {
						// A routine run: nothing of it was streamed, and "nothing new" is not worth a line.
						this.printedPartial = "";
						if (!isQuietAnswer(text)) this.line(text);
					} else if (this.printedPartial && text.startsWith(this.printedPartial)) {
						// The streamed partial usually already showed most of this; print only the rest.
						this.write(text.slice(this.printedPartial.length));
						this.closePartial(); // ends the streamed line
					} else {
						this.closePartial();
						this.line(text);
					}
				}
				if (message.stopReason === "error")
					this.line(`! model error: ${message.errorMessage ?? "unknown"}`);
			} else if (ToolResultEntry.is(entry)) {
				const message = entry.model?.[0];
				if (message?.role !== "toolResult") continue;
				const output = resultOutputText(message);
				if (message.isError) {
					this.line(
						`← ${message.toolName} failed: ${firstLine(resultFailureText(entry.data.diagnostics, output))}`,
					);
				} else {
					this.line(`← ${message.toolName}${output ? `: ${firstLine(output)}` : ""}`);
				}
			} else if (ResetEntry.is(entry)) {
				this.closePartial();
				this.quiet = false;
				this.line("— new context —");
			}
		}
		// A tool round starting closes the streamed answer line.
		if (live?.tools?.length) this.closePartial();
	}

	private printPartial(live: LiveState | undefined): void {
		const message = live?.generation?.message;
		if (!message) return;
		const text = answerText(
			(message.content ?? []).flatMap((block) => (block.type === "text" ? [block.text] : [])),
		);
		if (!text || text === this.printedPartial) return;
		// A routine run may answer "nothing new": hold the text back until the answer is committed (see `quiet`).
		if (this.quiet) return;
		if (text.startsWith(this.printedPartial)) {
			this.write(text.slice(this.printedPartial.length));
		} else {
			// A retry restarted the answer from scratch.
			this.closePartial();
			this.write(text);
		}
		this.printedPartial = text;
	}

	private printTools(view: ConversationView, live: LiveState | undefined): void {
		if (!live?.tools?.length) return;
		// Model-issued call arguments live in the tool-calling assistant entry, keyed by call id.
		const argsByCallId = new Map<string, unknown>();
		for (const entry of view.entries) {
			if (!AssistantEntry.is(entry)) continue;
			for (const block of entry.model?.[0]?.role === "assistant"
				? (entry.model[0].content ?? [])
				: []) {
				if (block.type === "toolCall") argsByCallId.set(block.id, block.arguments);
			}
		}
		for (const slot of live.tools) {
			if (this.slots.get(slot.callId) === slot.status) continue;
			const first = !this.slots.has(slot.callId);
			this.slots.set(slot.callId, slot.status);
			if (first && slot.status !== "done") {
				const args = JSON.stringify(argsByCallId.get(slot.callId) ?? {});
				this.line(`· ${slot.name} ${args.length > 80 ? `${args.slice(0, 80)}…` : args}`);
			} else if (slot.status === "done" && !slot.entry) {
				this.line(`✗ ${slot.name} (no result)`);
			}
		}
	}

	private printFailure(live: LiveState | undefined): void {
		const text = failureText(live);
		if (text === this.printedFailure) return;
		this.printedFailure = text;
		if (text) this.line(text);
	}

	/** End the partial line, if one is open. */
	private closePartial(): void {
		if (this.printedPartial) {
			this.write("\n");
			this.printedPartial = "";
		}
	}

	private line(text: string): void {
		this.write(`${text}\n`);
	}
}

/** Whether a `ROUTINE_ENTRY_KIND` entry is a test run (`data.test === true`). */
function isTestRun(data: unknown): boolean {
	return Boolean(data && typeof data === "object" && (data as { test?: unknown }).test === true);
}

/** The routine name in a `ROUTINE_PAUSED_ENTRY_KIND` entry's data ("" when it is not a name). */
function routineName(data: unknown): string {
	if (data && typeof data === "object" && "name" in data) {
		const name = (data as { name?: unknown }).name;
		if (typeof name === "string") return name;
	}
	return "";
}

function failureText(live: LiveState | undefined): string {
	const failure = live?.runFailure;
	if (!failure) return "";
	return `! run ended without an answer: ${failure.reason}${failure.detail ? ` — ${failure.detail}` : ""}`;
}
