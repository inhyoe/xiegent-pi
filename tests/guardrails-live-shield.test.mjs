// The live guard judges the text of a command, so it refused many that only read the live checkout. On macOS those now run with the checkout
// write-protected by the system (extensions/xiegent-guard/guardrails/live-shield.ts). The commands go through the real tool_call handler against
// a temp checkout; on macOS they are then run, and the checkout is compared before and after.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { liveShieldAvailable, mayRunShielded, shieldedCommand } from "../extensions/xiegent-guard/guardrails/live-shield.ts";
import { guardrailsExtension } from "../extensions/xiegent-guard/guardrails/index.ts";

const MAC = process.platform === "darwin";

function checkout(t, name = "xiegent", folder = "live-shield-") {
	const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), folder)));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const root = path.join(base, name);
	fs.mkdirSync(path.join(root, "config"), { recursive: true });
	fs.writeFileSync(path.join(root, "package.json"), '{"name":"xiegent"}');
	fs.writeFileSync(path.join(root, "config", "a.json"), '{"a":"it\'s 가"}\n');
	const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root, encoding: "utf8", windowsHide: true });
	git("init", "-q", "-b", "main");
	git("add", "-A");
	git("commit", "-qm", "first");
	const work = path.join(base, "work");
	fs.mkdirSync(work);
	return { base, root, work };
}

/** Every file below `dir` with its bytes: one hash. */
function fingerprint(dir) {
	const hash = createHash("sha256");
	const walk = (d) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			const p = path.join(d, e.name);
			hash.update(`${p}\0`);
			if (e.isDirectory()) walk(p);
			else hash.update(fs.readFileSync(p));
		}
	};
	walk(dir);
	return hash.digest("hex");
}

function guard(liveRoot, cwd, opts = {}) {
	const handlers = {};
	const pi = { on: (name, fn) => (handlers[name] ??= []).push(fn), registerCommand() {}, sendMessage() {} };
	guardrailsExtension({ liveRoot, child: true, shield: true, ...opts })(pi);
	let n = 0;
	return {
		/** What the handlers do with the call: the refusal, or the command that would run. */
		call(command, toolName = "bash", toolCallId = `c${++n}`) {
			const event = { type: "tool_call", toolName, toolCallId, input: { command, ...(toolName === "bg_run" ? { label: "t" } : {}) } };
			for (const fn of handlers.tool_call) {
				const res = fn(event, { cwd });
				if (res?.block) return { id: event.toolCallId, refused: String(res.reason) };
			}
			return { id: event.toolCallId, runs: event.input.command };
		},
		resultEvent(id, text, isError = false, extra = {}) {
			const event = { type: "tool_result", toolName: "bash", toolCallId: id, input: {}, content: [{ type: "text", text }], isError, ...extra };
			for (const fn of handlers.tool_result) {
				const res = fn(event, { cwd });
				if (res?.content) return res;
			}
		},
		result(id, text, isError = false) {
			return this.resultEvent(id, text, isError)?.content.map((c) => c.text).join("\n") ?? text;
		},
	};
}

/** What the guard adds to the output of a command. */
const hintOf = (result, output) => {
	assert.ok(result.startsWith(output));
	return result.slice(output.length).trim();
};

const run = (command, cwd) => {
	const r = spawnSync("/bin/bash", ["-c", command], { cwd, encoding: "utf8", timeout: 30_000 });
	return { status: r.status, out: `${r.stdout}${r.stderr}` };
};

/** Commands of the kinds the guard refused in recorded sessions although they only read the checkout. */
const reads = (root) => [
	[`python3 - <<'E'\nimport json\nb=json.load(open('${root}/config/a.json'))\nopen('seen.txt','w').write(b['a'])\nprint(b['a'])\nE`, "it's 가"],
	[`cat > check.mjs <<'EOF'\nimport fs from "node:fs";\nconsole.log(fs.readFileSync("${root}/config/a.json","utf8"));\nEOF\nnode check.mjs 2>&1 | head -3`, "it's 가"],
	[`for d in '${root}' .; do echo "$d files=$(git -C "$d" ls-files 2>/dev/null | wc -l)"; done; cat '${root}/config/a.json'`, "it's 가"],
	[`cd '${root}' && git status -sb && git log --oneline | wc -l; python3 -c 'print(open("${root}/config/a.json").read())'`, "## main"],
];

