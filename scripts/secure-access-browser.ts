// Real-Chrome check of Settings › Computer's Secure access card (docs/secure-access-design.md S4):
// spawns the real server (`src/server.ts`) with `PI_BOT_TAILSCALE_PATH` pointing to `test/helpers/fake-tailscale.mjs`,
// signs in via the server's one-time link, and exercises:
//   ready-off -> Start -> on -> Stop -> ready-off -> exposed (warning, Stop, never Start)
// at desktop (1280x800) and mobile (375x812), in light and dark mode, saving screenshots under /tmp/pibot-secure-access.
//
//   node scripts/secure-access-browser.ts
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as F from "../test/helpers/tailscale-fixtures.ts";
import { buildUi } from "./build-ui.ts";
import { spawnChrome, waitForChromePort } from "./chrome.ts";

const repo = path.resolve(import.meta.dirname, "..");
const shots = "/tmp/pibot-secure-access";
const qrArtifactsDir = process.env.PI_BOT_QR_ARTIFACTS;
const CDP_TIMEOUT_MS = 20_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const dirs: string[] = [];
const children: { name: string; child: ChildProcess }[] = [];
const savedShots: string[] = [];
let steps = 0;
let failed = false;

function expect(ok: boolean, what: string): void {
	steps += 1;
	console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
	if (!ok) failed = true;
}

async function exited(child: ChildProcess, ms: number): Promise<boolean> {
	if (child.exitCode !== null || child.signalCode !== null) return true;
	return await new Promise<boolean>((resolve) => {
		const timer = setTimeout(() => resolve(false), ms);
		child.once("exit", () => {
			clearTimeout(timer);
			resolve(true);
		});
	});
}

async function kill(name: string, child: ChildProcess | undefined): Promise<void> {
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	child.kill("SIGTERM");
	if (await exited(child, 3000)) {
		console.log(`     ${name} stopped`);
		return;
	}
	child.kill("SIGKILL");
	console.log(`${(await exited(child, 3000)) ? "     " : "FAIL "} ${name} killed`);
}

let cleaned = false;
async function cleanup(): Promise<void> {
	if (cleaned) return;
	cleaned = true;
	for (const { name, child } of children.reverse()) await kill(name, child);
	// Chrome may still be flushing its profile after it exits (CI saw ENOTEMPTY), so retry like google-setup-browser.ts.
	for (const dir of dirs) {
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		} catch {}
	}
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
	process.on(sig, () => {
		void cleanup().finally(() => process.exit(1));
	});
}

type CdpReply = {
	body?: string;
	data?: string;
	result?: { value?: unknown };
	exceptionDetails?: unknown;
	targetId?: string;
	sessionId?: string;
};

