#!/usr/bin/env node
// pi-bot web server (M2a): HTTP API + SSE live stream over the durable bot conversations. The single writer of the
// storage: it takes `<data>/state/pibot.sqlite.lock` and refuses to start when another pi-bot process holds it.
// Bind: PI_BOT_HOST (default 127.0.0.1) / PI_BOT_PORT (default 8787); a non-loopback host needs PI_BOT_ALLOW_REMOTE=1.
// With PI_BOT_PUBLIC_URL set, a second listener serves published templates (PI_BOT_PUBLIC_HOST, default the app's host;
// PI_BOT_PUBLIC_PORT, default 8788) — see src/web/public-app.ts and docs/reference.md "Serving a published link".
// Secure access (docs/secure-access-design.md S2): with pi-bot bound on 127.0.0.1 the Tailscale state is read at start and
// every five minutes, so Settings can turn Tailscale Serve on and off; PI_BOT_TAILSCALE_PATH names the program when it is not
// in its usual place (an absolute path to an executable file, checked at start).
// Prints a one-time sign-in URL (valid once, 10 minutes) on stdout; nothing else secret is ever printed.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { errorMessage } from "./core/cli-session.ts";
import { fileCredentialStore, loadOrCreateDeviceId, modelAuthPath } from "./core/credentials.ts";
import { CustomProviderStore } from "./core/custom-providers.ts";
import { botDataDir, openBotHarness } from "./core/harness.ts";
import { createBotModels } from "./core/models.ts";
import { roomTarget } from "./core/notify.ts";
import { attachOscStatus } from "./core/osc-7501.ts";
import { createRooms } from "./core/rooms.ts";
import type { SecureAccess, SecureAccessReply } from "./core/secure-access.ts";
import { Subscriptions } from "./core/subscriptions.ts";
import { attentionBadgeCount } from "./shared/program-status.ts";
import { startWebServer } from "./web/app.ts";
import { Auth, loadOwnerKey } from "./web/auth.ts";
import { loadWebConfig } from "./web/config.ts";
import { deskFailedCount } from "./web/desk-api.ts";
import { assignDefaultModelOnConnect } from "./web/models-api.ts";
import { needsYouCount } from "./web/needs-you-api.ts";
import { shareLinkReader, startPublicServer } from "./web/public-app.ts";
import { SessionStore } from "./web/session-store.ts";
import { clearRunningServer, SigninTokenStore, writeRunningServer } from "./web/signin-store.ts";

/** How often Secure access is read again while the server runs: Tailscale can change behind pi-bot. */
export const SECURE_ACCESS_REFRESH_MS = 5 * 60_000;

/** Reads Secure access at once and then every `refreshMs` (the timer never keeps the process up); what it returns stops it.
 * A read is never awaited here, so a slow or failing one cannot hold up the start. S1 turns a failed CLI into a state, a
 * program that cannot start included, so only a bug can throw: it is reported in one fixed line, the held state becomes
 * `error` (the Tailscale name is dropped), and the next read, or the next GET, reads again. */
/** Default fast re-check delay after a single transient sleep-wake failure (> Tailscale's 2 s read cache). */
export const SECURE_ACCESS_RETRY_MS = 5_000;
const SECURE_ACCESS_RECOVERY_DELAYS_MS = [15_000, 30_000, 60_000] as const;

export function keepSecureAccessFresh(
	secureAccess: SecureAccess | undefined,
	refreshMs: number = SECURE_ACCESS_REFRESH_MS,
	retryMs: number = SECURE_ACCESS_RETRY_MS,
): () => void {
	let stopped = false;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;
	let recoveryStep = 0;

	const clearRetry = (): void => {
		if (retryTimer !== undefined) {
			clearTimeout(retryTimer);
			retryTimer = undefined;
		}
	};

	const scheduleRetry = (delayMs: number): void => {
		if (stopped || delayMs >= refreshMs) return;
		clearRetry();
		retryTimer = setTimeout(() => {
			retryTimer = undefined;
			read();
		}, delayMs);
		retryTimer.unref();
	};

	const read = (): void => {
		if (stopped || !secureAccess) return;
		const work = secureAccess.poll
			? secureAccess.poll()
			: secureAccess.refresh().then((reply) => ({ reply, retry: false, droppedFromOn: false }));
		void work
			.then((res) => {
				if (stopped) return;
				if (res.retry) {
					scheduleRetry(retryMs);
					return;
				}
				if (res.droppedFromOn) {
					recoveryStep = 0;
					const nextDelay = SECURE_ACCESS_RECOVERY_DELAYS_MS[recoveryStep];
					if (nextDelay !== undefined) {
						recoveryStep += 1;
						scheduleRetry(nextDelay);
					}
					return;
				}
				if (res.reply.state === "not-running" || res.reply.state === "error") {
					if (recoveryStep > 0 && recoveryStep < SECURE_ACCESS_RECOVERY_DELAYS_MS.length) {
						const nextDelay = SECURE_ACCESS_RECOVERY_DELAYS_MS[recoveryStep];
						recoveryStep += 1;
						if (nextDelay !== undefined) scheduleRetry(nextDelay);
					}
					return;
				}
				recoveryStep = 0;
				clearRetry();
			})
			.catch(() => console.error("pi-bot: secure access: could not read the Tailscale state"));
	};
	read();
	const timer = setInterval(read, refreshMs);
	timer.unref();
	return () => {
		stopped = true;
		clearRetry();
		clearInterval(timer);
	};
}

