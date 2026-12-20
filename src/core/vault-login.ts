// `vault_login` (owner decision D1, Grok Bot "the bot can use this login to sign in for you"): the bot signs in to a
// website with a login the owner saved in the Vault WITHOUT ever seeing the password. The server — not the VM, not the
// model — fetches the sign-in page, finds its form, fills the username and password, and submits it; the session
// cookies stay in server memory (cookie-jar.ts) and `web_fetch` sends them back on that site only. The model gets
// "filled" or an error; no tool result, log line, doc, entry or error message ever carries the password (tests grep every
// file under the data dir for it).
//
// Gates, in order, every one fail-closed:
//  1. The item is a login in the Vault.
//  2. Domain binding: the page host, every redirect hop and the form's submit address all have the registrable domain
//     of one of the login's websites (registrable-domain.ts); anything else is refused before a byte of the password moves.
//  3. HTTPS only: a password never crosses the network in clear text.
//  4. First use of an item by a bot raises an approval card (approvals.ts `raiseLogin`); an Allow is remembered per
//     bot + item (vault-grants.ts). A routine turn has no owner to ask, so it is refused there.
// Every request goes through `guardedRequest` (web.ts): resolved once, private addresses refused, socket pinned.
//
// `web_fetch.login` is pi-bot's fast server-side HTTP form client: a page that builds its form with script cannot be
// filled here and returns a hint to use `browser(action: "open")` + `browser(action: "fill_login")` instead.
import type { Context } from "@earendil-works/chord/context";
import type { Harness, ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import { checkDenialBreaker, denialBreakerBlockText } from "./approval-breaker.ts";
import type { Approvals } from "./approvals.ts";
import { botForConversation } from "./bots.ts";
import type { CookieJar } from "./cookie-jar.ts";
import { hostMatchesWebsites } from "./registrable-domain.ts";
import { hasVaultGrant, vaultBotKey, vaultGrantsFile } from "./vault-grants.ts";
import type { VaultItems, VaultLogin } from "./vault-items.ts";
import type { DnsResolver, WebFetchFn } from "./web.ts";
import { guardedRequest, isRoutineTurn } from "./web.ts";

/** Most redirects followed before and after the form is sent. */
const MAX_HOPS = 5;
/** Most bytes of a sign-in page read while looking for the form. */
const MAX_PAGE_BYTES = 256 * 1024;
/** Most characters of one form's body that are parsed. */
const MAX_FORM_CHARS = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

/** Why a fill did not happen, as the model reads it (never a value). */
export type FillOutcome = { kind: "filled"; host: string } | { kind: "refused"; reason: string };

/** What `createVaultLogin` needs. */
export type VaultLoginOptions = {
	dataDir: string;
	items: VaultItems;
	cookies: CookieJar;
	approvals?: Approvals;
	fetch?: WebFetchFn;
	resolveDns: DnsResolver;
	timeoutMs?: number;
};

/** The server-side Vault login engine used by `web_fetch.login` (and `fill` for tests/restart). */
export type VaultLoginEngine = {
	attach(harness: Harness): void;
	/** Fill `login` on `pageUrl` for the bot keyed `bot` (`vaultBotKey`; gates 2–3 only: callers check item and approval). */
	fill(bot: string, login: VaultLogin, pageUrl: string): Promise<FillOutcome>;
	/** Run the full domain-bound + approval-gated sign-in flow for `web_fetch({ url, login })`. */
	executeLogin(
		args: { url: string; login: string },
		api: ToolExecutionApi,
		context: Context,
	): Promise<ToolExecutionResult>;
};

const textResult = (value: string, isError = false): ToolExecutionResult => ({
	output: [{ type: "text" as const, text: value }],
	...(isError ? { isError: true } : {}),
});

/** The server-side Vault login engine over the owner's Vault (folded into `web_fetch.login`). */
export function createVaultLogin(options: VaultLoginOptions): VaultLoginEngine {
	let harness: Harness | undefined;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const grantsFile = vaultGrantsFile(options.dataDir);

	async function fill(bot: string, login: VaultLogin, pageUrl: string): Promise<FillOutcome> {
		let url: URL;
		try {
			url = new URL(pageUrl);
		} catch {
			return { kind: "refused", reason: "that is not a web address" };
		}
		const bound = (target: URL): string | undefined => {
			if (target.protocol !== "https:")
				return `refused: ${target.host} is not https, so the password would travel unencrypted`;
			if (!hostMatchesWebsites(target.hostname, login.websites))
				return `refused: this login is saved for ${login.websites.join(", ")}, not for ${target.hostname}`;
			return undefined;
		};
		const firstRefusal = bound(url);
		if (firstRefusal) return { kind: "refused", reason: firstRefusal };
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(new Error("timed out")), timeoutMs);
		// The site signs in, so its cookies are kept from the first page on (a CSRF cookie set with the form counts).
		options.cookies.signIn(bot, url.hostname);
		try {
			const page = await follow(bot, url, { method: "GET" }, controller.signal, bound);
			if (page.kind === "refused") return page;
			const form = findSignInForm(page.html, page.url);
			if (form.kind === "refused") return form;
			const actionRefusal = bound(form.action);
			if (actionRefusal) return { kind: "refused", reason: actionRefusal };
			if (form.usernameField === undefined && login.username !== "")
				return { kind: "refused", reason: "the sign-in form has no username or email field" };
			const fields = new URLSearchParams();
			for (const [name, value] of form.hidden) fields.append(name, value);
			if (form.usernameField !== undefined) fields.append(form.usernameField, login.username);
			fields.append(form.passwordField, login.password);
			if (form.submit) fields.append(form.submit[0], form.submit[1]);
			const sent = await follow(
				bot,
				form.action,
				{
					method: "POST",
					body: fields.toString(),
					headers: {
						"Content-Type": "application/x-www-form-urlencoded",
						Origin: page.url.origin,
						Referer: page.url.toString(),
					},
				},
				controller.signal,
				bound,
			);
			if (sent.kind === "refused") return sent;
			if (sent.status >= 400)
				return {
					kind: "refused",
					reason: `the site answered the sign-in with HTTP ${sent.status}`,
				};
			// Still a password form after sending: the site did not accept it (wrong password, a captcha, a second step).
			if (findSignInForm(sent.html, sent.url).kind === "found")
				return {
					kind: "refused",
					reason:
						"the site showed its sign-in form again: the saved login may be wrong, or the site wants a code or a captcha the user must enter",
				};
			return { kind: "filled", host: sent.url.hostname };
		} catch (error) {
			// The message of a network error names hosts and codes, never a form value; still, keep it generic.
			const name =
				error instanceof Error && error.name === "SsrfError"
					? error.message
					: "the site could not be reached";
			return { kind: "refused", reason: name };
		} finally {
			clearTimeout(timer);
		}
	}

	type Page = { kind: "page"; url: URL; status: number; html: string };

	/** One request plus its redirects, each hop domain-bound, cookies in and out; a 303/302/301 after a POST becomes a GET. */
	async function follow(
		bot: string,
		start: URL,
		first: { method: "GET" | "POST"; body?: string; headers?: Record<string, string> },
		signal: AbortSignal,
		bound: (target: URL) => string | undefined,
	): Promise<Page | { kind: "refused"; reason: string }> {
		let url = start;
		let request = first;
		for (let hop = 0; hop <= MAX_HOPS; hop++) {
			const refusal = bound(url);
			if (refusal) return { kind: "refused", reason: refusal };
			// Every allowed hop's site keeps its cookies: a login may span two registrable domains (its websites).
			options.cookies.signIn(bot, url.hostname);
			const headers: Record<string, string> = {
				"User-Agent": "pi-bot/1.0",
				Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
				...request.headers,
			};
			const cookie = options.cookies.header(bot, url);
			if (cookie !== undefined) headers.Cookie = cookie;
			const response = await guardedRequest(
				url,
				{
					method: request.method,
					headers,
					signal,
					...(request.body !== undefined ? { body: request.body } : {}),
				},
				{ resolveDns: options.resolveDns, ...(options.fetch ? { fetch: options.fetch } : {}) },
			);
			options.cookies.store(bot, url, response.headers.getSetCookie());
			if (response.status >= 300 && response.status < 400) {
				await response.body?.cancel().catch(() => {});
				const location = response.headers.get("location");
				if (!location)
					return {
						kind: "refused",
						reason: `the site redirected (HTTP ${response.status}) without an address`,
					};
				url = new URL(location, url);
				// 307/308 keep the method and body; the rest switch to GET (the password is NOT re-sent to the new address).
				request = response.status === 307 || response.status === 308 ? request : { method: "GET" };
				continue;
			}
			const html = await readCapped(response, MAX_PAGE_BYTES);
			return { kind: "page", url, status: response.status, html };
		}
		return { kind: "refused", reason: `too many redirects (max ${MAX_HOPS})` };
	}

	async function executeLogin(
		args: { url: string; login: string },
		api: ToolExecutionApi,
		context: Context,
	): Promise<ToolExecutionResult> {
		const logins = await options.items.logins();
		const rawUrl = args.url.trim();
		if (rawUrl === "") return textResult("refused: give the url of the sign-in page", true);
		let page: URL;
		try {
			page = new URL(rawUrl);
		} catch {
			return textResult("refused: that is not a web address", true);
		}
		const item = args.login === "auto" ? undefined : args.login;
		const candidates = item
			? logins.filter((login) => login.id === item)
			: logins.filter((login) => hostMatchesWebsites(page.hostname, login.websites));
		if (item && candidates.length === 0)
			return textResult(`refused: the Vault has no login with id ${JSON.stringify(item)}`, true);
		if (candidates.length === 0)
			return textResult(`refused: the Vault has no login for ${page.hostname}`, true);
		if (candidates.length > 1)
			return textResult(
				`more than one saved login fits ${page.hostname}; call again with login set to one of: ${candidates.map((login) => login.id).join(", ")} (see <vault> for the hints)`,
				true,
			);
		const login = candidates[0] as VaultLogin;
		if (!hostMatchesWebsites(page.hostname, login.websites))
			return textResult(
				`refused: this login is saved for ${login.websites.join(", ")}, not for ${page.hostname}`,
				true,
			);
		const bot = harness ? await botForConversation(harness, api.conversationId) : undefined;
		if (!bot) return textResult("refused: no bot owns this conversation", true);
		if (!hasVaultGrant(grantsFile, vaultBotKey(bot), login.id)) {
			if (await isRoutineTurn(api, context))
				return textResult(
					"refused in a routine: the first use of a saved login needs the user's approval in chat",
					true,
				);
			if (!options.approvals)
				return textResult("refused: approval is unavailable in this context", true);
			const breaker = await checkDenialBreaker(api, api.conversationId, [
				`login:${page.hostname.toLowerCase()}`,
				"login",
			]);
			if (breaker.tripped) {
				return textResult(denialBreakerBlockText(breaker.label, breaker.count), true);
			}
			const outcome = await options.approvals.raiseLogin({
				bot,
				conversationId: api.conversationId,
				task: Number(api.taskId),
				callId: api.callId,
				host: page.hostname,
				item: login.id,
				label: login.websites[0] ?? page.hostname,
			});
			if (outcome.kind === "duplicate" && outcome.approval.status === "pending")
				return textResult(
					`Approval needed: a card asking the user to allow the saved login for ${login.websites[0]} is already waiting. Nothing was filled; wait for their answer.`,
					true,
				);
			if (outcome.kind === "duplicate" && outcome.approval.status === "denied")
				return textResult(
					`Denied: the user said no to using the saved login for ${login.websites[0]}. Nothing was filled; do not try again unless the user asks.`,
					true,
				);
			if (outcome.kind === "duplicate")
				return textResult(
					`Approval needed: the earlier card for the saved login for ${login.websites[0]} is ${outcome.approval.status}. Nothing was filled; ask the user to try again.`,
					true,
				);
			if (outcome.kind === "capped")
				return textResult(
					`Approval needed, but ${outcome.pendingCards} login approval cards are already pending. Wait for the user to decide.`,
					true,
				);
			return textResult(
				`Approval needed: the first use of the saved login for ${login.websites[0]} needs the user's OK. A card was raised; nothing was filled.`,
				true,
			);
		}
		const outcome = await fill(vaultBotKey(bot), login, page.toString());
		if (outcome.kind === "refused") return textResult(outcome.reason, true);
		return textResult(
			`filled: signed in to ${outcome.host}. web_fetch on this website now uses the session.`,
		);
	}

	return {
		attach(h) {
			harness = h;
		},
		fill,
		executeLogin,
	};
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (total < maxBytes) {
			const { done, value } = await reader.read();
			if (done) break;
			chunks.push(value.subarray(0, maxBytes - total));
			total += Math.min(value.byteLength, maxBytes - total);
		}
		await reader.cancel().catch(() => {});
	} finally {
		reader.releaseLock();
	}
	return new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
}

