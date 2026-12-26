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
		call(command, toolName = "bash") {
			const event = { type: "tool_call", toolName, toolCallId: `c${++n}`, input: { command, ...(toolName === "bg_run" ? { label: "t" } : {}) } };
			for (const fn of handlers.tool_call) {
				const res = fn(event, { cwd });
				if (res?.block) return { id: event.toolCallId, refused: String(res.reason) };
			}
			return { id: event.toolCallId, runs: event.input.command };
		},
		result(id, text, isError = false) {
			const event = { type: "tool_result", toolName: "bash", toolCallId: id, input: {}, content: [{ type: "text", text }], isError };
			for (const fn of handlers.tool_result) {
				const res = fn(event, { cwd });
				if (res?.content) return res.content.map((c) => c.text).join("\n");
			}
			return text;
		},
	};
}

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
		assert.equal(g.result(res.id, r.out), r.out, "no note on a command that worked");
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
		assert.match(run(shieldedCommand(command, root), work).out, /operation not permitted/i, command);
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
	const inside = (command) => run(shieldedCommand(command, root, [scratch]), work);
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
	for (const word of ["git ", "chmod ", "ssh", "rm-"]) {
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
	const wrapped = run(shieldedCommand(command, root), work);
	assert.deepEqual(wrapped, plain);
	assert.equal(plain.status, 3);
	const r = run(shieldedCommand(`echo x > "$0"`.replace("$0", path.join(root, "n.txt").replace(/(["\\$`])/g, "\\$1")), root), work);
	assert.match(r.out, /operation not permitted/i);
	assert.equal(fs.existsSync(path.join(root, "n.txt")), false);
});
