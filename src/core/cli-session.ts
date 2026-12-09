// The CLI's brain, separate from stdin/process handling so tests can drive it: the current bot, slash commands,
// plain-line input, and the watch + renderer attached to the current bot's conversation.
import { randomUUID } from "node:crypto";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { Conversation, ConversationWatch, Submission } from "@earendil-works/pi-durable";
import { LiveDoc } from "@earendil-works/pi-durable";
import { parseAllowHosts } from "../sandbox/env.ts";
import {
	BotBusyError,
	botBySlug,
	createBot,
	DeleteFilesError,
	deleteBot,
	effectiveAllowHosts,
	listBots,
	primarySlug,
	setBotAllowHosts,
	setBotModel,
	updateBot,
} from "./bots.ts";
import type { BotHarness } from "./harness.ts";
import type { ModelChoice } from "./models.ts";
import { LiveRenderer } from "./render.ts";
import { getOwnerTimezone } from "./routine-store.ts";
import { routineLines } from "./routines.ts";
import { lastFailedRun, noteStoppedRun } from "./stopped.ts";
import { userInput } from "./user-input.ts";

const ctx = BACKGROUND_CONTEXT;

export const HELP =
	"Commands: /bots | /bot new <slug> <role…> | /bot <slug> | /bot hosts <slug> [host,host|-|inherit] | /bot rename <slug> <new name> | /bot delete <slug> | /steer <text> | /abort | /reset | /routines | /model [provider/modelId] | /quit";

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export class CliSession {
	readonly bot: BotHarness;
	private readonly models: Models;
	private readonly log: (line: string) => void;
	private readonly write: (text: string) => void;
	private slug: string;
	private conversation: Conversation;
	private watch: ConversationWatch | undefined;
	/** `/bot delete <slug>` waits for a y/N line: the slug to delete once it is confirmed. */
	private pendingDelete: string | undefined;
	/** One renderer per bot, kept across switches: switching back prints what that bot produced meanwhile. */
	private readonly renderers = new Map<string, LiveRenderer>();
	/** Called when the watch of the current bot ends unexpectedly. */
	onWatchEnd: ((message: string) => void) | undefined;

	constructor(options: {
		bot: BotHarness;
		models: Models;
		/** One line of command output; default console.log. */
		log?: (line: string) => void;
		/** Streamed renderer output; default stdout. */
		write?: (text: string) => void;
	}) {
		this.bot = options.bot;
		this.models = options.models;
		this.log = options.log ?? ((line) => console.log(line));
		this.write = options.write ?? ((text) => process.stdout.write(text));
		// The CLI starts on the primary bot's conversation (the pointer, not the root: the role can be handed on, and the
		// root may belong to a deleted bot), which the harness read when it opened. `/bot <slug>` switches from there.
		this.slug = options.bot.initialPrimary.slug;
		this.conversation = options.bot.initialPrimary.conversation;
	}

	get currentSlug(): string {
		return this.slug;
	}

	get currentConversation(): Conversation {
		return this.conversation;
	}

	/** `pi> `, `researcher> `: the prompt shows the bot lines go to. */
	prompt(): string {
		return `${this.slug}> `;
	}

	/**
	 * Attach a watch to the current conversation. A bot's first renderer does not reprint history; its renderer is
	 * reused on later attaches, so entries produced while the bot was not watched print once on switching back.
	 */
	async attach(): Promise<void> {
		await this.detach();
		const slug = this.slug;
		const watch = await this.conversation.watch(ctx);
		let renderer = this.renderers.get(slug);
		if (!renderer) {
			renderer = new LiveRenderer(this.write);
			this.renderers.set(slug, renderer);
		}
		const active = renderer;
		this.watch = watch;
		active.update(watch.value);
		watch.start(async (call) => {
			if (call.kind === "value") active.update(call.value);
		});
		void watch.closed.then((end) => {
			if (end.kind === "stopped" || this.watch !== watch) return;
			this.onWatchEnd?.(
				`conversation watch of ${slug} ${end.kind}${"error" in end ? `: ${errorMessage(end.error)}` : ""}`,
			);
		});
	}

	async detach(): Promise<void> {
		const watch = this.watch;
		this.watch = undefined;
		await watch?.stop();
	}

	/** Make `slug` the current bot and move the watch + renderer to its conversation. */
	async switchTo(slug: string): Promise<void> {
		const bot = await botBySlug(this.bot.harness, slug);
		if (!bot) throw new Error(`unknown bot ${JSON.stringify(slug)}; /bots lists the team`);
		const conversation = await this.bot.harness.conversation(bot.conversationId, ctx);
		if (!conversation) throw new Error(`conversation of bot ${slug} is missing`);
		const previous = { slug: this.slug, conversation: this.conversation };
		this.slug = slug;
		this.conversation = conversation;
		try {
			await this.attach();
		} catch (error) {
			// Input must not route to a bot whose output is not shown: go back to the previous bot.
			this.slug = previous.slug;
			this.conversation = previous.conversation;
			await this.attach().catch(() => {});
			throw error;
		}
	}

	/** Submit a plain line to the current bot (a new message cancels this chat's pending approvals, same commit). */
	async submitInput(text: string): Promise<Submission> {
		const input = await userInput(this.bot, text, this.slug);
		return this.bot.approvals.submitUserMessage(this.conversation, {
			type: "input",
			...input,
			requestId: `cli:${randomUUID()}`,
		});
	}

	/** One input line: a slash command or plain text for the current bot. Returns a submission to await, if any. */
	async handleLine(line: string): Promise<Submission | undefined> {
		const trimmed = line.trim();
		if (this.pendingDelete !== undefined) {
			// The answer to "Delete <name>? [y/N]": anything but y/yes (an empty line too) cancels.
			const slug = this.pendingDelete;
			this.pendingDelete = undefined;
			if (/^y(es)?$/i.test(trimmed)) await this.deleteConfirmed(slug);
			else this.log(`· ${slug} was not deleted`);
			return;
		}
		if (!trimmed) return;
		return trimmed.startsWith("/") ? this.handleCommand(trimmed) : this.submitInput(trimmed);
	}

	private async currentModel(): Promise<ModelChoice | undefined> {
		const { model } = await this.conversation.agent(ctx);
		return model ? { provider: model.provider, modelId: model.modelId } : undefined;
	}

	private async botsTable(): Promise<string[]> {
		const lines: string[] = [];
		for (const bot of await listBots(this.bot.harness)) {
			const live = await this.bot.harness.snapshot(LiveDoc, bot.conversationId, ctx);
			const state = live?.run ? "busy" : "idle";
			const mark = bot.slug === this.slug ? "*" : " ";
			lines.push(`${mark} ${bot.slug}\t${bot.name}\t${state}\t${bot.role}`);
		}
		return lines;
	}

	/**
	 * `/bot hosts <slug>` shows the effective egress allowlist and where it comes from; with an argument it sets the
	 * bot's own list (`a.com,*.b.org`, `-` = none, `inherit` = back to PI_BOT_ALLOW_HOSTS).
	 */
	private async hostsCommand(slug: string, argument: string): Promise<void> {
		const record = await botBySlug(this.bot.harness, slug);
		if (!record) throw new Error(`unknown bot ${JSON.stringify(slug)}; /bots lists the team`);
		const note = this.bot.sandboxed ? "" : " (sandbox is off: the list is stored but not enforced)";
		const describe = (hosts: readonly string[]) =>
			hosts.length > 0 ? hosts.join(", ") : "none (no egress)";
		if (!argument) {
			const { hosts, source } = effectiveAllowHosts(record, this.bot.allowHosts);
			this.log(
				`hosts of ${slug}: ${describe(hosts)} — ${source === "bot" ? "set for this bot" : "inherited from PI_BOT_ALLOW_HOSTS"}${note}`,
			);
			return;
		}
		const hosts =
			argument === "inherit" ? undefined : argument === "-" ? [] : parseAllowHosts(argument);
		if (hosts?.length === 0 && argument !== "-")
			throw new Error("usage: /bot hosts <slug> [host,host|-|inherit]");
		const stored = await setBotAllowHosts(this.bot, slug, hosts);
		this.log(
			stored === undefined
				? `· hosts of ${slug} now inherited: ${describe(this.bot.allowHosts)}${note}`
				: `· hosts of ${slug} set to ${describe(stored)}; its VM restarts on the next tool call${note}`,
		);
	}

	/** `/bot delete <slug>`: check it can be deleted, then ask for y/N (the next line answers). */
	private async askDelete(slug: string): Promise<void> {
		const record = await botBySlug(this.bot.harness, slug);
		if (!record) throw new Error(`unknown bot ${JSON.stringify(slug)}; /bots lists the team`);
		// Only the bot that holds the primary role is protected (bots.ts deleteLocked checks it again in its commit).
		if (slug === (await primarySlug(this.bot.harness)))
			throw new Error(`${record.name} is your main bot, so it can't be deleted`);

		const live = await this.bot.harness.snapshot(LiveDoc, record.conversationId, ctx);
		if (live?.run) throw new BotBusyError(slug, "delete it");
		this.pendingDelete = slug;
		this.log(
			`Delete ${record.name} (${slug})? It will disappear from Pot with its notes and files. ` +
				`Its files are kept in ${path.join(this.bot.dataDir, "trash")}. [y/N]`,
		);
	}

	private async deleteConfirmed(slug: string): Promise<void> {
		let trash: string | undefined;
		let failure: DeleteFilesError | undefined;
		try {
			({ trash } = await deleteBot(this.bot, slug));
		} catch (error) {
			if (!(error instanceof DeleteFilesError)) throw error;
			failure = error; // the bot is gone anyway: leave it below, then report where its files are
		}
		this.renderers.delete(slug);
		if (!failure) this.log(`· deleted ${slug}${trash ? `; its files are in ${trash}` : ""}`);
		if (this.slug === slug) {
			// The primary bot's conversation: the pointer, read after the delete (it may name another bot than `pi`).
			const primary = await primarySlug(this.bot.harness);
			await this.switchTo(primary);
			this.log(`· now talking to ${primary}`);
		}
		if (failure) throw failure;
	}

	private async handleCommand(line: string): Promise<Submission | undefined> {
		const [command, ...rest] = line.split(/\s+/);
		if (command === undefined) {
			throw new Error("unreachable: String.prototype.split always returns at least one element");
		}
		const argument = line.slice(command.length).trim();
		switch (command) {
			case "/bots": {
				this.log("  slug\tname\tstate\trole");
				for (const row of await this.botsTable()) this.log(row);
				return;
			}
			case "/bot": {
				const [first, slug, ...role] = rest;
				if (first === "hosts") {
					if (!slug) throw new Error("usage: /bot hosts <slug> [host,host|-|inherit]");
					await this.hostsCommand(slug, role.join(","));
					return;
				}
				if (first === "rename") {
					const name = role.join(" ");
					if (!slug || !name) throw new Error("usage: /bot rename <slug> <new name>");
					const { name: stored } = await updateBot(this.bot.harness, slug, { name });
					this.log(`· ${slug} is now named ${stored}`);
					return;
				}
				if (first === "delete") {
					if (!slug || role.length > 0) throw new Error("usage: /bot delete <slug>");
					await this.askDelete(slug);
					return;
				}
				if (first === "new") {
					if (!slug || role.length === 0) throw new Error("usage: /bot new <slug> <role…>");
					const { bot } = await createBot(this.bot.harness, {
						slug,
						role: role.join(" "),
						dataDir: this.bot.dataDir,
					});
					this.log(`· created bot ${bot.slug} (/bot ${bot.slug} to talk to it)`);
					return;
				}
				if (!first || rest.length > 1)
					throw new Error(
						"usage: /bot <slug> | /bot new <slug> <role…> | /bot rename <slug> <new name> | /bot delete <slug>",
					);
				await this.switchTo(first);
				this.log(`· now talking to ${first}`);
				return;
			}
			case "/routines": {
				// Read-only: routines are set up by talking to the bot (the `routine` tool).
				const lines = await routineLines(this.bot.harness, this.conversation.id);
				if (lines.length === 0) {
					this.log(
						`${this.slug} has no routines. Ask it to set one up, e.g. "every weekday at 7, bring me the news".`,
					);
					return;
				}
				this.log(
					`Routines of ${this.slug} (times in ${await getOwnerTimezone(this.bot.harness)}):`,
				);
				for (const line of lines) this.log(`  ${line}`);
				return;
			}
			case "/steer": {
				if (!argument) throw new Error("usage: /steer <text>");
				const submission = await this.bot.approvals.submitUserMessage(this.conversation, {
					type: "input",
					...(await userInput(this.bot, argument, this.slug)),
					whenBusy: "steer",
					requestId: `cli:${randomUUID()}`,
				});
				this.log(`· submitted ${submission.id} (steer)`);
				return submission;
			}
			case "/abort": {
				// As the web's Stop (web/api.ts abortApi): the stopped turn gets its "Stopped." marker in the transcript.
				const before = await lastFailedRun(this.bot.harness, this.conversation.id);
				await this.conversation.abort(ctx);
				await noteStoppedRun(this.bot.harness, this.conversation, before, this.bot.now()).catch(
					() => {},
				);
				this.log("· aborted");
				return;
			}
			case "/reset": {
				// As a new message does: "Start over" cancels this chat's pending cards and drops their unused grants. The reset
				// takes no transaction, so the cancellation is its own commit right before it.
				await this.bot.approvals.cancelFor(this.slug, this.conversation.id);
				await this.conversation.reset(undefined, ctx);
				this.log("· reset");
				return;
			}
			case "/model": {
				if (!argument) {
					const current = await this.currentModel();
					this.log(`current: ${current ? `${current.provider}/${current.modelId}` : "none"}`);
					for (const model of await this.models.getAvailable()) {
						this.log(`  ${model.provider}/${model.id}`);
					}
					return;
				}
				const slash = argument.indexOf("/");
				if (slash <= 0) throw new Error("usage: /model <provider>/<modelId>");
				const model = { provider: argument.slice(0, slash), modelId: argument.slice(slash + 1) };
				await setBotModel(this.bot.harness, this.slug, model);
				this.log(`· model of ${this.slug} set to ${model.provider}/${model.modelId}`);
				return;
			}
			default:
				throw new Error(`unknown command ${command}; ${HELP}`);
		}
	}
}
