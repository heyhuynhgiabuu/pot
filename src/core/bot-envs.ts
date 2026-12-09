// Per-bot execution environments (M1a): `HarnessOptions.env` resolves a conversation to its bot through the
// binding doc, then to one cached environment per bot — a Gondolin VM (sandbox on) or a NodeExecutionEnv (off),
// both rooted at `<dataDir>/workspace/<slug>`. An unbound conversation is refused, never given another bot's env.
// The VM's egress allowlist is the bot's own (registry `allowHosts`) or, when unset, the global one; changing a bot's
// list goes through `invalidate(slug)`.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { EnvTarget } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { RemoteExecutionEnv } from "@earendil-works/pi-env";
import type { CreateSandboxEnvOptions, SandboxEnv } from "../sandbox/env.ts";
import { createSandboxEnv } from "../sandbox/env.ts";
import { runStorage } from "../sandbox/run-folders.ts";
import { assertValidSlug, botBySlug, botForConversation, effectiveAllowHosts } from "./bots.ts";
import { JobMetaDoc } from "./job-store.ts";

type Entry = {
	env: ExecutionEnv;
	/** The unwrapped environment behind `env` (what a proxy call runs on), so a stale proxy can run on a fresh entry. */
	raw?: ExecutionEnv;
	close?: () => Promise<void>;
	running?: () => boolean;
	/** Short-lived reuse of a `running` answer (see `isRunning`): one synchronous `ps` per call, not per method call. */
	runningSeen?: { until: number; value: true };
	/** The allowlist this entry's VM was built with: a rebuilt entry (after eviction) may need it again. */
	allowHosts: readonly string[];
	/** The registry reader of the last `resolve` for this bot: a stale proxy re-reads the bot's CURRENT allowlist. */
	read?: EnvTarget["read"];
	/** True while a sandbox method call is acquiring a slot or booting, before `running()` becomes true. */
	starting: boolean;
	/**
	 * True from the moment the entry is invalidated (eviction, idle stop, allowlist change): no call may run on it any
	 * more, and one that arrives on its proxy waits for the teardown and re-acquires a fresh entry instead.
	 */
	closing: boolean;
	/** Number of in-flight calls on this entry's env; an active VM is never evicted as idle. */
	activeCalls: number;
	/** Epoch ms of the last activity on this entry (LRU order for VM eviction). */
	lastUsedAt: number;
	/** Idle shutdown timer (only when `sandbox` is on and `idleTimeoutMs` is finite and > 0). */
	idleTimer?: ReturnType<typeof setTimeout>;
};

/** Whether a bot's computer is running: `none` = no sandbox VM (the bot works directly on this computer). */
export type ComputerStatus = "awake" | "asleep" | "none";

/** Default cap on concurrently running sandbox VMs per host process. */
export const DEFAULT_MAX_RUNNING_VMS = 4;
/** Default inactivity timeout before an idle sandbox VM is stopped (10 minutes). */
export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;
/**
 * Default cap on how long one call waits for a VM slot when every running VM is busy (5 minutes). A busy host would
 * otherwise wait forever behind `slotQueue` — every other boot queues behind it too — so the wait fails loudly instead.
 */
export const DEFAULT_ACQUIRE_TIMEOUT_MS = 5 * 60_000;

export type BotEnvsOptions = {
	dataDir: string;
	sandbox: boolean;
	/** The global egress allowlist: used for bots without their own. */
	allowHosts: readonly string[];
	/** Builds a bot's sandbox (default `createSandboxEnv`); tests substitute a fake to observe policy and ordering. */
	createSandbox?: (options: CreateSandboxEnvOptions) => SandboxEnv;
	/** Maximum number of concurrently running sandbox VMs (default `DEFAULT_MAX_RUNNING_VMS`). */
	maxRunningVms?: number;
	/** Stop a sandbox VM after this many ms of inactivity (default `DEFAULT_IDLE_TIMEOUT_MS`; 0 or Infinity disables). */
	idleTimeoutMs?: number;
	/**
	 * How long a call waits for a slot while every running VM is busy before it fails with a clear error (default
	 * `DEFAULT_ACQUIRE_TIMEOUT_MS`; Infinity waits forever).
	 */
	acquireTimeoutMs?: number;
};