for (const folder of ["live-shield-", "live shield "]) test(`bash that only reads the live checkout runs, write-protected, and its text is unchanged inside (${folder})`, (t) => {
	const { root, work } = checkout(t, "xiegent", folder);
	const g = guard(root, work);
	const old = guard(root, work, { shield: false });
	const before = fingerprint(root);
	for (const [command, expected] of reads(root)) {
		assert.match(String(old.call(command).refused), /Blocked a change to the live xiegent checkout/, command);
		const res = g.call(command);
		assert.equal(res.refused, undefined, command);
		assert.notEqual(res.runs, command, `runs without the protection: ${command}`);
		if (!MAC) continue;
		const r = run(res.runs, work);
		assert.equal(r.status, 0, `${command}\n${r.out}`);
		assert.ok(r.out.includes(expected), `${command}\n${r.out}`);
		const hint = hintOf(g.result(res.id, r.out), r.out);
		assert.ok(hint.startsWith(`[guardrails] This command ran with ${root} write-protected`), command);
		assert.match(hint, /could not remove or rename files or write into a \.git folder either/);
		// The failed step may be a write into the checkout or directly into .git, which would work when run alone.
		assert.ok(
			hint.includes(`only if it does not write below ${root} or directly into a .git folder; to change files below ${root}, use \`git worktree add\` and work in that worktree, and to change a repository, use git itself.`),
			hint,
		);
	}
	assert.equal(fingerprint(root), before);
});

test("a write that the text hides fails under the protection, and the result says why", { skip: MAC ? false : "needs macOS sandbox-exec" }, (t) => {
	const { base, root, work } = checkout(t);
	fs.symlinkSync(root, path.join(base, "link"));
	const g = guard(root, work);
	const before = fingerprint(root);
	const hidden = [
		`python3 -c 'open("${root}/config/a.json","w").write("x")'`,
		`node -e 'require("fs").writeFileSync("${root}/new.txt","x")'`,
		`cat > late.sh <<'E'\nsleep 0.3; echo x > "$1/late.txt"\nE\nbash late.sh '${root}' & wait; python3 -c 'print("${root}")'`,
	];
	for (const command of hidden) {
		const res = g.call(command);
		assert.equal(res.refused, undefined, command);
		assert.notEqual(res.runs, command, `runs without the protection: ${command}`);
		const r = run(res.runs, work);
		assert.match(r.out, /operation not permitted/i, command);
		assert.match(g.result(res.id, r.out, true), /write-protected: it is the xiegent checkout/, command);
	}
	// Ways around the path itself: a symlink, a hard link, a process that outlives the shell.
	for (const command of [
		`echo x > '${base}/link/new.txt'`,
		`ln '${root}/config/a.json' hard.json && echo x >> hard.json`,
		`nohup bash -c 'sleep 0.3; echo x > "${root}/late.txt"' > nohup.log 2>&1 &\nsleep 1; cat nohup.log`,
	]) {
		assert.match(run(shieldedCommand(command, { root }), work).out, /operation not permitted/i, command);
	}
	assert.equal(fingerprint(root), before, "the checkout is unchanged");
});

test("a removal that the text hides fails too, outside the temp and cache folders, and git leaves no lock behind", { skip: MAC ? false : "needs macOS sandbox-exec" }, (t) => {
	const { base, root, work } = checkout(t);
	const neighbour = path.join(base, "neighbour");
	const scratch = path.join(base, "scratch");
	for (const dir of [neighbour, scratch]) {
		fs.mkdirSync(dir);
		fs.writeFileSync(path.join(dir, "keep.txt"), "x");
	}
	execFileSync("git", ["init", "-q", neighbour]);
	execFileSync("git", ["-C", neighbour, "add", "keep.txt"]);
	const before = fingerprint(neighbour);
	const inside = (command) => run(shieldedCommand(command, { root }, [scratch]), work);
	for (const command of [
		`ruby -rfileutils -e 'FileUtils.rm_rf(ARGV[0])' '${neighbour}'; ls '${neighbour}/keep.txt'`,
		`python3 -c 'import shutil,sys; shutil.rmtree(sys.argv[1])' '${neighbour}'`,
		`python3 -c 'import os,sys; os.rename(sys.argv[1], sys.argv[1] + "2")' '${neighbour}'`,
		`perl -e 'unlink $ARGV[0] or die $!' '${neighbour}/keep.txt'`,
		`rm -rf '${neighbour}'`,
	]) {
		inside(command);
		assert.equal(fingerprint(neighbour), before, command);
	}
	// git refreshes the index of a repository it only reads: with a changed file time it takes the lock, which it must not leave.
	fs.utimesSync(path.join(neighbour, "keep.txt"), new Date(0), new Date(0));
	const status = inside(`git -C '${neighbour}' status --short`);
	assert.equal(status.status, 0, status.out);
	assert.equal(fs.existsSync(path.join(neighbour, ".git", "index.lock")), false);
	// Ordinary work goes on: new files anywhere, removal in the scratch folder.
	const ordinary = inside(`echo new > '${neighbour}/new.txt' && echo changed > '${neighbour}/new.txt' && rm '${scratch}/keep.txt' && echo done`);
	assert.equal(ordinary.out, "done\n");
});

