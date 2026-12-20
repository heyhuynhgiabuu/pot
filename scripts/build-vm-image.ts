// Reproducible builder for Pot's custom Alpine VM image (`pot-alpine`, Slice 1c).
// Usage: node scripts/build-vm-image.ts [--arch aarch64|x86_64] [--output <dir>] [--docker] [--install]
import { cpSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	type Architecture,
	buildAssets,
	getDefaultArch,
	verifyAssets,
} from "@earendil-works/gondolin";
import {
	buildPotImageConfig,
	getPotImageInstallDir,
	POT_IMAGE_NAME,
} from "../src/sandbox/pot-image.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function printHelp(): void {
	console.log(`Usage:
  node scripts/build-vm-image.ts [options]

Build Pot's custom Alpine guest VM image (${POT_IMAGE_NAME}) with ffmpeg, poppler-utils,
font-dejavu, git, ripgrep, jq, sqlite, zip, unzip, and file.

Options:
  --arch <arch>     Target arch: aarch64 or x86_64 (default: host arch)
  --output <dir>    Output directory (default: <repo>/dist/vm-image-<arch>)
  --docker          Force container build via Docker/Podman (required on macOS)
  --install         Install verified image into $POT_VM_IMAGE_DIR or <cache>/current
  --help, -h        Show this help message`);
}

/** Atomically install a verified guest image directory into `target` (`$POT_VM_IMAGE_DIR` or `<cache>/current`). */
export function installGuestImage(
	sourceDir: string,
	target: string,
	verify: (dir: string) => boolean = verifyAssets,
): void {
	const parent = path.dirname(target);
	const base = path.basename(target);
	const staging = path.join(parent, `.${base}.tmp-${process.pid}`);
	const previous = path.join(parent, `.${base}.prev-${process.pid}`);
	mkdirSync(parent, { recursive: true });
	if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
	try {
		cpSync(sourceDir, staging, { recursive: true, preserveTimestamps: true });
		if (!verify(staging)) {
			throw new Error("Staged image failed verification before install");
		}
		if (existsSync(previous)) rmSync(previous, { recursive: true, force: true });
		if (existsSync(target)) renameSync(target, previous);
		try {
			renameSync(staging, target);
		} catch (error) {
			if (existsSync(previous) && !existsSync(target)) renameSync(previous, target);
			throw error;
		}
		if (existsSync(previous)) rmSync(previous, { recursive: true, force: true });
	} finally {
		if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
	}
}

async function main(): Promise<number> {
	const args = process.argv.slice(2);
	let arch: Architecture = getDefaultArch();
	let outputDir: string | undefined;
	let useDocker = process.platform === "darwin";
	let install = false;

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--help" || arg === "-h") {
			printHelp();
			return 0;
		}
		if (arg === "--arch") {
			const next = args[++i];
			if (next !== "aarch64" && next !== "x86_64") {
				throw new Error(`Invalid --arch value: ${String(next)} (expected aarch64 or x86_64)`);
			}
			arch = next;
		} else if (arg === "--output") {
			const next = args[++i];
			if (!next) throw new Error("Missing value for --output");
			outputDir = path.resolve(next);
		} else if (arg === "--docker") {
			useDocker = true;
		} else if (arg === "--install") {
			install = true;
		} else {
			throw new Error(`Unknown option: ${String(arg)}`);
		}
	}

	const out = outputDir ?? path.join(REPO_ROOT, "dist", `vm-image-${arch}`);
	mkdirSync(out, { recursive: true });
	const config = buildPotImageConfig(arch, { container: useDocker });
	console.log(`Building ${POT_IMAGE_NAME} for ${arch} -> ${out}`);
	const result = await buildAssets(config, { outputDir: out, verbose: true });
	if (!verifyAssets(out)) {
		throw new Error(`Built assets in ${out} failed manifest checksum verification`);
	}
	console.log(`Verified ${POT_IMAGE_NAME}: buildId=${result.manifest.buildId ?? "unknown"}`);
	console.log(`rootfs sha256=${result.manifest.checksums.rootfs}`);

	if (install) {
		const target = getPotImageInstallDir();
		installGuestImage(out, target);
		console.log(`Installed custom image to ${target}`);
	}

	return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main()
		.then((code) => {
			process.exitCode = code;
		})
		.catch((error: unknown) => {
			console.error(`build-vm-image: ${error instanceof Error ? error.message : String(error)}`);
			process.exitCode = 1;
		});
}
