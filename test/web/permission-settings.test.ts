// Permissions wave 4: SSR of Computer and saved mode selects. Effects do not run during SSR.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { APPROVAL_DESCRIPTIONS, COMPUTER_INTERPLAY } from "../../web/src/permission-words.ts";

test("SSR: Computer has the saved rule, online address/version; saved mode select reflects active mode", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-permission-settings-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: {
				contents: `
			import { renderToStaticMarkup } from "react-dom/server";
			import { ComputerPage } from "./web/src/Computer.tsx";
			import { PermissionsPage } from "./web/src/Permissions.tsx";
			import { PermissionControl } from "./web/src/PermissionControl.tsx";
			const noop = () => {};
			const permissions = { mode: "auto", computer: "ask" };
			export const computer = (loaded) => renderToStaticMarkup(<ComputerPage onUnauthorized={noop} initial={loaded ? { server: { online: true, address: "http://localhost:8787", version: "1.2.3" }, secureAccess: { state: "ready-off", canTurnOff: false } } : undefined} />);
			export const permissionsPage = () => renderToStaticMarkup(<PermissionsPage bots={[]} onUnauthorized={noop} initialPermissions={{ ...permissions, askRules: [], allowRules: [] }} />);
			export const select = (mode) => renderToStaticMarkup(<PermissionControl field="mode" label="Approvals" hint="Your bots check each action against your rules and ask when one needs your OK" onUnauthorized={noop} initial={{...permissions, mode}} />);
		`,
				loader: "tsx",
				resolveDir: path.resolve(import.meta.dirname, "../.."),
			},
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		const ssr = createRequire(import.meta.url)(outfile) as {
			computer(loaded: boolean): string;
			select(mode: string): string;
			permissionsPage(): string;
		};
		const computer = ssr.computer(true);
		// The Computer rule moved to Permissions: same control, same saved value, gone from Computer.
		assert.doesNotMatch(
			computer,
			/Run commands and change files|<select[^>]*>.*<option value="ask"/,
		);
		assert.equal(computer.includes(COMPUTER_INTERPLAY), false);
		const perms = ssr.permissionsPage();
		assert.match(perms, /Run commands and change files/);
		assert.match(perms, /<option value="ask" selected="">Ask every time<\/option>/);
		assert.match(perms, /<option value="allow">Always allow<\/option>/);
		assert.match(perms, /<option value="never">Never allow<\/option>/);
		assert.ok(perms.includes(COMPUTER_INTERPLAY));
		assert.ok(
			perms.indexOf('id="perm-approvals-title"') < perms.indexOf("Run commands and change files") &&
				perms.indexOf("Run commands and change files") < perms.indexOf('id="perm-ask-rules-title"'),
			"the rule sits right under Approvals, before the rule lists",
		);
		// The server's state, address and version are rows in plain sight, not folded (owner 2026-12-03).
		// Run trace sits in its own closed <details id="run-trace"> fold after Secure access (tech layer Slice 3).
		const serverSection =
			computer.match(/<section[^>]*computer-server-title[\s\S]*?<\/section>/)?.[0] ?? "";
		assert.ok(serverSection.length > 0, "This server section is rendered");
		assert.doesNotMatch(serverSection, /<details|<summary>/);
		assert.match(
			computer,
			/<span class="setting-label">Address<\/span><div class="setting-control"><span class="server-address">http:\/\/localhost:8787<\/span>/,
		);
		assert.match(
			computer,
			/<span class="setting-label">Version<\/span><div class="setting-control"><span class="hint">1\.2\.3<\/span>/,
		);
		assert.match(computer, /This server/);
		assert.match(computer, /Online/);
		assert.match(computer, /class="server-online-dot" aria-hidden="true"/);
		assert.match(computer, /http:\/\/localhost:8787/);
		assert.match(computer, /<h2 id="secure-access-title">Secure access<\/h2>/);
		assert.ok(
			computer.indexOf('id="computer-server-title"') < computer.indexOf('id="secure-access-title"'),
			"Secure access sits on Computer after This server",
		);
		assert.doesNotMatch(computer, /Update|Reset|Route traffic|Messages|devices list/);
		assert.doesNotMatch(ssr.computer(false), /server-online-dot/);
		for (const mode of ["ask", "auto", "allow-all"]) {
			assert.match(ssr.select(mode), new RegExp(`<option value="${mode}" selected="">`));
		}
		assert.ok(
			APPROVAL_DESCRIPTIONS["allow-all"].includes(
				"still asks before sending data out, using a login the first time, saving skills, and app tools set to Needs approval",
			),
		);
		assert.match(APPROVAL_DESCRIPTIONS["allow-all"], /untrusted text still asks/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