test("only a mention in the text of code runs protected; an error in that judgement keeps the refusal", () => {
	const mention = () => undefined;
	assert.equal(mayRunShielded("python3 x.py", mention), true);
	assert.equal(mayRunShielded("python3 x.py", () => "/w/xiegent"), false, "a write the guard could read");
	assert.equal(
		mayRunShielded("python3 x.py", () => {
			throw new Error("unreadable");
		}),
		false,
	);
	assert.equal(mayRunShielded(`: ${"x".repeat(200_001)}`, mention), false, "too long for one argument");
	// Long lines of the words the rules look for cost time in proportion to their length.
	for (const word of ["git ", "git -c ", "git(", '"git",', '"a/', '"/git",', '"git",\n', "git \\\n", "from os import ", "chmod ", "ssh", "rm-"]) {
		const t0 = performance.now();
		mayRunShielded(word.repeat(Math.floor(190_000 / word.length)), mention);
		assert.ok(performance.now() - t0 < 2000, `${word}: ${Math.round(performance.now() - t0)} ms`);
	}
});

test("what the protection does not cover stays refused", (t) => {
	const { base, root, work } = checkout(t);
	const g = guard(root, work);
	const refused = [
		// Writes into the checkout that the guard can read: half of an install must not run.
		`cd '${root}' && npm install left-pad`,
		`cd '${root}' && npm ci`,
		`cd '${root}' && npm uninstall typebox`,
		`cd '${root}' && pip install httpx`,
		`cp a.ts '${root}/'`,
		`cp a.ts '${root}'`,
		`rsync -a a/ '${root}/'`,
		`D='${root}'; for f in "$D/new.txt"; do echo x > "$f"; done`,
		`cd '${root}' && OUT=config; for f in $(ls config); do echo x > "$OUT/$f"; done`,
		// So much in one command (runners, words, nesting) that the guard stops reading: a mention then counts.
		`echo a | ${"xargs ".repeat(8)}cat '${root}/package.json'`,
		`${Array.from({ length: 20 }, (_, n) => `cat l${n} | xargs -I{} bash -c 'echo ${n} {}'`).join("; ")}; cat '${root}/package.json'`,
		`cat <<'EOF' | sort | xargs touch\n${"a ".repeat(20_001)}\n${root}/a.txt\nEOF`,
		`pwsh -Command "${"& { ".repeat(12)}Get-Content '${root}/package.json'${" }".repeat(12)}"`,
		// A file of the checkout named as the target.
		`echo x > '${root}/a.txt'`,
		`sed -i '' 's/a/b/' '${root}/config/a.json'`,
		// Removing or moving, also of folders around the checkout or only known when the command runs.
		`rm -rf '${root}'`,
		`rm -rf '${base}'`,
		`mv '${root}' '${base}/x'`,
		`cd '${root}' && rm -rf "$D/$s"`,
		`python3 -c 'import shutil; shutil.rmtree("${root}")'`,
		`node -e 'require("fs").rmSync("${root}",{recursive:true})'`,
		`find '${base}' -name a.json -delete`,
		`ruby -rfileutils -e 'FileUtils.rm_rf(ARGV[0])' '${root}'`,
		`ruby -e 'File.delete(ARGV[0])' '${root}/package.json'`,
		// A git repository would change halfway.
		`git -C '${root}' branch -d x`,
		`git -C '${root}' commit --allow-empty -m x`,
		`git -C '${root}' worktree remove '${base}/w'`,
		// A process outside the sandbox does the work.
		`python3 -c 'import os; os.system("osascript x.scpt ${root}")'`,
		`python3 -c 'import subprocess; subprocess.run(["ssh","localhost","touch ${root}/a"])'`,
	];
	for (const command of refused) assert.match(String(g.call(command).refused), /Blocked a change to the live xiegent checkout/, command);
	// bg_run keeps the refusal; so does every command without the protection.
	const [[read]] = reads(root);
	assert.match(String(g.call(read, "bg_run").refused), /Blocked a change to the live xiegent checkout/);
	assert.match(String(guard(root, work, { shield: false }).call(read).refused), /Blocked a change to the live xiegent checkout/);
});

