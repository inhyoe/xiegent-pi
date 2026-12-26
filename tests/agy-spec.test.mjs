// agy worker spec length (issue #102, extensions/xiegent-ux/agy-spec): a pi lead's
// `orca orchestration worker-start --agent antigravity` must not paste more than 4,000 UTF-16 units
// (Orca preamble included) into the agy terminal. A long --spec-file becomes a short spec that points at
// the full text (kept byte for byte), a long inline --spec is blocked with the limit and the method, and
// every other agent is left alone. Seams are arguments (cwd, home, env, platform) and temp folders.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { resetOrcaWorker } from "../extensions/shared/orca-worker.ts";
import {
	AGY_OVERWRITE_KO,
	AGY_PASTE_HARD_LIMIT,
	AGY_PASTE_LIMIT,
	BASE_DRIFT_MEASURED,
	ORCA_PREAMBLE_MEASURED,
	SHORT_SPEC_LIMIT,
	AGY_SPEC_LIMIT,
	SPEC_MARKER,
	ORCA_PREAMBLE_RESERVE,
	checkAgyWorkerStart,
	findWorkerStarts,
	shortSpec,
	utf16Length,
} from "../extensions/xiegent-ux/agy-spec/limit.ts";
import { registerAgySpec } from "../extensions/xiegent-ux/agy-spec/index.ts";

const dirs = [];
afterEach(() => {
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
	resetOrcaWorker();
});

function tmp() {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "xg-agy-spec-"));
	dirs.push(d);
	return d;
}

const HEAD = "[xiegent-orca-worker] T3 시험 지시서\n\n## 목표\n- PDF를 5줄로 요약한다.\n- 하위 위임 금지.\n\n## 본문\n";

/** A spec of exactly `units` UTF-16 units, built from HEAD and a filler string. */
function specOf(units, filler = "가") {
	let s = HEAD;
	while (utf16Length(s) + utf16Length(filler) <= units) s += filler;
	while (utf16Length(s) < units) s += "a";
	assert.equal(utf16Length(s), units);
	return s;
}

function opts(cwd, extra = {}) {
	return { cwd, home: path.join(cwd, "home"), env: {}, platform: process.platform, ...extra };
}

function writeSpec(dir, text, name = "spec.md") {
	const p = path.join(dir, name);
	fs.writeFileSync(p, text);
	return p;
}

const fwd = (p) => p.replace(/\\/g, "/");
const start = (agent, specPath) => `orca orchestration worker-start --agent ${agent} --model gemini-4-neon-xhigh --worktree new-child --keep-open --task-title "t" --spec-file "${fwd(specPath)}" --json`;

test("the limit is 4,000 units less the measured preamble reserve", () => {
	assert.equal(AGY_PASTE_LIMIT, 4000);
	assert.equal(ORCA_PREAMBLE_RESERVE, 3200);
	assert.equal(AGY_SPEC_LIMIT, 800);
	assert.ok(ORCA_PREAMBLE_RESERVE + AGY_SPEC_LIMIT <= 4000);
});

test("length is counted in UTF-16 units: Korean is 1, a surrogate-pair emoji is 2", () => {
	assert.equal(utf16Length("가나다"), 3);
	assert.equal(utf16Length("😀"), 2);
	assert.equal(utf16Length("a가😀"), 4);
	assert.equal([..."a가😀"].length, 3, "code points differ from UTF-16 units");
});

for (const units of [AGY_SPEC_LIMIT - 1, AGY_SPEC_LIMIT]) {
	test(`an antigravity --spec-file of ${units} units (limit ${AGY_SPEC_LIMIT}) passes unchanged`, () => {
		const dir = tmp();
		const text = specOf(units);
		const p = writeSpec(dir, text);
		const before = fs.readFileSync(p);
		assert.deepEqual(checkAgyWorkerStart(start("antigravity", p), opts(dir)), { action: "pass" });
		assert.ok(fs.readFileSync(p).equals(before));
		assert.deepEqual(fs.readdirSync(dir), ["spec.md"]);
	});
}

for (const units of [AGY_SPEC_LIMIT + 1, AGY_PASTE_LIMIT - ORCA_PREAMBLE_RESERVE + 96, 4095, 4096, 4097, 9000]) {
	test(`an antigravity --spec-file of ${units} units is swapped for a short spec that points at the full text`, () => {
		const dir = tmp();
		const text = specOf(units);
		const p = writeSpec(dir, text);
		const original = fs.readFileSync(p);
		const v = checkAgyWorkerStart(start("antigravity", p), opts(dir));
		assert.equal(v.action, "rewrote");
		assert.equal(v.units, units);
		const full = path.join(dir, "spec.full.md");
		assert.equal(v.fullPath, full);
		assert.ok(fs.readFileSync(full).equals(original), "the full file holds the original bytes");
		const short = fs.readFileSync(p, "utf8");
		assert.ok(utf16Length(short) <= AGY_SPEC_LIMIT, `short spec is ${utf16Length(short)} units`);
		assert.ok(utf16Length(short) + ORCA_PREAMBLE_RESERVE <= AGY_PASTE_LIMIT);
		assert.ok(short.startsWith("[xiegent-orca-worker] T3 시험 지시서\n"), "line 1 keeps the marker");
		assert.ok(short.includes(fwd(full)), "short spec names the full file");
		assert.match(short, /Read & follow this file in full first/);
		assert.match(short, /PDF를 5줄로 요약한다/, "goal lines are kept");
		assert.match(short, /하위 위임 금지/);
		// Running the same start again (the short spec now) passes.
		assert.deepEqual(checkAgyWorkerStart(start("antigravity", p), opts(dir)), { action: "pass" });
	});
}

test("a Korean spec under the unit limit passes although its UTF-8 bytes are far over it", () => {
	const dir = tmp();
	const text = specOf(AGY_SPEC_LIMIT, "한");
	assert.ok(Buffer.byteLength(text) > 2 * AGY_SPEC_LIMIT);
	const p = writeSpec(dir, text);
	assert.equal(checkAgyWorkerStart(start("antigravity", p), opts(dir)).action, "pass");
});

test("an emoji spec whose code points fit but whose UTF-16 units do not is swapped", () => {
	const dir = tmp();
	let text = specOf(AGY_SPEC_LIMIT - 1);
	text += "😀"; // +2 units, +1 code point
	assert.equal(utf16Length(text), AGY_SPEC_LIMIT + 1);
	assert.ok([...text].length <= AGY_SPEC_LIMIT);
	const p = writeSpec(dir, text);
	const original = fs.readFileSync(p);
	assert.equal(checkAgyWorkerStart(start("antigravity", p), opts(dir)).action, "rewrote");
	assert.ok(fs.readFileSync(path.join(dir, "spec.full.md")).equals(original));
});

test("an emoji spec of exactly the limit in units passes", () => {
	const dir = tmp();
	let text = specOf(AGY_SPEC_LIMIT - 2);
	text += "😀";
	assert.equal(utf16Length(text), AGY_SPEC_LIMIT);
	const p = writeSpec(dir, text);
	assert.equal(checkAgyWorkerStart(start("antigravity", p), opts(dir)).action, "pass");
});

for (const agent of ["claude", "pi", "codex"]) {
	test(`--agent ${agent} with a long spec is never touched`, () => {
		const dir = tmp();
		const p = writeSpec(dir, specOf(6000));
		const before = fs.readFileSync(p);
		assert.deepEqual(checkAgyWorkerStart(start(agent, p), opts(dir)), { action: "pass" });
		assert.deepEqual(checkAgyWorkerStart(`orca orchestration worker-start --agent ${agent} --spec "${"x".repeat(5000)}"`, opts(dir)), { action: "pass" });
		assert.ok(fs.readFileSync(p).equals(before));
		assert.deepEqual(fs.readdirSync(dir), ["spec.md"]);
	});
}

test("a long inline --spec for antigravity is blocked, and the reason gives the limit and the method", () => {
	const dir = tmp();
	const v = checkAgyWorkerStart(`orca orchestration worker-start --agent antigravity --spec "${"가".repeat(AGY_SPEC_LIMIT + 1)}" --json`, opts(dir));
	assert.equal(v.action, "block");
	assert.match(v.reason, /^\[xiegent-agy-spec\]/);
	assert.match(v.reason, new RegExp(`${AGY_SPEC_LIMIT + 1} UTF-16`));
	assert.match(v.reason, /limit 800/);
	assert.match(v.reason, /4000/);
	assert.match(v.reason, /--spec-file/);
	assert.match(v.reason, /absolute path/);
	assert.match(v.reason, /read that file in full first/);
});

test("an inline --spec at the limit passes; one unit over is blocked", () => {
	const dir = tmp();
	const at = checkAgyWorkerStart(`orca orchestration worker-start --agent antigravity --spec "${"a".repeat(AGY_SPEC_LIMIT)}"`, opts(dir));
	assert.equal(at.action, "pass");
	const over = checkAgyWorkerStart(`orca orchestration worker-start --agent antigravity --spec "${"a".repeat(AGY_SPEC_LIMIT - 1)}😀"`, opts(dir));
	assert.equal(over.action, "block");
});

test("flag forms: --agent=antigravity, --spec-file=path, a quoted path with spaces, orca.exe, a cd before it", () => {
	const dir = path.join(tmp(), "with space");
	fs.mkdirSync(dir);
	const p = writeSpec(dir, specOf(1000));
	for (const cmd of [
		`orca orchestration worker-start --agent=antigravity --spec-file="${fwd(p)}"`,
		`cd /tmp && C:/x/orca.exe orchestration worker-start --spec-file '${fwd(p)}' --agent ANTIGRAVITY`,
	]) {
		fs.writeFileSync(p, specOf(1000));
		for (const f of fs.readdirSync(dir)) if (f !== "spec.md") fs.rmSync(path.join(dir, f));
		assert.equal(checkAgyWorkerStart(cmd, opts(dir)).action, "rewrote", cmd);
	}
});

