// Temp directories for tests, removed when the test process exits (node --test runs each file in its own process).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const made = [];
process.on("exit", () => {
	for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
export function tmpDir(prefix) {
	const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	made.push(d);
	return d;
}

/**
 * Points HOME and USERPROFILE at a temp dir and returns it: os.homedir() reads USERPROFILE on
 * Windows and HOME on POSIX, so both are set. An extension that keeps state under ~ (the task session
 * store in ~/.xiegent/task-sessions, for one) then writes there instead of the real home. Call it at the
 * top of a test file, before the extension is imported and before its factory runs; `dir` overrides the
 * home, for a test whose own temp root has to stay under ~.
 */
export function tmpHome(prefix, dir = tmpDir(prefix)) {
	process.env.HOME = dir;
	process.env.USERPROFILE = dir;
	return dir;
}