/** How long an "awake" answer of `BotEnvs.status` is reused (one synchronous `ps` saved per poll). */
const AWAKE_CACHE_MS = 5_000;
/** How long a positive `running()` answer is reused by the call path (a running VM answers the usual case). */
const RUNNING_CACHE_MS = 1_000;

/** Thrown inside `acquireSlot` when the entry was evicted, idle-stopped or replaced while the call waited. */
class StaleEntryError extends Error {
	constructor(slug: string) {
		super(`the bot environment of ${JSON.stringify(slug)} was closed and replaced`);
		this.name = "StaleEntryError";
	}
}

export class BotEnvs {
	private readonly entries = new Map<string, Entry>();
	/** `status` results "awake" reused until `until` for the same cached entry (see `status`). */
	private readonly awakeSeen = new Map<string, { entry: Entry; until: number }>();
	private closed = false;
	private closing: Promise<void> | undefined;
	/** Teardowns of invalidated environments still running: a new VM for the slug waits for them (same disk). */
	private readonly closingEntries = new Map<string, Promise<void>>();
	private readonly options: BotEnvsOptions;
	private readonly maxRunningVms: number;
	private readonly idleTimeoutMs: number;
	private readonly acquireTimeoutMs: number;
	/** Serializes VM cap checks and evictions so concurrent boots cannot exceed `maxRunningVms`. */
	private slotQueue: Promise<void> = Promise.resolve();
	/** Resolvers waiting for an active VM call to finish when all running VMs are busy. */
	private readonly idleWaiters = new Set<() => void>();

	constructor(options: BotEnvsOptions) {
		const maxVms = options.maxRunningVms ?? DEFAULT_MAX_RUNNING_VMS;
		if (!Number.isInteger(maxVms) || maxVms < 1) {
			throw new Error(`maxRunningVms must be a positive integer, got ${maxVms}`);
		}
		const idleMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
		if (Number.isNaN(idleMs) || idleMs < 0) {
			throw new Error(`idleTimeoutMs must be non-negative, got ${idleMs}`);
		}
		const acquireMs = options.acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS;
		if (Number.isNaN(acquireMs) || acquireMs <= 0) {
			throw new Error(`acquireTimeoutMs must be positive, got ${acquireMs}`);
		}
		this.options = options;
		this.maxRunningVms = maxVms;
		this.idleTimeoutMs = idleMs;
		this.acquireTimeoutMs = acquireMs;
	}

	/** Host directory behind `/workspace` of this bot (`<dataDir>/workspace/<slug>`). */
	workspaceFor(slug: string): string {
		assertValidSlug(slug); // a slug is a path component: never let a stored value escape the workspace tree
		return path.join(this.options.dataDir, "workspace", slug);
	}

	/** Host backing tree for the bot's dedicated output mount. */
	runStorageFor(slug: string): string {
		assertValidSlug(slug);
		return runStorage(path.join(this.options.dataDir, "state", "vm", `${slug}.raw`));
	}

	/** `HarnessOptions.env`. */
	async resolve(target: EnvTarget): Promise<ExecutionEnv> {
		const bot = await botForConversation(target.read, target.conversationId);
		if (!bot) {
			throw new Error(
				`conversation ${target.conversationId} is not bound to a registered bot; refusing to choose an execution environment`,
			);
		}
		// The bot's own allowlist, else the global one. An invalidated bot's old launcher must be gone before a new VM
		// may use the same disk: wait for its teardown (loop: another invalidate may start while we wait).
		for (let pending = this.closingEntries.get(bot.slug); pending; ) {
			await pending;
			const next = this.closingEntries.get(bot.slug);
			pending = next === pending ? undefined : next;
		}
		const env = this.forSlug(bot.slug, effectiveAllowHosts(bot, this.options.allowHosts).hosts);
		const entry = this.entries.get(bot.slug);
		if (entry) entry.read = target.read;
		if (
			entry &&
			target.cwd &&
			(await target.read.snapshot(JobMetaDoc, target.conversationId, BACKGROUND_CONTEXT))?.jobId
		)
			return this.inDirectory(bot.slug, entry, target.cwd);
		return env;
	}

	private inDirectory(slug: string, entry: Entry, cwd: string): ExecutionEnv {
		const raw = entry.raw;
		// pi-env dist/remote-env.d.ts: a second view shares the connection and namespace, with its own cwd.
		return raw instanceof RemoteExecutionEnv
			? this.wrapSandboxEnv(
					slug,
					entry,
					new RemoteExecutionEnv({ connection: raw.connection, id: raw.id, cwd }),
					cwd,
				)
			: this.options.sandbox
				? entry.env
				: new NodeExecutionEnv({ cwd });
	}