test("a relative path, $VAR, ${VAR}, ~/ and a Git Bash /c/ path resolve through the arguments", () => {
	const dir = tmp();
	const home = path.join(dir, "home");
	fs.mkdirSync(home);
	const cases = [
		["spec.md", dir, (p) => `orca orchestration worker-start --agent antigravity --spec-file ${path.basename(p)}`, {}],
		["spec.md", dir, () => `orca orchestration worker-start --agent antigravity --spec-file "$SPECDIR/spec.md"`, { env: { SPECDIR: dir } }],
		["spec.md", dir, () => `orca orchestration worker-start --agent antigravity --spec-file "\${SPECDIR}/spec.md"`, { env: { SPECDIR: dir } }],
		["spec.md", home, () => `orca orchestration worker-start --agent antigravity --spec-file ~/spec.md`, { home }],
	];
	for (const [name, where, cmd, extra] of cases) {
		for (const f of fs.readdirSync(where)) if (f !== "home") fs.rmSync(path.join(where, f), { recursive: true });
		const p = writeSpec(where, specOf(900), name);
		assert.equal(checkAgyWorkerStart(cmd(p), opts(dir, extra)).action, "rewrote", cmd(p));
	}
	if (process.platform === "win32") {
		const p = writeSpec(dir, specOf(900), "git-bash.md");
		const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
		const gitBash = `/${m[1].toLowerCase()}/${fwd(m[2])}`;
		assert.equal(checkAgyWorkerStart(`orca orchestration worker-start --agent antigravity --spec-file ${gitBash}`, opts(dir, { platform: "win32" })).action, "rewrote");
	}
});

test("an antigravity path that cannot be read with certainty is blocked, not passed: unknown variable, stdin, missing file", () => {
	const dir = tmp();
	for (const cmd of [
		`orca orchestration worker-start --agent antigravity --spec-file "$NOPE/spec.md"`,
		"orca orchestration worker-start --agent antigravity --spec-file \"$(ls *.md)\"",
		`cat big.md | orca orchestration worker-start --agent antigravity --spec-file -`,
		`orca orchestration worker-start --agent antigravity --spec-file ${fwd(path.join(dir, "missing.md"))}`,
	]) {
		const v = checkAgyWorkerStart(cmd, opts(dir));
		assert.equal(v.action, "block", cmd);
		assert.match(v.reason, /limit 800/);
		assert.match(v.reason, /absolute path/);
	}
	// --task names an existing task: no spec text in this command.
	assert.deepEqual(checkAgyWorkerStart(`orca orchestration worker-start --agent antigravity --task task_123`, opts(dir)), { action: "pass" });
	// Other agents keep passing whatever the path.
	assert.deepEqual(checkAgyWorkerStart(`orca orchestration worker-start --agent claude --spec-file "$NOPE/spec.md"`, opts(dir)), { action: "pass" });
	assert.deepEqual(fs.readdirSync(dir), []);
});

test("data that only names the command is not a start", () => {
	const dir = tmp();
	const p = writeSpec(dir, specOf(2000));
	const before = fs.readFileSync(p);
	for (const cmd of [
		`echo orca orchestration worker-start --agent antigravity --spec-file ${fwd(p)}`,
		`git commit -m "orca orchestration worker-start --agent antigravity --spec-file ${fwd(p)}"`,
		`orca orchestration worker-list --agent antigravity --spec-file ${fwd(p)}`,
	]) {
		assert.deepEqual(checkAgyWorkerStart(cmd, opts(dir)), { action: "pass" }, cmd);
	}
	assert.ok(fs.readFileSync(p).equals(before));
	assert.deepEqual(findWorkerStarts("echo hi"), []);
});

test("an existing .full.md is never overwritten: the next free name is used", () => {
	const dir = tmp();
	fs.writeFileSync(path.join(dir, "spec.full.md"), "older full spec");
	const p = writeSpec(dir, specOf(1200));
	const original = fs.readFileSync(p);
	const v = checkAgyWorkerStart(start("antigravity", p), opts(dir));
	assert.equal(v.action, "rewrote");
	assert.equal(v.fullPath, path.join(dir, "spec.full-2.md"));
	assert.equal(fs.readFileSync(path.join(dir, "spec.full.md"), "utf8"), "older full spec");
	assert.ok(fs.readFileSync(v.fullPath).equals(original));
});

test("CRLF and a BOM in the original are kept byte for byte in the full file", () => {
	const dir = tmp();
	const text = "\uFEFF" + specOf(1500).replace(/\n/g, "\r\n");
	const p = writeSpec(dir, text);
	const original = fs.readFileSync(p);
	assert.equal(checkAgyWorkerStart(start("antigravity", p), opts(dir)).action, "rewrote");
	assert.ok(fs.readFileSync(path.join(dir, "spec.full.md")).equals(original));
	assert.ok(fs.readFileSync(p, "utf8").startsWith("[xiegent-orca-worker]"));
});

test("a failed write blocks with the limit and the method instead of starting a truncated worker", () => {
	const dir = tmp();
	const p = writeSpec(dir, specOf(1500));
	const v = checkAgyWorkerStart(start("antigravity", p), {
		...opts(dir),
		writeFile: () => {
			throw new Error("EACCES");
		},
	});
	assert.equal(v.action, "block");
	assert.match(v.reason, /EACCES/);
	assert.match(v.reason, /limit 800/);
	assert.match(v.reason, /--spec-file/);
});

test("shortSpec drops goal lines before going over the limit, and gives up when the path alone is too long", () => {
	const lines = ["[xiegent-orca-worker] t", "", "## 목표", ...Array.from({ length: 5 }, (_, i) => `${i}`.repeat(190))];
	const s = shortSpec(lines.join("\n"), "C:/tmp/spec.full.md", 600);
	assert.ok(s !== undefined && utf16Length(s) <= 600);
	assert.ok(s.includes("C:/tmp/spec.full.md"));
	assert.equal(shortSpec("t\nbody", `C:/${"p".repeat(900)}.md`), undefined);
	// No goal heading: the first body lines stand in.
	assert.match(shortSpec("[m] title\n\nfirst body line\n\n## other\nx", "C:/f.md"), /- first body line/);
});

// --- wiring (fake pi) ---

function fakePi() {
	const handlers = new Map();
	return {
		handlers,
		on(event, h) {
			const list = handlers.get(event) ?? [];
			list.push(h);
			handlers.set(event, list);
		},
	};
}

test("[#177] skip PATH discovery for reads, but recheck it for both shell tools", () => {
	const pi = fakePi();
	let probes = 0;
	let installed = false;
	registerAgySpec(pi, { env: { ORCA_PANE_KEY: "p1" }, orcaInstalled: () => (++probes, installed) });
	const [handler] = pi.handlers.get("tool_call");
	for (let i = 0; i < 200; i++) assert.equal(handler({ toolName: "read", input: { path: "a.ts" } }, {}), undefined);
	assert.equal(probes, 0);
	const command = `orca orchestration worker-start --agent antigravity --spec "${"x".repeat(900)}"`;
	assert.equal(handler({ toolName: "bash", input: { command } }, {}), undefined);
	installed = true;
	for (const toolName of ["bash", "bg_run"]) {
		assert.equal(handler({ toolName, input: { command } }, {})?.block, true);
	}
	assert.equal(probes, 3);
});

test("the lead's bash and bg_run calls are checked; a block comes back as a tool_call block", async () => {
	const dir = tmp();
	const pi = fakePi();
	const notes = [];
	registerAgySpec(pi, { env: { ORCA_PANE_KEY: "p1" }, home: path.join(dir, "home"), platform: process.platform, orcaInstalled: () => true });
	const [handler] = pi.handlers.get("tool_call");
	const ctx = { cwd: dir, ui: { notify: (m) => notes.push(m) } };

	const p = writeSpec(dir, specOf(2000));
	assert.equal(await handler({ toolName: "bash", input: { command: start("antigravity", p) } }, ctx), undefined);
	assert.ok(fs.existsSync(path.join(dir, "spec.full.md")));
	assert.match(notes[0], /spec\.full\.md/);

	const q = writeSpec(dir, specOf(2000), "bg.md");
	assert.equal(await handler({ toolName: "bg_run", input: { command: start("antigravity", q), cwd: dir } }, ctx), undefined);
	assert.ok(fs.existsSync(path.join(dir, "bg.full.md")));

	const blocked = await handler({ toolName: "bash", input: { command: `orca orchestration worker-start --agent antigravity --spec "${"x".repeat(900)}"` } }, ctx);
	assert.equal(blocked.block, true);
	assert.match(blocked.reason, /limit 800/);

	assert.equal(await handler({ toolName: "read", input: { path: p } }, ctx), undefined);
});

test("XIEGENT_AGY_SPEC=off and a task child register nothing; an Orca worker's call is left alone", async () => {
	for (const env of [{ XIEGENT_AGY_SPEC: "off" }, { PI_TASK_DEPTH: "1" }]) {
		const pi = fakePi();
		registerAgySpec(pi, { env });
		assert.equal(pi.handlers.size, 0, JSON.stringify(env));
	}
	const dir = tmp();
	const pi = fakePi();
	registerAgySpec(pi, { env: { ORCA_PANE_KEY: "p1", XIEGENT_ORCA_WORKER: "1" }, home: dir, orcaInstalled: () => true });
	const p = writeSpec(dir, specOf(2000));
	const before = fs.readFileSync(p);
	assert.equal(await pi.handlers.get("tool_call")[0]({ toolName: "bash", input: { command: start("antigravity", p) } }, { cwd: dir }), undefined);
	assert.ok(fs.readFileSync(p).equals(before));
});

