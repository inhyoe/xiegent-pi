// Cross-process lock stress: run N node processes that begin their work at the same instant.
// Both lock stress tests (the memory store lock and the task session index lock) drive their
// writer script through this, so the start gun and the child protocol live in one place.
//
// `moduleSource` is a full ESM module; the helper writes it to a temp .mjs file and prepends a
// busy-wait for the go file, so a child that was spawned early does not start its writes before
// the last child exists. Every child gets the same argv layout: `...args`, then its own index,
// then the go file path (the last argv entry, which is also what the injected wait reads).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Only the flags that make a plain node child able to import the .ts sources the same way the test
// runner does; anything else in execArgv belongs to the runner (its snapshot, trace and heap flags
// are not meant for a child process).
const TS_FLAGS = ["--experimental-strip-types", "--experimental-transform-types", "--no-warnings"];
// How long the cleanup path waits for a killed child to report its end before rethrowing anyway.
const CLEANUP_WAIT_MS = 3000;

/**
 * The start gun, prepended to the writer module. It is a block, so `goFile` and `existsSync` are
 * block-scoped and cannot collide with anything the writer declares; `node:fs` is imported inside
 * the block for the same reason (the writer must not have to import it for the wait to work).
 */
const WAIT_FOR_GO = [
	"// injected by tests/helpers/lock-stress.mjs: wait for the go file, so every child starts together",
	"{",
	"\tconst goFile = process.argv[process.argv.length - 1];",
	'\tconst { existsSync } = await import("node:fs");',
	"\twhile (!existsSync(goFile)) await new Promise((resolve) => setTimeout(resolve, 2));",
	"}",
	"",
].join("\n");

/**
 * Spawns `count` children of `moduleSource` at once and fires the start gun once they all exist.
 * Resolves to one `{ code, stdout, stderr, index, error, timedOut }` per child, in spawn order;
 * `code` is null for a child killed after `timeoutMs` (or one that could not be spawned, which then
 * carries `error`). The temp module and the go file are removed afterwards. Any failure between the
 * first spawn and the last child's end kills every child, waits for them, and rethrows, so a caller
 * that never got results is not leaving processes behind.
 *
 * `writeGo(goFile, pids)` replaces the go-file write: the self-test injects a failure there to show
 * the cleanup path.
 */
export async function runWriters({ count, moduleSource, args = [], timeoutMs = 20_000, writeGo }) {
	if (!Number.isInteger(count) || count < 1) throw new Error(`count must be a positive integer, got ${count}`);
	if (typeof moduleSource !== "string" || !moduleSource.trim()) throw new Error("moduleSource must be a non-empty module");
	if (writeGo !== undefined && typeof writeGo !== "function") throw new Error("writeGo must be a function when given");
	// realpath, not the mkdtemp path: on macOS it is /var/... which resolves under /private/var.
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xlock-stress-")));
	const moduleFile = path.join(dir, "writer.mjs");
	const goFile = path.join(dir, "go");
	const execArgv = process.execArgv.filter((flag) => TS_FLAGS.includes(flag));
	const children = [];
	/** The one way out of a failed spawn phase: no child outlives it. */
	const killAll = () => {
		for (const c of children) {
			c.killed = true;
			try {
				c.child.kill("SIGKILL");
			} catch {
				/* already gone */
			}
		}
	};
	let timer;
	try {
		fs.writeFileSync(moduleFile, WAIT_FOR_GO + moduleSource);
		// Armed before the go file: a child spawned from here on has a bounded life whatever throws next.
		timer = setTimeout(killAll, timeoutMs);
		for (let index = 0; index < count; index++) children.push(spawnChild(execArgv, moduleFile, args, goFile, index));
		if (writeGo) writeGo(goFile, children.map((c) => c.pid));
		else fs.writeFileSync(goFile, ""); // every child is spawned: fire
		const settled = await Promise.all(children.map((c) => c.done));
		return settled.map(({ code, stdout, stderr, index, error }, i) => ({
			code,
			stdout,
			stderr,
			index,
			error,
			timedOut: children[i].killed && code === null,
		}));
	} catch (e) {
		killAll();
		await Promise.all(children.map((c) => c.closedWithin(CLEANUP_WAIT_MS)));
		throw e;
	} finally {
		clearTimeout(timer);
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/** One spawned writer: its pid, `done` (the full result) and a bounded wait for its end. */
function spawnChild(execArgv, moduleFile, args, goFile, index) {
	const child = spawn(process.execPath, [...execArgv, moduleFile, ...args.map(String), String(index), goFile], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	let spawnError;
	// A failed spawn still hands back the pipe objects on some platforms; null-guard the wiring.
	child.stdout?.setEncoding("utf8");
	child.stdout?.on("data", (chunk) => {
		stdout += chunk;
	});
	child.stderr?.setEncoding("utf8");
	child.stderr?.on("data", (chunk) => {
		stderr += chunk;
	});
	// "close", not "exit": it fires after the pipes drained, so the last line is complete. A spawn
	// error (ENOENT, EACCES) arrives as an event, so it is recorded in this child's result: without a
	// listener it would throw in the test process and hide every other child's output.
	const done = new Promise((resolve) => {
		child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr, index, error: spawnError }));
		child.on("error", (e) => {
			spawnError = e;
			resolve({ code: null, signal: null, stdout, stderr, index, error: e });
		});
	});
	return {
		child,
		pid: child.pid,
		killed: false,
		done,
		closedWithin: (ms) => Promise.race([done, new Promise((resolve) => setTimeout(resolve, ms))]),
	};
}

/** The child protocol's one machine-readable line: the last non-empty stdout line, parsed as JSON. */
export function lastJson(result) {
	const lines = result.stdout.split("\n").filter((line) => line.trim());
	const last = lines.at(-1);
	try {
		if (last === undefined) throw new Error("empty stdout");
		return JSON.parse(last);
	} catch (e) {
		throw new Error(
			`child ${result.index} has no JSON on its last stdout line (code ${result.code}, ${e instanceof Error ? e.message : String(e)}): stdout=${JSON.stringify(result.stdout)} stderr=${JSON.stringify(result.stderr)}`,
		);
	}
}
