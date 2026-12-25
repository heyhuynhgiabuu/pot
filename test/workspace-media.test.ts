// Workspace media detection for bash tool calls: sniffed images/videos created in workspace or active run folders
// surface inline in chat (`details.workspaceMedia` -> `EntryDto.images`), survive SQLite restart, and reject fakes/caches/symlinks.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { createBotModels } from "../src/core/models.ts";
import {
	diffWorkspaceMedia,
	snapshotWorkspaceMedia,
	type WorkspaceMediaRoots,
} from "../src/core/workspace-media.ts";
import { prepareRunFolder, runFiles } from "../src/sandbox/run-folders.ts";
import { type EntryDto, entryDto } from "../src/web/dto.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER } from "./helpers/faux-bot.ts";

const VALID_PNG = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
	0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
	0x00, 0x00, 0x03, 0x00, 0x01, 0x00, 0x05, 0xfe, 0xd4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
	0x44, 0xae, 0x42, 0x60, 0x82,
]);

const VALID_MP4 = Buffer.concat([
	Buffer.from([0x00, 0x00, 0x00, 0x18]),
	Buffer.from("ftypisom", "latin1"),
	Buffer.alloc(4),
	Buffer.from("isommp42", "latin1"),
]);

test("snapshotWorkspaceMedia + diffWorkspaceMedia skips caches/symlinks/fakes, captures active run folder, and survives >500 unrelated files", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-ws-media-"));
	try {
		const workspace = path.join(dir, "workspace");
		const runStorage = path.join(dir, "vm.raw.runs");
		const runs = runFiles(runStorage);
		mkdirSync(workspace, { recursive: true });
		prepareRunFolder(runStorage, "r1", "j1");
		const roots: WorkspaceMediaRoots = { workspace, runs, runStorage };

		// Pre-existing image should not be reported if untouched.
		writeFileSync(path.join(workspace, "old.png"), VALID_PNG);
		const before = await snapshotWorkspaceMedia(roots);

		// Create 600 unrelated text files + real media + ignored directories/fakes/symlinks.
		mkdirSync(path.join(workspace, "bulk"), { recursive: true });
		for (let i = 0; i < 600; i += 1) {
			writeFileSync(path.join(workspace, "bulk", `f${i}.txt`), "x");
		}
		mkdirSync(path.join(workspace, "node_modules", "pkg"), { recursive: true });
		writeFileSync(path.join(workspace, "node_modules", "pkg", "logo.png"), VALID_PNG);
		mkdirSync(path.join(workspace, ".venv"), { recursive: true });
		writeFileSync(path.join(workspace, ".venv", "icon.png"), VALID_PNG);
		mkdirSync(path.join(workspace, "uploads"), { recursive: true });
		writeFileSync(path.join(workspace, "uploads", "u.png"), VALID_PNG);
		mkdirSync(path.join(workspace, "generated"), { recursive: true });
		writeFileSync(path.join(workspace, "generated", "g.png"), VALID_PNG);

		// Fake .png containing SVG/HTML bytes must be rejected by sniffFile.
		writeFileSync(path.join(workspace, "fake.png"), "<svg><script>alert(1)</script></svg>");
		// Symlink pointing outside workspace must be skipped.
		const outside = path.join(dir, "outside.png");
		writeFileSync(outside, VALID_PNG);
		symlinkSync(outside, path.join(workspace, "link.png"));

		// Real workspace chart + video + active run folder image.
		writeFileSync(path.join(workspace, "chart.png"), VALID_PNG);
		writeFileSync(path.join(workspace, "demo.mp4"), VALID_MP4);
		writeFileSync(path.join(runs, "r1", "j1", "run-chart.png"), VALID_PNG);

		const after = await snapshotWorkspaceMedia(roots);
		const media = await diffWorkspaceMedia(before, after, roots);
		const paths = media.map((m) => m.path).sort();
		assert.deepEqual(paths, ["chart.png", "demo.mp4", "runs/r1/j1/run-chart.png"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("bash creating PNG and MP4 in workspace surfaces EntryDto.images across SQLite restart; failed bash attaches nothing", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-ws-media-e2e-"));
	const openReal = async () => {
		const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
		const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
		models.setProvider(faux.provider);
		const bot = await openBotHarness({
			models,
			dataDir,
			model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
			sandbox: false,
		});
		return { bot, faux };
	};

	try {
		const pngB64 = VALID_PNG.toString("base64");
		const mp4B64 = VALID_MP4.toString("base64");
		let convId: Awaited<ReturnType<typeof openReal>>["bot"]["initialPrimary"]["conversation"]["id"];

		// 1. Run bash creating real PNG + MP4 + fake SVG-as-PNG, then a failing bash creating another PNG.
		{
			const { bot, faux } = await openReal();
			try {
				const conv = bot.initialPrimary.conversation;
				convId = conv.id;
				faux.setResponses([
					() =>
						fauxAssistantMessage(
							[
								fauxToolCall("bash", {
									command: [
										`printf '%s' '${pngB64}' | base64 -d > chart.png`,
										`printf '%s' '${mp4B64}' | base64 -d > demo.mp4`,
										`printf '<svg></svg>' > fake.png`,
									].join(" && "),
								}),
							],
							{ stopReason: "toolUse" },
						),
					() => fauxAssistantMessage("Created chart.png and demo.mp4"),
				]);
				const r1 = await (
					await conv.submit({ type: "input", content: "make media", requestId: "wm:1" }, ctx)
				).wait(ctx);
				assert.equal(r1.status, "done");

				// Failed bash command must attach nothing even if it wrote a PNG before exiting non-zero.
				faux.setResponses([
					() =>
						fauxAssistantMessage(
							[
								fauxToolCall("bash", {
									command: `printf '%s' '${pngB64}' | base64 -d > failed.png && exit 1`,
								}),
							],
							{ stopReason: "toolUse" },
						),
					() => fauxAssistantMessage("failed"),
				]);
				const r2 = await (
					await conv.submit({ type: "input", content: "fail media", requestId: "wm:2" }, ctx)
				).wait(ctx);
				assert.equal(r2.status, "done");
			} finally {
				await bot.close();
			}
		}

		// 2. Restart over the same SQLite file and verify EntryDto.images projection.
		{
			const { bot } = await openReal();
			try {
				const conv = await bot.harness.conversation(convId, ctx);
				assert.ok(conv);
				const page = await conv.entries({ order: "ascending" }, 100, undefined, ctx);
				const toolDtos = page.items
					.map((entry) => entryDto(entry))
					.filter(
						(dto): dto is Extract<EntryDto, { kind: "tool" }> =>
							dto?.kind === "tool" && dto.name === "bash",
					);
				assert.equal(toolDtos.length, 2);
				const okImages = toolDtos[0]?.images ?? [];
				assert.deepEqual(okImages.map((img) => img.path).sort(), ["chart.png", "demo.mp4"]);
				assert.equal(toolDtos[1]?.images, undefined, "failed bash must not project workspaceMedia");
			} finally {
				await bot.close();
			}
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