	forSlug(slug: string, allowHosts: readonly string[] = this.options.allowHosts): ExecutionEnv {
		if (this.closed) throw new Error("bot environments are closed");
		const cached = this.entries.get(slug);
		if (cached && !cached.closing) {
			this.touch(slug, cached);
			return cached.env;
		}
		const workspace = this.workspaceFor(slug);
		mkdirSync(workspace, { recursive: true });
		let entry: Entry;
		if (this.options.sandbox) {
			const sandbox = (this.options.createSandbox ?? createSandboxEnv)({
				botId: slug,
				dataDir: this.options.dataDir,
				workspace,
				allowHosts,
			});
			entry = {
				env: sandbox.env, // replaced with proxy below
				raw: sandbox.env,
				close: sandbox.close,
				running: () => sandbox.running,
				allowHosts: [...allowHosts],
				starting: false,
				closing: false,
				activeCalls: 0,
				lastUsedAt: Date.now(),
			};
			entry.env = this.wrapSandboxEnv(slug, entry, sandbox.env);
		} else {
			entry = {
				env: new NodeExecutionEnv({ cwd: workspace }),
				allowHosts: [...allowHosts],
				starting: false,
				closing: false,
				activeCalls: 0,
				lastUsedAt: Date.now(),
			};
		}
		this.entries.set(slug, entry);
		return entry.env;
	}

	/**
	 * Whether `entry`'s VM is running, reusing a positive answer for `RUNNING_CACHE_MS`: the lock check is a synchronous
	 * `ps`, and every env method call used to pay for one. A negative answer is never cached (it is cheap: no lock file).
	 */
	private isRunning(entry: Entry): boolean {
		if (!entry.running) return false;
		const now = Date.now();
		const seen = entry.runningSeen;
		if (seen !== undefined && now < seen.until) return true;
		if (!entry.running()) {
			entry.runningSeen = undefined;
			return false;
		}
		entry.runningSeen = { until: now + RUNNING_CACHE_MS, value: true };
		return true;
	}

	/** Number of sandbox VMs currently running. */
	runningCount(): number {
		let count = 0;
		for (const entry of this.entries.values()) {
			if (entry.starting || this.isRunning(entry)) count += 1;
		}
		return count;
	}

