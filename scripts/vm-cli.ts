// CLI entry for `pot vm status` and `pot vm reset <slug>|--all` (PR A, 2026-12-09).
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	currentBaseImageStamp,
	listVmDisks,
	resetAllVmDisks,
	resetVmDisk,
} from "../src/sandbox/vm-disk.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function printHelp(): void {
	console.log(`Usage:
  pot vm status [--data <dir>]
  pot vm reset <slug> [--data <dir>]
  pot vm reset --all [--data <dir>]

Inspect or reset per-bot Gondolin VM rootfs disks (<dataDir>/state/vm/<slug>.raw).
Resetting a VM disk removes only the Linux rootfs image (recreated on next bot tool use)
and preserves workspace files, job/routine outputs (*.raw.runs/), chat history, and memory.

Options:
  --data <dir>   Pot data directory (default: $PI_BOT_DATA or <repo>/data)
  --all          Reset all bot VM disks (requires Pot to be stopped)
  --help, -h     Show this help message`);
}

function formatMiB(bytes: number): string {
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

async function main(): Promise<number> {
	const args = process.argv.slice(2);
	const sub = args[0];
	if (!sub || sub === "--help" || sub === "-h") {
		printHelp();
		return 0;
	}
	if (sub !== "status" && sub !== "reset") {
		console.error(`Unknown subcommand for 'pot vm': ${sub}`);
		printHelp();
		return 1;
	}

	let dataDir = path.resolve(process.env.PI_BOT_DATA || path.join(REPO_ROOT, "data"));
	let targetSlug: string | undefined;
	let all = false;

	for (let i = 1; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === undefined) continue;
		if (arg === "--help" || arg === "-h") {
			printHelp();
			return 0;
		}
		if (arg === "--data") {
			const next = args[i + 1];
			if (!next) {
				console.error("Missing value for --data");
				return 1;
			}
			dataDir = path.resolve(next);
			i += 1;
		} else if (arg === "--all" && sub === "reset") {
			all = true;
		} else if (arg.startsWith("-")) {
			console.error(`Unknown option for 'pot vm ${sub}': ${arg}`);
			return 1;
		} else if (sub === "reset" && !targetSlug) {
			targetSlug = arg;
		} else {
			console.error(`Unexpected extra argument: ${arg}`);
			return 1;
		}
	}

	if (sub === "status") {
		const current = await currentBaseImageStamp();
		const imageLine = current
			? `${current.assetVersion}${current.imageSource ? ` · ${current.imageSource}` : ""}${current.buildId ? ` · ${current.buildId}` : ""}`
			: "not installed";
		console.log(`Base image: ${imageLine}`);
		const disks = listVmDisks(dataDir, current);
		if (disks.length === 0) {
			console.log("VM disks:   none");
			return 0;
		}
		for (const entry of disks) {
			const state = entry.state;
			const runLabel = state.status !== "missing" && state.running ? "running" : "stopped";
			const detail =
				state.status === "stale"
					? `stale (${state.reason})`
					: state.status === "current"
						? `current (${state.meta.assetVersion})`
						: state.status;
			console.log(`  ${entry.slug}: ${formatMiB(entry.sizeBytes)} · ${detail} · ${runLabel}`);
		}
		return 0;
	}

	if (all && targetSlug) {
		console.error("Specify either a bot slug or --all, not both.");
		return 1;
	}
	if (!all && !targetSlug) {
		console.error("Missing bot slug. Usage: pot vm reset <slug> or pot vm reset --all");
		return 1;
	}

	if (all) {
		const results = await resetAllVmDisks(dataDir);
		if (results.length === 0) {
			console.log("No VM disks found to reset.");
			return 0;
		}
		for (const res of results) {
			console.log(`Reset VM disk: ${res.slug} (${res.diskPath})`);
		}
		console.log("Workspace files, job outputs, chat history, and memory were preserved.");
		return 0;
	}

	const res = await resetVmDisk(dataDir, targetSlug as string);
	if (!res.removed) {
		console.log(`No VM disk found for "${res.slug}".`);
		return 0;
	}
	console.log(`Reset VM disk: ${res.slug} (${res.diskPath})`);
	console.log("Workspace files, job outputs, chat history, and memory were preserved.");
	return 0;
}

main()
	.then((code) => {
		process.exitCode = code;
	})
	.catch((error: unknown) => {
		console.error(`pot vm: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	});