/** Open `url` in the desktop's default browser (best-effort, never blocks or throws on headless hosts). */
function openInBrowser(url: string): void {
	const command =
		process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : undefined;
	if (!command) return;
	try {
		const child = spawn(command, [url], { detached: true, stdio: "ignore" });
		child.on("error", () => {});
		child.unref();
	} catch {
		// Headless or missing opener: the one-time link is already printed on stdout.
	}
}

/** Hard cap before a hung `SIGINT`/`SIGTERM` teardown forces exit so daemons never wedge indefinitely. */
export const SHUTDOWN_WATCHDOG_MS = 12_000;

/** Run the HTTP server, optionally with a separate UI build and model registry for development. */
export async function main({
	uiDir,
	createModels = createBotModels,
	openBrowser = false,
}: {
	uiDir?: string;
	createModels?: typeof createBotModels;
	openBrowser?: boolean;
} = {}): Promise<number> {
	let config: ReturnType<typeof loadWebConfig>;
	try {
		config = loadWebConfig(); // refuses a non-loopback bind without PI_BOT_ALLOW_REMOTE=1, before touching storage
	} catch (error) {
		console.error("pi-bot:", errorMessage(error));
		return 1;
	}
	const stateDir = path.join(path.resolve(botDataDir()), "state");
	const credentials = fileCredentialStore(modelAuthPath(stateDir));
	const customProviderStore = new CustomProviderStore(stateDir);
	const models = createModels(credentials, { customProviders: customProviderStore.list() });
	let bot: Awaited<ReturnType<typeof openBotHarness>>;
	// Group chats (G1): the chain task must be in the registry before `resume()`, so it is installed here.
	const rooms = createRooms();
	try {
		bot = await openBotHarness({
			models,
			exclusive: true,
			connectorRestoreWaitMs: 2_000,
			extraExtensions: [rooms.extension],
			beforeResume: (opened) => {
				rooms.attach(
					opened.harness,
					(room, entry) => opened.notifications.reply(roomTarget(room), entry),
					opened.connectors,
					opened.approvals,
				);
				opened.push.setBadgeCountProvider(async () => {
					const [needsYou, failed] = await Promise.all([
						needsYouCount(opened),
						deskFailedCount(opened),
					]);
					return attentionBadgeCount(needsYou, failed);
				});
			},
		});
	} catch (error) {
		console.error("pi-bot: failed to open harness:", errorMessage(error));
		return 1;
	}
	const oscStatus = await attachOscStatus(bot);

	let shuttingDown = false;
	let subscriptions: Subscriptions | undefined;
	let web: Awaited<ReturnType<typeof startWebServer>> | undefined;
	let signinLink = "";
	let publicServer: Awaited<ReturnType<typeof startPublicServer>> | undefined;
	let stopSecureAccess: (() => void) | undefined;
	const stop = async (): Promise<void> => {
		shuttingDown = true;
		stopSecureAccess?.();
		clearRunningServer(bot.stateDir, process.pid);
		oscStatus.clear();
		oscStatus.close();
		subscriptions?.close();
		await publicServer?.close().catch(() => {});
		await web?.close().catch(() => {});
		await bot.close().catch((error) => console.error("pi-bot: close failed:", errorMessage(error)));
	};
	void bot.harness.closed.then((end) => {
		if (end.kind === "failed" && !shuttingDown) {
			shuttingDown = true;
			stopSecureAccess?.();
			clearRunningServer(bot.stateDir, process.pid);
			oscStatus.fail("Server failed");
			oscStatus.close();
			subscriptions?.close();
			console.error("pi-bot: harness failed:", errorMessage(end.error));
			void Promise.all([web?.close(), publicServer?.close()]).finally(() => process.exit(1));
		}
	});

	try {
		const agent = await bot.root.agent(BACKGROUND_CONTEXT);
		if (!agent.model) {
			console.error(
				"pi-bot: warning: no model available yet. Connect an AI account in Settings › AI accounts in the web UI, or set PI_PROVIDER and PI_MODEL.",
			);
		}
		const ownerKey = loadOwnerKey(bot.stateDir);
		const signinStore = new SigninTokenStore(bot.stateDir, ownerKey);
		signinStore.prune();
		const auth = new Auth(ownerKey, new SessionStore(bot.stateDir), undefined, signinStore);
		subscriptions = new Subscriptions({
			models,
			credentials,
			getDeviceId: () => loadOrCreateDeviceId(bot.stateDir),
			onConnected: async (providerId) => {
				try {
					await assignDefaultModelOnConnect(bot, models, providerId);
				} finally {
					await bot.refreshImageTools();
				}
			},
			onDisconnected: async () => {
				await bot.refreshImageTools();
			},
		});
		const syncRunningServer = (reply?: SecureAccessReply): void => {
			if (shuttingDown || !web) return;
			const secureUrl = config.externalUrl ?? (reply?.state === "on" ? reply.address : undefined);
			writeRunningServer(bot.stateDir, {
				url: web.url,
				pid: process.pid,
				...(secureUrl ? { secureUrl } : {}),
			});
		};
		web = await startWebServer({
			bot,
			auth,
			rooms,
			subscriptions,
			customProviders: { store: customProviderStore, models, credentials },
			host: config.host,
			port: config.port,
			allowRemote: config.allowRemote,
			allowedHosts: config.allowedHosts,
			trustProxy: config.trustProxy,
			trustCfConnectingIp: config.trustCfConnectingIp,
			...(config.externalUrl === undefined ? {} : { externalUrl: config.externalUrl }),
			uiDir,
			// The address published links are built on (D1); it is also what starts the public listener below.
			...(config.publicUrl === undefined ? {} : { publicUrl: config.publicUrl }),
			// Secure access (docs/secure-access-design.md S2): the Tailscale program's configured place, when there is one.
			tailscale: config.tailscalePath === undefined ? {} : { binaryPath: config.tailscalePath },
			onSecureAccessChange: syncRunningServer,
		});
		// Read the state now and every five minutes (Tailscale may change behind pi-bot); after a Turn on or off the state
		// is the one read back. Never awaited, so it cannot hold up the start.
		syncRunningServer();
		stopSecureAccess = keepSecureAccessFresh(web.secureAccess);
		console.log(
			`pi-bot web — ${web.url}, workspaces ${bot.workspace}/<bot>, sandbox ${bot.sandboxed ? "on" : "off"}`,
		);
		if (config.publicUrl !== undefined) {
			// The public listener (D1, S4): its own port and origin, serving published templates only. Started only when
			// there is a public address, since that address is what its links point at.
			publicServer = await startPublicServer({
				link: shareLinkReader(bot),
				publicUrl: config.publicUrl,
				host: config.public.host,
				port: config.public.port,
				allowRemote: config.allowRemote,
				trustProxy: config.public.trustProxy,
			});
			console.log(
				`pi-bot public templates — ${config.publicUrl}/t/<id> (forwarded to ${publicServer.url}; published templates only)`,
			);
		}
		signinLink = web.signinUrl();
	} catch (error) {
		console.error("pi-bot: failed to start web server:", errorMessage(error));
		shuttingDown = true;
		await stop();
		return 1;
	}

	return new Promise<number>((resolve) => {
		const shutdown = (signal: NodeJS.Signals) => {
			if (shuttingDown) {
				console.error(`pi-bot: ${signal} again, exiting now`);
				process.exit(1);
			}
			shuttingDown = true;
			console.error(`pi-bot: ${signal}, closing`);
			const watchdog = setTimeout(() => {
				clearRunningServer(bot.stateDir, process.pid);
				console.error(`pi-bot: shutdown timed out after ${SHUTDOWN_WATCHDOG_MS}ms, forcing exit`);
				process.exit(1);
			}, SHUTDOWN_WATCHDOG_MS);
			watchdog.unref();
			void stop().then(() => {
				clearTimeout(watchdog);
				resolve(0);
			});
		};
		process.on("SIGINT", () => shutdown("SIGINT"));
		process.on("SIGTERM", () => shutdown("SIGTERM"));
		// Printed last: whoever reads the link (a test, a supervisor) may signal at once, and a signal that lands before
		// the handlers above exist kills the process instead of closing it.
		console.log(`Sign in (one-time link, valid 10 minutes): ${signinLink}`);
		if (openBrowser && signinLink) openInBrowser(signinLink);
	});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const openBrowser = process.argv.includes("--open") && !process.env.CI;
		process.exit(await main({ openBrowser }));
	} catch (error) {
		console.error("pi-bot:", errorMessage(error));
		process.exit(1);
	}
}