async function main(): Promise<void> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-sa-data-"));
	const fakeDir = mkdtempSync(path.join(os.tmpdir(), "pibot-sa-fake-"));
	const profile = mkdtempSync(path.join(os.tmpdir(), "pibot-sa-profile-"));
	dirs.push(dataDir, fakeDir, profile);
	mkdirSync(shots, { recursive: true });
	if (qrArtifactsDir) mkdirSync(qrArtifactsDir, { recursive: true });

	await buildUi();

	// Prepare fake tailscale binary
	const fakeSource = readFileSync(path.join(repo, "test/helpers/fake-tailscale.mjs"), "utf8");
	const fakeBin = path.join(fakeDir, "tailscale");
	writeFileSync(fakeBin, fakeSource.replace(/^#!.*\n/, `#!${process.execPath}\n`));
	chmodSync(fakeBin, 0o755);
	const repliesFile = path.join(fakeDir, "replies.jsonl");
	const setReplies = (...lines: string[]): void => {
		writeFileSync(repliesFile, `${lines.join("\n")}\n`);
	};
	const print = (value: unknown) => `@print ${JSON.stringify(value)}`;

	// Initial startup read (ready-off)
	setReplies(print(F.RUNNING), print(F.OFF));

	try {
		const env: Record<string, string> = {};
		for (const name of ["PATH", "TMPDIR", "LANG"]) {
			if (process.env[name]) env[name] = process.env[name] as string;
		}
		Object.assign(env, {
			PI_BOT_DATA: dataDir,
			PI_BOT_SANDBOX: "off",
			PI_BOT_PORT: "0",
			HOME: dataDir,
			PI_BOT_AUTH: path.join(dataDir, "no-auth.json"),
			PI_BOT_TAILSCALE_PATH: fakeBin,
		});

		const server = spawn(process.execPath, [path.join(repo, "src", "server.ts")], {
			cwd: repo,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		children.push({ name: "pi-bot server", child: server });

		let out = "";
		let err = "";
		server.stdout.on("data", (chunk) => {
			out += String(chunk);
		});
		server.stderr.on("data", (chunk) => {
			err += String(chunk);
		});

		let signinUrl = "";
		for (let i = 0; i < 200; i += 1) {
			const match =
				/Sign in \(one-time link, valid 10 minutes\): (http:\/\/127\.0\.0\.1:\d+\/signin\?token=\S+)/.exec(
					out,
				);
			if (match) {
				signinUrl = match[1] as string;
				break;
			}
			if (server.exitCode !== null) {
				throw new Error(`server exited (${server.exitCode}): ${err}`);
			}
			await sleep(100);
		}
		if (!signinUrl) throw new Error(`server never printed signin URL: ${out}\n${err}`);

		const parsedUrl = new URL(signinUrl);
		const baseUrl = parsedUrl.origin;
		const boundPort = Number(parsedUrl.port);
		const onServe = {
			TCP: { "443": { HTTPS: true } },
			Web: { [F.HOST]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${boundPort}` } } } },
			AllowFunnel: {},
		};
		const exposedServe = {
			TCP: { "443": { HTTPS: true } },
			Web: { [F.HOST]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${boundPort}` } } } },
			AllowFunnel: { [F.HOST]: true },
		};

		const chrome = spawnChrome(profile);
		children.push({ name: "Chrome", child: chrome });

		const cdpPort = await waitForChromePort(profile, chrome);

		const version = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json()) as {
			webSocketDebuggerUrl: string;
		};
		const socket = new WebSocket(version.webSocketDebuggerUrl);
		await new Promise((resolve, reject) => {
			socket.addEventListener("open", resolve);
			socket.addEventListener("error", reject);
		});

		let next = 0;
		const waiting = new Map<number, (value: CdpReply) => void>();
		const handoffRequestIds = new Set<string>();
		const pendingHandoffReads: Promise<void>[] = [];
		let handoffRequestCount = 0;
		let lastHandoffUrl = "";
		const send = (method: string, params?: unknown, sessionId?: string): Promise<CdpReply> => {
			const id = ++next;
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					waiting.delete(id);
					reject(new Error(`CDP ${method} timed out`));
				}, CDP_TIMEOUT_MS);
				waiting.set(id, (value) => {
					clearTimeout(timer);
					resolve(value);
				});
				socket.send(JSON.stringify({ id, method, params, sessionId }));
			});
		};
		let pageSessionId = "";
		const page = (method: string, params?: unknown) => send(method, params, pageSessionId);
		socket.addEventListener("message", (event: MessageEvent) => {
			const message = JSON.parse(String(event.data)) as {
				id?: number;
				method?: string;
				params?: {
					requestId?: string;
					request?: { url?: string };
					response?: { url?: string };
				};
				result?: CdpReply;
				error?: unknown;
			};
			if (message.id !== undefined) {
				waiting.get(message.id)?.(message.result ?? { exceptionDetails: message.error });
				return;
			}
			if (
				message.method === "Network.requestWillBeSent" &&
				message.params?.request?.url?.endsWith("/api/secure-access/handoff")
			) {
				handoffRequestCount += 1;
			}
			if (
				qrArtifactsDir &&
				message.method === "Network.responseReceived" &&
				message.params?.requestId &&
				message.params.response?.url?.endsWith("/api/secure-access/handoff")
			) {
				handoffRequestIds.add(message.params.requestId);
			}
			if (
				qrArtifactsDir &&
				message.method === "Network.loadingFinished" &&
				message.params?.requestId &&
				handoffRequestIds.has(message.params.requestId)
			) {
				const requestId = message.params.requestId;
				handoffRequestIds.delete(requestId);
				pendingHandoffReads.push(
					page("Network.getResponseBody", { requestId })
						.then((reply) => {
							if (!reply.body) return;
							const parsed = JSON.parse(reply.body) as { url?: string };
							if (parsed.url) lastHandoffUrl = parsed.url;
						})
						.catch(() => {}),
				);
			}
		});
		const { targetId } = (await send("Target.createTarget", { url: "about:blank" })) as {
			targetId: string;
		};
		const { targetId: otherTargetId } = (await send("Target.createTarget", {
			url: "about:blank",
		})) as { targetId: string };
		await send("Target.activateTarget", { targetId });
		const { sessionId } = (await send("Target.attachToTarget", { targetId, flatten: true })) as {
			sessionId: string;
		};
		pageSessionId = sessionId;
		const evaluate = async (expression: string): Promise<unknown> => {
			const result = await page("Runtime.evaluate", {
				expression,
				awaitPromise: true,
				returnByValue: true,
			});
			if (result.exceptionDetails) {
				throw new Error(`evaluate ${expression}: ${JSON.stringify(result.exceptionDetails)}`);
			}
			return result.result?.value;
		};
		await page("Page.enable");
		await page("Network.enable");

		const resize = async (
			width: number,
			height: number,
			touch: boolean,
			dpr?: number,
		): Promise<void> => {
			await page("Emulation.setDeviceMetricsOverride", {
				width,
				height,
				deviceScaleFactor: dpr ?? (width < 768 ? 3 : 2),
				mobile: touch,
			});
			await page("Emulation.setTouchEmulationEnabled", { enabled: touch, maxTouchPoints: 5 });
		};
		const captureElement = async (selector: string, outPath: string): Promise<void> => {
			const rect = (await evaluate(
				`(() => {
					const el = document.querySelector(${JSON.stringify(selector)});
					if (!el) return null;
					el.scrollIntoView({ block: 'center', inline: 'nearest' });
					const r = el.getBoundingClientRect();
					return { x: r.left, y: r.top, width: r.width, height: r.height };
				})()`,
			)) as { x: number; y: number; width: number; height: number } | null;
			if (!rect) throw new Error(`missing element for screenshot: ${selector}`);
			const { data } = await page("Page.captureScreenshot", {
				format: "png",
				clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 },
			});
			writeFileSync(outPath, Buffer.from(data ?? "", "base64"));
		};
		const scheme = async (value: "light" | "dark"): Promise<void> => {
			await page("Emulation.setEmulatedMedia", {
				features: [{ name: "prefers-color-scheme", value }],
			});
			await sleep(150);
		};
		const until = async (expression: string, what: string): Promise<void> => {
			const deadline = Date.now() + 15_000;
			while (Date.now() < deadline) {
				if (await evaluate(expression)) return;
				await sleep(100);
			}
			const cardText = await evaluate(
				`JSON.stringify({ hash: location.hash, h1: document.querySelector('h1')?.innerText, body: document.body?.innerText?.slice(0, 400), card: document.querySelector('[aria-labelledby="secure-access-title"]')?.innerText ?? null })`,
			);
			throw new Error(`timed out waiting for ${what}; state: ${String(cardText)}`);
		};
		const screenshot = async (name: string): Promise<void> => {
			const { data } = await page("Page.captureScreenshot", { format: "png" });
			const file = path.join(shots, `${name}.png`);
			writeFileSync(file, Buffer.from(data ?? "", "base64"));
			savedShots.push(file);
		};
		const clickButton = async (label: string, focusFirst = false): Promise<void> => {
			const ok = await evaluate(
				`(() => {
					const card = document.querySelector('[aria-labelledby="secure-access-title"]');
					if (!card) return false;
					const btn = [...card.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)});
					if (!btn) return false;
					if (${focusFirst ? "true" : "false"}) btn.focus();
					btn.click();
					return true;
				})()`,
			);
			expect(Boolean(ok), `clicked "${label}" button`);
		};

		// Sign in via one-time link, then open Settings > Computer
		await resize(1280, 800, false);
		await scheme("light");
		await page("Page.navigate", { url: signinUrl });
		await sleep(500);

		// Open Settings > Computer
		setReplies(print(F.RUNNING), print(F.OFF));
		await page("Page.navigate", { url: `${baseUrl}/#/settings/computer` });
		await until(
			"document.querySelector('[aria-labelledby=\"secure-access-title\"]')?.innerText?.includes('Ready.') === true",
			"ready-off state",
		);
		await sleep(250);
		expect(true, "ready-off rendered in desktop light");
		await screenshot("desktop-light-ready-off");

		const stopMatchesInk = async (when: string): Promise<void> => {
			const res = (await evaluate(
				`(() => {
					const btn = document.querySelector('[aria-labelledby="secure-access-title"] button.secure-access-stop');
					if (!btn) return { ok: false, reason: 'no stop button' };
					const btnColor = getComputedStyle(btn).color;
					const ink = getComputedStyle(document.body).color;
					return { ok: btnColor === ink, btnColor, ink };
				})()`,
			)) as { ok: boolean; btnColor?: string; ink?: string };
			expect(res.ok, `${when}: Stop button color (${res.btnColor}) matches --ink (${res.ink})`);
		};

		// Click Start -> on + QR visible
		setReplies(
			print(F.RUNNING),
			print(F.OFF),
			"@ok",
			print(onServe),
			print(F.RUNNING),
			print(onServe),
		);
		await clickButton("Start", true);
		await until(
			`document.querySelector('[aria-labelledby="secure-access-title"] svg[aria-label="One-time sign-in QR code"] path') !== null`,
			"on state with QR visible",
		);
		await sleep(250);
		expect(
			Boolean(await evaluate("document.activeElement?.textContent?.trim() === 'Stop'")),
			"document.activeElement after Start is Stop (and QR does not steal focus)",
		);
		expect(
			Boolean(
				await evaluate(
					`(() => { const t = document.querySelector('[aria-labelledby="secure-access-title"]').innerText; return t.includes(${JSON.stringify(`https://${F.NAME}`)}) && t.includes('Copy') && t.includes('Open on this computer') && t.includes('Stop') && t.includes('Sign in on your phone') && t.includes('New code') && t.includes('Hide'); })()`,
				),
			),
			"on state shows address, Copy, Open on this computer, Stop, and QR panel",
		);

		const checkQrColorsAndSize = async (when: string): Promise<string> => {
			const res = (await evaluate(
				`(() => {
					const svg = document.querySelector('[aria-labelledby="secure-access-title"] svg[aria-label="One-time sign-in QR code"]');
					if (!svg) return { ok: false, reason: 'missing svg' };
					const rect = svg.querySelector('rect');
					const path = svg.querySelector('path');
					if (!rect || !path) return { ok: false, reason: 'missing rect/path' };
					const bg = getComputedStyle(rect).fill;
					const fg = getComputedStyle(path).fill;
					const vb = svg.getAttribute('viewBox')?.split(' ').map(Number) ?? [];
					const w = Number(svg.getAttribute('width'));
					const h = Number(svg.getAttribute('height'));
					const n = vb[2] ?? 0;
					const wholePx = n > 0 && w === h && w % n === 0 && w / n >= 3;
					return {
						ok: bg === 'rgb(255, 255, 255)' && fg === 'rgb(0, 0, 0)' && wholePx,
						bg,
						fg,
						w,
						n,
						d: path.getAttribute('d') ?? '',
					};
				})()`,
			)) as {
				ok: boolean;
				bg?: string;
				fg?: string;
				w?: number;
				n?: number;
				d: string;
				reason?: string;
			};
			expect(
				res.ok,
				`${when}: --qr-bg white (${res.bg}), --qr-fg black (${res.fg}), whole module px (${res.w}/${res.n})`,
			);
			return res.d;
		};

		const initialQrPath = await checkQrColorsAndSize("desktop light");
		await stopMatchesInk("desktop light");
		await screenshot("desktop-light-on");

		if (qrArtifactsDir) {
			await Promise.all(pendingHandoffReads);
			await resize(1280, 800, false, 1);
			await sleep(150);
			await captureElement(".secure-access-qr-frame", path.join(qrArtifactsDir, "qr-1x-light.png"));
			await resize(1280, 800, false, 2);
			await sleep(150);
			await captureElement(".secure-access-qr-frame", path.join(qrArtifactsDir, "qr-2x-light.png"));
			await captureElement(
				'[aria-labelledby="secure-access-title"]',
				path.join(qrArtifactsDir, "card-desktop-light.png"),
			);
		}

		// Dark mode at desktop while on + QR visible
		await scheme("dark");
		await sleep(250);
		await checkQrColorsAndSize("desktop dark");
		await stopMatchesInk("desktop dark");
		await screenshot("desktop-dark-on");

		if (qrArtifactsDir) {
			await resize(1280, 800, false, 1);
			await sleep(150);
			await captureElement(".secure-access-qr-frame", path.join(qrArtifactsDir, "qr-1x-dark.png"));
			await resize(1280, 800, false, 2);
			await sleep(150);
			await captureElement(".secure-access-qr-frame", path.join(qrArtifactsDir, "qr-2x-dark.png"));
			await captureElement(
				'[aria-labelledby="secure-access-title"]',
				path.join(qrArtifactsDir, "card-desktop-dark.png"),
			);
			writeFileSync(path.join(qrArtifactsDir, "expected-url.txt"), lastHandoffUrl);
		}

		// Mobile 375px dark while QR visible + 44x44 touch target check + no horizontal overflow
		await resize(375, 812, true);
		await sleep(200);
		const mobileCheck = (await evaluate(
			`(() => {
				const d = document.documentElement;
				const card = document.querySelector('[aria-labelledby="secure-access-title"]');
				const buttons = [...card.querySelectorAll('button')];
				const minW = Math.min(...buttons.map((b) => b.getBoundingClientRect().width));
				const minH = Math.min(...buttons.map((b) => b.getBoundingClientRect().height));
				return { noOverflow: d.scrollWidth <= window.innerWidth + 1, minW, minH, count: buttons.length };
			})()`,
		)) as { noOverflow: boolean; minW: number; minH: number; count: number };
		expect(mobileCheck.noOverflow, "375px on+QR: no sideways scroll");
		expect(
			mobileCheck.minW >= 44 && mobileCheck.minH >= 44,
			`375px on+QR: all ${mobileCheck.count} buttons >= 44x44 (${mobileCheck.minW.toFixed(2)}x${mobileCheck.minH.toFixed(2)}px)`,
		);
		await screenshot("mobile-dark-on");
		if (qrArtifactsDir) {
			await captureElement(
				'[aria-labelledby="secure-access-title"]',
				path.join(qrArtifactsDir, "card-375-dark.png"),
			);
			await scheme("light");
			await sleep(200);
			await captureElement(
				'[aria-labelledby="secure-access-title"]',
				path.join(qrArtifactsDir, "card-375-light.png"),
			);
			await scheme("dark");
			await sleep(150);
		}

		// New code changes the SVG path
		setReplies(print(F.RUNNING), print(onServe), print(F.RUNNING), print(onServe));
		await clickButton("New code");
		await until(
			`(() => { const p = document.querySelector('[aria-labelledby="secure-access-title"] svg[aria-label="One-time sign-in QR code"] path'); return p !== null && p.getAttribute('d') !== ${JSON.stringify(initialQrPath)}; })()`,
			"New code updates QR SVG path",
		);
		expect(true, "New code changes QR SVG path");

		// Hide removes the QR SVG, restores Show QR code, and moves focus to Show QR code
		await clickButton("Hide", true);
		await until(
			`document.querySelector('[aria-labelledby="secure-access-title"] svg[aria-label="One-time sign-in QR code"]') === null && [...document.querySelectorAll('[aria-labelledby="secure-access-title"] button')].some((b) => b.textContent.trim() === 'Show QR code')`,
			"Hide removes QR SVG",
		);
		expect(true, "Hide removes QR SVG and reveals Show QR code");
		expect(
			Boolean(await evaluate("document.activeElement?.textContent?.trim() === 'Show QR code'")),
			"document.activeElement after Hide is Show QR code",
		);

		// Show QR code restores the QR SVG and moves focus to Hide
		setReplies(print(F.RUNNING), print(onServe), print(F.RUNNING), print(onServe));
		await clickButton("Show QR code", true);
		await until(
			`document.querySelector('[aria-labelledby="secure-access-title"] svg[aria-label="One-time sign-in QR code"] path') !== null`,
			"Show QR code restores QR SVG",
		);
		expect(true, "Show QR code restores QR SVG");
		expect(
			Boolean(await evaluate("document.activeElement?.textContent?.trim() === 'Hide'")),
			"document.activeElement after Show QR code is Hide",
		);

		// Tab-switch visibilitychange clears QR and returning does not auto-mint
		const handoffsBeforeTabSwitch = handoffRequestCount;
		await send("Target.activateTarget", { targetId: otherTargetId });
		await until(
			`document.querySelector('[aria-labelledby="secure-access-title"] svg[aria-label="One-time sign-in QR code"]') === null`,
			"visibilitychange hidden clears QR",
		);
		expect(true, "tab-switch visibilitychange clears QR");
		setReplies(print(F.RUNNING), print(onServe), print(F.RUNNING), print(onServe));
		await send("Target.activateTarget", { targetId });
		await sleep(400);
		expect(
			Boolean(
				await evaluate(
					`document.querySelector('[aria-labelledby="secure-access-title"] svg[aria-label="One-time sign-in QR code"]') === null && [...document.querySelectorAll('[aria-labelledby="secure-access-title"] button')].some((b) => b.textContent.trim() === 'Show QR code')`,
				),
			) && handoffRequestCount === handoffsBeforeTabSwitch,
			"returning from background tab shows Show QR code and does not auto-mint",
		);

		// Switching Settings page and reopening shows Show QR code and no auto-mint
		setReplies(print(F.RUNNING), print(onServe), print(F.RUNNING), print(onServe));
		await clickButton("Show QR code", true);
		await until(
			`document.querySelector('[aria-labelledby="secure-access-title"] svg[aria-label="One-time sign-in QR code"] path') !== null`,
			"Show QR code before page switch",
		);
		const handoffsBeforePageSwitch = handoffRequestCount;
		await page("Page.navigate", { url: `${baseUrl}/#/settings/usage` });
		await until(
			`document.querySelector('[aria-labelledby="secure-access-title"]') === null`,
			"left Settings > Computer for Usage",
		);
		setReplies(print(F.RUNNING), print(onServe), print(F.RUNNING), print(onServe));
		await page("Page.navigate", { url: `${baseUrl}/#/settings/computer` });
		await until(
			`[...document.querySelectorAll('[aria-labelledby="secure-access-title"] button')].some((b) => b.textContent.trim() === 'Show QR code')`,
			"reopened Settings > Computer shows Show QR code",
		);
		await sleep(400);
		expect(
			Boolean(
				await evaluate(
					`document.querySelector('[aria-labelledby="secure-access-title"] svg[aria-label="One-time sign-in QR code"]') === null`,
				),
			) && handoffRequestCount === handoffsBeforePageSwitch,
			"switching Settings page and reopening shows Show QR code and no auto-mint",
		);

		// Failed New code clears QR and moves focus to Show QR code (not body)
		setReplies(print(F.RUNNING), print(onServe), print(F.RUNNING), print(onServe));
		await clickButton("Show QR code", true);
		await until(
			`document.querySelector('[aria-labelledby="secure-access-title"] svg[aria-label="One-time sign-in QR code"] path') !== null`,
			"Show QR code before failed New code",
		);
		await sleep(2100);
		setReplies(print(F.RUNNING), print(F.OFF), print(F.RUNNING), print(onServe));
		await clickButton("New code", true);
		await until(
			`document.querySelector('[aria-labelledby="secure-access-title"] svg[aria-label="One-time sign-in QR code"]') === null && document.querySelector('[aria-labelledby="secure-access-title"]')?.innerText?.includes("Couldn't create a sign-in code. Try again.") === true`,
			"failed New code clears QR and shows error",
		);
		expect(
			Boolean(await evaluate("document.activeElement?.textContent?.trim() === 'Show QR code'")),
			"document.activeElement after failed New code is Show QR code",
		);

		// Failed Stop keeps focus on Stop
		await evaluate(
			`(() => {
				const orig = window.fetch.bind(window);
				window.fetch = async (input, init) => {
					if (String(input).endsWith('/api/secure-access/off')) {
						window.fetch = orig;
						await new Promise((r) => setTimeout(r, 50));
						return new Response(JSON.stringify({ error: 'boom' }), {
							status: 500,
							headers: { 'content-type': 'application/json' },
						});
					}
					return orig(input, init);
				};
			})()`,
		);
		await clickButton("Stop", true);
		await until(
			`document.querySelector('[aria-labelledby="secure-access-title"]')?.innerText?.includes("Something went wrong talking to Tailscale. Try again.") === true`,
			"failed Stop shows error",
		);
		expect(
			Boolean(await evaluate("document.activeElement?.textContent?.trim() === 'Stop'")),
			"document.activeElement after failed Stop stays on Stop",
		);

		// Click Stop -> ready-off, focuses Start
		await sleep(2100);
		setReplies(print(F.RUNNING), print(onServe), "@ok", print(F.OFF));
		await clickButton("Stop", true);
		await until(
			"document.querySelector('[aria-labelledby=\"secure-access-title\"]')?.innerText?.includes('Ready.') === true",
			"back to ready-off after Stop",
		);
		expect(true, "Stop returned to ready-off");
		expect(
			Boolean(await evaluate("document.activeElement?.textContent?.trim() === 'Start'")),
			"document.activeElement after Stop is Start",
		);

		// Failed Start keeps focus on Start
		await evaluate(
			`(() => {
				const orig = window.fetch.bind(window);
				window.fetch = async (input, init) => {
					if (String(input).endsWith('/api/secure-access/on')) {
						window.fetch = orig;
						await new Promise((r) => setTimeout(r, 50));
						return new Response(JSON.stringify({ error: 'boom' }), {
							status: 500,
							headers: { 'content-type': 'application/json' },
						});
					}
					return orig(input, init);
				};
			})()`,
		);
		await clickButton("Start", true);
		await until(
			`document.querySelector('[aria-labelledby="secure-access-title"]')?.innerText?.includes("Something went wrong talking to Tailscale. Try again.") === true`,
			"failed Start shows error",
		);
		expect(
			Boolean(await evaluate("document.activeElement?.textContent?.trim() === 'Start'")),
			"document.activeElement after failed Start stays on Start",
		);

		// Slow Start + tab switch while on() is pending -> no QR and no handoff while hidden
		await sleep(2100);
		setReplies(
			print(F.RUNNING),
			print(F.OFF),
			"@delay 600 @ok",
			print(onServe),
			print(F.RUNNING),
			print(onServe),
		);
		const handoffsBeforeSlowStart = handoffRequestCount;
		await clickButton("Start");
		await sleep(100);
		await send("Target.activateTarget", { targetId: otherTargetId });
		await until(
			"document.querySelector('[aria-labelledby=\"secure-access-title\"] button.secure-access-stop') !== null",
			"slow Start finished while tab was hidden",
		);
		await sleep(400);
		expect(
			handoffRequestCount === handoffsBeforeSlowStart &&
				Boolean(
					await evaluate(
						`document.querySelector('[aria-labelledby="secure-access-title"] svg[aria-label="One-time sign-in QR code"]') === null && [...document.querySelectorAll('[aria-labelledby="secure-access-title"] button')].some((b) => b.textContent.trim() === 'Show QR code')`,
					),
				),
			"slow Start hidden mid-flight produces no handoff and no QR while hidden",
		);
		setReplies(print(F.RUNNING), print(onServe), print(F.RUNNING), print(onServe));
		await send("Target.activateTarget", { targetId });
		await sleep(300);
		expect(
			handoffRequestCount === handoffsBeforeSlowStart &&
				Boolean(
					await evaluate(
						`document.querySelector('[aria-labelledby="secure-access-title"] svg[aria-label="One-time sign-in QR code"]') === null`,
					),
				),
			"returning after hidden Start does not auto-mint QR",
		);

		// Click Stop -> ready-off before exposed check
		setReplies(print(F.RUNNING), print(onServe), "@ok", print(F.OFF));
		await clickButton("Stop", true);
		await until(
			"document.querySelector('[aria-labelledby=\"secure-access-title\"]')?.innerText?.includes('Ready.') === true",
			"back to ready-off after slow Start test",
		);
		await scheme("light");
		await sleep(250);
		const readyOffMobileCheck = (await evaluate(
			`(() => {
				const card = document.querySelector('[aria-labelledby="secure-access-title"]');
				const buttons = [...card.querySelectorAll('button')];
				const minW = Math.min(...buttons.map((b) => b.getBoundingClientRect().width));
				const minH = Math.min(...buttons.map((b) => b.getBoundingClientRect().height));
				return { minW, minH, count: buttons.length };
			})()`,
		)) as { minW: number; minH: number; count: number };
		expect(
			readyOffMobileCheck.minW >= 44 && readyOffMobileCheck.minH >= 44,
			`375px ready-off: all ${readyOffMobileCheck.count} buttons >= 44x44 (${readyOffMobileCheck.minW.toFixed(2)}x${readyOffMobileCheck.minH.toFixed(2)}px)`,
		);
		await screenshot("mobile-light-ready-off");

		// Exposed state: Funnel was turned on externally before clicking Start -> turnOn reads fresh, refuses, and returns exposed
		await sleep(2100); // pass S1's 2s read cache
		setReplies(print(F.RUNNING), print(exposedServe));
		await clickButton("Start");
		await until(
			"document.querySelector('[aria-labelledby=\"secure-access-title\"]')?.innerText?.includes('open to the whole internet') === true",
			"exposed state",
		);
		await sleep(250);
		const exposedCheck = (await evaluate(
			`(() => {
				const card = document.querySelector('[aria-labelledby="secure-access-title"]');
				const buttons = [...card.querySelectorAll('button')].map((b) => b.textContent.trim());
				return { hasStop: buttons.includes('Stop'), hasStart: buttons.includes('Start') };
			})()`,
		)) as { hasStop: boolean; hasStart: boolean };
		expect(exposedCheck.hasStop && !exposedCheck.hasStart, "exposed shows Stop and never Start");
		await screenshot("mobile-light-exposed");

		await resize(1280, 800, false);
		await scheme("dark");
		await screenshot("desktop-dark-exposed");

		// Stop -> ready-off, then Start -> Tailscale serve exits 1 (state: "error", no toggle button)
		setReplies(print(F.RUNNING), print(exposedServe), "@ok", print(F.OFF));
		await clickButton("Stop", true);
		await until(
			"document.querySelector('[aria-labelledby=\"secure-access-title\"]')?.innerText?.includes('Ready.') === true",
			"back to ready-off after exposed state",
		);
		await sleep(2100);
		setReplies(print(F.RUNNING), print(F.OFF), "@delay 120 @exit 1 fixture error");
		await clickButton("Start", true);
		await until(
			`(() => {
				const card = document.querySelector('[aria-labelledby="secure-access-title"]');
				return card !== null && card.querySelector('button') === null && card.innerText.includes('Error') && card.innerText.includes('Something went wrong talking to Tailscale. Try again.');
			})()`,
			"Start -> Tailscale error state",
		);
		const errorFocus = (await evaluate(
			`(() => {
				const card = document.querySelector('[aria-labelledby="secure-access-title"]');
				const active = document.activeElement;
				return {
					notBody: active !== null && active !== document.body,
					inCard: card !== null && active !== null && card.contains(active),
				};
			})()`,
		)) as { notBody: boolean; inCard: boolean };
		expect(
			errorFocus.notBody && errorFocus.inCard,
			"document.activeElement after Start -> Tailscale error is not body and is inside the card",
		);

		console.log(`Steps: ${steps}`);
		console.log("Screenshots:");
		for (const s of savedShots) console.log(`  ${s}`);
	} finally {
		await cleanup();
	}
	if (failed) process.exit(1);
}

main().catch(async (error) => {
	console.error(error);
	await cleanup();
	process.exit(1);
});