test("inactive outside Orca (mode A) or when orca is not installed, while keeping handler registration count", async () => {
	const dir = tmp();
	const longInline = `orca orchestration worker-start --agent antigravity --spec "${"x".repeat(900)}"`;

	// Mode A (outside Orca), even if orca is installed -> handler registered, returns undefined, does not rewrite
	const piOutside = fakePi();
	registerAgySpec(piOutside, { env: {}, home: dir, orcaInstalled: () => true });
	assert.equal(piOutside.handlers.get("tool_call")?.length, 1);
	const p1 = writeSpec(dir, specOf(2000), "outside.md");
	const b1 = fs.readFileSync(p1);
	assert.equal(await piOutside.handlers.get("tool_call")[0]({ toolName: "bash", input: { command: start("antigravity", p1) } }, { cwd: dir }), undefined);
	assert.equal(await piOutside.handlers.get("tool_call")[0]({ toolName: "bash", input: { command: longInline } }, { cwd: dir }), undefined);
	assert.ok(fs.readFileSync(p1).equals(b1));

	// Mode B (inside Orca) but orca not installed -> handler registered, returns undefined, does not rewrite
	const piNoOrca = fakePi();
	registerAgySpec(piNoOrca, { env: { ORCA_PANE_KEY: "p1" }, home: dir, orcaInstalled: () => false });
	assert.equal(piNoOrca.handlers.get("tool_call")?.length, 1);
	const p2 = writeSpec(dir, specOf(2000), "nobin.md");
	const b2 = fs.readFileSync(p2);
	assert.equal(await piNoOrca.handlers.get("tool_call")[0]({ toolName: "bash", input: { command: start("antigravity", p2) } }, { cwd: dir }), undefined);
	assert.equal(await piNoOrca.handlers.get("tool_call")[0]({ toolName: "bash", input: { command: longInline } }, { cwd: dir }), undefined);
	assert.ok(fs.readFileSync(p2).equals(b2));

	// Mode B with default orcaInstalled and empty PATH -> inactive; with fake bin on PATH -> active
	const piEmptyPath = fakePi();
	registerAgySpec(piEmptyPath, { env: { ORCA_PANE_KEY: "p1", PATH: "" }, home: dir });
	assert.equal(await piEmptyPath.handlers.get("tool_call")[0]({ toolName: "bash", input: { command: longInline } }, { cwd: dir }), undefined);

	const binDir = tmp();
	const fakeBin = path.join(binDir, process.platform === "win32" ? "orca.exe" : "orca");
	fs.writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n");
	if (process.platform !== "win32") fs.chmodSync(fakeBin, 0o755);
	const piWithBin = fakePi();
	registerAgySpec(piWithBin, { env: { ORCA_PANE_KEY: "p1", PATH: binDir, PATHEXT: ".EXE;.CMD" }, home: dir });
	const blocked = await piWithBin.handlers.get("tool_call")[0]({ toolName: "bash", input: { command: longInline } }, { cwd: dir });
	assert.equal(blocked?.block, true);
});

test("the three-tier rule names the T3 limit and the file method", () => {
	const rule = fs.readFileSync(new URL("../config/three-tier-workers.md", import.meta.url), "utf8");
	assert.match(rule, /800 UTF-16 units/);
	assert.match(rule, /4,096/);
	assert.match(rule, /read that file first/);
});

// --- review reproductions (PR #103 review, security [1-H1]..[2-H4]) ---