	private touch(slug: string, entry: Entry): void {
		if (!this.options.sandbox || this.closed || this.entries.get(slug) !== entry) return;
		entry.lastUsedAt = Date.now();
		if (entry.idleTimer !== undefined) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = undefined;
		}
		if (this.idleTimeoutMs > 0 && Number.isFinite(this.idleTimeoutMs)) {
			entry.idleTimer = setTimeout(() => {
				if (this.closed || this.entries.get(slug) !== entry) return;
				if (entry.activeCalls > 0 || entry.starting) return;
				if (entry.running?.()) void this.invalidate(slug);
			}, this.idleTimeoutMs);
			entry.idleTimer.unref?.();
		}
	}

	private notifyIdleWaiters(): void {
		for (const wake of this.idleWaiters) wake();
		this.idleWaiters.clear();
	}

	/**
	 * Wait until an active call finishes, for at most `timeoutMs` (Infinity: until one does). A timeout is not silent:
	 * `acquireSlot` turns it into a clear error instead of leaving the caller — and every boot queued behind it — stuck.
	 */
	private waitForIdle(timeoutMs: number): Promise<"idle" | "timeout"> {
		if (!Number.isFinite(timeoutMs)) {
			return new Promise((resolve) => {
				this.idleWaiters.add(() => resolve("idle"));
			});
		}
		return new Promise((resolve) => {
			const wake = () => {
				clearTimeout(timer);
				resolve("idle");
			};
			const timer = setTimeout(() => {
				this.idleWaiters.delete(wake);
				resolve("timeout");
			}, timeoutMs);
			timer.unref?.();
			this.idleWaiters.add(wake);
		});
	}

	private runningEntries(excludeSlug: string): [string, Entry][] {
		const out: [string, Entry][] = [];
		for (const [slug, entry] of this.entries) {
			if (slug !== excludeSlug && (entry.starting || this.isRunning(entry))) {
				out.push([slug, entry]);
			}
		}
		return out;
	}

	private async acquireSlot(slug: string, entry: Entry): Promise<void> {
		const prev = this.slotQueue;
		let release!: () => void;
		this.slotQueue = new Promise<void>((resolve) => {
			release = resolve;
		});
		await prev;
		const deadline = Number.isFinite(this.acquireTimeoutMs)
			? Date.now() + this.acquireTimeoutMs
			: Number.POSITIVE_INFINITY;
		try {
			while (true) {
				if (this.closed) throw new Error("bot environments are closed");
				// Evicted or idle-stopped while this call waited: the caller re-acquires a fresh environment.
				if (entry.closing || this.entries.get(slug) !== entry) throw new StaleEntryError(slug);
				if (this.isRunning(entry)) {
					entry.activeCalls += 1;
					this.touch(slug, entry);
					return;
				}
				const running = this.runningEntries(slug);
				if (running.length < this.maxRunningVms) {
					entry.starting = true;
					entry.activeCalls += 1;
					this.touch(slug, entry);
					return;
				}
				const idleVictims = running
					.filter(([, candidate]) => candidate.activeCalls === 0 && !candidate.starting)
					.sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
				const victim = idleVictims[0];
				if (victim) {
					const [victimSlug] = victim;
					// `invalidate` marks the victim closing before it awaits its teardown, so a call arriving on the
					// victim's env in the meantime waits and re-acquires instead of running on a dying VM.
					await this.invalidate(victimSlug);
					continue;
				}
				const remaining = deadline - Date.now();
				if (remaining <= 0) {
					throw new Error(
						`every one of the ${this.maxRunningVms} running bot VM(s) is busy with a command; waited ` +
							`${this.acquireTimeoutMs} ms for a free slot. Try again, or raise the limit.`,
					);
				}
				if ((await this.waitForIdle(remaining)) === "timeout") {
					throw new Error(
						`every one of the ${this.maxRunningVms} running bot VM(s) is busy with a command; waited ` +
							`${this.acquireTimeoutMs} ms for a free slot. Try again, or raise the limit.`,
					);
				}
			}
		} finally {
			release();
		}
	}

	/**
	 * Run `prop` of `stale`'s env on a fresh environment for the same bot: what a proxy captured before an eviction,
	 * an idle stop or a close-then-reopen does. Waits for the old launcher to be gone (same disk), then builds (or
	 * reuses) the current environment and calls it there, so the VM cap still governs the boot.
	 */
	private async onFreshEnv(
		slug: string,
		stale: Entry,
		prop: string,
		args: unknown[],
		cwd?: string,
	): Promise<unknown> {
		if (this.closed) throw new Error("bot environments are closed");
		for (let pending = this.closingEntries.get(slug); pending; ) {
			await pending;
			const next = this.closingEntries.get(slug);
			pending = next === pending ? undefined : next;
		}
		if (this.closed) throw new Error("bot environments are closed");
		// The bot's current allowlist, not the one the stale entry was built with (it may have been the very reason for
		// the invalidation). Without a reader (a direct `forSlug` caller) the stale list is all there is.
		let hosts = stale.allowHosts;
		if (stale.read) {
			const bot = await botBySlug(stale.read, slug);
			if (!bot) throw new Error(`bot ${JSON.stringify(slug)} is no longer registered`);
			hosts = effectiveAllowHosts(bot, this.options.allowHosts).hosts;
		}
		if (this.closed) throw new Error("bot environments are closed");
		let fresh = this.forSlug(slug, hosts);
		const freshEntry = this.entries.get(slug);
		if (freshEntry && stale.read) freshEntry.read = stale.read;
		if (freshEntry && cwd !== undefined) fresh = this.inDirectory(slug, freshEntry, cwd);
		const method = Reflect.get(fresh as object, prop, fresh);
		if (typeof method !== "function")
			throw new Error(`the bot environment has no method ${JSON.stringify(prop)}`);
		return (method as (...a: unknown[]) => unknown).apply(fresh, args);
	}

	private wrapSandboxEnv(
		slug: string,
		entry: Entry,
		raw: ExecutionEnv,
		cwd?: string,
	): ExecutionEnv {
		return new Proxy(raw, {
			get: (target, prop) => {
				const value = Reflect.get(target, prop, target);
				if (typeof value !== "function") return value;
				const method = value as (...a: unknown[]) => unknown;
				return (...args: unknown[]) => {
					// A proxy of a closing or replaced entry never runs on that entry's VM: the call waits for the
					// teardown and runs on a fresh environment (the cap decides whether a VM boots).
					const stale = () => entry.closing || this.entries.get(slug) !== entry;
					if (stale()) return this.onFreshEnv(slug, entry, String(prop), args, cwd);
					const finish = () => {
						entry.starting = false;
						entry.activeCalls = Math.max(0, entry.activeCalls - 1);
						this.touch(slug, entry);
						this.notifyIdleWaiters();
					};
					if (this.isRunning(entry)) {
						entry.activeCalls += 1;
						this.touch(slug, entry);
						try {
							const result = method.apply(target, args);
							if (
								result !== null &&
								(typeof result === "object" || typeof result === "function") &&
								"then" in result &&
								typeof (result as PromiseLike<unknown>).then === "function"
							) {
								return (result as Promise<unknown>).finally(finish);
							}
							finish();
							return result;
						} catch (error) {
							finish();
							throw error;
						}
					}
					return (async () => {
						try {
							await this.acquireSlot(slug, entry);
						} catch (error) {
							if (error instanceof StaleEntryError)
								return this.onFreshEnv(slug, entry, String(prop), args, cwd);
							throw error;
						}
						try {
							return await method.apply(target, args);
						} finally {
							finish();
						}
					})();
				};
			},
		});
	}

	/**
	 * The bot's computer: `none` with the sandbox off; else `awake` while its VM launcher is running, `asleep` when
	 * it is not (never used yet, closed, invalidated). Only looks: never creates an environment or boots a VM.
	 */
	status(slug: string): ComputerStatus {
		if (!this.options.sandbox) return "none";
		const entry = this.entries.get(slug);
		if (!entry?.running) return "asleep";
		// "awake" costs a synchronous `ps` (the lock's holder check) and the pane polls: reuse it for a few seconds
		// while the same environment is cached. An invalidated or closed entry is gone from `entries`, so it reads
		// asleep at once; "asleep" (no lock file) is cheap and never cached.
		const now = Date.now();
		const known = this.awakeSeen.get(slug);
		if (known && known.entry === entry && now < known.until) return "awake";
		if (!entry.running()) {
			this.awakeSeen.delete(slug);
			return "asleep";
		}
		this.awakeSeen.set(slug, { entry, until: now + AWAKE_CACHE_MS });
		return "awake";
	}

	/**
	 * Drop the bot's cached environment and close it (a VM: resolves once its launcher is gone). The next `resolve`
	 * builds a fresh one — with the bot's current allowlist — after this teardown has finished. No-op without an entry.
	 */
	async invalidate(slug: string): Promise<void> {
		const entry = this.entries.get(slug);
		if (entry) {
			// Marked closing BEFORE any await: a call that arrives on this entry's env from now on waits for the
			// teardown and re-acquires a fresh environment instead of running on the dying VM (review M3).
			entry.closing = true;
			entry.runningSeen = undefined;
			if (entry.idleTimer !== undefined) {
				clearTimeout(entry.idleTimer);
				entry.idleTimer = undefined;
			}
			this.awakeSeen.delete(slug);
			this.entries.delete(slug);
			const previous = this.closingEntries.get(slug);
			const closing = (async () => {
				await previous;
				await entry.close?.().catch(() => {});
			})();
			this.closingEntries.set(slug, closing);
			void closing.then(() => {
				if (this.closingEntries.get(slug) === closing) this.closingEntries.delete(slug);
			});
		}
		await this.closingEntries.get(slug);
	}

	/** Close every cached environment (VMs: waits until their launchers are gone). Idempotent. */
	async close(): Promise<void> {
		// A second (concurrent) close awaits the same teardown instead of returning before the VMs are gone.
		this.closing ??= (async () => {
			this.closed = true;
			const entries = [...this.entries.values()];
			for (const entry of entries) {
				if (entry.idleTimer !== undefined) {
					clearTimeout(entry.idleTimer);
					entry.idleTimer = undefined;
				}
			}
			this.awakeSeen.clear();
			this.entries.clear();
			this.notifyIdleWaiters();
			await Promise.all([
				...entries.map((entry) => entry.close?.().catch(() => {})),
				...this.closingEntries.values(),
			]);
		})();
		return this.closing;
	}
}
