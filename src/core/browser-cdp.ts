// Zero-dependency Raw CDP (`--remote-debugging-pipe`) engine for headless Chrome/Chromium (docs/browser-design.md Slices 1–2).
// Speaks NUL-delimited JSON-RPC over stdio FD 3 (write) / FD 4 (read), routes all Chromium network traffic through the
// in-process DNS-pinned SSRF proxy (`browser-proxy.ts`), isolates each bot in its own `BrowserContext`, persists
// per-bot cookies at `0600` (`browser-sessions.ts`), and shuts down automatically after an idle period.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	accessSync,
	chmodSync,
	closeSync,
	constants,
	type Dirent,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	rmSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import type {
	BrowserDownloadItem,
	BrowserFrameEvent,
	BrowserHumanInput,
	BrowserInspectResult,
	BrowserLiveStatus,
} from "../shared/browser.ts";
import type { CdpAxNode } from "./browser-ax.ts";
import { type BrowserProxy, type BrowserProxyOptions, startBrowserProxy } from "./browser-proxy.ts";
import type { BrowserCookie, BrowserSessionStore } from "./browser-sessions.ts";
import { stageContainedWorkspaceFile } from "./library.ts";
import { hostMatchesWebsites } from "./registrable-domain.ts";
import type { DnsResolver } from "./web.ts";

export type {
	BrowserDownloadItem,
	BrowserFrameEvent,
	BrowserHumanInput,
	BrowserInspectResult,
	BrowserLiveStatus,
};

