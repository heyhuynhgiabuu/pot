// Jobs S5 output storage. Gondolin vfs/provider.d.ts hooks cover open flags and mutations through retained file handles.
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { RealFSProvider, SandboxVfsProvider, type VfsHookContext } from "@earendil-works/gondolin";

const JOB = /^j[1-9][0-9]{0,14}$/;
const ROUTINE = /^r[1-9][0-9]{0,14}$/;
/** Name of the run output mount within the workspace. */
export const RUNS_MOUNT = "runs";
const GUEST_ROOT = `/workspace/${RUNS_MOUNT}`;
const KEEP_ROUTINE_RUNS = 20;
const KEEP_STANDALONE_JOBS = 50;

/** The managed backing directory is outside the writable workspace provider. */
export function runStorage(disk: string): string {
	return `${disk}.runs`;
}

/** The mounted files only. The writable-run marker stays outside the mount. */
export function runFiles(storage: string): string {
	return path.join(storage, "files");
}

function key(group: string, run: string): string {
	if ((!JOB.test(group) && !ROUTINE.test(group)) || !JOB.test(run))
		throw new Error("Invalid run folder id.");
	return `${group}/${run}`;
}

/** The working directory for a validated job or routine run. */
export function runDirectory(
	storage: string,
	group: string,
	run: string,
	sandbox: boolean,
): string {
	return path.join(sandbox ? GUEST_ROOT : runFiles(storage), key(group, run));
}

function directory(dir: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (!lstatSync(dir).isDirectory()) throw new Error("Run folder must be a directory.");
}

function active(storage: string): string {
	try {
		return readFileSync(path.join(storage, "active"), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw error;
	}
}

/** The active `<group>/<run>` key for a bot's run storage, or `""` when no run folder is writable. */
export function activeRunKey(storage: string): string {
	return active(storage).trim();
}

/** Create and select a run directory, returning the previous retained routine run if there is one. */
export function prepareRunFolder(storage: string, group: string, run: string): string | undefined {
	const selected = key(group, run);
	const root = runFiles(storage);
	const parent = path.join(root, group);
	for (const dir of [storage, root, parent, path.join(root, selected)]) directory(dir);
	const pointer = path.join(storage, "active");
	const next = `${pointer}.next`;
	writeFileSync(next, selected, { mode: 0o600 });
	renameSync(next, pointer);
	if (ROUTINE.test(group)) return prune(parent, run, KEEP_ROUTINE_RUNS);
	prune(root, group, KEEP_STANDALONE_JOBS);
	return undefined;
}

function prune(parent: string, current: string, keep: number): string | undefined {
	const older = readdirSync(parent, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && JOB.test(entry.name) && entry.name !== current)
		.map((entry) => entry.name)
		.sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)));
	for (const id of older.slice(keep - 1))
		rmSync(path.join(parent, id), { recursive: true, force: true });
	return older[0];
}

/** Revoke writes when the selected run settles. An older task cannot seal a newer run. */
export function sealRunFolder(storage: string, group: string, run: string): void {
	if (active(storage) === key(group, run)) rmSync(path.join(storage, "active"), { force: true });
}

const PATH_WRITES = new Set([
	"write",
	"writeFile",
	"truncate",
	"mkdir",
	"rmdir",
	"unlink",
	"chmod",
]);

function readonlyError() {
	return Object.assign(new Error("Run output is read-only."), {
		code: "EROFS",
		errno: -constants.errno.EROFS,
	});
}

/** Mount at /workspace/runs. Only descendants of the selected run can be changed. */
export function runFoldersProvider(storage: string): SandboxVfsProvider {
	const files = runFiles(storage);
	directory(storage);
	directory(files);
	// The two mounts have separate backing trees. Refusing links here keeps the pathname policy valid even
	// when a guest renames a directory concurrently. The hooks also check existing open handles on writes.
	class RunFiles extends RealFSProvider {
		override symlink = async (): Promise<void> => {
			throw readonlyError();
		};
		override symlinkSync = (): void => {
			throw readonlyError();
		};
	}
	return new SandboxVfsProvider(new RunFiles(files), {
		before: ({ op, path: file, oldPath, newPath, flags }: VfsHookContext) => {
			const moving = op === "rename" || op === "link";
			if (op === "link") throw readonlyError();
			if (!moving && !PATH_WRITES.has(op) && (op !== "open" || flags === "r")) return;
			const selected = active(storage);
			const writable = (name: string | undefined) =>
				selected !== "" &&
				name !== undefined &&
				path.posix.normalize(`/${name}`).replace(/\/+$/u, "").startsWith(`/${selected}/`);
			if (moving ? !writable(oldPath) || !writable(newPath) : !writable(file))
				throw readonlyError();
		},
	});
}
