import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const defaultRoot = () => path.join(os.homedir(), ".xiegent", "agy-clones");
export type Failure = { ok: false; reason: string };
export type Lock = { ok: true; release(): void };
export const failure = (err: unknown): Failure => ({ ok: false, reason: err instanceof Error ? err.message : String(err) });

export function checkTaskId(id: string) {
	if (typeof id !== "string" || !/^[a-z\d][a-z\d._-]*$/i.test(id) || id.includes("..") || id.endsWith(".") || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(id)) {
		throw new Error("invalid taskId");
	}
}

export function checkDirectory(dir: string) {
	const st = fs.lstatSync(dir);
	if (!st.isDirectory() || path.relative(dir, fs.realpathSync.native(dir))) throw new Error(`not a real directory: ${dir}`);
	if (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o022))) throw new Error(`not a host-controlled directory: ${dir}`);
}

/** Where the lock of one task's clone lives. */
export const cloneLockFile = (root: string, repoId: string, taskId: string): string => path.join(root, repoId, `.${taskId}.lock`);

/** The exclusive file is outside the clone. Never infer permission to steal it from PID or age. */
export async function acquireCloneLock({ root = defaultRoot(), repoId, taskId }: {
	root?: string; repoId: string; taskId: string;
}): Promise<Lock | Failure> {
	try {
		checkTaskId(taskId);
		if (typeof repoId !== "string" || !/^[a-f0-9]{16}$/.test(repoId)) throw new Error("invalid repoId");
		root = path.resolve(root);
		let ancestor = root;
		while (path.dirname(ancestor) !== ancestor && !fs.lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = path.dirname(ancestor);
		if (path.relative(ancestor, fs.realpathSync.native(ancestor))) throw new Error("linked clone management path");
		const parent = path.join(root, repoId);
		await fs.promises.mkdir(root, { mode: 0o700, recursive: true });
		checkDirectory(root);
		await fs.promises.mkdir(parent, { mode: 0o700, recursive: true });
		checkDirectory(parent);
		const file = cloneLockFile(root, repoId, taskId);
		try {
			await fs.promises.writeFile(file, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
		} catch (err) {
			if (err instanceof Error && "code" in err && err.code === "EEXIST") return { ok: false, reason: "busy" };
			throw err;
		}
		let held = true;
		return { ok: true, release() {
			if (held) fs.unlinkSync(file);
			held = false;
		} };
	} catch (err) { return failure(err); }
}