const win = (p) => p.replace(/\//g, "\\");

test("[H1] a Windows backslash path in double quotes, and in --spec-file=\"...\", is read as bash reads it", () => {
	const root = tmp();
	const sub = path.join(root, "spec dir");
	fs.mkdirSync(sub);
	const specPath = path.join(sub, "long spec.md");
	for (const cmd of [
		`orca orchestration worker-start --agent antigravity --spec-file "${win(specPath)}"`,
		`orca orchestration worker-start --agent=antigravity --spec-file="${win(specPath)}"`,
		`"${win(path.join(root, "bin", "orca.exe"))}" orchestration worker-start --agent antigravity --spec-file "${win(specPath)}"`,
		`orca orchestration worker-start --agent antigravity --spec-file '${win(specPath)}'`,
	]) {
		for (const f of fs.readdirSync(sub)) fs.rmSync(path.join(sub, f));
		fs.writeFileSync(specPath, specOf(1500));
		const original = fs.readFileSync(specPath);
		const v = checkAgyWorkerStart(cmd, opts(root, { platform: "win32" }));
		if (process.platform === "win32") {
			assert.equal(v.action, "rewrote", cmd);
			assert.ok(fs.readFileSync(path.join(sub, "long spec.full.md")).equals(original), cmd);
			assert.ok(utf16Length(fs.readFileSync(specPath, "utf8")) <= AGY_SPEC_LIMIT, cmd);
		} else {
			// A backslash path does not exist on POSIX: it must be blocked, never passed silently.
			assert.equal(v.action, "block", cmd);
			assert.ok(fs.readFileSync(specPath).equals(original), cmd);
		}
	}
	// Inside double quotes only \$ \` \" \\ lose the backslash (bash rule).
	const [call] = findWorkerStarts('orca orchestration worker-start --agent antigravity --spec-file "C:\\a\\b \\$x \\" \\\\c.md"');
	assert.equal(call.specFile.text, 'C:\\a\\b $x " \\c.md');
});

test("[H2] every antigravity start in one call is judged: &&, newlines, & ... wait, and a later inline --spec", () => {
	const root = tmp();
	const p = (n) => path.join(root, `w${n}.md`);
	for (const n of [1, 2, 3, 4, 5]) fs.writeFileSync(p(n), specOf(1500));
	const originals = Object.fromEntries([1, 2, 3, 4].map((n) => [n, fs.readFileSync(p(n))]));

	const and = [1, 2].map((n) => `orca orchestration worker-start --agent antigravity --spec-file "${fwd(p(n))}"`).join(" && ");
	const vAnd = checkAgyWorkerStart(and, opts(root));
	assert.equal(vAnd.action, "rewrote");
	assert.deepEqual(vAnd.rewrites.map((r) => r.specPath), [p(1), p(2)]);
	for (const n of [1, 2]) {
		assert.ok(fs.readFileSync(path.join(root, `w${n}.full.md`)).equals(originals[n]));
		assert.ok(utf16Length(fs.readFileSync(p(n), "utf8")) <= AGY_SPEC_LIMIT);
	}

	const parallel = [
		`orca orchestration worker-start --environment local --spec-file "${fwd(p(3))}" --worktree new-child --name w3 --agent antigravity >"${fwd(root)}/w3.out" 2>"${fwd(root)}/w3.err" & p1=$!`,
		`orca orchestration worker-start --environment local --spec-file "${fwd(p(4))}" --worktree new-child --name w4 --agent antigravity >"${fwd(root)}/w4.out" 2>"${fwd(root)}/w4.err" & p2=$!`,
		"wait $p1 $p2",
	].join("\n");
	const vPar = checkAgyWorkerStart(parallel, opts(root));
	assert.equal(vPar.action, "rewrote");
	assert.equal(vPar.rewrites.length, 2);
	for (const n of [3, 4]) assert.ok(fs.readFileSync(path.join(root, `w${n}.full.md`)).equals(originals[n]));

	// One block blocks the whole call, and nothing is written for the other start.
	const orig5 = fs.readFileSync(p(5));
	const mixed = `orca orchestration worker-start --agent antigravity --spec-file "${fwd(p(5))}" && orca orchestration worker-start --agent antigravity --spec "${"가".repeat(1200)}"`;
	const vMixed = checkAgyWorkerStart(mixed, opts(root));
	assert.equal(vMixed.action, "block");
	assert.match(vMixed.reason, /1200 UTF-16/);
	assert.ok(fs.readFileSync(p(5)).equals(orig5), "first spec untouched when the call is blocked");
	assert.ok(!fs.existsSync(path.join(root, "w5.full.md")));
});

test("[H3] a relative --spec-file after cd/pushd in the same call is blocked, and the same-name file in the original folder is untouched", () => {
	const root = tmp();
	const repoDir = path.join(root, "repo");
	const specDir = path.join(root, "specs");
	fs.mkdirSync(repoDir);
	fs.mkdirSync(specDir);
	const unrelated = path.join(repoDir, "spec.md");
	fs.writeFileSync(unrelated, `${SPEC_MARKER} not this one\n` + "문서내용".repeat(300));
	const unrelatedBytes = fs.readFileSync(unrelated);
	const realSpec = path.join(specDir, "spec.md");
	fs.writeFileSync(realSpec, specOf(1500));
	const realBytes = fs.readFileSync(realSpec);
	for (const cmd of [
		`cd "${fwd(specDir)}" && orca orchestration worker-start --agent antigravity --spec-file spec.md`,
		`pushd "${fwd(specDir)}"; orca orchestration worker-start --agent antigravity --spec-file ./spec.md`,
		`cd "${fwd(specDir)}"\norca orchestration worker-start --agent antigravity --spec-file spec.md`,
	]) {
		const v = checkAgyWorkerStart(cmd, opts(repoDir));
		assert.equal(v.action, "block", cmd);
		assert.match(v.reason, /Pass an absolute path/);
		assert.match(v.reason, /limit 800/);
	}
	assert.ok(fs.readFileSync(unrelated).equals(unrelatedBytes));
	assert.ok(fs.readFileSync(realSpec).equals(realBytes));
	assert.deepEqual(fs.readdirSync(repoDir), ["spec.md"]);
	// An absolute path after cd is certain and is handled.
	const abs = `cd "${fwd(specDir)}" && orca orchestration worker-start --agent antigravity --spec-file "${fwd(realSpec)}"`;
	assert.equal(checkAgyWorkerStart(abs, opts(repoDir)).action, "rewrote");
});

test("[H4] only a temp-folder file or a file with the spec marker is rewritten; other files and links are blocked and left alone", () => {
	const root = tmp();
	const osTemp = path.join(root, "ostemp");
	const home = path.join(root, "home");
	fs.mkdirSync(osTemp);
	const o = (extra = {}) => opts(root, { home, tmpDir: osTemp, ...extra });
	const plain = "# 일반 설계 문서 (표지 없음)\n\n" + "본문내용입니다.".repeat(200);
	const outside = [
		path.join(home, "xiegent-pi", "config", "three-tier.md"),
		path.join(home, ".claude", "agents", "reviewer.md"),
		path.join(root, "project", "docs", "specs", "design.md"),
		path.join(root, "outside", "notes.md"),
	];
	for (const t of outside) {
		fs.mkdirSync(path.dirname(t), { recursive: true });
		fs.writeFileSync(t, plain);
		const before = fs.readFileSync(t);
		const v = checkAgyWorkerStart(`orca orchestration worker-start --agent antigravity --spec-file "${fwd(t)}"`, o());
		assert.equal(v.action, "block", t);
		assert.match(v.reason, /outside the OS temp folder/);
		assert.match(v.reason, /OS temp folder \(temp\)/, "the method says to put the full spec in temp");
		assert.ok(fs.readFileSync(t).equals(before), t);
		assert.deepEqual(fs.readdirSync(path.dirname(t)), [path.basename(t)], t);
	}

	// A marked spec outside temp is a pi spec: rewritten.
	const marked = path.join(root, "project", "docs", "specs", "worker.md");
	fs.writeFileSync(marked, specOf(1500));
	assert.equal(checkAgyWorkerStart(`orca orchestration worker-start --agent antigravity --spec-file "${fwd(marked)}"`, o()).action, "rewrote");

	// An unmarked file inside temp is the three-tier temp spec: rewritten.
	const inTemp = path.join(osTemp, "spec.md");
	fs.writeFileSync(inTemp, plain);
	const inTempBytes = fs.readFileSync(inTemp);
	assert.equal(checkAgyWorkerStart(`orca orchestration worker-start --agent antigravity --spec-file "${fwd(inTemp)}"`, o()).action, "rewrote");
	assert.ok(fs.readFileSync(path.join(osTemp, "spec.full.md")).equals(inTempBytes));

	// A junction inside temp is not followed, even to a marked file.
	const realDir = path.join(osTemp, "real-protected");
	const link = path.join(osTemp, "tmp-link");
	fs.mkdirSync(realDir);
	const target = path.join(realDir, "secret-config.md");
	fs.writeFileSync(target, specOf(1500));
	const targetBytes = fs.readFileSync(target);
	fs.symlinkSync(realDir, link, "junction");
	const vj = checkAgyWorkerStart(`orca orchestration worker-start --agent antigravity --spec-file "${fwd(path.join(link, "secret-config.md"))}"`, o());
	assert.equal(vj.action, "block");
	assert.match(vj.reason, /symlink or junction/);
	assert.ok(fs.readFileSync(target).equals(targetBytes));
	assert.deepEqual(fs.readdirSync(realDir), ["secret-config.md"]);
});

test("a quoted ~ is not the home folder (bash does not expand it); data in a heredoc body is ignored", () => {
	const dir = tmp();
	const home = path.join(dir, "home");
	fs.mkdirSync(home);
	fs.writeFileSync(path.join(home, "spec.md"), specOf(1500));
	const v = checkAgyWorkerStart(`orca orchestration worker-start --agent antigravity --spec-file "~/spec.md"`, opts(dir, { home }));
	assert.equal(v.action, "block", "a literal ~ folder does not exist, so it is reported instead of rewriting the home file");
	assert.deepEqual(fs.readdirSync(home), ["spec.md"]);

	const p = writeSpec(dir, specOf(1500));
	const before = fs.readFileSync(p);
	const heredoc = `cat <<'END' > notes.txt\norca orchestration worker-start --agent antigravity --spec-file ${fwd(p)}\nEND`;
	assert.deepEqual(checkAgyWorkerStart(heredoc, opts(dir)), { action: "pass" });
	assert.ok(fs.readFileSync(p).equals(before));
});

test("the goal section is found after Hangul headings (## 목표 after ## 배경)", () => {
	const s = shortSpec("[xiegent-orca-worker] t\n\n## 배경\n배경 줄\n\n## 목표\n목표 줄\n\n## 본문\nx", "C:/f.md");
	assert.match(s, /- 목표 줄/);
	assert.doesNotMatch(s, /배경 줄/);
});

// --- issue #110: the whole paste (Orca preamble + spec) stays under agy's 4,096 ---

test("[#110] every measured Orca preamble form plus a pass-limit spec, or plus a short spec, stays under 4,096", () => {
	assert.equal(AGY_PASTE_HARD_LIMIT, 4096);
	assert.equal(SHORT_SPEC_LIMIT, 300);
	const forms = Object.entries(ORCA_PREAMBLE_MEASURED);
	assert.equal(ORCA_PREAMBLE_MEASURED.largest, Math.max(...forms.map(([, n]) => n)));
	for (const [form, preamble] of forms) {
		assert.ok(preamble + AGY_SPEC_LIMIT < AGY_PASTE_HARD_LIMIT, `${form}: ${preamble} + ${AGY_SPEC_LIMIT}`);
		assert.ok(preamble + SHORT_SPEC_LIMIT < AGY_PASTE_HARD_LIMIT, `${form}: ${preamble} + ${SHORT_SPEC_LIMIT}`);
	}
	assert.equal(ORCA_PREAMBLE_MEASURED.largest + AGY_SPEC_LIMIT, 4076);
});

test("[#110] BASE DRIFT (orchestration.run only): a short spec still fits with one drift commit; five do not fit even a short spec", () => {
	const { largest } = ORCA_PREAMBLE_MEASURED;
	assert.ok(largest + BASE_DRIFT_MEASURED.oneCommit + SHORT_SPEC_LIMIT < AGY_PASTE_HARD_LIMIT);
	// Documented limit (follow-up): Orca 1.4.277 never adds the block on worker-start, so the guard does not count it.
	assert.ok(largest + BASE_DRIFT_MEASURED.fiveCommits + SHORT_SPEC_LIMIT >= AGY_PASTE_HARD_LIMIT);
	assert.ok(BASE_DRIFT_MEASURED.fiveLongCommits > BASE_DRIFT_MEASURED.fiveCommits);
});

for (const units of [AGY_SPEC_LIMIT + 1, 4096, 9000]) {
	test(`[#110] a ${units}-unit spec with long goal lines is rewritten to at most ${SHORT_SPEC_LIMIT} units`, () => {
		const dir = tmp();
		const head = `${SPEC_MARKER} 긴 목표 줄이 있는 지시서\n\n## 목표\n${Array.from({ length: 5 }, (_, i) => `- 목표 ${i}: ${"가".repeat(120)}`).join("\n")}\n\n## 본문\n`;
		const text = head + "나".repeat(units - utf16Length(head));
		assert.equal(utf16Length(text), units);
		const p = writeSpec(dir, text);
		const v = checkAgyWorkerStart(start("antigravity", p), opts(dir));
		assert.equal(v.action, "rewrote");
		const short = fs.readFileSync(p, "utf8");
		assert.ok(utf16Length(short) <= SHORT_SPEC_LIMIT, `short spec is ${utf16Length(short)} units`);
		assert.ok(ORCA_PREAMBLE_MEASURED.largest + utf16Length(short) < AGY_PASTE_HARD_LIMIT);
		assert.ok(short.startsWith(`${SPEC_MARKER} 긴 목표 줄이 있는 지시서\n`), "line 1 keeps the marker and title");
		assert.ok(short.includes(fwd(path.join(dir, "spec.full.md"))), "the full file's absolute path");
		assert.match(short, /Read & follow this file in full first/);
		assert.match(short, /- 목표 0: 가/, "the first goal line is kept, cut if needed");
		assert.ok(short.includes(AGY_OVERWRITE_KO), "the limit is worded as in the block reason and three-tier");
		assert.deepEqual(checkAgyWorkerStart(start("antigravity", p), opts(dir)), { action: "pass" });
	});
}

test("[#110] shortSpec keeps its fixed parts within 300: a long title is cut, a surrogate pair is never split, a too-long path gives up", () => {
	const longPath = `C:/Users/someone/AppData/Local/Temp/${"d".repeat(80)}/spec.full.md`;
	const title = `${SPEC_MARKER} ${"제목".repeat(200)}`;
	const s = shortSpec(`${title}\n\n## 목표\n- 하나\n- 둘`, longPath);
	assert.ok(s !== undefined);
	assert.ok(utf16Length(s) <= SHORT_SPEC_LIMIT, `${utf16Length(s)}`);
	assert.ok(s.startsWith(SPEC_MARKER), "the marker survives the cut");
	assert.ok(s.includes(longPath));
	assert.match(s, /Read & follow this file in full first/);
	// An emoji title cut at any length never leaves half a surrogate pair.
	for (let pad = 0; pad < 4; pad++) {
		const e = shortSpec(`${SPEC_MARKER} ${"a".repeat(pad)}${"😀".repeat(200)}\nbody`, "C:/f.md");
		assert.ok(e !== undefined && utf16Length(e) <= SHORT_SPEC_LIMIT);
		assert.doesNotMatch(e, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/, "no lone surrogate");
	}
	// The path plus the fixed lines alone over 300: no short spec (the start is blocked instead).
	assert.equal(shortSpec(`${SPEC_MARKER} t\nbody`, `C:/${"p".repeat(200)}.md`), undefined);
	// A short title with no goal section: the first body lines stand in.
	assert.match(shortSpec(`${SPEC_MARKER} t\n\nfirst body line`, "C:/f.md"), /- first body line/);
});

test("[#110] a path too long for a 300-unit short spec falls back to the 800 pass limit instead of blocking", () => {
	const dir = tmp();
	const deep = path.join(dir, "x".repeat(100), "y".repeat(60));
	fs.mkdirSync(deep, { recursive: true });
	const p = writeSpec(deep, specOf(4096));
	const v = checkAgyWorkerStart(start("antigravity", p), opts(dir));
	assert.equal(v.action, "rewrote");
	const short = fs.readFileSync(p, "utf8");
	assert.ok(utf16Length(short) > SHORT_SPEC_LIMIT && utf16Length(short) <= AGY_SPEC_LIMIT, `${utf16Length(short)}`);
	assert.ok(ORCA_PREAMBLE_MEASURED.largest + utf16Length(short) < AGY_PASTE_HARD_LIMIT);
	assert.ok(short.includes(fwd(path.join(deep, "spec.full.md"))));
	assert.match(short, /Read & follow this file in full first/);
});

test("[#110] the limit is worded one way: agy's 4,096 in the short spec, the block reason and three-tier", () => {
	const dir = tmp();
	const v = checkAgyWorkerStart(`orca orchestration worker-start --agent antigravity --spec "${"가".repeat(AGY_SPEC_LIMIT + 1)}"`, opts(dir));
	assert.equal(v.action, "block");
	assert.ok(v.reason.includes(AGY_OVERWRITE_KO));
	assert.match(v.reason, /800 = paste target with preamble 4000 - Orca preamble reserve 3200/);
	assert.doesNotMatch(v.reason, /약 4,096|~4,096/);
	const rule = fs.readFileSync(new URL("../config/three-tier-workers.md", import.meta.url), "utf8");
	assert.match(rule, /agy 1\.5\.20 overwrites the front of a paste over 4,096 UTF-16 units/);
	assert.doesNotMatch(rule, /~4,096|~3,200/);
	assert.match(rule, /at most 300 units/);
	assert.match(rule, /BASE DRIFT block .*only to `orchestration\.run` task dispatches/);
});

// --- follow-ups of PR #103 (issues #106, #109, #115) ---

test("[#106] a start after then/do/time/{/!, behind env/command/nohup/exec, inside $(...) or backticks, or with flags before worker-start is judged", () => {
	const dir = tmp();
	const p = writeSpec(dir, specOf(1200));
	const A = `--agent antigravity --spec-file "${fwd(p)}"`;
	const S = `orca orchestration worker-start ${A} --json`;
	const cases = [
		`OUT=$(${S})`,
		`echo "$(${S})"`,
		"R=`" + S + "`",
		`if true; then ${S}; fi`,
		`while true; do ${S}; break; done`,
		`time ${S}`,
		`time -p ${S}`,
		`{ ${S}; }`,
		`! ${S}`,
		`env X=1 ${S}`,
		`env -i X=1 Y=2 ${S}`,
		`env -u HOME ${S}`,
		`command ${S}`,
		`nohup ${S}`,
		`exec ${S}`,
		`orca orchestration --agent antigravity worker-start --spec-file "${fwd(p)}" --json`,
		`orca --environment local orchestration worker-start ${A}`,
	];
	for (const cmd of cases) {
		fs.writeFileSync(p, specOf(1200));
		for (const f of fs.readdirSync(dir)) if (f !== "spec.md") fs.rmSync(path.join(dir, f));
		assert.equal(checkAgyWorkerStart(cmd, opts(dir)).action, "rewrote", cmd);
	}
});

test("[#106] the new wrapper and keyword forms do not turn data or other commands into a start", () => {
	const dir = tmp();
	const p = writeSpec(dir, specOf(1500));
	const before = fs.readFileSync(p);
	const A = `--agent antigravity --spec-file "${fwd(p)}"`;
	for (const cmd of [
		`env X=1 echo orca orchestration worker-start ${A}`,
		`time echo orca orchestration worker-start ${A}`,
		`command -v orca && echo orca orchestration worker-start ${A}`,
		`if orca orchestration worker-list; then echo worker-start ${A}; fi`,
		`echo "$(echo orca orchestration worker-start ${A})"`,
		`printf '%s' 'OUT=$(orca orchestration worker-start ${A})'`,
		`orca orchestration worker-start --agent claude --spec-file "${fwd(p)}" --json`,
		`env X=1 orca orchestration worker-start --agent claude --spec-file "${fwd(p)}"`,
	]) {
		assert.deepEqual(checkAgyWorkerStart(cmd, opts(dir)), { action: "pass" }, cmd);
	}
	assert.ok(fs.readFileSync(p).equals(before));
	assert.deepEqual(fs.readdirSync(dir), ["spec.md"]);
});

test("[#106] a spec a heredoc writes earlier in the same call, or a heredoc fed to --spec-file -, is measured from the heredoc body", () => {
	const dir = tmp();
	const f = fwd(path.join(dir, "new-spec.md"));
	const short = `${SPEC_MARKER} 짧은 지시서\n- 목표 한 줄`;
	const long = specOf(1200);
	const start = (spec) => `orca orchestration worker-start --agent antigravity --spec-file ${spec} --json`;
	// Short: passes although the file does not exist yet.
	for (const cmd of [
		`cat <<'EOF' > "${f}"\n${short}\nEOF\n${start(`"${f}"`)}`,
		`cat > "${f}" <<'EOF' && ${start(`"${f}"`)}\n${short}\nEOF`,
		`${start("-")} <<'EOF'\n${short}\nEOF`,
		`${start("-")} <<< '${short}'`,
	]) {
		assert.deepEqual(checkAgyWorkerStart(cmd, opts(dir)), { action: "pass" }, cmd);
	}
	// Long: blocked with the measured length; the guard cannot rewrite a file that does not exist yet.
	for (const cmd of [
		`cat <<'EOF' > "${f}"\n${long}\nEOF\n${start(`"${f}"`)}`,
		`${start("-")} <<'EOF'\n${long}\nEOF`,
	]) {
		const v = checkAgyWorkerStart(cmd, opts(dir));
		assert.equal(v.action, "block", cmd.slice(0, 80));
		assert.match(v.reason, /1200 UTF-16/);
		assert.match(v.reason, /heredoc/);
		assert.match(v.reason, /limit 800/);
	}
	// A body whose length is not known here (unquoted delimiter with $VAR), an append, and a pipe stay blocked.
	for (const cmd of [
		`cat <<EOF > "${f}"\n${short} $HOME\nEOF\n${start(`"${f}"`)}`,
		`cat <<'EOF' >> "${f}"\n${short}\nEOF\n${start(`"${f}"`)}`,
		`cat big.md | ${start("-")}`,
	]) {
		assert.equal(checkAgyWorkerStart(cmd, opts(dir)).action, "block", cmd.slice(0, 80));
	}
	assert.deepEqual(fs.readdirSync(dir), [], "the guard wrote nothing");
	// A heredoc written after the start does not count for it.
	assert.equal(checkAgyWorkerStart(`${start(`"${f}"`)}\ncat <<'EOF' > "${f}"\n${short}\nEOF`, opts(dir)).action, "block");
});

test("[#115] ( ) < > end a word outside quotes: a subshell start is judged, a cd in a subshell counts, an unspaced redirect is not part of a value", () => {
	const dir = tmp();
	const long = writeSpec(dir, specOf(1500));
	const shortP = writeSpec(dir, `${SPEC_MARKER} short\n`, "short.md");
	const reset = () => {
		fs.writeFileSync(long, specOf(1500));
		for (const f of fs.readdirSync(dir)) if (!["spec.md", "short.md", "sub"].includes(f)) fs.rmSync(path.join(dir, f), { recursive: true });
	};
	const rewrote = [
		`(orca orchestration worker-start --agent antigravity --spec-file "${fwd(long)}" --json)`,
		`orca orchestration worker-start --agent antigravity>"${fwd(dir)}/out.txt" --spec-file "${fwd(long)}"`,
		`orca orchestration worker-start --agent antigravity --spec-file "${fwd(long)}">out.txt`,
		`orca orchestration worker-start --agent antigravity --spec-file "${fwd(long)}" 2>err.txt`,
		`orca orchestration worker-start --agent antigravity --spec-file "${fwd(long)}" &>log.txt`,
		`orca orchestration worker-start --task-title "a>b (c) <d>" --agent antigravity --spec-file "${fwd(long)}"`,
	];
	for (const cmd of rewrote) {
		reset();
		assert.equal(checkAgyWorkerStart(cmd, opts(dir)).action, "rewrote", cmd);
	}
	reset();
	const shortBytes = fs.readFileSync(shortP);
	for (const cmd of [
		`orca orchestration worker-start --agent antigravity --spec-file "${fwd(shortP)}">out.txt`,
		`orca orchestration worker-start --agent antigravity --spec-file "${fwd(shortP)}" 2>&1`,
		`orca orchestration worker-start --agent antigravity --spec-file "${fwd(shortP)}"</dev/null`,
	]) {
		assert.deepEqual(checkAgyWorkerStart(cmd, opts(dir)), { action: "pass" }, cmd);
	}
	assert.ok(fs.readFileSync(shortP).equals(shortBytes));

	// `(cd sub && ...)`: the relative path is not the same-name file in the original folder.
	fs.mkdirSync(path.join(dir, "sub"));
	fs.writeFileSync(path.join(dir, "sub", "spec.md"), specOf(1500));
	const here = fs.readFileSync(long);
	const v = checkAgyWorkerStart(`(cd sub && orca orchestration worker-start --agent antigravity --spec-file spec.md --json)`, opts(dir));
	assert.equal(v.action, "block");
	assert.match(v.reason, /Pass an absolute path/);
	assert.ok(fs.readFileSync(long).equals(here), "the original folder's spec.md is untouched");
	assert.deepEqual(fs.readdirSync(dir).sort(), ["short.md", "spec.md", "sub"]);
});

test("[#109] the full copy takes the next free name when another writer creates it first (EEXIST)", () => {
	const dir = tmp();
	const p = writeSpec(dir, specOf(1500));
	const original = fs.readFileSync(p);
	let raced = false;
	const v = checkAgyWorkerStart(start("antigravity", p), {
		...opts(dir),
		exists: () => false,
		writeFile: (f, data, flag) => {
			if (!raced && f === path.join(dir, "spec.full.md")) {
				raced = true;
				fs.writeFileSync(f, "the other writer");
				throw Object.assign(new Error(`EEXIST: file already exists, open '${f}'`), { code: "EEXIST" });
			}
			fs.writeFileSync(f, data, { flag });
		},
	});
	assert.equal(v.action, "rewrote");
	assert.equal(v.fullPath, path.join(dir, "spec.full-2.md"));
	assert.ok(fs.readFileSync(v.fullPath).equals(original));
	assert.equal(fs.readFileSync(path.join(dir, "spec.full.md"), "utf8"), "the other writer");
});

test("[#109] the spec is replaced by a rename, never written in place; a failed short write or rename leaves the original and no extra file", () => {
	const dir = tmp();
	const p = writeSpec(dir, specOf(1500));
	const original = fs.readFileSync(p);
	const writes = [];
	const v = checkAgyWorkerStart(start("antigravity", p), {
		...opts(dir),
		writeFile: (f, data, flag) => {
			writes.push(f);
			fs.writeFileSync(f, data, { flag });
		},
	});
	assert.equal(v.action, "rewrote");
	assert.ok(!writes.includes(p), `the spec itself is never opened for writing: ${writes.join(", ")}`);
	assert.ok(utf16Length(fs.readFileSync(p, "utf8")) <= SHORT_SPEC_LIMIT);
	assert.deepEqual(fs.readdirSync(dir).sort(), ["spec.full.md", "spec.md"], "no temp file is left");

	for (const fail of ["short", "rename"]) {
		fs.writeFileSync(p, original);
		for (const f of fs.readdirSync(dir)) if (f !== "spec.md") fs.rmSync(path.join(dir, f));
		const vf = checkAgyWorkerStart(start("antigravity", p), {
			...opts(dir),
			writeFile: (f, data, flag, created) => {
				if (fail === "short" && f !== path.join(dir, "spec.full.md")) {
					fs.writeFileSync(f, "partial", { flag });
					created();
					throw Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" });
				}
				fs.writeFileSync(f, data, { flag });
			},
			renameFile: (from, to) => {
				if (fail === "rename") throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
				fs.renameSync(from, to);
			},
		});
		assert.equal(vf.action, "block", fail);
		assert.match(vf.reason, fail === "short" ? /ENOSPC/ : /EPERM/);
		assert.ok(fs.readFileSync(p).equals(original), `${fail}: the original is unchanged`);
		assert.deepEqual(fs.readdirSync(dir), ["spec.md"], `${fail}: no .full or temp file is left`);
	}
});

// --- review of PR #159 (findings 1, 2, 3, 5, 8) ---

test("[#159-1] a heredoc inside $(...) or backticks is measured from its body, not as 0 units", () => {
	const dir = tmp();
	const f = fwd(path.join(dir, "subst.md"));
	const long = specOf(1200);
	const short = `${SPEC_MARKER} 짧은 지시서\n- 목표 한 줄`;
	const S = (spec) => `orca orchestration worker-start --agent antigravity --spec-file ${spec} --json`;
	// Long: blocked with the measured length, nothing written.
	for (const cmd of [
		`OUT=$(${S("-")} <<'EOF'\n${long}\nEOF\n)`,
		"OUT=`" + `${S("-")} <<'EOF'\n${long}\nEOF\n` + "`",
		`echo "$(${S("-")} <<'EOF'\n${long}\nEOF\n)"`,
		`X=$(cat <<'EOF' > "${f}"\n${long}\nEOF\n); ${S(`"${f}"`)}`,
		`X=$(cat <<'EOF' > "${f}"\n${long}\nEOF\n)\n${S(`"${f}"`)}`,
		"X=`" + `cat <<'EOF' > "${f}"\n${long}\nEOF\n` + "`; " + S(`"${f}"`),
	]) {
		const v = checkAgyWorkerStart(cmd, opts(dir));
		assert.equal(v.action, "block", cmd.slice(0, 60));
		assert.match(v.reason, /1200 UTF-16/, cmd.slice(0, 60));
	}
	assert.deepEqual(fs.readdirSync(dir), [], "nothing written");
	// The same file already long on disk: the call writes the long body over it after the guard ran, so it is
	// blocked, not rewritten.
	const p = writeSpec(dir, long, "subst.md");
	const before = fs.readFileSync(p);
	const v = checkAgyWorkerStart(`X=$(cat <<'EOF' > "${f}"\n${long}\nEOF\n); ${S(`"${f}"`)}`, opts(dir));
	assert.equal(v.action, "block");
	assert.match(v.reason, /1200 UTF-16/);
	assert.ok(fs.readFileSync(p).equals(before));
	assert.deepEqual(fs.readdirSync(dir), ["subst.md"]);
	// Short bodies pass: the body is measured, not failed closed.
	for (const cmd of [`OUT=$(${S("-")} <<'EOF'\n${short}\nEOF\n)`, `X=$(cat <<'EOF' > "${f}"\n${short}\nEOF\n); ${S(`"${f}"`)}`]) {
		assert.deepEqual(checkAgyWorkerStart(cmd, opts(dir)), { action: "pass" }, cmd.slice(0, 60));
	}
	// A body whose length is not known here (unquoted delimiter with $VAR) stays blocked.
	assert.equal(checkAgyWorkerStart(`OUT=$(${S("-")} <<EOF\n${short} $HOME\nEOF\n)`, opts(dir)).action, "block");
	assert.equal(checkAgyWorkerStart(`X=$(cat <<EOF > "${f}"\n${short} $HOME\nEOF\n); ${S(`"${f}"`)}`, opts(dir)).action, "block");
	assert.ok(fs.readFileSync(p).equals(before));
	assert.deepEqual(fs.readdirSync(dir), ["subst.md"]);
});

test("[#159-2] a folder change that ends with its command (env -C) or its subshell does not reach later commands", () => {
	const dir = tmp();
	fs.mkdirSync(path.join(dir, "sub"));
	writeSpec(dir, `${SPEC_MARKER} short\n`, "short.md");
	const S = "orca orchestration worker-start --agent antigravity --spec-file short.md";
	const sub = fwd(path.join(dir, "sub"));
	for (const cmd of [
		`env -C "${sub}" echo hi && ${S}`,
		`env --chdir="${sub}" echo hi; ${S}`,
		`(cd "${sub}" && echo hi) && ${S}`,
		`(cd "${sub}"; ls) ; ${S}`,
		`( (cd "${sub}") && pwd ) && ${S}`,
		`(pushd "${sub}") && ${S}`,
	]) {
		assert.deepEqual(checkAgyWorkerStart(cmd, opts(dir)), { action: "pass" }, cmd);
	}
	// The change still counts for its own command, inside its subshell, after a plain cd and after a { } group.
	for (const cmd of [
		`env -C "${sub}" ${S}`,
		`(cd "${sub}" && ${S})`,
		`(cd "${sub}"; (${S}))`,
		`cd "${sub}" && (${S})`,
		`{ cd "${sub}"; } && ${S}`,
		`(cd "${sub}") && cd "${sub}" && ${S}`,
	]) {
		const v = checkAgyWorkerStart(cmd, opts(dir));
		assert.equal(v.action, "block", cmd);
		assert.match(v.reason, /Pass an absolute path/, cmd);
	}
});

test("[#159-3] an array assignment NAME=( ... ) runs nothing: no rewrite, no block, no folder change", () => {
	const dir = tmp();
	const p = writeSpec(dir, specOf(1500));
	writeSpec(dir, `${SPEC_MARKER} short\n`, "short.md");
	fs.mkdirSync(path.join(dir, "sub"));
	const before = fs.readFileSync(p);
	const A = "orca orchestration worker-start --agent antigravity --spec-file";
	for (const cmd of [
		`CMD=(${A} "${fwd(p)}")`,
		`CMD=(${A} "${fwd(dir)}/missing.md")`,
		`CMD=( ${A} "${fwd(p)}" ) && echo "\${CMD[@]}"`,
		`ARGS+=(${A} "${fwd(p)}")`,
		`DIRS=(cd sub) && ${A} short.md`,
		`DIRS=(cd sub); ${A} short.md`,
	]) {
		assert.deepEqual(checkAgyWorkerStart(cmd, opts(dir)), { action: "pass" }, cmd);
	}
	assert.ok(fs.readFileSync(p).equals(before), "the long spec on disk is untouched");
	assert.deepEqual(fs.readdirSync(dir).sort(), ["short.md", "spec.md", "sub"]);
	// A subshell after an array assignment is still read.
	assert.equal(checkAgyWorkerStart(`ARR=(a b); (${A} "${fwd(p)}")`, opts(dir)).action, "rewrote");
});

test("[#159-5] on Windows a rename refused for a moment (EPERM, EBUSY, EACCES) is tried again briefly; a lasting refusal still blocks and cleans up", () => {
	const dir = tmp();
	const p = writeSpec(dir, specOf(1500));
	const original = fs.readFileSync(p);
	const reset = () => {
		fs.writeFileSync(p, original);
		for (const f of fs.readdirSync(dir)) if (f !== "spec.md") fs.rmSync(path.join(dir, f));
	};
	const refused = (code) => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
	for (const code of ["EPERM", "EBUSY", "EACCES"]) {
		reset();
		let calls = 0;
		const waits = [];
		const v = checkAgyWorkerStart(start("antigravity", p), {
			...opts(dir, { platform: "win32" }),
			sleep: (ms) => void waits.push(ms),
			renameFile: (from, to) => {
				calls++;
				if (calls <= 2) throw refused(code);
				fs.renameSync(from, to);
			},
		});
		assert.equal(v.action, "rewrote", code);
		assert.equal(calls, 3, code);
		assert.equal(waits.length, 2, code);
		assert.ok(utf16Length(fs.readFileSync(p, "utf8")) <= SHORT_SPEC_LIMIT, code);
		assert.deepEqual(fs.readdirSync(dir).sort(), ["spec.full.md", "spec.md"], code);
	}
	// Lasting: a few tries within a few hundred ms in all, then block with the original and no extra file.
	reset();
	let calls = 0;
	const waits = [];
	const v = checkAgyWorkerStart(start("antigravity", p), {
		...opts(dir, { platform: "win32" }),
		sleep: (ms) => void waits.push(ms),
		renameFile: () => {
			calls++;
			throw refused("EPERM");
		},
	});
	assert.equal(v.action, "block");
	assert.match(v.reason, /EPERM/);
	assert.ok(calls > 1 && calls <= 6, `${calls} tries`);
	const total = waits.reduce((a, b) => a + b, 0);
	assert.ok(total > 0 && total <= 500, `${total} ms in all`);
	assert.ok(fs.readFileSync(p).equals(original));
	assert.deepEqual(fs.readdirSync(dir), ["spec.md"]);
	// Another error on Windows, or the same error elsewhere: no second try.
	for (const [platform, code] of [
		["win32", "ENOSPC"],
		["linux", "EPERM"],
	]) {
		reset();
		let n = 0;
		const w = [];
		const vf = checkAgyWorkerStart(start("antigravity", p), {
			...opts(dir, { platform }),
			sleep: (ms) => void w.push(ms),
			renameFile: () => {
				n++;
				throw refused(code);
			},
		});
		assert.equal(vf.action, "block", `${platform} ${code}`);
		assert.equal(n, 1, `${platform} ${code}`);
		assert.deepEqual(w, [], `${platform} ${code}`);
		assert.ok(fs.readFileSync(p).equals(original));
		assert.deepEqual(fs.readdirSync(dir), ["spec.md"]);
	}
});

test("[#159-5] Windows: a spec another process holds open for a moment is still replaced", { skip: process.platform !== "win32" }, async () => {
	const dir = tmp();
	const p = writeSpec(dir, specOf(1500));
	const side = tmp();
	const probe = path.join(side, "probe.md");
	fs.writeFileSync(probe, "probe");
	const holder = path.join(side, "hold.mjs");
	// Opens both files for reading, says so, and closes them after argv[4] ms (as a scanner or indexer would).
	fs.writeFileSync(
		holder,
		'import fs from "node:fs";\nconst fds = [fs.openSync(process.argv[2], "r"), fs.openSync(process.argv[3], "r")];\nprocess.stdout.write("ready\\n");\nsetTimeout(() => { for (const fd of fds) fs.closeSync(fd); }, Number(process.argv[4]));\n',
	);
	const child = spawn(process.execPath, [holder, p, probe, "200"], { stdio: ["ignore", "pipe", "inherit"] });
	const exited = new Promise((resolve) => child.on("exit", resolve));
	await new Promise((resolve, reject) => {
		child.stdout.on("data", (b) => String(b).includes("ready") && resolve());
		child.on("exit", () => reject(new Error("the holder exited before it was ready")));
	});
	try {
		// The premise: while the file is held open, one rename over it is refused.
		const other = path.join(side, "other.md");
		fs.writeFileSync(other, "other");
		assert.throws(() => fs.renameSync(other, probe), (e) => ["EPERM", "EBUSY", "EACCES"].includes(e.code));
		const v = checkAgyWorkerStart(start("antigravity", p), opts(dir));
		assert.equal(v.action, "rewrote", v.reason);
		assert.ok(utf16Length(fs.readFileSync(p, "utf8")) <= SHORT_SPEC_LIMIT);
		assert.deepEqual(fs.readdirSync(dir).sort(), ["spec.full.md", "spec.md"]);
	} finally {
		await exited;
	}
});

test("[#159-8] with a heredoc, the whole command line is read, past newlines in quotes and line continuations", () => {
	const dir = tmp();
	const long = specOf(1200);
	for (const cmd of [
		`orca orchestration worker-start --task-title "line1\nline2" --agent antigravity --spec-file - <<'EOF'\n${long}\nEOF`,
		`orca orchestration worker-start \\\n  --agent antigravity \\\n  --spec-file - <<'EOF'\n${long}\nEOF`,
	]) {
		const v = checkAgyWorkerStart(cmd, opts(dir));
		assert.equal(v.action, "block", cmd.slice(0, 60));
		assert.match(v.reason, /1200 UTF-16/, cmd.slice(0, 60));
	}
	// The body is still data: a body line that looks like a flag changes nothing.
	assert.deepEqual(checkAgyWorkerStart(`orca orchestration worker-start --agent claude --spec-file - <<'EOF'\n--agent antigravity\n${long}\nEOF`, opts(dir)), { action: "pass" });
	assert.deepEqual(
		checkAgyWorkerStart(`orca orchestration worker-start --task-title "a\nb" --agent antigravity --spec-file - <<'EOF'\n${SPEC_MARKER} short\nEOF`, opts(dir)),
		{ action: "pass" },
	);
	// A BOM at the start of a heredoc spec does not count, and the source spells it as an escape, not an invisible character.
	assert.deepEqual(
		checkAgyWorkerStart(`orca orchestration worker-start --agent antigravity --spec-file - <<'EOF'\n\uFEFF${specOf(AGY_SPEC_LIMIT)}\nEOF`, opts(dir)),
		{ action: "pass" },
	);
	const src = fs.readFileSync(new URL("../extensions/xiegent-ux/agy-spec/limit.ts", import.meta.url), "utf8");
	assert.ok(!src.includes("\uFEFF"), "no raw U+FEFF in limit.ts");
	assert.deepEqual(fs.readdirSync(dir), []);
});

// --- follow-ups of PR #120 (issue #123) ---

test("[#123-1] a later start whose short spec cannot fit blocks the whole call before an earlier one is written", () => {
	const root = tmp();
	const first = writeSpec(root, specOf(1500), "first.md");
	const before = fs.readFileSync(first);
	// The second spec's folder name is so long that not even the 800-unit form holds its path. The file is virtual (the readFile seam).
	const second = path.join(root, "d".repeat(900), "second.md");
	const virtual = new Map([[second, Buffer.from(specOf(1500))]]);
	const writes = [];
	const renames = [];
	const command = [first, second].map((p) => `orca orchestration worker-start --agent antigravity --spec-file "${fwd(p)}"`).join(" && ");
	const v = checkAgyWorkerStart(
		command,
		opts(root, {
			tmpDir: root,
			readFile: (p) => virtual.get(p) ?? fs.readFileSync(p),
			writeFile: (p, data, flag) => {
				writes.push(p);
				fs.writeFileSync(p, data, { flag });
			},
			renameFile: (from, to) => {
				renames.push(to);
				fs.renameSync(from, to);
			},
		}),
	);
	assert.equal(v.action, "block");
	assert.match(v.reason, /path too long/);
	assert.deepEqual(writes, [], "nothing is written when a later start must be blocked");
	assert.deepEqual(renames, []);
	assert.ok(fs.readFileSync(first).equals(before), "the first spec is untouched");
	assert.deepEqual(fs.readdirSync(root), ["first.md"], "no .full copy or temp file is left");
});

test("[#123-1] a later start whose real full-copy name comes out longer (EEXIST race) blocks with the earlier spec untouched", () => {
	const root = tmp();
	const first = writeSpec(root, specOf(1500), "first.md");
	const before = fs.readFileSync(first);
	// A folder name for the second spec where `second.full.md` still fits the 800-unit form and `second.full-2.md`
	// (2 units longer) does not: the check before writing passes, the name the second start really gets does not fit.
	const text = specOf(1500);
	const fits = (n, name) => shortSpec(text, path.join(root, "d".repeat(n), name), AGY_SPEC_LIMIT) !== undefined;
	let n = 1;
	while (n < 2000 && !(fits(n, "second.full.md") && !fits(n, "second.full-2.md"))) n++;
	assert.ok(n < 2000, "a boundary folder length exists");
	const second = path.join(root, "d".repeat(n), "second.md");
	// The second spec and its copies are virtual (the readFile/writeFile/exists/removeFile seams): the folder does not exist.
	const virtual = new Map([[second, Buffer.from(text)]]);
	const isVirtual = (p) => p.startsWith(path.dirname(second));
	const renames = [];
	const command = [first, second].map((p) => `orca orchestration worker-start --agent antigravity --spec-file "${fwd(p)}"`).join(" && ");
	const v = checkAgyWorkerStart(
		command,
		opts(root, {
			tmpDir: root,
			readFile: (p) => virtual.get(p) ?? fs.readFileSync(p),
			exists: (p) => (isVirtual(p) ? virtual.has(p) : fs.existsSync(p)),
			writeFile: (p, data, flag) => {
				if (!isVirtual(p)) return fs.writeFileSync(p, data, { flag });
				// Another writer creates `second.full.md` between the prediction and the write.
				if (p.endsWith("second.full.md")) virtual.set(p, Buffer.from("the other writer"));
				if (flag === "wx" && virtual.has(p)) throw Object.assign(new Error(`EEXIST: file already exists, open '${p}'`), { code: "EEXIST" });
				virtual.set(p, Buffer.from(data));
			},
			removeFile: (p) => (isVirtual(p) ? virtual.delete(p) : fs.rmSync(p, { force: true })),
			renameFile: (from, to) => {
				renames.push(to);
				fs.renameSync(from, to);
			},
		}),
	);
	assert.equal(v.action, "block");
	assert.match(v.reason, /path too long/);
	assert.deepEqual(renames, [], "no spec is replaced");
	assert.ok(fs.readFileSync(first).equals(before), "the first spec is untouched");
	assert.deepEqual(fs.readdirSync(root), ["first.md"], "the first start's .full copy and temp file are gone");
	assert.deepEqual([...virtual.keys()].sort(), [second, path.join(path.dirname(second), "second.full.md")].sort(), "only the spec and the other writer's file remain");
});

test("[#123-1] the same call without the too-long path still rewrites both starts", () => {
	const root = tmp();
	const a = writeSpec(root, specOf(1500), "a.md");
	const b = writeSpec(root, specOf(1500), "b.md");
	const v = checkAgyWorkerStart([a, b].map((p) => `orca orchestration worker-start --agent antigravity --spec-file "${fwd(p)}"`).join(" && "), opts(root));
	assert.equal(v.action, "rewrote");
	assert.deepEqual(v.rewrites.map((r) => r.specPath), [a, b]);
});

test("[#123-2] the last goal line gets all the room that is left, also when it already starts with '-'", () => {
	for (const goal of ["- " + "가".repeat(98), "가".repeat(100)]) {
		let cutCases = 0;
		for (let pathLen = 60; pathLen <= 220; pathLen++) {
			const fullPath = `C:/${"p".repeat(pathLen)}.md`;
			const s = shortSpec(["[xiegent-orca-worker] t", "", "## 목표", goal].join("\n"), fullPath);
			// From some path length on, not even the fixed parts fit in 300 units (the caller then uses the 800 limit).
			if (s === undefined) break;
			assert.ok(utf16Length(s) <= SHORT_SPEC_LIMIT, `path length ${pathLen}: ${utf16Length(s)}`);
			// A cut goal line ends in "…" and uses the limit up to the last unit; a whole line or no line needs no check.
			if (/가…\n/.test(s)) {
				cutCases++;
				assert.equal(utf16Length(s), SHORT_SPEC_LIMIT, `path length ${pathLen}: cut goal ${JSON.stringify(goal.slice(0, 4))} leaves room unused`);
			}
		}
		assert.ok(cutCases > 20, `the loop reached the cut-goal branch only ${cutCases} times`);
	}
});

test("[#123-3] the header comment of limit.ts states the limit as 4,096, not 'about 4,096'", () => {
	const src = fs.readFileSync(new URL("../extensions/xiegent-ux/agy-spec/limit.ts", import.meta.url), "utf8");
	const header = src.split("*/")[0].replace(/\s*\r?\n\s*\*\s*/g, " ");
	assert.doesNotMatch(header, /about 4,096/);
	assert.match(header, /longer than 4,096 UTF-16 units/);
});

const START = "orca orchestration worker-start --agent antigravity --spec-file";

test("[#9] the command word in any case is judged", () => {
	const dir = tmp();
	const p = writeSpec(dir, specOf(900));
	assert.equal(checkAgyWorkerStart(`orca orchestration Worker-Start --agent antigravity --spec-file "${fwd(p)}"`, opts(dir)).action, "rewrote");
});

test("[#9] Git Bash /tmp is the temp folder on Windows only", () => {
	const dir = tmp();
	const p = writeSpec(dir, specOf(900), "xg-only-here.md");
	assert.equal(checkAgyWorkerStart(`${START} /tmp/xg-only-here.md`, opts(dir, { platform: "win32", tmpDir: dir })).action, "rewrote");
	assert.ok(fs.readFileSync(p, "utf8").length <= SHORT_SPEC_LIMIT);
	assert.match(checkAgyWorkerStart(`${START} /tmpx/xg-only-here.md`, opts(dir, { platform: "win32", tmpDir: dir })).reason, /Could not read/);
	assert.match(checkAgyWorkerStart(`${START} /tmp/xg-only-here.md`, opts(dir, { platform: "linux", tmpDir: dir })).reason, /Could not read/);
});

test("[#10] a temp folder given by its 8.3 short name is the same folder", (t) => {
	const dir = fs.realpathSync(tmp());
	const short = path.join(path.dirname(dir), "XG-AGY~1");
	const p = writeSpec(dir, "x".repeat(900)); // no marker: only the temp folder allows a rewrite
	const native = fs.realpathSync.native;
	t.mock.method(fs.realpathSync, "native", (f) => native(f === short ? dir : f));
	assert.equal(checkAgyWorkerStart(`${START} "${fwd(p)}"`, opts(dir, { tmpDir: short })).action, "rewrote");
	const other = writeSpec(dir, "x".repeat(900), "other.md");
	assert.equal(checkAgyWorkerStart(`${START} "${fwd(other)}"`, opts(dir, { tmpDir: path.join(dir, "elsewhere") })).action, "block");
});

test("[#10] a variable the command starts with is read", () => {
	const dir = tmp();
	const home = path.join(dir, "home");
	fs.mkdirSync(home);
	const env = { HOME: home };
	const p = fwd(writeSpec(dir, specOf(900), "SPEC.md"));
	const cmds = [
		`SPEC="${p}"; ${START} "$SPEC"`,
		`export SPEC='${p}' && ${START} "\${SPEC}"`,
		`D="${fwd(dir)}"\nS="$D/SPEC.md"\n${START} "$S"`,
	];
	for (const cmd of cmds) {
		fs.writeFileSync(p, specOf(900));
		assert.equal(checkAgyWorkerStart(cmd, opts(dir, { env })).action, "rewrote", cmd);
		fs.writeFileSync(p, specOf(700));
		assert.equal(checkAgyWorkerStart(cmd, opts(dir, { env })).action, "pass", cmd);
	}
	fs.writeFileSync(path.join(home, "s.md"), specOf(900));
	assert.equal(checkAgyWorkerStart(`SPEC=~/s.md; ${START} "$SPEC"`, opts(dir, { env, home })).action, "rewrote");
	// The value the command sets counts, not an older one of env.
	const long = fwd(writeSpec(dir, specOf(900), "b.md"));
	assert.equal(checkAgyWorkerStart(`S=${long}; ${START} "$S"`, opts(dir, { env: { HOME: home, S: p } })).action, "rewrote");
});

test("[#10] a variable whose value is not certain still blocks, also when env has an older value", () => {
	const dir = tmp();
	const a = fwd(writeSpec(dir, specOf(700), "a.md"));
	const b = fwd(writeSpec(dir, specOf(900), "b.md"));
	for (const [cmd, env] of [
		[`S=${a}; S=${b}; ${START} "$S"`, {}],
		[`S=${a}; for S in ${b}; do ${START} "$S"; done`, {}],
		[`S=${a}; read S; ${START} "$S"`, {}],
		[`S=$(pick); ${START} "$S"`, {}],
		[`echo x; S=${a}; ${START} "$S"`, {}],
		// What the review of #286 found: a value that is not the one bash passes.
		[`read S <<< ${b}; ${START} "$S"`, { S: a }],
		[`read S <<< ${b}; X=$S; ${START} "$X"`, { S: a }],
		[`S="${path.dirname(a)}/spec draft.md"; ${START} $S`, {}],
		[`${START} $S`, { S: `${path.dirname(a)}/spec draft.md` }],
		[`(S=${a}); ${START} "$S"`, {}],
		[`false && S=${a}; ${START} "$S"`, {}],
		[`if false; then\nS=${a}\nfi\n${START} "$S"`, {}],
		[`S=${a} && true & ${START} "$S"`, {}],
		[`S=${a} | cat; ${START} "$S"`, {}],
		[`S=${a}; unset S; ${START} "$S"`, { S: a }],
		[`S=${a}; P=S; read "$P" < /tmp/x; ${START} "$S"`, {}],
		[`P=S; S=${a}; printf -v "$P" ${b}; ${START} "$S"`, {}],
		[`S=${a}; source ./env.sh; ${START} "$S"`, {}],
		[`S=~"/s.md"; ${START} "$S"`, { HOME: "/h" }],
	]) {
		const v = checkAgyWorkerStart(cmd, opts(dir, { env }));
		assert.equal(v.action, "block", cmd);
		assert.match(v.reason, /cannot be resolved here \(\$[SX]\)/, cmd);
	}
	assert.match(checkAgyWorkerStart(`HOME=/x/new; S=~/s.md; ${START} "$S"`, opts(dir, { env: { HOME: "/h" } })).reason, /cannot be resolved here/);
	// `NAME=x cmd` does not set the variable the shell expands in that same command.
	assert.equal(checkAgyWorkerStart(`S=${a} ${START} "$S"`, opts(dir)).action, "block");
	assert.equal(fs.readFileSync(b, "utf8"), specOf(900));
});

test("[#10] the block names the unset variable, and an empty value is not called stdin", () => {
	const dir = tmp();
	const unset = checkAgyWorkerStart(`${START} "$NOPE"`, opts(dir));
	assert.match(unset.reason, /\(\$NOPE\)/);
	assert.doesNotMatch(unset.reason, /\(empty\)/);
	const empty = checkAgyWorkerStart(`${START} ""`, opts(dir));
	assert.equal(empty.action, "block");
	assert.match(empty.reason, /value is empty/);
	assert.doesNotMatch(empty.reason, /stdin/);
});