/** Commands of the kinds the guard of the .git folders refused in recorded sessions although their code only speaks of one. */
const speaks = [
	[`python3 - <<'E'\nt="see /repo/.git/config"\nopen('note.txt','w').write(t)\nE`, "note.txt"],
	[`python3 - <<'E'\nimport glob,re\nfor p in glob.glob('*.md'): pass\nopen('out.txt','w').write(re.sub(r"a|.*", "b", "a"))\nE`, "out.txt"],
	[`cat > e.mjs <<'E'\nimport fs from "node:fs";\nfs.writeFileSync("rec.txt", "/w/.git/xiegent-verify.json");\nE\nnode e.mjs`, "rec.txt"],
];

test("code that only speaks of a .git folder runs, with every .git folder write-protected", (t) => {
	const { root, work } = checkout(t);
	const g = guard(root, work);
	const old = guard(root, work, { shield: false });
	for (const [command, file] of speaks) {
		assert.match(String(old.call(command).refused), /files inside the git directory/, command);
		assert.match(String(g.call(command, "bg_run").refused), /files inside the git directory/, command);
		const res = g.call(command);
		assert.equal(res.refused, undefined, command);
		assert.notEqual(res.runs, command, `runs without the protection: ${command}`);
		if (!MAC) continue;
		const r = run(res.runs, work);
		assert.equal(r.status, 0, `${command}\n${r.out}`);
		assert.ok(fs.existsSync(path.join(work, file)), command);
		assert.match(hintOf(g.result(res.id, r.out), r.out), /^\[guardrails\] This command ran with every \.git folder, also in temp folders, write-protected[^\n]*$/);
	}
	// Code that speaks of both: both are protected.
	const before = fingerprint(root);
	const both = g.call(`python3 - <<'E'\nimport os\nopen("b.txt","w").write("/x/.git/config")\nfor f in (lambda: open("${root}/config/a.json","a").write("x"), lambda: os.mkdir("."+"git")):\n    try: f()\n    except PermissionError: print("stopped")\nE`);
	assert.equal(both.refused, undefined);
	if (!MAC) return;
	assert.equal(run(both.runs, work).out, "stopped\nstopped\n");
	// This checkout is in a temp folder: the note must not say that writes into a .git folder work there.
	assert.match(g.result(both.id, "mkdir: Operation not permitted", true), /in every folder, writes into a \.git folder and to a push verification record/);
	assert.equal(fingerprint(root), before);
	assert.deepEqual([fs.existsSync(path.join(work, "b.txt")), fs.existsSync(path.join(work, ".git"))], [true, false]);
});

test("the hint and refusal note leave the structured bash result as received", (t) => {
	const { root, work } = checkout(t);
	const g = guard(root, work);
	const command = `${reads(root)[0][0]}\n${speaks[0][0]}`;
	for (const [output, exit_code] of [["ok\n", 0], ["Operation not permitted\n", 1]]) {
		const structuredContent = { output, exit_code, truncated: false, wall_time_seconds: 0 };
		const res = g.resultEvent(g.call(command).id, output, exit_code !== 0, { structuredContent });
		assert.deepEqual(res.content[0], { type: "text", text: output });
		assert.ok(res.content[1].text.startsWith(exit_code ? `[guardrails] This command ran with ${root} write-protected:` : `[guardrails] This command ran with ${root} and every .git folder, also in temp folders, write-protected`));
		assert.equal(res.structuredContent, structuredContent);
		assert.equal(res.structuredContent.output, output);
		const masked = g.resultEvent(g.call(command).id, output, exit_code !== 0);
		assert.equal(Object.hasOwn(masked, "structuredContent"), false);
	}
	const record = g.call(`python3 -c 'print("xiegent-verify.json")'`);
	assert.match(record.runs, /sandbox-exec/);
	assert.match(hintOf(g.result(record.id, "xiegent-verify.json\n"), "xiegent-verify.json\n"), /xiegent-verify\.json/);
});