/** Viewport presets supported by `browser(action: "viewport")`. */
export const VIEWPORT_PRESETS = {
	desktop: { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
	mobile: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
} as const;

/** Named viewport preset key. */
export type ViewportPreset = keyof typeof VIEWPORT_PRESETS;

/** Metadata for one open tab inside a bot's browser context. */
export type BrowserTabInfo = {
	readonly tabId: string;
	readonly url: string;
	readonly title: string;
	readonly active: boolean;
};

/** Snapshot payload returned by `BrowserEngine.open` and `BrowserEngine.snapshot`. */
export type BrowserPageSnapshot = {
	readonly url: string;
	readonly title: string;
	readonly tabId: string;
	readonly tabs: readonly BrowserTabInfo[];
	readonly nodes: readonly CdpAxNode[];
	readonly gen: number;
	readonly httpStatus?: number;
};

/** JPEG screenshot payload returned by `BrowserEngine.screenshot`. */
export type BrowserScreenshot = {
	readonly url: string;
	readonly title: string;
	readonly tabId: string;
	readonly data: string;
	readonly mimeType: "image/jpeg";
};

/** Current active tab metadata for a bot. */
export type BrowserActivePage = {
	readonly url: string;
	readonly title: string;
	readonly tabId: string;
	readonly gen: number;
};

/** Read-only DOM element metadata used by the mutating-action approval gate. */
export type BrowserElementMeta = {
	readonly tag: string;
	readonly type?: string;
	readonly role?: string;
	readonly isContentEditable?: boolean;
	readonly isSubmit: boolean;
	readonly inForm: boolean;
	readonly isSearch: boolean;
	readonly formAction?: string;
	readonly linkHref?: string;
	readonly label: string;
};

/** One interactive browser action dispatched via `BrowserEngine.act`. */
export type BrowserActCommand =
	| { readonly kind: "click"; readonly backendDOMNodeId: number }
	| { readonly kind: "hover"; readonly backendDOMNodeId: number }
	| {
			readonly kind: "type";
			readonly backendDOMNodeId: number;
			readonly text: string;
			readonly clear?: boolean;
	  }
	| { readonly kind: "select"; readonly backendDOMNodeId: number; readonly value: string }
	| { readonly kind: "press"; readonly key: string; readonly backendDOMNodeId?: number }
	| { readonly kind: "scroll"; readonly direction: "up" | "down" }
	| { readonly kind: "back" }
	| { readonly kind: "reload" }
	| { readonly kind: "wait"; readonly ms?: number };

/** Outcome of `BrowserEngine.act`. */
export type BrowserActResult = {
	readonly url: string;
	readonly title: string;
	readonly tabId: string;
	readonly summary: string;
	readonly gen: number;
};

/** Outcome of server-side Vault `fillLogin` (never contains username or password). */
export type BrowserFillLoginResult = {
	readonly url: string;
	readonly title: string;
	readonly filledUsername: boolean;
	readonly filledPassword: boolean;
	readonly submitted: boolean;
	readonly gen: number;
};

/** Outcome of workspace-contained `upload`. */
export type BrowserUploadResult = {
	readonly url: string;
	readonly title: string;
	readonly fileName: string;
	readonly gen: number;
};

/** Swappable browser backend seam (Raw CDP today; Playwright-core swappable later without changing tool/UI). */
export type BrowserEngine = {
	open(
		botKey: string,
		url: string,
		options?: { signal?: AbortSignal; allowNavigation?: (url: URL) => boolean },
	): Promise<BrowserPageSnapshot>;
	snapshot(botKey: string, options?: { signal?: AbortSignal }): Promise<BrowserPageSnapshot>;
	screenshot(botKey: string, options?: { signal?: AbortSignal }): Promise<BrowserScreenshot>;
	activePage(botKey: string): Promise<BrowserActivePage | undefined>;
	inspectElement(botKey: string, backendDOMNodeId: number): Promise<BrowserElementMeta>;
	/** Inspect the currently focused DOM element (walking open shadow roots) for `press` without `ref`. */
	inspectActiveElement?(botKey: string): Promise<BrowserElementMeta | undefined>;
	act(
		botKey: string,
		command: BrowserActCommand,
		options?: { signal?: AbortSignal; allowNavigation?: (url: URL) => boolean },
	): Promise<BrowserActResult>;
	fillLogin(
		botKey: string,
		credentials: { username: string; password: string },
		options?: { expectedOrigin?: string },
	): Promise<BrowserFillLoginResult>;
	/** Copy a workspace-contained file into a server-owned temp dir outside `/workspace` before upload. */
	stageUploadFile?(botKey: string, workspaceDir: string, relativePath: string): Promise<string>;
	upload(
		botKey: string,
		backendDOMNodeId: number,
		absoluteFilePath: string,
	): Promise<BrowserUploadResult>;
	tabs(
		botKey: string,
		op: "list" | "switch" | "close",
		tabId?: string,
	): Promise<{ tabs: readonly BrowserTabInfo[]; activeTabId?: string; closed?: string }>;
	setViewport(
		botKey: string,
		preset: ViewportPreset,
	): Promise<{ preset: ViewportPreset; width: number; height: number }>;
	resizeViewport(
		botKey: string,
		width: number,
		height: number,
		dpr?: number,
	): Promise<{ width: number; height: number; dpr: number }>;
	status(botKey: string): Promise<BrowserLiveStatus>;
	setControl(botKey: string, enabled: boolean): boolean;
	subscribeFrames(botKey: string, onFrame: (frame: BrowserFrameEvent) => void): () => void;
	latestFrame(
		botKey: string,
		seq?: number,
	): { readonly seq: number; readonly bytes: Buffer; readonly mimeType: "image/jpeg" } | undefined;
	dispatchHumanInput(botKey: string, event: BrowserHumanInput): Promise<void>;
	inspectPoint(botKey: string, x: number, y: number): Promise<BrowserInspectResult | null>;
	navigateControl(
		botKey: string,
		op: "back" | "forward" | "reload" | "goto",
		url?: string,
	): Promise<void>;
	closeBot(botKey: string): Promise<void>;
	clearBotData(botKey: string): Promise<boolean>;
	/** Evict cookies and site storage matching `websites` from persisted sessions and (if already running) live Chrome contexts. */
	forgetWebsites?(websites: readonly string[]): Promise<void>;
	/** Evict cookies and site storage matching `websites` for one bot only (persisted session and live Chrome context if running). */
	forgetBotWebsites?(botKey: string, websites: readonly string[]): Promise<boolean>;
	activeBots(): number;
	close(): Promise<void>;
};

/** Raised when no Chrome/Chromium executable is found on the host. */
export class ChromeNotFoundError extends Error {
	constructor(
		message = "Chrome or Chromium was not found on this machine. Install Google Chrome/Chromium or set CHROME_PATH.",
	) {
		super(message);
		this.name = "ChromeNotFoundError";
	}
}

/** Options for `createCdpBrowserEngine`. */
export type CdpEngineOptions = {
	chromePath?: string;
	resolveDns?: DnsResolver;
	sessionStore?: BrowserSessionStore;
	workspaceFor?: (slug: string) => string;
	maxContexts?: number;
	maxTabsPerBot?: number;
	navTimeoutMs?: number;
	actionTimeoutMs?: number;
	idleMs?: number;
	setTimer?: (fn: () => void, ms: number) => () => void;
	proxyOptions?: BrowserProxyOptions;
};

const MACOS_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const LINUX_CANDIDATES = [
	"google-chrome",
	"google-chrome-stable",
	"chromium",
	"chromium-browser",
	"/usr/bin/google-chrome",
	"/usr/bin/google-chrome-stable",
	"/usr/bin/chromium",
	"/usr/bin/chromium-browser",
	"/opt/google/chrome/chrome",
];

const DEFAULT_MAX_CONTEXTS = 3;
const DEFAULT_MAX_TABS_PER_BOT = 3;
const DEFAULT_NAV_TIMEOUT_MS = 15_000;
const DEFAULT_ACTION_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_MS = 5 * 60_000;

const KEY_DEFS: Record<string, { key: string; code: string; vk: number; text?: string }> = {
	enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
	tab: { key: "Tab", code: "Tab", vk: 9 },
	escape: { key: "Escape", code: "Escape", vk: 27 },
	esc: { key: "Escape", code: "Escape", vk: 27 },
	backspace: { key: "Backspace", code: "Backspace", vk: 8 },
	delete: { key: "Delete", code: "Delete", vk: 46 },
	arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
	arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
	arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
	arrowright: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
	space: { key: " ", code: "Space", vk: 32, text: " " },
	" ": { key: " ", code: "Space", vk: 32, text: " " },
	pagedown: { key: "PageDown", code: "PageDown", vk: 34 },
	pageup: { key: "PageUp", code: "PageUp", vk: 33 },
	home: { key: "Home", code: "Home", vk: 36 },
	end: { key: "End", code: "End", vk: 35 },
};

function isExecutable(filePath: string): boolean {
	try {
		accessSync(filePath, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function findInPath(name: string): string | undefined {
	const pathEnv = process.env.PATH ?? "";
	for (const dir of pathEnv.split(path.delimiter)) {
		if (!dir) continue;
		const full = path.join(dir, name);
		if (existsSync(full) && isExecutable(full)) return full;
	}
	return undefined;
}

function resolveCandidate(candidate: string): string | undefined {
	if (candidate.includes("/") || candidate.includes(path.sep)) {
		return existsSync(candidate) && isExecutable(candidate) ? candidate : undefined;
	}
	return findInPath(candidate);
}

/** Locate installed Chrome/Chromium on the host (honoring `CHROME_PATH`); returns `undefined` if absent. */
export function findBrowserChrome(overridePath?: string): string | undefined {
	const override = overridePath?.trim() || process.env.CHROME_PATH?.trim();
	if (override) {
		return resolveCandidate(override);
	}
	if (process.platform === "darwin") {
		if (existsSync(MACOS_CHROME) && isExecutable(MACOS_CHROME)) return MACOS_CHROME;
		for (const candidate of ["google-chrome", "chromium"]) {
			const found = resolveCandidate(candidate);
			if (found) return found;
		}
		return undefined;
	}
	for (const candidate of LINUX_CANDIDATES) {
		const found = resolveCandidate(candidate);
		if (found) return found;
	}
	return undefined;
}

type PendingRpc = {
	resolve: (value: Record<string, unknown>) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
};

type CdpEventListener = (params: Record<string, unknown>, sessionId?: string) => void;

/** NUL-delimited JSON-RPC client speaking Chrome's `--remote-debugging-pipe` protocol over FD 3/4 streams. */
export class CdpPipeClient {
	readonly #input: Readable;
	readonly #output: Writable;
	readonly #defaultTimeoutMs: number;
	readonly #pending = new Map<number, PendingRpc>();
	readonly #listeners = new Map<string, Set<CdpEventListener>>();
	#nextId = 1;
	#buffer: Buffer = Buffer.alloc(0);
	#closed = false;

	constructor(options: { input: Readable; output: Writable; defaultTimeoutMs?: number }) {
		this.#input = options.input;
		this.#output = options.output;
		this.#defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;

		this.#input.on("data", (chunk: Buffer | string) => {
			const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			this.#onChunk(buf);
		});
		this.#input.on("error", (error) => this.#failAll(error));
		this.#input.on("close", () => this.#failAll(new Error("CDP pipe closed")));
		this.#output.on("error", (error) => this.#failAll(error));
	}

	/** Send one CDP command (optionally scoped to `sessionId`) and await its result object. */
	send(
		method: string,
		params?: Record<string, unknown>,
		sessionId?: string,
		timeoutMs = this.#defaultTimeoutMs,
	): Promise<Record<string, unknown>> {
		if (this.#closed) {
			return Promise.reject(new Error(`CDP pipe is closed (calling ${method})`));
		}
		const id = this.#nextId++;
		const payload: Record<string, unknown> = { id, method };
		if (params !== undefined) payload.params = params;
		if (sessionId !== undefined) payload.sessionId = sessionId;

		return new Promise<Record<string, unknown>>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new Error(`CDP command ${method} timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			this.#pending.set(id, { resolve, reject, timer });
			try {
				this.#output.write(`${JSON.stringify(payload)}\0`, "utf8");
			} catch (error) {
				clearTimeout(timer);
				this.#pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	/** Subscribe to a CDP event method; returns an unsubscribe callback. */
	on(method: string, listener: CdpEventListener): () => void {
		let set = this.#listeners.get(method);
		if (!set) {
			set = new Set();
			this.#listeners.set(method, set);
		}
		set.add(listener);
		return () => {
			set?.delete(listener);
			if (set && set.size === 0) this.#listeners.delete(method);
		};
	}

	/** Close the client and fail any in-flight commands cleanly. */
	dispose(reason = "CDP pipe closed"): void {
		this.#failAll(new Error(reason));
	}

	#onChunk(chunk: Buffer): void {
		// Split on raw 0x00 byte before decoding UTF-8 so multibyte sequences split across chunks stay intact.
		this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
		let nul = this.#buffer.indexOf(0);
		while (nul !== -1) {
			const frame = this.#buffer.subarray(0, nul).toString("utf8");
			this.#buffer = this.#buffer.subarray(nul + 1);
			if (frame.length > 0) this.#dispatchFrame(frame);
			nul = this.#buffer.indexOf(0);
		}
	}

	#dispatchFrame(frame: string): void {
		let msg: Record<string, unknown>;
		try {
			msg = JSON.parse(frame) as Record<string, unknown>;
		} catch {
			return;
		}
		if (typeof msg.id === "number") {
			const entry = this.#pending.get(msg.id);
			if (!entry) return;
			this.#pending.delete(msg.id);
			clearTimeout(entry.timer);
			const err = msg.error as { message?: unknown; code?: unknown } | undefined;
			if (err) {
				entry.reject(
					new Error(
						typeof err.message === "string" ? err.message : `CDP error ${String(err.code ?? "")}`,
					),
				);
			} else {
				entry.resolve((msg.result as Record<string, unknown> | undefined) ?? {});
			}
			return;
		}
		if (typeof msg.method === "string") {
			const listeners = this.#listeners.get(msg.method);
			if (!listeners) return;
			const params = (msg.params as Record<string, unknown> | undefined) ?? {};
			const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : undefined;
			for (const listener of [...listeners]) {
				try {
					listener(params, sessionId);
				} catch {
					// Event listener errors must not disrupt CDP dispatch.
				}
			}
		}
	}

	#failAll(error: Error): void {
		if (this.#closed) return;
		this.#closed = true;
		for (const [, entry] of this.#pending) {
			clearTimeout(entry.timer);
			entry.reject(error);
		}
		this.#pending.clear();
		this.#listeners.clear();
	}
}

type TabState = {
	tabId: string;
	targetId: string;
	sessionId: string;
	url: string;
	title: string;
};

const MAX_STAGED_UPLOADS = 8;
const MAX_STAGED_UPLOAD_BYTES = 64 * 1024 * 1024;

type BotContextState = {
	browserContextId: string;
	tabs: TabState[];
	activeTabId: string;
	viewportWidth: number;
	viewportHeight: number;
	viewportDpr: number;
	viewportMobile: boolean;
	gen: number;
	nextTabSeq: number;
	fillingLogin: boolean;
	control: boolean;
	frameSeq: number;
	latestFrame?: { seq: number; bytes: Buffer; width: number; height: number };
	screencastSessionId?: string;
	screencastUnsub?: () => void;
	downloadStagingDir?: string;
	uploadStagingDir?: string;
	uploadEntries: { dir: string; bytes: number }[];
	/** Distinct http(s) origins visited in this bot context so navigated-away subdomains/ports are cleared too. */
	visitedOrigins: Set<string>;
};

type RunningChrome = {
	child: ChildProcess;
	client: CdpPipeClient;
	proxy: BrowserProxy;
	profileDir: string;
};

function defaultSetTimer(fn: () => void, ms: number): () => void {
	const handle = setTimeout(fn, ms);
	handle.unref();
	return () => clearTimeout(handle);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function mapCdpCookies(raw: unknown): BrowserCookie[] {
	if (!Array.isArray(raw)) return [];
	const out: BrowserCookie[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") continue;
		const c = entry as Record<string, unknown>;
		if (typeof c.name !== "string" || c.name === "") continue;
		if (typeof c.value !== "string") continue;
		if (typeof c.domain !== "string" || c.domain === "") continue;
		const sameSite =
			c.sameSite === "Strict" || c.sameSite === "Lax" || c.sameSite === "None"
				? c.sameSite
				: undefined;
		out.push({
			name: c.name,
			value: c.value,
			domain: c.domain,
			...(typeof c.path === "string" ? { path: c.path } : {}),
			...(typeof c.secure === "boolean" ? { secure: c.secure } : {}),
			...(typeof c.httpOnly === "boolean" ? { httpOnly: c.httpOnly } : {}),
			...(sameSite ? { sameSite } : {}),
			...(typeof c.expires === "number" && c.expires > 0 ? { expires: c.expires } : {}),
		});
	}
	return out;
}

const ELEMENT_META_FN = `function() {
	const tag = (this.tagName || "").toLowerCase();
	const type = typeof this.type === "string" ? this.type.toLowerCase() : undefined;
	const form = this.form || (typeof this.closest === "function" ? this.closest("form") : null);
	const resolveAttr = (el, attr) => {
		if (!el || typeof el.getAttribute !== "function") return undefined;
		const raw = Element.prototype.getAttribute.call(el, attr);
		if (typeof raw !== "string" || raw.trim() === "") return undefined;
		try {
			return new URL(raw, document.baseURI).href;
		} catch {
			return raw;
		}
	};
	const anchor = tag === "a" ? this : (typeof this.closest === "function" ? this.closest("a[href]") : null);
	const linkHref = resolveAttr(anchor, "href");
	const formAction = resolveAttr(this, "formaction") || resolveAttr(form, "action");
	const isSubmit = (tag === "input" && (type === "submit" || type === "image")) ||
		(tag === "button" && (!type || type === "submit") && Boolean(form));
	const role = typeof this.getAttribute === "function" ? (this.getAttribute("role") || "").toLowerCase() : "";
	const isSearch = type === "search" || role === "searchbox" ||
		(form && (Element.prototype.getAttribute.call(form, "role") || "").toLowerCase() === "search");
	const isContentEditable = Boolean(this.isContentEditable);
	const label = (
		(typeof this.getAttribute === "function" && this.getAttribute("aria-label")) ||
		(typeof this.innerText === "string" && this.innerText) ||
		(typeof this.value === "string" && (tag === "input" && (type === "submit" || type === "button") ? this.value : "")) ||
		(typeof this.title === "string" && this.title) ||
		""
	).replace(/\\s+/g, " ").trim().slice(0, 120);
	return { tag, type, role, isContentEditable, isSubmit, inForm: Boolean(form), isSearch: Boolean(isSearch), formAction, linkHref, label };
}`;

function parseElementMeta(value: Partial<BrowserElementMeta> | undefined): BrowserElementMeta {
	return {
		tag: typeof value?.tag === "string" ? value.tag : "",
		...(typeof value?.type === "string" ? { type: value.type } : {}),
		...(typeof value?.role === "string" && value.role !== "" ? { role: value.role } : {}),
		...(typeof value?.isContentEditable === "boolean"
			? { isContentEditable: value.isContentEditable }
			: {}),
		isSubmit: Boolean(value?.isSubmit),
		inForm: Boolean(value?.inForm),
		isSearch: Boolean(value?.isSearch),
		...(typeof value?.formAction === "string" ? { formAction: value.formAction } : {}),
		...(typeof value?.linkHref === "string" ? { linkHref: value.linkHref } : {}),
		label: typeof value?.label === "string" ? value.label : "",
	};
}

/** Create the lazy Raw-CDP browser engine backed by system Chrome/Chromium and the in-process SSRF proxy. */
const ORPHAN_CHROME_PROFILE_RE = /^pibot-chrome-(\d+)-/;

function defaultIsPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/**
 * Remove leaked `pibot-chrome-<pid>-*` temp profile dirs left behind by crashed (`SIGKILL`/OOM) Pot processes.
 * Skips the current PID and any live PID (including `EPERM`) so parallel test workers or sibling instances are never touched.
 */
export function cleanupOrphanChromeProfiles(
	tmpDir: string = os.tmpdir(),
	isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
): number {
	let entries: Dirent[];
	try {
		entries = readdirSync(tmpDir, { withFileTypes: true });
	} catch {
		return 0;
	}
	let removed = 0;
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const match = ORPHAN_CHROME_PROFILE_RE.exec(entry.name);
		if (!match) continue;
		const pid = Number(match[1]);
		if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
		if (isPidAlive(pid)) continue;
		try {
			rmSync(path.join(tmpDir, entry.name), { recursive: true, force: true });
			removed += 1;
		} catch {
			// best-effort cleanup
		}
	}
	return removed;
}

export function createCdpBrowserEngine(options: CdpEngineOptions = {}): BrowserEngine {
	const maxContexts = options.maxContexts ?? DEFAULT_MAX_CONTEXTS;
	const maxTabsPerBot = options.maxTabsPerBot ?? DEFAULT_MAX_TABS_PER_BOT;
	const navTimeoutMs = options.navTimeoutMs ?? DEFAULT_NAV_TIMEOUT_MS;
	const actionTimeoutMs = options.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
	const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
	const armTimer = options.setTimer ?? defaultSetTimer;
	const sessionStore = options.sessionStore;
	const workspaceFor = options.workspaceFor;

	let running: RunningChrome | undefined;
	let launching: Promise<RunningChrome> | undefined;
	let cancelIdle: (() => void) | undefined;
	const bots = new Map<string, BotContextState>();
	const frameSubscribers = new Map<string, Set<(frame: BrowserFrameEvent) => void>>();
	const preferredViewports = new Map<string, { width: number; height: number; dpr: number }>();
	const downloadsByBot = new Map<string, BrowserDownloadItem[]>();
	const downloadTargetByGuid = new Map<
		string,
		{ botKey: string; stagingDir: string; workspaceDir: string }
	>();
	let uploadSeq = 0;

	const cleanupStagingDirs = (state: BotContextState): void => {
		if (state.downloadStagingDir) {
			rmSync(state.downloadStagingDir, { recursive: true, force: true });
			state.downloadStagingDir = undefined;
		}
		if (state.uploadStagingDir) {
			rmSync(state.uploadStagingDir, { recursive: true, force: true });
			state.uploadStagingDir = undefined;
		}
		state.uploadEntries = [];
	};

	/** Copy a staged Chrome download into `<workspaceDir>/downloads/<name>` with strict symlink & (dev, ino) checks. */
	const copyStagedDownloadToWorkspace = (
		stagedPath: string,
		workspaceDir: string,
		suggested: string,
	): string => {
		const resolvedWorkspace = path.resolve(workspaceDir);
		const wsInfo = lstatSync(resolvedWorkspace);
		if (!wsInfo.isDirectory() || wsInfo.isSymbolicLink()) {
			throw new Error("workspace is not a regular directory");
		}
		const realWorkspace = realpathSync(resolvedWorkspace);
		const downloadsDir = path.join(realWorkspace, "downloads");
		if (existsSync(downloadsDir)) {
			const dlInfo = lstatSync(downloadsDir);
			if (!dlInfo.isDirectory() || dlInfo.isSymbolicLink()) {
				throw new Error("downloads path is a symlink or not a directory");
			}
		} else {
			mkdirSync(downloadsDir, { mode: 0o755 });
		}
		const realDownloads = realpathSync(downloadsDir);
		if (realDownloads !== path.join(realWorkspace, "downloads")) {
			throw new Error("downloads directory escaped workspace");
		}
		const dlDirStat = lstatSync(realDownloads);
		if (!dlDirStat.isDirectory() || dlDirStat.isSymbolicLink()) {
			throw new Error("downloads directory replaced by symlink");
		}

		const ext = path.extname(suggested);
		const stem = ext ? suggested.slice(0, -ext.length) : suggested;
		let srcFd: number | undefined;
		let dstFd: number | undefined;
		let chosenName = suggested;
		let destPath = "";
		try {
			srcFd = openSync(stagedPath, constants.O_RDONLY | constants.O_NOFOLLOW);
			const srcStat = fstatSync(srcFd);
			if (!srcStat.isFile()) throw new Error("staged download is not a regular file");

			for (let n = 0; n < 50; n++) {
				chosenName = n === 0 ? suggested : `${stem}-${n}${ext}`;
				destPath = path.join(realDownloads, chosenName);
				try {
					dstFd = openSync(
						destPath,
						constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
						0o644,
					);
					break;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
					throw error;
				}
			}
			if (dstFd === undefined) throw new Error("could not allocate download filename");

			const buf = Buffer.allocUnsafe(64 * 1024);
			for (;;) {
				const n = readSync(srcFd, buf, 0, buf.length, null);
				if (n === 0) break;
				let offset = 0;
				while (offset < n) {
					offset += writeSync(dstFd, buf, offset, n - offset);
				}
			}

			// Verify destination path still points to the exact file we created inside downloadsDir.
			const dstStat = fstatSync(dstFd);
			const afterStat = lstatSync(destPath);
			if (afterStat.dev !== dstStat.dev || afterStat.ino !== dstStat.ino) {
				throw new Error("download destination changed during copy");
			}
			return chosenName;
		} catch (error) {
			if (dstFd !== undefined && destPath) {
				try {
					const fdStat = fstatSync(dstFd);
					const pathStat = lstatSync(destPath);
					if (pathStat.dev === fdStat.dev && pathStat.ino === fdStat.ino) {
						unlinkSync(destPath);
					}
				} catch {
					// Best-effort cleanup.
				}
			}
			throw error;
		} finally {
			if (srcFd !== undefined) closeSync(srcFd);
			if (dstFd !== undefined) closeSync(dstFd);
			try {
				unlinkSync(stagedPath);
			} catch {
				// Best-effort cleanup of staged file.
			}
		}
	};

	const sanitizeDownloadName = (raw: string): string => {
		const base = path
			.basename(raw || "download")
			.replace(/[^a-zA-Z0-9._-]+/gu, "-")
			.replace(/^\.+/, "")
			.slice(0, 120);
		return base || "download";
	};

	const recordDownload = (botKey: string, item: BrowserDownloadItem): void => {
		const list = downloadsByBot.get(botKey) ?? [];
		const idx = list.findIndex((existing) => existing.guid === item.guid);
		if (idx >= 0) list[idx] = item;
		else list.unshift(item);
		if (list.length > 20) list.length = 20;
		downloadsByBot.set(botKey, list);
	};

	const clampViewport = (
		width: number,
		height: number,
		dpr = 1,
	): { width: number; height: number; dpr: number } => ({
		width: Math.max(320, Math.min(2560, Math.round(width))),
		height: Math.max(320, Math.min(2000, Math.round(height))),
		dpr: Math.max(1, Math.min(2, Number.isFinite(dpr) ? Math.round(dpr * 100) / 100 : 1)),
	});

	const stopBotScreencast = (state: BotContextState): void => {
		state.screencastUnsub?.();
		state.screencastUnsub = undefined;
		const sid = state.screencastSessionId;
		state.screencastSessionId = undefined;
		if (sid && running && running.child.exitCode === null) {
			void running.client.send("Page.stopScreencast", undefined, sid).catch(() => {});
		}
	};

	const emitFrame = (
		botKey: string,
		state: BotContextState,
		base64: string,
		width: number,
		height: number,
	): void => {
		if (!base64 || state.fillingLogin) return;
		const bytes = Buffer.from(base64, "base64");
		if (bytes.length === 0) return;
		state.frameSeq += 1;
		state.latestFrame = { seq: state.frameSeq, bytes, width, height };
		const listeners = frameSubscribers.get(botKey);
		if (!listeners) return;
		const evt: BrowserFrameEvent = { seq: state.frameSeq, width, height };
		for (const listener of [...listeners]) {
			try {
				listener(evt);
			} catch {
				// Listener error must not break screencast dispatch.
			}
		}
	};

	const ensureBotScreencast = (botKey: string, state: BotContextState): void => {
		const listeners = frameSubscribers.get(botKey);
		if (!listeners || listeners.size === 0) return;
		if (!running || running.child.exitCode !== null) return;
		const tab = state.tabs.find((item) => item.tabId === state.activeTabId) ?? state.tabs[0];
		if (!tab) return;
		if (state.screencastSessionId === tab.sessionId) return;
		stopBotScreencast(state);
		const chrome = running;
		const cssWidth = state.viewportWidth;
		const cssHeight = state.viewportHeight;
		const maxWidth = Math.round(cssWidth * state.viewportDpr);
		const maxHeight = Math.round(cssHeight * state.viewportDpr);
		state.screencastSessionId = tab.sessionId;
		state.screencastUnsub = chrome.client.on("Page.screencastFrame", (params, sessionId) => {
			if (sessionId !== tab.sessionId) return;
			const ackId = typeof params.sessionId === "number" ? params.sessionId : undefined;
			if (ackId !== undefined) {
				void chrome.client
					.send("Page.screencastFrameAck", { sessionId: ackId }, tab.sessionId)
					.catch(() => {});
			}
			const data = typeof params.data === "string" ? params.data : "";
			const meta = params.metadata as { deviceWidth?: number; deviceHeight?: number } | undefined;
			emitFrame(
				botKey,
				state,
				data,
				typeof meta?.deviceWidth === "number" ? meta.deviceWidth : cssWidth,
				typeof meta?.deviceHeight === "number" ? meta.deviceHeight : cssHeight,
			);
		});
		void chrome.client
			.send(
				"Page.startScreencast",
				{
					format: "jpeg",
					quality: 80,
					maxWidth,
					maxHeight,
					everyNthFrame: 1,
				},
				tab.sessionId,
			)
			.catch(() => {});
		if (!state.fillingLogin) {
			void chrome.client
				.send("Page.captureScreenshot", { format: "jpeg", quality: 80 }, tab.sessionId)
				.then((shot) => {
					const data = typeof shot.data === "string" ? shot.data : "";
					emitFrame(botKey, state, data, cssWidth, cssHeight);
				})
				.catch(() => {});
		}
	};

	const clearIdleTimer = (): void => {
		cancelIdle?.();
		cancelIdle = undefined;
	};

	const scheduleIdleShutdown = (): void => {
		clearIdleTimer();
		if (bots.size > 0 || !running) return;
		cancelIdle = armTimer(() => {
			if (bots.size === 0) void stopChrome();
		}, idleMs);
	};

	const persistBotCookies = async (
		chrome: RunningChrome,
		botKey: string,
		state: BotContextState,
	): Promise<void> => {
		if (!sessionStore) return;
		try {
			const res = await chrome.client.send("Storage.getCookies", {
				browserContextId: state.browserContextId,
			});
			const cookies = mapCdpCookies(res.cookies);
			sessionStore.save(botKey, cookies);
		} catch {
			// Best-effort persistence: never fail a navigation or close if cookie read errors.
		}
	};

	const restoreBotCookies = async (
		chrome: RunningChrome,
		botKey: string,
		browserContextId: string,
	): Promise<void> => {
		if (!sessionStore) return;
		const saved = sessionStore.load(botKey);
		if (!saved || saved.cookies.length === 0) return;
		try {
			await chrome.client.send("Storage.setCookies", {
				browserContextId,
				cookies: saved.cookies,
			});
		} catch {
			// Ignore individual cookie restore failures.
		}
	};

	const MAX_VISITED_ORIGINS = 500;
	const ORIGIN_STORAGE_TYPES = "local_storage,indexeddb,cache_storage,service_workers,file_systems";

	const parseHttpOrigin = (rawUrl: string): { origin: string; hostname: string } | undefined => {
		try {
			const parsed = new URL(rawUrl);
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
			const hostname = parsed.hostname.toLowerCase();
			if (!hostname) return undefined;
			return { origin: parsed.origin, hostname };
		} catch {
			return undefined;
		}
	};

	const recordVisitedOrigin = (state: BotContextState, rawUrl: string): void => {
		const parsed = parseHttpOrigin(rawUrl);
		if (!parsed) return;
		if (
			state.visitedOrigins.size < MAX_VISITED_ORIGINS ||
			state.visitedOrigins.has(parsed.origin)
		) {
			state.visitedOrigins.add(parsed.origin);
		}
	};

	const collectFrameOrigins = (node: unknown, out: Set<string>): void => {
		if (!node || typeof node !== "object") return;
		const tree = node as {
			frame?: { securityOrigin?: unknown; url?: unknown };
			childFrames?: unknown;
		};
		const frame = tree.frame;
		if (frame) {
			const candidate =
				typeof frame.securityOrigin === "string" && frame.securityOrigin !== "null"
					? frame.securityOrigin
					: typeof frame.url === "string"
						? frame.url
						: "";
			const parsed = parseHttpOrigin(candidate);
			if (parsed) out.add(parsed.origin);
		}
		if (Array.isArray(tree.childFrames)) {
			for (const child of tree.childFrames) collectFrameOrigins(child, out);
		}
	};

	const evictContextSiteData = async (
		chrome: RunningChrome,
		botKey: string,
		state: BotContextState,
		websites: readonly string[],
	): Promise<boolean> => {
		let cleared = false;

		// Step A: cookies (isolated so a storage/DOMStorage error never skips cookie eviction or disk persistence).
		try {
			const res = await chrome.client.send("Storage.getCookies", {
				browserContextId: state.browserContextId,
			});
			const cookies = mapCdpCookies(res.cookies);
			const matching: typeof cookies = [];
			const kept: typeof cookies = [];
			for (const cookie of cookies) {
				const host = cookie.domain.replace(/^\.+/, "").toLowerCase();
				if (host && hostMatchesWebsites(host, websites)) matching.push(cookie);
				else kept.push(cookie);
			}
			if (matching.length > 0) {
				const firstTab = state.tabs[0];
				if (firstTab) {
					for (const cookie of matching) {
						await chrome.client
							.send(
								"Network.deleteCookies",
								{
									name: cookie.name,
									domain: cookie.domain,
									...(cookie.path ? { path: cookie.path } : {}),
								},
								firstTab.sessionId,
							)
							.catch(() => {});
					}
				} else {
					// No open tab session to issue Network.deleteCookies: clear the browser context and restore non-matching cookies.
					await chrome.client.send("Storage.clearCookies", {
						browserContextId: state.browserContextId,
					});
					if (kept.length > 0) {
						await chrome.client.send("Storage.setCookies", {
							browserContextId: state.browserContextId,
							cookies: kept,
						});
					}
				}
				await persistBotCookies(chrome, botKey, state);
				cleared = true;
			}
		} catch {
			// Best-effort cookie eviction; continue to origin storage eviction.
		}

		// Step B: origin storage (localStorage, sessionStorage, IndexedDB, cache_storage, service_workers, file_systems).
		// Only runs with an existing tab sessionId bound to `state.browserContextId` (never browser-level undefined, and
		// never spawns a temp target during startup/teardown races).
		const firstTab = state.tabs[0];
		if (!firstTab) return cleared;

		const targetOrigins = new Set<string>();
		for (const raw of websites) {
			const host = raw.trim().toLowerCase().replace(/^\.+/, "");
			if (!host) continue;
			const httpsOrigin = parseHttpOrigin(`https://${host}`);
			if (httpsOrigin) targetOrigins.add(httpsOrigin.origin);
			const httpOrigin = parseHttpOrigin(`http://${host}`);
			if (httpOrigin) targetOrigins.add(httpOrigin.origin);
		}
		for (const origin of state.visitedOrigins) {
			const parsed = parseHttpOrigin(origin);
			if (parsed && hostMatchesWebsites(parsed.hostname, websites))
				targetOrigins.add(parsed.origin);
		}

		const openTabOrigins = new Set<string>();
		const tabMatchingOrigins = new Map<TabState, Set<string>>();
		for (const tab of state.tabs) {
			const tabOrigins = new Set<string>();
			const topParsed = parseHttpOrigin(tab.url);
			if (topParsed) {
				openTabOrigins.add(topParsed.origin);
				if (hostMatchesWebsites(topParsed.hostname, websites)) {
					tabOrigins.add(topParsed.origin);
					targetOrigins.add(topParsed.origin);
				}
			}
			try {
				const frameRes = await chrome.client.send("Page.getFrameTree", undefined, tab.sessionId);
				const frameOrigins = new Set<string>();
				collectFrameOrigins(frameRes.frameTree, frameOrigins);
				for (const origin of frameOrigins) {
					const parsed = parseHttpOrigin(origin);
					if (parsed && hostMatchesWebsites(parsed.hostname, websites)) {
						tabOrigins.add(parsed.origin);
						targetOrigins.add(parsed.origin);
					}
				}
			} catch {
				// Best-effort frame tree inspection.
			}
			if (tabOrigins.size > 0) tabMatchingOrigins.set(tab, tabOrigins);
		}

		// Probe and clear DOMStorage (sessionStorage & localStorage) via CDP directly — never Runtime.evaluate on untrusted pages.
		for (const [tab, origins] of tabMatchingOrigins) {
			try {
				await chrome.client.send("DOMStorage.enable", undefined, tab.sessionId);
				for (const origin of origins) {
					for (const isLocalStorage of [true, false]) {
						const storageId = { securityOrigin: origin, isLocalStorage };
						const items = await chrome.client
							.send("DOMStorage.getDOMStorageItems", { storageId }, tab.sessionId)
							.catch(() => undefined);
						if (Array.isArray(items?.entries) && items.entries.length > 0) cleared = true;
						await chrome.client
							.send("DOMStorage.clear", { storageId }, tab.sessionId)
							.catch(() => {});
					}
				}
			} catch {
				// Best-effort DOMStorage eviction for this tab.
			} finally {
				await chrome.client.send("DOMStorage.disable", undefined, tab.sessionId).catch(() => {});
			}
		}

		// Probe quota usage and clear persistent origin storage scoped strictly to `firstTab.sessionId` (this bot's context).
		for (const origin of targetOrigins) {
			const quota = await chrome.client
				.send("Storage.getUsageAndQuota", { origin }, firstTab.sessionId)
				.catch(() => undefined);
			if (typeof quota?.usage === "number" && quota.usage > 0) cleared = true;
			await chrome.client
				.send(
					"Storage.clearDataForOrigin",
					{ origin, storageTypes: ORIGIN_STORAGE_TYPES },
					firstTab.sessionId,
				)
				.catch(() => {});
			if (!openTabOrigins.has(origin)) state.visitedOrigins.delete(origin);
		}

		return cleared;
	};

	const stopChrome = async (): Promise<void> => {
		clearIdleTimer();
		const current = running;
		if (current && current.child.exitCode === null) {
			for (const [botKey, state] of bots) {
				stopBotScreencast(state);
				await persistBotCookies(current, botKey, state);
				cleanupStagingDirs(state);
			}
		} else {
			for (const state of bots.values()) cleanupStagingDirs(state);
		}
		running = undefined;
		bots.clear();
		if (!current) return;
		current.client.dispose("browser engine closed");
		const child = current.child;
		if (child.exitCode === null && !child.killed) {
			await new Promise<void>((resolve) => {
				let settled = false;
				const finish = (): void => {
					if (settled) return;
					settled = true;
					clearTimeout(killTimer);
					resolve();
				};
				child.once("exit", finish);
				const killTimer = setTimeout(() => {
					try {
						child.kill("SIGKILL");
					} catch {
						// ignore
					}
					finish();
				}, 3_000);
				try {
					child.kill("SIGTERM");
				} catch {
					finish();
				}
			});
		}
		await current.proxy.close().catch(() => {});
		rmSync(current.profileDir, { recursive: true, force: true });
	};

	let cleanedOrphans = false;
	const ensureChrome = async (): Promise<RunningChrome> => {
		clearIdleTimer();
		if (running && running.child.exitCode === null) return running;
		if (launching) return launching;

		launching = (async () => {
			if (!cleanedOrphans) {
				cleanedOrphans = true;
				cleanupOrphanChromeProfiles();
			}
			const chromeBin = findBrowserChrome(options.chromePath);
			if (!chromeBin) throw new ChromeNotFoundError();
			const proxy = await startBrowserProxy({
				...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
				...options.proxyOptions,
			});
			const profileDir = mkdtempSync(path.join(os.tmpdir(), `pibot-chrome-${process.pid}-`));
			const args = [
				"--remote-debugging-pipe",
				"--headless=new",
				`--user-data-dir=${profileDir}`,
				`--proxy-server=${proxy.url}`,
				"--proxy-bypass-list=<-loopback>",
				"--no-first-run",
				"--no-default-browser-check",
				"--disable-background-networking",
				"--disable-sync",
				"--disable-extensions",
				"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
				"--mute-audio",
				"--disable-gpu",
				...(process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : []),
				"about:blank",
			];
			let child: ChildProcess;
			try {
				child = spawn(chromeBin, args, {
					stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
				});
			} catch (error) {
				await proxy.close().catch(() => {});
				rmSync(profileDir, { recursive: true, force: true });
				throw error;
			}
			const pipeWrite = child.stdio[3] as Writable | null;
			const pipeRead = child.stdio[4] as Readable | null;
			if (!pipeWrite || !pipeRead) {
				child.kill("SIGKILL");
				await proxy.close().catch(() => {});
				rmSync(profileDir, { recursive: true, force: true });
				throw new Error("Chrome failed to open remote debugging pipes (FD 3/4)");
			}
			// Drain stderr so Chrome cannot block on a full pipe buffer.
			child.stderr?.resume();
			const client = new CdpPipeClient({
				input: pipeRead,
				output: pipeWrite,
				defaultTimeoutMs: actionTimeoutMs,
			});
			const instance: RunningChrome = { child, client, proxy, profileDir };
			child.once("exit", () => {
				client.dispose("Chrome exited");
				if (running === instance) {
					running = undefined;
					bots.clear();
					clearIdleTimer();
				}
				void proxy.close().catch(() => {});
				rmSync(profileDir, { recursive: true, force: true });
			});
			try {
				await client.send("Browser.getVersion", undefined, undefined, actionTimeoutMs);
			} catch (error) {
				running = instance;
				await stopChrome();
				throw error;
			}
			client.on("Browser.downloadWillBegin", (params) => {
				const guid = typeof params.guid === "string" ? params.guid : "";
				const frameId = typeof params.frameId === "string" ? params.frameId : "";
				if (!guid) return;
				const suggested = sanitizeDownloadName(
					typeof params.suggestedFilename === "string" ? params.suggestedFilename : "download",
				);
				let ownerKey: string | undefined;
				for (const [k, st] of bots) {
					if (st.tabs.some((t) => t.targetId === frameId)) {
						ownerKey = k;
						break;
					}
				}
				if (!ownerKey && bots.size === 1) ownerKey = [...bots.keys()][0];
				if (!ownerKey || !workspaceFor) return;
				const ownerState = bots.get(ownerKey);
				if (!ownerState?.downloadStagingDir) return;
				downloadTargetByGuid.set(guid, {
					botKey: ownerKey,
					stagingDir: ownerState.downloadStagingDir,
					workspaceDir: workspaceFor(ownerKey),
				});
				recordDownload(ownerKey, {
					guid,
					filename: suggested,
					state: "inProgress",
					receivedBytes: 0,
					totalBytes: 0,
					at: Date.now(),
				});
			});
			client.on("Browser.downloadProgress", (params) => {
				const guid = typeof params.guid === "string" ? params.guid : "";
				const target = downloadTargetByGuid.get(guid);
				if (!target) return;
				const list = downloadsByBot.get(target.botKey);
				const prev = list?.find((item) => item.guid === guid);
				if (!prev) return;
				const rawState = params.state;
				let state: BrowserDownloadItem["state"] =
					rawState === "completed" || rawState === "canceled" ? rawState : "inProgress";
				const receivedBytes =
					typeof params.receivedBytes === "number" ? params.receivedBytes : prev.receivedBytes;
				const totalBytes =
					typeof params.totalBytes === "number" ? params.totalBytes : prev.totalBytes;
				let filename = prev.filename;
				let relativePath = prev.relativePath;
				const stagedFile = path.join(target.stagingDir, guid);
				if (state === "completed") {
					if (existsSync(stagedFile)) {
						try {
							const copied = copyStagedDownloadToWorkspace(
								stagedFile,
								target.workspaceDir,
								filename,
							);
							filename = copied;
							relativePath = `downloads/${copied}`;
						} catch {
							// Fail closed (e.g. symlink planted at /workspace/downloads): do not expose guid path.
							state = "canceled";
							relativePath = undefined;
						}
					} else {
						state = "canceled";
						relativePath = undefined;
					}
					downloadTargetByGuid.delete(guid);
				} else if (state === "canceled") {
					try {
						unlinkSync(stagedFile);
					} catch {
						// Best-effort cleanup of partial staged download.
					}
					downloadTargetByGuid.delete(guid);
				}
				recordDownload(target.botKey, {
					...prev,
					filename,
					...(relativePath ? { relativePath } : {}),
					state,
					receivedBytes,
					totalBytes,
				});
			});
			running = instance;
			return instance;
		})();

		try {
			return await launching;
		} finally {
			launching = undefined;
		}
	};

	const applyViewport = async (
		client: CdpPipeClient,
		sessionId: string,
		metrics: { width: number; height: number; deviceScaleFactor: number; mobile: boolean },
	): Promise<void> => {
		await client.send(
			"Emulation.setDeviceMetricsOverride",
			{
				width: metrics.width,
				height: metrics.height,
				deviceScaleFactor: metrics.deviceScaleFactor,
				mobile: metrics.mobile,
			},
			sessionId,
		);
	};

	const openTab = async (chrome: RunningChrome, state: BotContextState): Promise<TabState> => {
		if (state.tabs.length >= maxTabsPerBot) {
			throw new Error(`Maximum of ${maxTabsPerBot} tabs per bot reached. Close a tab first.`);
		}
		const created = await chrome.client.send("Target.createTarget", {
			url: "about:blank",
			browserContextId: state.browserContextId,
		});
		const targetId = String(created.targetId ?? "");
		if (!targetId) throw new Error("CDP Target.createTarget returned no targetId");
		const attached = await chrome.client.send("Target.attachToTarget", {
			targetId,
			flatten: true,
		});
		const sessionId = String(attached.sessionId ?? "");
		if (!sessionId) throw new Error("CDP Target.attachToTarget returned no sessionId");
		await chrome.client.send("Page.enable", undefined, sessionId);
		await chrome.client.send("Network.enable", undefined, sessionId).catch(() => {});
		await chrome.client.send("DOM.enable", undefined, sessionId);
		await chrome.client.send("Accessibility.enable", undefined, sessionId);
		await applyViewport(chrome.client, sessionId, {
			width: state.viewportWidth,
			height: state.viewportHeight,
			deviceScaleFactor: state.viewportDpr,
			mobile: state.viewportMobile,
		});
		const tab: TabState = {
			tabId: `t${state.nextTabSeq++}`,
			targetId,
			sessionId,
			url: "about:blank",
			title: "",
		};
		state.tabs.push(tab);
		state.activeTabId = tab.tabId;
		return tab;
	};

	const ensureBotContext = async (
		chrome: RunningChrome,
		botKey: string,
	): Promise<BotContextState> => {
		const existing = bots.get(botKey);
		if (existing) return existing;
		if (bots.size >= maxContexts) {
			throw new Error(
				`Maximum of ${maxContexts} active bot browser sessions reached. Close another bot's browser session first.`,
			);
		}
		const created = await chrome.client.send("Target.createBrowserContext", {
			disposeOnDetach: true,
		});
		const browserContextId = String(created.browserContextId ?? "");
		if (!browserContextId) {
			throw new Error("CDP Target.createBrowserContext returned no browserContextId");
		}
		await restoreBotCookies(chrome, botKey, browserContextId);
		let downloadStagingDir: string | undefined;
		if (workspaceFor && !botKey.startsWith("conv:")) {
			try {
				downloadStagingDir = mkdtempSync(path.join(os.tmpdir(), "pibot-browser-dl-"));
				chmodSync(downloadStagingDir, 0o700);
				await chrome.client.send("Browser.setDownloadBehavior", {
					behavior: "allowAndName",
					downloadPath: downloadStagingDir,
					browserContextId,
					eventsEnabled: true,
				});
			} catch {
				if (downloadStagingDir) {
					rmSync(downloadStagingDir, { recursive: true, force: true });
					downloadStagingDir = undefined;
				}
			}
		}
		const pref = preferredViewports.get(botKey);
		const state: BotContextState = {
			browserContextId,
			tabs: [],
			activeTabId: "",
			viewportWidth: pref?.width ?? VIEWPORT_PRESETS.desktop.width,
			viewportHeight: pref?.height ?? VIEWPORT_PRESETS.desktop.height,
			viewportDpr: pref?.dpr ?? VIEWPORT_PRESETS.desktop.deviceScaleFactor,
			viewportMobile: false,
			gen: 0,
			nextTabSeq: 1,
			fillingLogin: false,
			control: false,
			frameSeq: 0,
			...(downloadStagingDir ? { downloadStagingDir } : {}),
			uploadEntries: [],
			visitedOrigins: new Set(),
		};
		bots.set(botKey, state);
		try {
			await openTab(chrome, state);
		} catch (error) {
			bots.delete(botKey);
			cleanupStagingDirs(state);
			await chrome.client
				.send("Target.disposeBrowserContext", { browserContextId })
				.catch(() => {});
			throw error;
		}
		return state;
	};

	const getActiveTab = (botKey: string): { state: BotContextState; tab: TabState } => {
		const state = bots.get(botKey);
		if (!state || state.tabs.length === 0) {
			throw new Error('No active browser tab. Call browser with action "open" first.');
		}
		const tab = state.tabs.find((item) => item.tabId === state.activeTabId) ?? state.tabs[0];
		if (!tab) throw new Error('No active browser tab. Call browser with action "open" first.');
		state.activeTabId = tab.tabId;
		return { state, tab };
	};

	const refreshTabMeta = async (chrome: RunningChrome, tab: TabState): Promise<void> => {
		try {
			const info = await chrome.client.send("Target.getTargetInfo", { targetId: tab.targetId });
			const targetInfo = info.targetInfo as { url?: unknown; title?: unknown } | undefined;
			if (typeof targetInfo?.url === "string") {
				tab.url = targetInfo.url;
				for (const botState of bots.values()) {
					if (botState.tabs.includes(tab)) {
						recordVisitedOrigin(botState, tab.url);
						break;
					}
				}
			}
			if (typeof targetInfo?.title === "string") tab.title = targetInfo.title;
		} catch {
			// Best-effort metadata refresh.
		}
	};

	const tabInfos = (state: BotContextState): BrowserTabInfo[] =>
		state.tabs.map((item) => ({
			tabId: item.tabId,
			url: item.url,
			title: item.title,
			active: item.tabId === state.activeTabId,
		}));

	const resolveObjectId = async (
		client: CdpPipeClient,
		sessionId: string,
		backendDOMNodeId: number,
	): Promise<string> => {
		const resolved = await client.send(
			"DOM.resolveNode",
			{ backendNodeId: backendDOMNodeId },
			sessionId,
		);
		const obj = resolved.object as { objectId?: unknown } | undefined;
		if (typeof obj?.objectId !== "string" || !obj.objectId) {
			throw new Error("Target element is no longer attached to the page. Take a fresh snapshot.");
		}
		return obj.objectId;
	};

	const elementCenter = async (
		client: CdpPipeClient,
		sessionId: string,
		backendDOMNodeId: number,
	): Promise<{ x: number; y: number }> => {
		await client
			.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: backendDOMNodeId }, sessionId)
			.catch(() => {});
		try {
			const box = await client.send(
				"DOM.getBoxModel",
				{ backendNodeId: backendDOMNodeId },
				sessionId,
			);
			const model = box.model as { border?: unknown; content?: unknown } | undefined;
			const quad = Array.isArray(model?.content)
				? (model.content as number[])
				: Array.isArray(model?.border)
					? (model.border as number[])
					: undefined;
			if (quad && quad.length >= 8) {
				const xs = [quad[0] ?? 0, quad[2] ?? 0, quad[4] ?? 0, quad[6] ?? 0];
				const ys = [quad[1] ?? 0, quad[3] ?? 0, quad[5] ?? 0, quad[7] ?? 0];
				return {
					x: (Math.min(...xs) + Math.max(...xs)) / 2,
					y: (Math.min(...ys) + Math.max(...ys)) / 2,
				};
			}
		} catch {
			// Fallback to getBoundingClientRect below.
		}
		const objectId = await resolveObjectId(client, sessionId, backendDOMNodeId);
		const rectRes = await client.send(
			"Runtime.callFunctionOn",
			{
				objectId,
				functionDeclaration:
					"function() { const r = this.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; }",
				returnByValue: true,
			},
			sessionId,
		);
		const val = (rectRes.result as { value?: { x?: number; y?: number; w?: number; h?: number } })
			?.value;
		if (
			!val ||
			typeof val.x !== "number" ||
			typeof val.y !== "number" ||
			(val.w === 0 && val.h === 0)
		) {
			throw new Error("Target element is not visible on the page.");
		}
		return { x: val.x, y: val.y };
	};

	const dispatchKey = async (
		client: CdpPipeClient,
		sessionId: string,
		rawKey: string,
	): Promise<void> => {
		const def = KEY_DEFS[rawKey.toLowerCase()];
		if (def) {
			await client.send(
				"Input.dispatchKeyEvent",
				{
					type: "keyDown",
					key: def.key,
					code: def.code,
					windowsVirtualKeyCode: def.vk,
					nativeVirtualKeyCode: def.vk,
					...(def.text ? { text: def.text, unmodifiedText: def.text } : {}),
				},
				sessionId,
			);
			await client.send(
				"Input.dispatchKeyEvent",
				{
					type: "keyUp",
					key: def.key,
					code: def.code,
					windowsVirtualKeyCode: def.vk,
					nativeVirtualKeyCode: def.vk,
				},
				sessionId,
			);
			return;
		}
		if (rawKey.length === 1) {
			await client.send("Input.insertText", { text: rawKey }, sessionId);
			return;
		}
		throw new Error(`Unsupported key: ${rawKey}`);
	};

	const clearInputObject = async (
		client: CdpPipeClient,
		sessionId: string,
		objectId: string,
	): Promise<void> => {
		await client.send(
			"Runtime.callFunctionOn",
			{
				objectId,
				functionDeclaration:
					"function() { if (typeof this.select === 'function') this.select(); if ('value' in this) { this.value = ''; this.dispatchEvent(new Event('input', { bubbles: true })); } else if (this.isContentEditable) { this.textContent = ''; } }",
				returnByValue: true,
			},
			sessionId,
		);
	};

	const captureSnapshot = async (
		chrome: RunningChrome,
		state: BotContextState,
		tab: TabState,
		httpStatus?: number,
	): Promise<BrowserPageSnapshot> => {
		await refreshTabMeta(chrome, tab);
		const ax = await chrome.client.send("Accessibility.getFullAXTree", undefined, tab.sessionId);
		const nodes = Array.isArray(ax.nodes) ? (ax.nodes as CdpAxNode[]) : [];
		state.gen += 1;
		return {
			url: tab.url,
			title: tab.title,
			tabId: tab.tabId,
			tabs: tabInfos(state),
			nodes,
			gen: state.gen,
			...(httpStatus !== undefined ? { httpStatus } : {}),
		};
	};

	const waitForLoad = (
		client: CdpPipeClient,
		sessionId: string,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<void> =>
		new Promise<void>((resolve) => {
			let done = false;
			const finish = (): void => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				unsub();
				signal?.removeEventListener("abort", finish);
				resolve();
			};
			const unsub = client.on("Page.loadEventFired", (_params, evtSession) => {
				if (evtSession === sessionId) finish();
			});
			const timer = setTimeout(finish, timeoutMs);
			signal?.addEventListener("abort", finish, { once: true });
		});

	let targetAutoAttachCount = 0;

	const recoverBlockedTab = async (
		chrome: RunningChrome,
		tab: TabState,
		blockedUrl: string | undefined,
		signal?: AbortSignal,
	): Promise<void> => {
		await refreshTabMeta(chrome, tab).catch(() => {});
		const hist = await chrome.client
			.send("Page.getNavigationHistory", undefined, tab.sessionId)
			.catch(() => undefined);
		const currentIndex = typeof hist?.currentIndex === "number" ? hist.currentIndex : 0;
		const entries = Array.isArray(hist?.entries)
			? (hist.entries as { id?: number; url?: string }[])
			: [];
		const current = entries[currentIndex];
		const needsRecovery =
			tab.url === "" ||
			tab.url.startsWith("chrome-error://") ||
			current?.url?.startsWith("chrome-error://") ||
			(blockedUrl !== undefined && current?.url === blockedUrl);
		if (!needsRecovery) return;
		const prev = currentIndex > 0 ? entries[currentIndex - 1] : undefined;
		if (typeof prev?.id !== "number") return;
		const settlePromise = new Promise<void>((resolve) => {
			let done = false;
			const finish = (): void => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				unsubLoad();
				unsubStop();
				signal?.removeEventListener("abort", finish);
				resolve();
			};
			const unsubLoad = chrome.client.on("Page.loadEventFired", (_params, evtSession) => {
				if (evtSession === tab.sessionId) finish();
			});
			const unsubStop = chrome.client.on("Page.frameStoppedLoading", (_params, evtSession) => {
				if (evtSession === tab.sessionId) finish();
			});
			const timer = setTimeout(finish, Math.min(navTimeoutMs, 2_000));
			signal?.addEventListener("abort", finish, { once: true });
		});
		await chrome.client
			.send("Page.navigateToHistoryEntry", { entryId: prev.id }, tab.sessionId)
			.catch(() => {});
		await settlePromise;
		await refreshTabMeta(chrome, tab).catch(() => {});
	};

	const withNavigationGuard = async <T>(
		client: CdpPipeClient,
		tab: TabState,
		signal: AbortSignal | undefined,
		allowNavigation: ((url: URL) => boolean) | undefined,
		run: () => Promise<T>,
	): Promise<{ result?: T; error?: unknown; blockedUrl?: string }> => {
		if (!allowNavigation) {
			try {
				return { result: await run() };
			} catch (error) {
				return { error };
			}
		}
		const tree = (await client
			.send("Page.getFrameTree", undefined, tab.sessionId)
			.catch(() => undefined)) as { frameTree?: { frame?: { id?: string } } } | undefined;
		const topFrameId = tree?.frameTree?.frame?.id;
		let blockedUrl: string | undefined;
		let navigating = false;
		let resolveSettle: (() => void) | undefined;
		const markSettled = (): void => {
			navigating = false;
			if (resolveSettle) {
				const cb = resolveSettle;
				resolveSettle = undefined;
				cb();
			}
		};
		const unsubFrameStart = client.on("Page.frameStartedLoading", (params, evtSession) => {
			if (evtSession !== tab.sessionId) return;
			const frameId = typeof params.frameId === "string" ? params.frameId : undefined;
			if (!topFrameId || !frameId || frameId === topFrameId) {
				navigating = true;
			}
		});
		const unsubFrameStop = client.on("Page.frameStoppedLoading", (params, evtSession) => {
			if (evtSession !== tab.sessionId) return;
			const frameId = typeof params.frameId === "string" ? params.frameId : undefined;
			if (!topFrameId || !frameId || frameId === topFrameId) {
				markSettled();
			}
		});
		const unsubLoad = client.on("Page.loadEventFired", (_params, evtSession) => {
			if (evtSession === tab.sessionId) {
				markSettled();
			}
		});
		const unsubTarget = client.on("Target.attachedToTarget", (params, evtSession) => {
			if (evtSession !== undefined) return;
			const childSessionId = typeof params.sessionId === "string" ? params.sessionId : "";
			const waiting = params.waitingForDebugger === true;
			const info = params.targetInfo as
				| { targetId?: unknown; type?: unknown; url?: unknown; openerId?: unknown }
				| undefined;
			const targetId = typeof info?.targetId === "string" ? info.targetId : "";
			if (targetId && info?.type === "page" && info?.openerId === tab.targetId) {
				const targetUrl = typeof info?.url === "string" ? info.url : "";
				if (targetUrl === "" || targetUrl === "about:blank") {
					blockedUrl = blockedUrl ?? "popup window";
				} else {
					try {
						const parsed = new URL(targetUrl);
						if (parsed.protocol === "http:" || parsed.protocol === "https:") {
							if (!allowNavigation(parsed)) {
								blockedUrl = blockedUrl ?? targetUrl;
							}
						} else {
							blockedUrl = blockedUrl ?? targetUrl;
						}
					} catch {
						blockedUrl = blockedUrl ?? "popup window";
					}
				}
				// Close paused popup before Runtime.runIfWaitingForDebugger so no network request leaves Chrome.
				void client.send("Target.closeTarget", { targetId }).catch(() => {});
				return;
			}
			if (waiting && childSessionId) {
				void client
					.send("Runtime.runIfWaitingForDebugger", undefined, childSessionId)
					.catch(() => {});
			}
			if (childSessionId && childSessionId !== tab.sessionId) {
				void client.send("Target.detachFromTarget", { sessionId: childSessionId }).catch(() => {});
			}
		});
		const unsubFetch = client.on("Fetch.requestPaused", (params, evtSession) => {
			if (evtSession !== tab.sessionId) return;
			const requestId = typeof params.requestId === "string" ? params.requestId : "";
			if (!requestId) return;
			const frameId = typeof params.frameId === "string" ? params.frameId : undefined;
			const reqUrl = (params.request as { url?: unknown } | undefined)?.url;
			const isTopFrame = !topFrameId || !frameId || frameId === topFrameId;
			let allowed = true;
			if (isTopFrame && typeof reqUrl === "string") {
				try {
					const parsed = new URL(reqUrl);
					if (parsed.protocol === "http:" || parsed.protocol === "https:") {
						if (!allowNavigation(parsed)) {
							allowed = false;
							blockedUrl = blockedUrl ?? reqUrl;
						} else {
							navigating = true;
						}
					}
				} catch {
					// Non-URL / special scheme handled normally.
				}
			}
			if (allowed) {
				void client.send("Fetch.continueRequest", { requestId }, tab.sessionId).catch(() => {});
			} else {
				void client
					.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, tab.sessionId)
					.catch(() => {});
			}
		});
		const waitForSettle = async (timeoutMs: number): Promise<void> => {
			if (!navigating) return;
			await new Promise<void>((resolve) => {
				let settled = false;
				const done = (): void => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					resolveSettle = undefined;
					signal?.removeEventListener("abort", done);
					resolve();
				};
				resolveSettle = done;
				const timer = setTimeout(done, timeoutMs);
				signal?.addEventListener("abort", done, { once: true });
				if (!navigating) done();
			});
		};
		let autoAttachAdded = false;
		try {
			targetAutoAttachCount += 1;
			autoAttachAdded = true;
			if (targetAutoAttachCount === 1) {
				await client
					.send("Target.setAutoAttach", {
						autoAttach: true,
						waitForDebuggerOnStart: true,
						flatten: true,
						filter: [{ type: "page", exclude: false }],
					})
					.catch(() => {});
			}
			await client.send(
				"Fetch.enable",
				{ patterns: [{ resourceType: "Document", requestStage: "Request" }] },
				tab.sessionId,
			);
			const result = await run();
			await waitForSettle(navTimeoutMs);
			return { result, blockedUrl };
		} catch (error) {
			if (blockedUrl !== undefined) {
				await waitForSettle(Math.min(navTimeoutMs, 2_000));
			}
			return { error, blockedUrl };
		} finally {
			unsubFetch();
			unsubTarget();
			unsubLoad();
			unsubFrameStop();
			unsubFrameStart();
			if (autoAttachAdded) {
				targetAutoAttachCount = Math.max(0, targetAutoAttachCount - 1);
				if (targetAutoAttachCount === 0) {
					await client
						.send("Target.setAutoAttach", {
							autoAttach: false,
							waitForDebuggerOnStart: false,
							flatten: true,
						})
						.catch(() => {});
				}
			}
			await client.send("Fetch.disable", undefined, tab.sessionId).catch(() => {});
		}
	};

	return {
		async open(botKey, url, callOptions) {
			const chrome = await ensureChrome();
			const state = await ensureBotContext(chrome, botKey);
			const tab =
				state.tabs.find((item) => item.tabId === state.activeTabId) ??
				(await openTab(chrome, state));
			ensureBotScreencast(botKey, state);

			const docResponses: { frameId?: string; status: number }[] = [];
			let navFrameId: string | undefined;
			const unsubNet = chrome.client.on("Network.responseReceived", (params, evtSession) => {
				if (evtSession !== tab.sessionId || params.type !== "Document") return;
				const frameId =
					typeof params.frameId === "string" && params.frameId ? params.frameId : undefined;
				const resp = params.response as { status?: unknown } | undefined;
				if (typeof resp?.status === "number") {
					docResponses.push({ frameId, status: resp.status });
				}
			});
			try {
				const guarded = await withNavigationGuard(
					chrome.client,
					tab,
					callOptions?.signal,
					callOptions?.allowNavigation,
					async () => {
						const loadPromise = waitForLoad(
							chrome.client,
							tab.sessionId,
							navTimeoutMs,
							callOptions?.signal,
						);
						const nav = await chrome.client.send(
							"Page.navigate",
							{ url },
							tab.sessionId,
							navTimeoutMs,
						);
						if (typeof nav.frameId === "string" && nav.frameId) navFrameId = nav.frameId;
						if (typeof nav.errorText === "string" && nav.errorText !== "") {
							throw new Error(`Navigation failed: ${nav.errorText}`);
						}
						await loadPromise;
					},
				);
				if (guarded.blockedUrl) {
					await recoverBlockedTab(chrome, tab, guarded.blockedUrl, callOptions?.signal);
					throw new Error(`Refused top-level navigation to unapproved site: ${guarded.blockedUrl}`);
				}
				if (guarded.error) throw guarded.error;
			} finally {
				unsubNet();
			}
			const matchedDoc = navFrameId
				? docResponses.filter((r) => r.frameId === navFrameId).at(-1)
				: docResponses.at(-1);
			await persistBotCookies(chrome, botKey, state);
			ensureBotScreencast(botKey, state);
			return captureSnapshot(chrome, state, tab, matchedDoc?.status);
		},

		async snapshot(botKey) {
			const chrome = await ensureChrome();
			const { state, tab } = getActiveTab(botKey);
			return captureSnapshot(chrome, state, tab);
		},

		async screenshot(botKey) {
			const chrome = await ensureChrome();
			const { state, tab } = getActiveTab(botKey);
			if (state.fillingLogin) {
				throw new Error("Screenshot is blocked while a saved login is being filled.");
			}
			await refreshTabMeta(chrome, tab);
			const shot = await chrome.client.send(
				"Page.captureScreenshot",
				{ format: "jpeg", quality: 75 },
				tab.sessionId,
			);
			const data = typeof shot.data === "string" ? shot.data : "";
			if (!data) throw new Error("Chrome returned an empty screenshot");
			return {
				url: tab.url,
				title: tab.title,
				tabId: tab.tabId,
				data,
				mimeType: "image/jpeg",
			};
		},

		async activePage(botKey) {
			const state = bots.get(botKey);
			if (!state || state.tabs.length === 0) return undefined;
			const tab = state.tabs.find((item) => item.tabId === state.activeTabId) ?? state.tabs[0];
			if (!tab) return undefined;
			if (running && running.child.exitCode === null) {
				await refreshTabMeta(running, tab);
			}
			return { url: tab.url, title: tab.title, tabId: tab.tabId, gen: state.gen };
		},

		async inspectElement(botKey, backendDOMNodeId) {
			const chrome = await ensureChrome();
			const { tab } = getActiveTab(botKey);
			const objectId = await resolveObjectId(chrome.client, tab.sessionId, backendDOMNodeId);
			const res = await chrome.client.send(
				"Runtime.callFunctionOn",
				{
					objectId,
					functionDeclaration: ELEMENT_META_FN,
					returnByValue: true,
				},
				tab.sessionId,
			);
			return parseElementMeta(
				(res.result as { value?: Partial<BrowserElementMeta> } | undefined)?.value,
			);
		},

		async inspectActiveElement(botKey) {
			const chrome = await ensureChrome();
			const { tab } = getActiveTab(botKey);
			const res = await chrome.client.send(
				"Runtime.evaluate",
				{
					expression: `(() => {
						let el = document.activeElement;
						while (el && el.shadowRoot && el.shadowRoot.activeElement) {
							el = el.shadowRoot.activeElement;
						}
						if (!el) return null;
						return (${ELEMENT_META_FN}).call(el);
					})()`,
					returnByValue: true,
				},
				tab.sessionId,
			);
			const raw = (res.result as { value?: Partial<BrowserElementMeta> | null } | undefined)?.value;
			if (!raw || typeof raw !== "object") return undefined;
			return parseElementMeta(raw);
		},

		async act(botKey, command, callOptions) {
			const chrome = await ensureChrome();
			const { state, tab } = getActiveTab(botKey);
			let summary = "";

			const runCommand = async (): Promise<void> => {
				switch (command.kind) {
					case "click": {
						const { x, y } = await elementCenter(
							chrome.client,
							tab.sessionId,
							command.backendDOMNodeId,
						);
						await chrome.client.send(
							"Input.dispatchMouseEvent",
							{ type: "mouseMoved", x, y, buttons: 0 },
							tab.sessionId,
						);
						await chrome.client.send(
							"Input.dispatchMouseEvent",
							{ type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 },
							tab.sessionId,
						);
						await chrome.client.send(
							"Input.dispatchMouseEvent",
							{ type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 },
							tab.sessionId,
						);
						await sleep(250);
						summary = "Clicked element.";
						break;
					}
					case "hover": {
						const { x, y } = await elementCenter(
							chrome.client,
							tab.sessionId,
							command.backendDOMNodeId,
						);
						await chrome.client.send(
							"Input.dispatchMouseEvent",
							{ type: "mouseMoved", x, y, buttons: 0 },
							tab.sessionId,
						);
						await sleep(100);
						summary = "Hovered over element.";
						break;
					}
					case "type": {
						const objectId = await resolveObjectId(
							chrome.client,
							tab.sessionId,
							command.backendDOMNodeId,
						);
						const editableCheck = await chrome.client.send(
							"Runtime.callFunctionOn",
							{
								objectId,
								functionDeclaration: `function() {
								if (!this || this.disabled || this.readOnly) return { ok: false, reason: "element is disabled or read-only" };
								const tag = (this.tagName || "").toLowerCase();
								if (tag === "button" || tag === "a") return { ok: false, reason: "cannot type into a button or link" };
								if (typeof this.closest === "function" && this.closest("button, a[href]")) {
									return { ok: false, reason: "cannot type into an element inside a button or link" };
								}
								if (tag === "textarea") return { ok: true };
								if (tag === "input") {
									const t = (this.type || "text").toLowerCase();
									const nonText = new Set(["button", "submit", "reset", "image", "checkbox", "radio", "file", "hidden", "range", "color"]);
									if (nonText.has(t)) return { ok: false, reason: "cannot type into input[type=" + t + "]" };
									return { ok: true };
								}
								if (this.isContentEditable) return { ok: true };
								return { ok: false, reason: "target element <" + (tag || "unknown") + "> is not editable" };
							}`,
								returnByValue: true,
							},
							tab.sessionId,
						);
						const checkVal = (
							editableCheck.result as { value?: { ok?: boolean; reason?: string } } | undefined
						)?.value;
						if (!checkVal?.ok) {
							throw new Error(
								`Refused type action: ${checkVal?.reason ?? "target is not editable"}.`,
							);
						}
						// Focus via DOM.focus + element.focus() only — never dispatch synthetic mouse clicks on type.
						await chrome.client
							.send("DOM.focus", { backendNodeId: command.backendDOMNodeId }, tab.sessionId)
							.catch(() => {});
						await chrome.client
							.send(
								"Runtime.callFunctionOn",
								{
									objectId,
									functionDeclaration:
										"function() { if (typeof this.focus === 'function') this.focus(); }",
								},
								tab.sessionId,
							)
							.catch(() => {});
						if (command.clear) {
							await clearInputObject(chrome.client, tab.sessionId, objectId);
						}
						if (command.text.length > 0) {
							await chrome.client.send("Input.insertText", { text: command.text }, tab.sessionId);
						}
						summary = command.clear ? "Cleared and typed into element." : "Typed into element.";
						break;
					}
					case "select": {
						const objectId = await resolveObjectId(
							chrome.client,
							tab.sessionId,
							command.backendDOMNodeId,
						);
						const res = await chrome.client.send(
							"Runtime.callFunctionOn",
							{
								objectId,
								arguments: [{ value: command.value }],
								functionDeclaration: `function(target) {
								if (!this || this.tagName !== "SELECT") return { ok: false, reason: "element is not a <select>" };
								const opts = Array.from(this.options || []);
								const match = opts.find((o) => o.value === target) || opts.find((o) => (o.textContent || "").trim() === target);
								if (!match) return { ok: false, reason: "option not found" };
								this.value = match.value;
								this.dispatchEvent(new Event("input", { bubbles: true }));
								this.dispatchEvent(new Event("change", { bubbles: true }));
								return { ok: true };
							}`,
								returnByValue: true,
							},
							tab.sessionId,
						);
						const outcome = (res.result as { value?: { ok?: boolean; reason?: string } })?.value;
						if (!outcome?.ok) throw new Error(outcome?.reason ?? "Could not select option.");
						summary = "Selected option.";
						break;
					}
					case "press": {
						if (command.backendDOMNodeId !== undefined) {
							await chrome.client
								.send("DOM.focus", { backendNodeId: command.backendDOMNodeId }, tab.sessionId)
								.catch(() => {});
						}
						await dispatchKey(chrome.client, tab.sessionId, command.key);
						await sleep(250);
						summary = `Pressed ${command.key}.`;
						break;
					}
					case "scroll": {
						await chrome.client.send(
							"Input.dispatchMouseEvent",
							{
								type: "mouseWheel",
								x: Math.floor(state.viewportWidth / 2),
								y: Math.floor(state.viewportHeight / 2),
								deltaX: 0,
								deltaY: command.direction === "down" ? 600 : -600,
							},
							tab.sessionId,
						);
						await sleep(100);
						summary = `Scrolled ${command.direction}.`;
						break;
					}
					case "back": {
						const hist = await chrome.client.send(
							"Page.getNavigationHistory",
							undefined,
							tab.sessionId,
						);
						const currentIndex = typeof hist.currentIndex === "number" ? hist.currentIndex : 0;
						const entries = Array.isArray(hist.entries) ? (hist.entries as { id?: number }[]) : [];
						const prev = currentIndex > 0 ? entries[currentIndex - 1] : undefined;
						if (typeof prev?.id !== "number") throw new Error("No previous page in tab history.");
						const loadPromise = waitForLoad(
							chrome.client,
							tab.sessionId,
							navTimeoutMs,
							callOptions?.signal,
						);
						await chrome.client.send(
							"Page.navigateToHistoryEntry",
							{ entryId: prev.id },
							tab.sessionId,
						);
						await loadPromise;
						summary = "Navigated back.";
						break;
					}
					case "reload": {
						const loadPromise = waitForLoad(
							chrome.client,
							tab.sessionId,
							navTimeoutMs,
							callOptions?.signal,
						);
						await chrome.client.send("Page.reload", {}, tab.sessionId);
						await loadPromise;
						summary = "Reloaded page.";
						break;
					}
					case "wait": {
						const ms = Math.min(5_000, Math.max(100, Math.floor(command.ms ?? 1_000)));
						await sleep(ms);
						summary = `Waited ${ms}ms.`;
						break;
					}
				}
			};
			const guarded = await withNavigationGuard(
				chrome.client,
				tab,
				callOptions?.signal,
				callOptions?.allowNavigation,
				runCommand,
			);
			await refreshTabMeta(chrome, tab);
			if (guarded.blockedUrl) {
				await recoverBlockedTab(chrome, tab, guarded.blockedUrl, callOptions?.signal);
				throw new Error(`Refused top-level navigation to unapproved site: ${guarded.blockedUrl}`);
			}
			if (guarded.error) throw guarded.error;
			await persistBotCookies(chrome, botKey, state);
			state.gen += 1;
			return {
				url: tab.url,
				title: tab.title,
				tabId: tab.tabId,
				summary,
				gen: state.gen,
			};
		},

		async fillLogin(botKey, credentials, fillOptions) {
			const chrome = await ensureChrome();
			const { state, tab } = getActiveTab(botKey);
			const expectedOrigin = fillOptions?.expectedOrigin;
			state.fillingLogin = true;
			try {
				const verifyFillTarget = async (passwordObjectId: string): Promise<void> => {
					const check = await chrome.client.send(
						"Runtime.callFunctionOn",
						{
							objectId: passwordObjectId,
							functionDeclaration: `function(expectedOrigin) {
								if (!this || !this.isConnected) return { ok: false, reason: "password field detached from page" };
								let liveUrl;
								try { liveUrl = new URL(window.location.href); } catch { return { ok: false, reason: "invalid page URL" }; }
								if (expectedOrigin && (liveUrl.origin !== expectedOrigin || liveUrl.protocol !== "https:")) {
									return { ok: false, reason: "page origin changed or is not HTTPS before filling login" };
								}
								const form = this.form || (typeof this.closest === "function" ? this.closest("form") : null);
								if (form) {
									const checkTarget = (raw, label) => {
										if (typeof raw !== "string" || raw.trim() === "") return null;
										let resolved;
										try { resolved = new URL(raw, document.baseURI); } catch { return label + " is not a valid URL"; }
										if (liveUrl.protocol === "https:" && resolved.protocol !== "https:") {
											return label + " must use HTTPS";
										}
										if (resolved.origin !== liveUrl.origin) {
											return label + " targets a different origin (" + resolved.origin + ")";
										}
										return null;
									};
									const formErr = checkTarget(Element.prototype.getAttribute.call(form, "action"), "form action");
									if (formErr) return { ok: false, reason: formErr };
									const formId = Element.prototype.getAttribute.call(form, "id");
									const actionElems = Array.from(Element.prototype.querySelectorAll.call(form, "[formaction]"));
									if (formId) {
										for (const el of document.querySelectorAll("[formaction][form]")) {
											if (Element.prototype.getAttribute.call(el, "form") === formId) {
												actionElems.push(el);
											}
										}
									}
									for (const el of actionElems) {
										const faErr = checkTarget(Element.prototype.getAttribute.call(el, "formaction"), "formaction");
										if (faErr) return { ok: false, reason: faErr };
									}
								}
								return { ok: true };
							}`,
							arguments: [{ value: expectedOrigin ?? "" }],
							returnByValue: true,
						},
						tab.sessionId,
					);
					const val = (check.result as { value?: { ok?: boolean; reason?: string } } | undefined)
						?.value;
					if (!val?.ok) {
						throw new Error(`Refused fill_login: ${val?.reason ?? "unsafe login form target"}.`);
					}
				};

				// Locate visible password + username inputs server-side; credentials are NEVER interpolated into JS.
				const pwEval = await chrome.client.send(
					"Runtime.evaluate",
					{
						expression: `(() => {
							const visible = (el) => {
								if (!el || el.disabled || el.readOnly) return false;
								const r = el.getBoundingClientRect();
								return r.width > 0 && r.height > 0;
							};
							const pws = Array.from(document.querySelectorAll('input[type="password"]')).filter(visible);
							return pws[0] || null;
						})()`,
						returnByValue: false,
					},
					tab.sessionId,
				);
				const pwObj = pwEval.result as { objectId?: string; subtype?: string } | undefined;
				if (!pwObj?.objectId || pwObj.subtype === "null") {
					throw new Error("No visible password field found on this page.");
				}
				await verifyFillTarget(pwObj.objectId);

				const userEval = await chrome.client.send(
					"Runtime.callFunctionOn",
					{
						objectId: pwObj.objectId,
						functionDeclaration: `function() {
							const visible = (el) => {
								if (!el || el.disabled || el.readOnly) return false;
								const r = el.getBoundingClientRect();
								return r.width > 0 && r.height > 0;
							};
							const scope = this.form || document;
							const inputs = Array.from(scope.querySelectorAll('input:not([type="hidden"]):not([type="password"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]):not([type="file"])')).filter(visible);
							const email = inputs.find((el) => el.type === "email" || /email|user|login|account/i.test((el.name || "") + " " + (el.id || "") + " " + (el.autocomplete || "")));
							return email || inputs[0] || null;
						}`,
						returnByValue: false,
					},
					tab.sessionId,
				);
				const userObj = userEval.result as { objectId?: string; subtype?: string } | undefined;
				let filledUsername = false;

				if (userObj?.objectId && userObj.subtype !== "null" && credentials.username !== "") {
					await chrome.client.send("DOM.focus", { objectId: userObj.objectId }, tab.sessionId);
					await clearInputObject(chrome.client, tab.sessionId, userObj.objectId);
					await chrome.client.send(
						"Input.insertText",
						{ text: credentials.username },
						tab.sessionId,
					);
					filledUsername = true;
				}

				// Re-verify live origin, attachment, and form action right before typing password and pressing Enter.
				await verifyFillTarget(pwObj.objectId);
				await chrome.client.send("DOM.focus", { objectId: pwObj.objectId }, tab.sessionId);
				await clearInputObject(chrome.client, tab.sessionId, pwObj.objectId);
				await chrome.client.send("Input.insertText", { text: credentials.password }, tab.sessionId);
				await verifyFillTarget(pwObj.objectId);
				await dispatchKey(chrome.client, tab.sessionId, "Enter");
				await sleep(300);

				await refreshTabMeta(chrome, tab);
				await persistBotCookies(chrome, botKey, state);
				state.gen += 1;
				return {
					url: tab.url,
					title: tab.title,
					filledUsername,
					filledPassword: true,
					submitted: true,
					gen: state.gen,
				};
			} finally {
				state.fillingLogin = false;
			}
		},

		async stageUploadFile(botKey, workspaceDir, relativePath) {
			const { state } = getActiveTab(botKey);
			if (!state.uploadStagingDir) {
				state.uploadStagingDir = mkdtempSync(path.join(os.tmpdir(), "pibot-browser-up-"));
				chmodSync(state.uploadStagingDir, 0o700);
			}
			const subDir = path.join(
				state.uploadStagingDir,
				`${++uploadSeq}-${randomBytes(4).toString("hex")}`,
			);
			mkdirSync(subDir, { mode: 0o700 });
			const baseName = path.basename(relativePath);
			const destPath = path.join(subDir, baseName);
			try {
				const { size } = await stageContainedWorkspaceFile(workspaceDir, relativePath, destPath);
				state.uploadEntries.push({ dir: subDir, bytes: size });
				let totalBytes = state.uploadEntries.reduce((sum, entry) => sum + entry.bytes, 0);
				while (
					state.uploadEntries.length > MAX_STAGED_UPLOADS ||
					(state.uploadEntries.length > 1 && totalBytes > MAX_STAGED_UPLOAD_BYTES)
				) {
					const oldest = state.uploadEntries.shift();
					if (!oldest) break;
					totalBytes -= oldest.bytes;
					rmSync(oldest.dir, { recursive: true, force: true });
				}
				return destPath;
			} catch (error) {
				rmSync(subDir, { recursive: true, force: true });
				throw error;
			}
		},

		async upload(botKey, backendDOMNodeId, absoluteFilePath) {
			const chrome = await ensureChrome();
			const { state, tab } = getActiveTab(botKey);
			const leafStat = lstatSync(absoluteFilePath);
			if (!leafStat.isFile() || leafStat.isSymbolicLink()) {
				throw new Error("Refused upload: target path is a symlink or not a regular file.");
			}
			const objectId = await resolveObjectId(chrome.client, tab.sessionId, backendDOMNodeId);
			const check = await chrome.client.send(
				"Runtime.callFunctionOn",
				{
					objectId,
					functionDeclaration:
						'function() { return this && this.tagName === "INPUT" && (this.type || "").toLowerCase() === "file"; }',
					returnByValue: true,
				},
				tab.sessionId,
			);
			if ((check.result as { value?: unknown })?.value !== true) {
				throw new Error('Target element is not a file input (<input type="file">).');
			}
			await chrome.client.send(
				"DOM.setFileInputFiles",
				{ backendNodeId: backendDOMNodeId, files: [absoluteFilePath] },
				tab.sessionId,
			);
			await refreshTabMeta(chrome, tab);
			await persistBotCookies(chrome, botKey, state);
			state.gen += 1;
			return {
				url: tab.url,
				title: tab.title,
				fileName: path.basename(absoluteFilePath),
				gen: state.gen,
			};
		},

		async tabs(botKey, op, tabId) {
			const state = bots.get(botKey);
			if (!state || state.tabs.length === 0) {
				if (op === "list") return { tabs: [] };
				throw new Error('No active browser tab. Call browser with action "open" first.');
			}
			const chrome = await ensureChrome();
			if (op === "list") {
				for (const tab of state.tabs) await refreshTabMeta(chrome, tab);
				return { tabs: tabInfos(state), activeTabId: state.activeTabId };
			}
			if (!tabId) throw new Error(`tabs op "${op}" requires tabId`);
			const targetIndex = state.tabs.findIndex((item) => item.tabId === tabId);
			if (targetIndex === -1) throw new Error(`Unknown tabId: ${tabId}`);
			const target = state.tabs[targetIndex] as TabState;
			if (op === "switch") {
				state.activeTabId = target.tabId;
				state.gen += 1;
				await refreshTabMeta(chrome, target);
				ensureBotScreencast(botKey, state);
				return { tabs: tabInfos(state), activeTabId: state.activeTabId };
			}
			// close
			await chrome.client.send("Target.closeTarget", { targetId: target.targetId }).catch(() => {});
			state.tabs.splice(targetIndex, 1);
			state.gen += 1;
			if (state.tabs.length === 0) {
				await persistBotCookies(chrome, botKey, state);
				await chrome.client
					.send("Target.disposeBrowserContext", { browserContextId: state.browserContextId })
					.catch(() => {});
				cleanupStagingDirs(state);
				bots.delete(botKey);
				scheduleIdleShutdown();
				return { tabs: [], closed: tabId };
			}
			if (state.activeTabId === tabId) {
				state.activeTabId = state.tabs[0]?.tabId ?? "";
			}
			return { tabs: tabInfos(state), activeTabId: state.activeTabId, closed: tabId };
		},

		async setViewport(botKey, preset) {
			const chrome = await ensureChrome();
			const { state, tab } = getActiveTab(botKey);
			const metrics = VIEWPORT_PRESETS[preset];
			state.viewportWidth = metrics.width;
			state.viewportHeight = metrics.height;
			state.viewportDpr = metrics.deviceScaleFactor;
			state.viewportMobile = metrics.mobile;
			await applyViewport(chrome.client, tab.sessionId, metrics);
			state.gen += 1;
			if (state.screencastSessionId) {
				stopBotScreencast(state);
				ensureBotScreencast(botKey, state);
			}
			return { preset, width: metrics.width, height: metrics.height };
		},

		async resizeViewport(botKey, width, height, dpr) {
			const next = clampViewport(width, height, dpr);
			preferredViewports.set(botKey, next);
			const state = bots.get(botKey);
			if (!state || state.tabs.length === 0 || !running || running.child.exitCode !== null) {
				return next;
			}
			const changed =
				Math.abs(state.viewportWidth - next.width) >= 4 ||
				Math.abs(state.viewportHeight - next.height) >= 4 ||
				Math.abs(state.viewportDpr - next.dpr) >= 0.05 ||
				state.viewportMobile;
			if (!changed) {
				return {
					width: state.viewportWidth,
					height: state.viewportHeight,
					dpr: state.viewportDpr,
				};
			}
			const tab = state.tabs.find((item) => item.tabId === state.activeTabId) ?? state.tabs[0];
			if (!tab) return next;
			state.viewportWidth = next.width;
			state.viewportHeight = next.height;
			state.viewportDpr = next.dpr;
			state.viewportMobile = false;
			await applyViewport(running.client, tab.sessionId, {
				width: next.width,
				height: next.height,
				deviceScaleFactor: next.dpr,
				mobile: false,
			});
			if (state.screencastSessionId) {
				stopBotScreencast(state);
				ensureBotScreencast(botKey, state);
			}
			return next;
		},

		async status(botKey) {
			const state = bots.get(botKey);
			if (!state || state.tabs.length === 0) {
				const pref = preferredViewports.get(botKey);
				return {
					active: false,
					tabCount: 0,
					width: pref?.width ?? VIEWPORT_PRESETS.desktop.width,
					height: pref?.height ?? VIEWPORT_PRESETS.desktop.height,
					control: false,
					fillingLogin: false,
					frameSeq: 0,
					downloads: downloadsByBot.get(botKey) ?? [],
				};
			}
			const tab = state.tabs.find((item) => item.tabId === state.activeTabId) ?? state.tabs[0];
			let canGoBack = false;
			let canGoForward = false;
			if (tab && running && running.child.exitCode === null) {
				await refreshTabMeta(running, tab);
				try {
					const hist = await running.client.send(
						"Page.getNavigationHistory",
						undefined,
						tab.sessionId,
					);
					const currentIndex = typeof hist.currentIndex === "number" ? hist.currentIndex : 0;
					const entries = Array.isArray(hist.entries) ? hist.entries : [];
					canGoBack = currentIndex > 0;
					canGoForward = currentIndex < entries.length - 1;
				} catch {
					// Best-effort history query.
				}
			}
			let host: string | undefined;
			if (tab?.url) {
				try {
					host = new URL(tab.url).host || undefined;
				} catch {
					host = undefined;
				}
			}
			return {
				active: true,
				...(tab?.url ? { url: tab.url } : {}),
				...(tab?.title ? { title: tab.title } : {}),
				...(host ? { host } : {}),
				...(tab?.tabId ? { tabId: tab.tabId } : {}),
				tabCount: state.tabs.length,
				width: state.viewportWidth,
				height: state.viewportHeight,
				control: state.control,
				fillingLogin: state.fillingLogin,
				frameSeq: state.frameSeq,
				canGoBack,
				canGoForward,
				downloads: downloadsByBot.get(botKey) ?? [],
			};
		},

		setControl(botKey, enabled) {
			const state = bots.get(botKey);
			if (!state) return false;
			state.control = enabled;
			return state.control;
		},

		subscribeFrames(botKey, onFrame) {
			let set = frameSubscribers.get(botKey);
			if (!set) {
				set = new Set();
				frameSubscribers.set(botKey, set);
			}
			set.add(onFrame);
			const state = bots.get(botKey);
			if (state) {
				ensureBotScreencast(botKey, state);
				if (state.latestFrame) {
					onFrame({
						seq: state.latestFrame.seq,
						width: state.latestFrame.width,
						height: state.latestFrame.height,
					});
				}
			}
			return () => {
				set?.delete(onFrame);
				if (set && set.size === 0) {
					frameSubscribers.delete(botKey);
					const current = bots.get(botKey);
					if (current) stopBotScreencast(current);
				}
			};
		},

		latestFrame(botKey, seq) {
			const frame = bots.get(botKey)?.latestFrame;
			if (!frame) return undefined;
			if (seq !== undefined && (seq < 1 || seq > frame.seq)) return undefined;
			return { seq: frame.seq, bytes: frame.bytes, mimeType: "image/jpeg" };
		},

		async dispatchHumanInput(botKey, event) {
			const chrome = await ensureChrome();
			const { state, tab } = getActiveTab(botKey);
			const clampX = (n: number) => Math.max(0, Math.min(state.viewportWidth, Math.round(n)));
			const clampY = (n: number) => Math.max(0, Math.min(state.viewportHeight, Math.round(n)));

			switch (event.kind) {
				case "click": {
					const x = clampX(event.x);
					const y = clampY(event.y);
					const button = event.button === "right" ? "right" : "left";
					const buttons = button === "right" ? 2 : 1;
					await chrome.client.send(
						"Input.dispatchMouseEvent",
						{ type: "mouseMoved", x, y, buttons: 0 },
						tab.sessionId,
					);
					await chrome.client.send(
						"Input.dispatchMouseEvent",
						{ type: "mousePressed", x, y, button, buttons, clickCount: 1 },
						tab.sessionId,
					);
					await chrome.client.send(
						"Input.dispatchMouseEvent",
						{ type: "mouseReleased", x, y, button, buttons: 0, clickCount: 1 },
						tab.sessionId,
					);
					break;
				}
				case "move": {
					await chrome.client.send(
						"Input.dispatchMouseEvent",
						{ type: "mouseMoved", x: clampX(event.x), y: clampY(event.y), buttons: 0 },
						tab.sessionId,
					);
					break;
				}
				case "wheel": {
					await chrome.client.send(
						"Input.dispatchMouseEvent",
						{
							type: "mouseWheel",
							x: clampX(event.x),
							y: clampY(event.y),
							deltaX: Math.max(-2000, Math.min(2000, Math.round(event.deltaX))),
							deltaY: Math.max(-2000, Math.min(2000, Math.round(event.deltaY))),
						},
						tab.sessionId,
					);
					break;
				}
				case "keydown": {
					await dispatchKey(chrome.client, tab.sessionId, event.key);
					break;
				}
				case "text": {
					if (event.text.length > 0) {
						await chrome.client.send("Input.insertText", { text: event.text }, tab.sessionId);
					}
					break;
				}
			}
		},

		async inspectPoint(botKey, x, y) {
			const chrome = await ensureChrome();
			const { state, tab } = getActiveTab(botKey);
			const cx = Math.max(0, Math.min(state.viewportWidth, Math.round(x)));
			const cy = Math.max(0, Math.min(state.viewportHeight, Math.round(y)));
			const res = await chrome.client.send(
				"Runtime.evaluate",
				{
					expression: `(() => {
						const el = document.elementFromPoint(${cx}, ${cy});
						if (!el || !(el instanceof Element)) return null;
						const r = el.getBoundingClientRect();
						const tag = (el.tagName || "").toLowerCase();
						const role = el.getAttribute("role") || undefined;
						const isPassword = tag === "input" && (el.getAttribute("type") || "").toLowerCase() === "password";
						const label = (
							el.getAttribute("aria-label") ||
							el.getAttribute("alt") ||
							el.getAttribute("placeholder") ||
							el.getAttribute("title") ||
							""
						).replace(/\\s+/g, " ").trim().slice(0, 120);
						const rawText = isPassword ? "" : (el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120);
						return {
							tag,
							...(role ? { role } : {}),
							label: label || rawText || tag,
							text: rawText,
							rect: {
								x: Math.round(r.left),
								y: Math.round(r.top),
								width: Math.round(r.width),
								height: Math.round(r.height),
							},
						};
					})()`,
					returnByValue: true,
				},
				tab.sessionId,
			);
			const val = (res.result as { value?: unknown } | undefined)?.value;
			if (!val || typeof val !== "object") return null;
			return val as BrowserInspectResult;
		},

		async navigateControl(botKey, op, url) {
			if (op === "goto") {
				if (!url) throw new Error('navigateControl "goto" requires url');
				await this.open(botKey, url);
				return;
			}
			if (op === "forward") {
				const chrome = await ensureChrome();
				const { state, tab } = getActiveTab(botKey);
				const hist = await chrome.client.send(
					"Page.getNavigationHistory",
					undefined,
					tab.sessionId,
				);
				const currentIndex = typeof hist.currentIndex === "number" ? hist.currentIndex : 0;
				const entries = Array.isArray(hist.entries) ? (hist.entries as { id?: number }[]) : [];
				const next = entries[currentIndex + 1];
				if (typeof next?.id !== "number") throw new Error("No next page in tab history.");
				const loadPromise = waitForLoad(chrome.client, tab.sessionId, navTimeoutMs);
				await chrome.client.send(
					"Page.navigateToHistoryEntry",
					{ entryId: next.id },
					tab.sessionId,
				);
				await loadPromise;
				await refreshTabMeta(chrome, tab);
				await persistBotCookies(chrome, botKey, state);
				state.gen += 1;
				return;
			}
			await this.act(botKey, { kind: op });
		},

		async closeBot(botKey) {
			const state = bots.get(botKey);
			if (!state) return;
			stopBotScreencast(state);
			bots.delete(botKey);
			if (running && running.child.exitCode === null) {
				await persistBotCookies(running, botKey, state);
				await running.client
					.send("Target.disposeBrowserContext", { browserContextId: state.browserContextId })
					.catch(() => {});
			}
			cleanupStagingDirs(state);
			scheduleIdleShutdown();
		},

		async clearBotData(botKey) {
			preferredViewports.delete(botKey);
			const state = bots.get(botKey);
			if (state) {
				stopBotScreencast(state);
				bots.delete(botKey);
				if (running && running.child.exitCode === null) {
					await running.client
						.send("Target.disposeBrowserContext", { browserContextId: state.browserContextId })
						.catch(() => {});
				}
				cleanupStagingDirs(state);
				scheduleIdleShutdown();
			}
			return sessionStore ? sessionStore.clear(botKey) : false;
		},

		async forgetWebsites(websites) {
			if (websites.length === 0) return;
			sessionStore?.forgetWebsites(websites);
			// Only touch live Chrome if it is already running — never launch Chrome on a Vault delete/update.
			if (!running || running.child.exitCode !== null) return;
			for (const [botKey, state] of bots) {
				await evictContextSiteData(running, botKey, state, websites);
			}
		},

		async forgetBotWebsites(botKey, websites) {
			if (websites.length === 0) return false;
			const removedDisk = sessionStore ? sessionStore.forgetBotWebsites(botKey, websites) : false;
			// Never launch Chrome if it is not already running.
			if (!running || running.child.exitCode !== null) return removedDisk;
			const state = bots.get(botKey);
			if (!state) return removedDisk;
			const removedLive = await evictContextSiteData(running, botKey, state, websites);
			return removedDisk || removedLive;
		},

		activeBots() {
			return bots.size;
		},

		async close() {
			preferredViewports.clear();
			await stopChrome();
		},
	};
}