/** The sign-in form of a page: its submit address, hidden fields (CSRF tokens), and the username and password names. */
type SignInForm =
	| {
			kind: "found";
			action: URL;
			hidden: [string, string][];
			usernameField: string | undefined;
			passwordField: string;
			/** The first named submit control (`<button name>` or `<input type=submit name>`): some sites need it sent. */
			submit: [string, string] | undefined;
	  }
	| { kind: "refused"; reason: string };

const ATTR_RE = /([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g;

/** Find the first form with a password field (exported for tests). */
export function findSignInForm(html: string, pageUrl: URL): SignInForm {
	for (const form of formsOf(html)) {
		const formAttrs = attributes(form[0]);
		const inputs = tagsOf(form[1], ["input"]).map((input) => attributes(input.attrs));
		const passwordAt = inputs.findIndex(
			(input) => (input.get("type") ?? "").toLowerCase() === "password",
		);
		if (passwordAt < 0) continue;
		const passwordField = inputs[passwordAt]?.get("name");
		if (!passwordField)
			return { kind: "refused", reason: "the sign-in form's password field has no name" };
		if ((formAttrs.get("method") ?? "get").toLowerCase() !== "post")
			return {
				kind: "refused",
				reason: "the sign-in form does not use POST, so the password would end up in an address",
			};
		let action: URL;
		try {
			action = new URL(decodeEntities(formAttrs.get("action") ?? ""), pageUrl);
		} catch {
			return { kind: "refused", reason: "the sign-in form's address is not valid" };
		}
		const hidden: [string, string][] = [];
		let usernameField: string | undefined;
		for (const [at, input] of inputs.entries()) {
			const type = (input.get("type") ?? "text").toLowerCase();
			const name = input.get("name");
			if (!name) continue;
			if (type === "hidden") hidden.push([name, decodeEntities(input.get("value") ?? "")]);
			else if (at < passwordAt && (type === "text" || type === "email" || type === "tel"))
				usernameField = name; // the last text field before the password: "username or email"
		}
		// The first enabled, named submit control in document order: what pressing Enter in the form would send.
		const submitter = tagsOf(form[1], ["input", "button"])
			.map((control) => ({ tag: control.tag, attrs: attributes(control.attrs) }))
			.find(({ tag, attrs }) => {
				const type = (attrs.get("type") ?? (tag === "button" ? "submit" : "text")).toLowerCase();
				return type === "submit" && !attrs.has("disabled") && Boolean(attrs.get("name"));
			})?.attrs;
		const submit: [string, string] | undefined = submitter
			? [submitter.get("name") ?? "", decodeEntities(submitter.get("value") ?? "")]
			: undefined;
		return { kind: "found", action, hidden, usernameField, passwordField, submit };
	}
	return {
		kind: "refused",
		reason:
			'no sign-in form with a password field on that page (a page that draws its form with script cannot be filled by web_fetch; use browser with action "open" and then action "fill_login")',
	};
}

/**
 * Each `<form …>…</form>` of a page as [attributes, body], found with `indexOf` so a hostile page ("<form>" a million
 * times, no close) costs linear time: a regex with a lazy body would rescan to the end from every start.
 */
function* formsOf(html: string): Generator<[string, string]> {
	// ASCII-only lowercasing keeps every offset valid in `html` (`"İ".toLowerCase()` is two code units).
	const lower = html.replace(/[A-Z]/g, (c) => c.toLowerCase());
	let from = 0;
	while (true) {
		const open = lower.indexOf("<form", from);
		if (open < 0) return;
		const after = lower[open + 5] ?? "";
		if (!/[\s>/]/.test(after)) {
			from = open + 5;
			continue;
		}
		const tagEnd = lower.indexOf(">", open);
		if (tagEnd < 0) return;
		const close = lower.indexOf("</form", tagEnd);
		if (close < 0) return;
		// A sign-in form is small: at most 64 KB of body is read, so the field regexes stay cheap on a hostile page.
		yield [
			html.slice(open + 5, tagEnd),
			html.slice(tagEnd + 1, Math.min(close, tagEnd + 1 + MAX_FORM_CHARS)),
		];
		from = close + 6;
	}
}

/**
 * The `<input …>` / `<button …>` tags of a form body in document order, found with `indexOf`: linear on a hostile body
 * ("<input " repeated, no `>`), and no length cap on one tag, so a long hidden state token (`__VIEWSTATE`) is kept.
 */
function tagsOf(body: string, names: readonly string[]): { tag: string; attrs: string }[] {
	const lower = body.replace(/[A-Z]/g, (c) => c.toLowerCase());
	const out: { tag: string; attrs: string }[] = [];
	let from = 0;
	while (true) {
		const open = lower.indexOf("<", from);
		if (open < 0) return out;
		const tag = names.find(
			(name) =>
				lower.startsWith(name, open + 1) && /[\s>/]/.test(lower[open + 1 + name.length] ?? ""),
		);
		if (!tag) {
			from = open + 1;
			continue;
		}
		const end = lower.indexOf(">", open);
		if (end < 0) return out;
		out.push({ tag, attrs: body.slice(open + 1 + tag.length, end) });
		from = end + 1;
	}
}

function attributes(source: string): Map<string, string> {
	const out = new Map<string, string>();
	for (const match of source.matchAll(ATTR_RE)) {
		const name = (match[1] ?? "").toLowerCase();
		if (!out.has(name)) out.set(name, match[2] ?? match[3] ?? match[4] ?? "");
	}
	return out;
}

const NAMED_ENTITIES = new Map([
	["quot", '"'],
	["apos", "'"],
	["lt", "<"],
	["gt", ">"],
	["amp", "&"],
]);

/** One pass, like a browser: a reference that decoding produces (`&#x26;#61;` -> `&#61;`) is never decoded again. */
function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ref: string) => {
		if (ref[0] !== "#") return NAMED_ENTITIES.get(ref.toLowerCase()) ?? whole;
		const hex = ref[1] === "x" || ref[1] === "X";
		const value = Number.parseInt(ref.slice(hex ? 2 : 1), hex ? 16 : 10);
		return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : whole;
	});
}