test("an interrupted protected call does not leave a hint on a plain call reusing its id", (t) => {
	const { root, work } = checkout(t);
	const g = guard(root, work);
	const first = g.call(speaks[0][0]);
	assert.match(first.runs, /sandbox-exec/);
	// Pi skips tool_result when the call is aborted or another guard blocks it before execution.
	const next = g.call("echo plain", "bash", first.id);
	assert.equal(next.runs, "echo plain");
	assert.equal(g.result(next.id, "plain\n"), "plain\n");
});

test("a refused write that the output hides still leaves a hint", { skip: MAC ? false : "needs macOS sandbox-exec" }, (t) => {
	const { root, work } = checkout(t);
	const g = guard(root, work);
	// As with a test file that makes repositories in temp folders: the pipe hides the reason and the exit code.
	fs.writeFileSync(path.join(work, "suite.sh"), "mkdir repo && git init -q repo && echo pass 1 || echo fail 1\n");
	const res = g.call(`${speaks[1][0]}\nbash suite.sh 2>&1 | grep -E 'pass|fail'`);
	const r = run(res.runs, work);
	assert.deepEqual([r.status, r.out], [0, "fail 1\n"]);
	const gitHint = hintOf(g.result(res.id, r.out), r.out);
	assert.match(gitHint, /every \.git folder, also in temp folders, write-protected.*`git init`/);
	assert.ok(gitHint.includes("only if it does not write directly into a .git folder or to xiegent-verify.json; to change a repository, use git itself."), gitHint);
	assert.equal(g.result("other", r.out), r.out, "a command that ran without the protection has no note");

	// A heredoc script that directly writes .git/config runs shielded and leaves the script on disk: the hint must not advise running it alone.
	execFileSync("git", ["init", "-q", work]);
	const beforeConfig = fs.readFileSync(path.join(work, ".git", "config"), "utf8");
	const hiddenGitWrite = `cat > edit_git.py <<'E'\nopen(".git/config", "a").write("\\n# injected\\n")\nE\npython3 edit_git.py >/dev/null 2>&1 || echo fail`;
	for (const [label, command, checkRoot] of [
		["gitDirs only", hiddenGitWrite, false],
		["both", `${reads(root)[0][0]}\n${hiddenGitWrite}`, true],
	]) {
		const c = g.call(command);
		assert.equal(c.refused, undefined, label);
		assert.match(c.runs, /sandbox-exec/, label);
		const out = run(c.runs, work);
		assert.equal(out.status, 0, `${label}: ${out.out}`);
		assert.ok(out.out.endsWith("fail\n"), `${label}: ${out.out}`);
		assert.equal(fs.readFileSync(path.join(work, ".git", "config"), "utf8"), beforeConfig, label);
		const h = hintOf(g.result(c.id, out.out), out.out);
		if (checkRoot) {
			assert.match(h, /Outside the temp and cache folders it could not remove or rename files either\./, label);
			assert.ok(h.includes(`only if it does not write below ${root} or directly into a .git folder or to xiegent-verify.json; to change files below ${root}, use \`git worktree add\` and work in that worktree, and to change a repository, use git itself.`), h);
		} else {
			assert.ok(h.includes("only if it does not write directly into a .git folder or to xiegent-verify.json; to change a repository, use git itself."), h);
		}
	}
});

