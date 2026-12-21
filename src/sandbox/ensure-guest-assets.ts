// Ensures the Gondolin guest VM image is downloaded locally during `scripts/install.sh` (M11),
// using `@earendil-works/gondolin`'s `hasGuestAssets` / `ensureGuestAssets` / `getAssetDirectory` APIs.
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	ensureGuestAssets,
	type GuestAssets,
	getAssetDirectory,
	hasGuestAssets,
} from "@earendil-works/gondolin";

import { ensurePinnedPotImage, inspectActiveGuestImage } from "./pot-image.ts";

/** Injectable dependencies for testing `ensureGuestAssetsCli` without network access. */
export type EnsureGuestDeps = {
	sandboxEnv?: string;
	guestDir?: string;
	potVmImageDir?: string;
	hasGuestAssets: () => boolean;
	ensureGuestAssets: () => Promise<GuestAssets>;
	getAssetDirectory: () => string;
	hasCustomImage?: () => Promise<{ imagePath: string; buildId?: string } | undefined>;
	ensureCustomImage?: () => Promise<
		{ imagePath: string; buildId: string; downloaded: boolean } | undefined
	>;
};

function defaultEnsureGuestDeps(out: (line: string) => void): EnsureGuestDeps {
	return {
		sandboxEnv: process.env.PI_BOT_SANDBOX,
		guestDir: process.env.GONDOLIN_GUEST_DIR,
		potVmImageDir: process.env.POT_VM_IMAGE_DIR,
		hasGuestAssets,
		ensureGuestAssets,
		getAssetDirectory,
		ensureCustomImage: () => ensurePinnedPotImage({ onStatus: out }),
	};
}

/** Ensures a verified Pot custom image or stock Gondolin guest VM image is present, falling back to stock if custom download fails. */
export async function ensureGuestAssetsCli(
	deps?: EnsureGuestDeps,
	out: (line: string) => void = (line) => console.log(line),
	err: (line: string) => void = (line) => console.error(line),
): Promise<number> {
	const resolved = deps ?? defaultEnsureGuestDeps(out);
	const guestDir = resolved.guestDir?.trim() || undefined;
	if (resolved.sandboxEnv === "off") {
		out("Skipping guest VM image download (PI_BOT_SANDBOX=off).");
		return 0;
	}
	if (!guestDir) {
		const checkCustom =
			resolved.hasCustomImage ??
			(async () => {
				const customEnv: NodeJS.ProcessEnv = { ...process.env };
				if (guestDir === undefined) delete customEnv.GONDOLIN_GUEST_DIR;
				else customEnv.GONDOLIN_GUEST_DIR = guestDir;
				if (resolved.potVmImageDir === undefined) delete customEnv.POT_VM_IMAGE_DIR;
				else customEnv.POT_VM_IMAGE_DIR = resolved.potVmImageDir;
				const active = await inspectActiveGuestImage({ env: customEnv });
				return active?.source === "pot-custom"
					? { imagePath: active.imagePath, buildId: active.buildId }
					: undefined;
			});
		const custom = await checkCustom();
		if (custom) {
			out(
				`Pot custom VM image already present at ${custom.imagePath}${custom.buildId ? ` (${custom.buildId})` : ""}.`,
			);
			return 0;
		}
		if (resolved.potVmImageDir?.trim()) {
			throw new Error(
				`POT_VM_IMAGE_DIR (${resolved.potVmImageDir}) does not hold a valid guest image`,
			);
		}
		if (resolved.ensureCustomImage) {
			try {
				const fetched = await resolved.ensureCustomImage();
				if (fetched) {
					out(`Pot custom VM image ready at ${fetched.imagePath} (${fetched.buildId}).`);
					return 0;
				}
			} catch (error) {
				err(
					`Warning: failed to download Pot custom VM image (${error instanceof Error ? error.message : String(error)}); falling back to stock Gondolin image.`,
				);
			}
		}
	}
	if (resolved.hasGuestAssets()) {
		out(`Gondolin guest VM image already present at ${resolved.getAssetDirectory()}.`);
		return 0;
	}
	// gondolin only loads from GONDOLIN_GUEST_DIR and never downloads into it.
	if (guestDir)
		throw new Error(`GONDOLIN_GUEST_DIR (${guestDir}) does not hold a complete guest image`);
	const targetDir = resolved.getAssetDirectory();
	out(`Downloading Gondolin guest VM image (~330 MB) to ${targetDir}...`);
	const assets = await resolved.ensureGuestAssets();
	out(`Gondolin guest VM image ready at ${path.dirname(assets.rootfsPath)}.`);
	return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		process.exitCode = await ensureGuestAssetsCli();
	} catch (error) {
		console.error(
			`Error: failed to fetch Gondolin guest VM image: ${error instanceof Error ? error.message : String(error)}`,
		);
		process.exitCode = 1;
	}
}