test("every statement in shieldHint matches sandbox-exec for root only, gitDirs only, and both", { skip: MAC ? false : "needs macOS sandbox-exec" }, (t) => {
	const { base, root, work } = checkout(t);
	const outside = path.join(base, "outside");
	const scratch = path.join(base, "scratch");
	fs.mkdirSync(outside);
	fs.mkdirSync(scratch);
	const probe = (protection) => {
		const dir = fs.mkdtempSync(path.join(outside, "o-"));
		const tmp = fs.mkdtempSync(path.join(scratch, "s-"));
		for (const d of [dir, tmp]) {
			fs.writeFileSync(path.join(d, "rm.txt"), "x");
			fs.writeFileSync(path.join(d, "mv.txt"), "x");
			fs.mkdirSync(path.join(d, ".git"));
			fs.writeFileSync(path.join(d, ".git", "config"), "c");
		}
		const script = [
			"import os",
			"def ok(fn):",
			"    try:",
			"        fn()",
			"        return '1'",
			"    except OSError:",
			"        return '0'",
			`print(','.join([`,
			`    ok(lambda: open(${JSON.stringify(path.join(root, "w.txt"))}, 'w').write('x')),`,
			`    ok(lambda: os.unlink(${JSON.stringify(path.join(dir, "rm.txt"))})),`,
			`    ok(lambda: os.rename(${JSON.stringify(path.join(dir, "mv.txt"))}, ${JSON.stringify(path.join(dir, "mv2.txt"))})),`,
			`    ok(lambda: os.unlink(${JSON.stringify(path.join(tmp, "rm.txt"))})),`,
			`    ok(lambda: os.rename(${JSON.stringify(path.join(tmp, "mv.txt"))}, ${JSON.stringify(path.join(tmp, "mv2.txt"))})),`,
			`    ok(lambda: open(${JSON.stringify(path.join(dir, ".git", "config"))}, 'a').write('x')),`,
			`    ok(lambda: open(${JSON.stringify(path.join(tmp, ".git", "config"))}, 'a').write('x')),`,
			`    ok(lambda: open(${JSON.stringify(path.join(dir, "xiegent-verify.json"))}, 'w').write('{}')),`,
			`    ok(lambda: open(${JSON.stringify(path.join(tmp, "xiegent-verify.json"))}, 'w').write('{}')),`,
			`]))`,
		].join("\n");
		const probeFile = path.join(work, "probe.py");
		fs.writeFileSync(probeFile, `${script}\n`);
		const r = run(shieldedCommand(`python3 ${JSON.stringify(probeFile)}`, protection, [scratch]), work);
		assert.equal(r.status, 0, r.out);
		return r.out.trim();
	};
	// Order: rootWrite, outRm, outRename, tmpRm, tmpRename, outGit, tmpGit, outVerify, tmpVerify
	assert.equal(probe({ root }), "0,0,0,1,1,0,1,1,1", "root only");
	assert.equal(probe({ gitDirs: true }), "1,1,1,1,1,0,0,0,0", "gitDirs only");
	assert.equal(probe({ root, gitDirs: true }), "0,0,0,1,1,0,0,0,0", "both");
});

test("a write into a .git folder that the text hides fails under the protection, in any spelling, and git still reads", { skip: MAC ? false : "needs macOS sandbox-exec" }, (t) => {
	const { root, work } = checkout(t);
	const g = guard(path.join(work, "elsewhere"), root);
	const before = fingerprint(path.join(root, ".git"));
	const code = (body) => `python3 - <<'E'\nimport os\nnote="/r/.git/config"\n${body}\nE`;
	for (const body of [
		`open("."+"git/config","w").write("x")`,
		`open("."+"GIT/config","a").write("x")`,
		`os.symlink("."+"git","l"); open("l/config","w").write("x")`,
		`os.link("."+"git/config","h"); open("h","w").write("x")`,
		`os.mkdir("."+"git/hooks2")`,
		`os.chmod("."+"git/config",0o777)`,
		`open("xiegent-"+"verify.json","w").write("{}")`,
	]) {
		const res = g.call(code(body));
		assert.notEqual(res.runs, undefined, `${body}: ${res.refused}`);
		const r = run(res.runs, root);
		assert.match(r.out, /operation not permitted/i, body);
		assert.match(g.result(res.id, r.out, true), /ran with every \.git folder and the push verification records write-protected/, body);
		assert.equal(fingerprint(path.join(root, ".git")), before, body);
		assert.equal(fs.existsSync(path.join(root, "xiegent-verify.json")), false, body);
	}
	const read = run(shieldedCommand("git status --short && git log --oneline && git diff && echo y > new.txt && cat new.txt", { gitDirs: true }), root);
	assert.equal(read.status, 0, read.out);
	assert.match(read.out, /first[\s\S]*y/);
	// ps and top are setuid: the system refuses to start them inside a sandbox.
	for (const protection of [{ gitDirs: true }, { root }]) {
		const shown = run(shieldedCommand("ps -o pid= -p $$ >/dev/null && top -l 1 -n 0 >/dev/null && echo shown", protection), work);
		assert.deepEqual(shown, { status: 0, out: "shown\n" });
	}
});

test("in a repository whose git folder has another name than .git, code that speaks of one stays refused", { skip: process.platform === "win32" && "symlinks" }, (t) => {
	const { base, root, work } = checkout(t);
	const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "pipe" });
	const at = (name) => path.join(base, name);
	git(base, "init", "-q", "--separate-git-dir", at("store"), at("unborn"));
	git(base, "init", "-q", "--separate-git-dir", at("store2"), at("separate"));
	git(at("separate"), "commit", "-q", "--allow-empty", "-m", "a");
	git(at("separate"), "worktree", "add", "-q", at("linked"));
	fs.cpSync(root, at("symlinked"), { recursive: true });
	fs.renameSync(path.join(at("symlinked"), ".git"), at("store3"));
	fs.symlinkSync(at("store3"), path.join(at("symlinked"), ".git"));
	git(base, "init", "-q", "--bare", at("bare"));
	git(base, "init", "-q", "--separate-git-dir", at(".git "), at("spaced"));
	const [[speak]] = speaks;
	for (const name of ["unborn", "separate", "linked", "symlinked", "bare", "spaced"]) assert.match(String(guard(root, at(name)).call(speak).refused), /files inside the git directory/, name);
	git(root, "worktree", "add", "-q", at("usual"));
	for (const dir of [work, at("usual")]) assert.equal(guard(at("live"), dir).call(speak).refused, undefined, dir);
	// The environment can make git answer for another repository than the one the folder lies in, or for none.
	const callWith = (env, dir) => {
		const saved = Object.keys(env).map((name) => [name, process.env[name]]);
		Object.assign(process.env, env);
		try {
			return guard(at("live"), dir).call(speak).refused;
		} finally {
			for (const [name, value] of saved) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	};
	const sub = path.join(at("separate"), "sub");
	fs.mkdirSync(sub);
	fs.mkdirSync(at("tree-data"));
	fs.writeFileSync(path.join(at("tree-data"), "HEAD"), "ref: refs/heads/main\n");
	fs.writeFileSync(path.join(at("tree-data"), "commondir"), `${path.join(root, ".git")}\n`);
	for (const [env, dir] of [
		[{ GIT_DIR: path.join(root, ".git") }, at("separate")],
		[{ GIT_DIR: at("missing") }, at("separate")],
		[{ GIT_COMMON_DIR: path.join(root, ".git") }, at("separate")],
		[{ GIT_CEILING_DIRECTORIES: at("separate") }, sub],
		[{ GIT_DIR: at("store2") }, work],
		[{ GIT_DIR: at("tree-data") }, work],
	]) assert.match(String(callWith(env, dir)), /files inside the git directory/, JSON.stringify(env));
	for (const [env, dir] of [
		[{ GIT_DIR: path.join(root, ".git") }, work],
		[{ GIT_DIR: ".git" }, path.join(root, "config")],
		[{ GIT_CEILING_DIRECTORIES: base }, at("usual")],
	]) assert.equal(callWith(env, dir), undefined, JSON.stringify(env));
	// A git that gives no answer says nothing about the folder.
	fs.mkdirSync(at("bin"));
	assert.match(String(callWith({ PATH: at("bin") }, root)), /files inside the git directory/, "no git");
	fs.writeFileSync(path.join(at("bin"), "git"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	assert.match(String(callWith({ PATH: at("bin") }, root)), /files inside the git directory/, "a git that prints nothing");
});

test("a write into a .git folder that the guard can read, and what the protection does not cover, stays refused", (t) => {
	const { root, work } = checkout(t);
	const g = guard(root, work);
	const [[speak]] = speaks;
	for (const command of [
		"echo x > .git/config",
		"echo '{}' > .git/xiegent-verify.json",
		"cp hook .git/hooks/pre-push",
		"sed -i '' s/a/b/ .git/config",
		"tee .git/HEAD < a",
		"python3 -c 'import shutil; shutil.rmtree(\"/r/.git/hooks\")'",
		`${speak}\nrm -rf old`,
		`${speak}\ngit commit -am x`,
		`${speak}\nssh host true`,
		// The same change of a repository as code writes it, over two lines, and through other programs: the edit before it would stay without its commit.
		...[
			`subprocess.run(["git", "add", "-A"], check=True)`,
			`subprocess.run(["git","-C",d,"commit","-qam","x"])`,
			`subprocess.run([\n    "git",\n    "commit",\n    "-qam",\n    "x",\n])`,
			`subprocess.run(["/usr/bin/git", "add", "a"], check=True)`,
			`subprocess.run(["git", "checkout-index", "-a", "-f"])`,
			`subprocess.run(["git", "stash"])`,
			`subprocess.run(["git", "branch", "-D", "x"])`,
			`subprocess.run(["git", "tag", "v1"])`,
			`subprocess.run(["git", "config", "a.b", "c"])`,
			`git("push", "origin")`,
			`from shutil import copy, move\nmove("old", "new")`,
			`from os import remove\nremove("old")`,
		].map((line) => `python3 - <<'E'\nnote="/r/.git/config"\nopen("a","w").write(note)\n${line}\nE`),
		`node - <<'E'\nrequire("fs").writeFileSync("a","/r/.git/config");\nrequire("child_process").execFileSync("git", ["commit", "-qam", "x"]);\nE`,
		`node - <<'E'\nrequire("fs").writeFileSync("a","/r/.git/config");\nrequire("fs-extra").moveSync("old", "new");\nE`,
		`${speak}\ngit \\\n  commit -am x`,
		`${speak}\ngit stage a`,
		`${speak}\ngit checkout-index -a -f`,
		`${speak}\ngit -c a.b=c symbolic-ref HEAD refs/heads/x`,
		`${speak}\ngh pr checkout 5`,
		`${speak}\nnpm version patch`,
	]) assert.match(String(g.call(command).refused), /files inside the git directory/, command);
	// Code that only asks git still runs.
	for (const line of [`"git", "log", "--oneline"`, `"/usr/bin/git", "log"`, `"git", "stash", "list"`, `"git", "branch", "--show-current"`, `"git", "worktree", "list"`, `"git", "config", "--get", "a.b"`]) {
		assert.equal(g.call(`python3 - <<'E'\nimport subprocess\nopen("a","w").write("/r/.git/config")\nsubprocess.run([${line}])\nE`).refused, undefined, line);
	}
});

test("a command that does not touch the live checkout is not changed", (t) => {
	const { root, work } = checkout(t);
	const g = guard(root, work);
	for (const command of ["ls -la", "npm test", "xcodebuild -scheme App build", `cat '${root}/config/a.json'`]) assert.equal(g.call(command).runs, command);
});

test("the protection is offered on macOS only, and has a switch", () => {
	assert.equal(liveShieldAvailable("linux"), false);
	assert.equal(liveShieldAvailable("win32"), false);
	const saved = process.env.XIEGENT_LIVE_SHIELD;
	try {
		process.env.XIEGENT_LIVE_SHIELD = "off";
		assert.equal(liveShieldAvailable("darwin"), false);
		// The caller may have it switched off.
		delete process.env.XIEGENT_LIVE_SHIELD;
		if (MAC) assert.equal(liveShieldAvailable(), true);
	} finally {
		if (saved === undefined) delete process.env.XIEGENT_LIVE_SHIELD;
		else process.env.XIEGENT_LIVE_SHIELD = saved;
	}
});

test("quotes, line breaks and a root with a quote or Hangul survive the wrapping", { skip: MAC ? false : "needs macOS sandbox-exec" }, (t) => {
	const { root, work } = checkout(t, "it's 가 \"x\"");
	const command = `printf '%s|' 'a'\\''b' "c $((1+1))" $'t\\tb'\ncat <<'E'\n$HOME 'q' \\\nE\nexit 3`;
	const plain = run(command, work);
	const wrapped = run(shieldedCommand(command, { root }), work);
	assert.deepEqual(wrapped, plain);
	assert.equal(plain.status, 3);
	const r = run(shieldedCommand(`echo x > "$0"`.replace("$0", path.join(root, "n.txt").replace(/(["\\$`])/g, "\\$1")), { root }), work);
	assert.match(r.out, /operation not permitted/i);
	assert.equal(fs.existsSync(path.join(root, "n.txt")), false);
});
