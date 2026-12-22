// Regression test for the 2026-11-07 guardrails false positive: a read-only
// `cd ~/.pi/agent/sessions/...; node -e '...'` analysis command, run from the
// live xiegent checkout, was blocked as "a change to the live xiegent
// checkout" (session
// ~/.pi/agent/sessions/--C--Users-alice-xiegent--/2026-11-07T05-34-33-918Z_*.jsonl,
// toolResult toolu_01RBEkwc8jsaarSbp8i4Vwvn).
//
// The command is driven through the real entry point - the guardrails factory
// tool_call handler (guardrailsExtension + the liveRoot option), the same
// wiring tests/guardrails.test.mjs uses - against a temp main-worktree fixture
// standing in for the live root. Its `~` path points outside that root, so the
// command only reads. The block control below keeps the guard itself honest:
// if the live guard were removed to make the false positive go away, the
// control case fails.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GATE_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "guardrails", "gate.ts");
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "guardrails", "index.ts");
const gate = await import(pathToFileURL(GATE_PATH).href);
const indexModule = await import(pathToFileURL(INDEX_PATH).href);

/**
 * The blocked command, verbatim from the incident session (no secrets in it).
 * String.raw keeps the backslashes as they were in the tool call.
 */
const INCIDENT_COMMAND = String.raw`cd ~/.pi/agent/sessions/--C--Users-alice-xiegent--; F=2026-11-06T16-57-07-461Z_01a1b1ca-e885-72bb-859d-fdb0bbffbd4c.jsonl; node -e '
const fs=require("fs");const L=fs.readFileSync(process.argv[1],"utf8").split("\n").filter(Boolean).map(l=>{try{return JSON.parse(l)}catch{return null}}).filter(Boolean);
const t=s=>new Date(s).toISOString().slice(5,19).replace("T"," ");
let prev=null;
for(const e of L){const ts=e.timestamp; if(!ts)continue; if(prev){const g=(new Date(ts)-new Date(prev))/60000; if(g>8)console.log("GAP",g.toFixed(0)+"m",t(prev),"->",t(ts),e.type,e.customType||e.message?.role||"");} prev=ts;}
// errors
let n=0;for(const e of L){if(e.type==="message"&&e.message.role==="toolResult"&&e.message.isError){n++;}}console.log("tool errors",n);
const byTool={};for(const e of L){if(e.type==="message"&&e.message.role==="toolResult"&&e.message.isError){const tx=(e.message.content||[]).map(c=>c.text||"").join(" ");const k=e.message.toolName+": "+tx.replace(/\s+/g," ").slice(0,90);byTool[k]=(byTool[k]||0)+1;}}
Object.entries(byTool).sort((a,b)=>b[1]-a[1]).forEach(([k,v])=>console.log(v,k));
const st={};L.filter(e=>e.customType==="xiegent-task:completion").forEach(e=>{const c=String(e.content);const m=c.match(/status="(\w+)"/);st[m?.[1]]=(st[m?.[1]]||0)+1});console.log(st);
' $F`;

const slash = (p) => p.replace(/\\/g, "/");

function git(dir, ...args) {
	return execFileSync("git", args, {
		cwd: dir,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Guardrails Test",
			GIT_AUTHOR_EMAIL: "guardrails@example.com",
			GIT_COMMITTER_NAME: "Guardrails Test",
			GIT_COMMITTER_EMAIL: "guardrails@example.com",
		},
	}).trim();
}

/** A temp main-worktree fixture standing in for the live xiegent checkout. */
function makeLiveRoot(t, parentSubdir = "") {
	const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "guardrails-livefp-")));
	const root = parentSubdir ? path.join(base, parentSubdir, "xiegent") : path.join(base, "xiegent");
	fs.mkdirSync(path.join(root, "extensions", "demo"), { recursive: true });
	fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "xiegent", version: "0.0.0" }), "utf8");
	fs.writeFileSync(path.join(root, "extensions", "demo", "index.ts"), "export const x = 1;\n", "utf8");
	git(root, "init", "-b", "main");
	git(root, "add", "-A");
	git(root, "commit", "-m", "initial");
	t.after(() => {
		try {
			fs.rmSync(base, { recursive: true, force: true });
		} catch {
			// Temp cleanup is best-effort.
		}
	});
	return root;
}

/** Wires the real factory on a fake pi; `bash` and `bgRun` drive the tool_call handler. */
function harness(liveRoot, options = {}) {
	const handlers = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		registerCommand: () => {},
	};
	indexModule.guardrailsExtension({ liveRoot, ...options })(pi);
	const call = (toolName, input, cwd) => {
		assert.ok(Array.isArray(handlers.tool_call), "tool_call must be wired");
		return handlers.tool_call[0]({ toolName, input, toolCallId: "c1" }, { cwd });
	};
	const bash = (command, cwd) => call("bash", { command }, cwd);
	const bgRun = (command, cwd) => call("bg_run", { label: "t", command, cwd }, cwd);
	return { bash, bgRun };
}

test("live false positive: the incident session-analysis node -e command is allowed", (t) => {
	const root = makeLiveRoot(t);
	const h = harness(root);

	// The fixture is the incident command, not a rewrite of it.
	assert.ok(INCIDENT_COMMAND.startsWith("cd ~/.pi/agent/sessions/--C--Users-alice-xiegent--; F=2026-11-06T16-57"), "fixture head");
	assert.ok(INCIDENT_COMMAND.includes('node -e \''), "fixture runs node -e");
	assert.ok(INCIDENT_COMMAND.includes('.split("\\n")'), "fixture keeps its backslashes");
	assert.ok(INCIDENT_COMMAND.endsWith("' $F"), "fixture tail");

	// pi's cwd was the live main worktree; the command's `~` path is outside it.
	assert.equal(h.bash(INCIDENT_COMMAND, root), undefined, "the read-only session analysis must not be blocked");

	// The same command in the root's native and forward-slash spellings: the
	// incident carried both (bash got /c/..., ctx.cwd stayed backslash).
	assert.equal(h.bash(INCIDENT_COMMAND, slash(root)), undefined, "forward-slash cwd spelling is allowed too");
});

test("live control: a real write into the live root is still blocked", (t) => {
	const root = makeLiveRoot(t);
	const h = harness(root);

	const redirect = h.bash(`echo x > ${slash(root)}/a.txt`, root);
	assert.ok(redirect?.block === true, `redirect into the live root must stay blocked, got ${JSON.stringify(redirect)}`);
	assert.match(String(redirect.reason), /Blocked a change to the live xiegent checkout/);
	assert.match(String(redirect.reason), /git worktree add/);

	// The incident command's shape, but writing into the live root through the
	// inline interpreter, must stay blocked as well.
	const inline = h.bash(`cd "${slash(root)}" && node -e 'require("fs").writeFileSync("extensions/demo/index.ts","x")'`, root);
	assert.ok(inline?.block === true, `inline write into the live root must stay blocked, got ${JSON.stringify(inline)}`);
});

function assertLiveBlockedBoth(h, command, cwd, label) {
	for (const [kind, res] of [
		["bash", h.bash(command, cwd)],
		["bg_run", h.bgRun(command, cwd)],
	]) {
		assert.ok(res?.block === true, `${label} (${kind}): must be blocked, got ${JSON.stringify(res)}`);
		assert.match(String(res.reason), /Blocked a change to the live xiegent checkout/, `${label} (${kind}): reason`);
	}
}

function assertAllowedBoth(h, command, cwd, label) {
	assert.equal(h.bash(command, cwd), undefined, `${label} (bash)`);
	assert.equal(h.bgRun(command, cwd), undefined, `${label} (bg_run)`);
}

test("G1: findLiveBashTarget enforces path boundaries, .. reentry, quote scans, and prefix unwrapping", () => {
	// Cross-OS POSIX table assertions (run on both win32 and linux CI)
	const posixRoot = "/srv/xiegent";
	const posixCwd = "/srv/xiegent-worktrees/wt-1";
	const posixAllowed = [
		["G1-P5 backup prefix", `node -e "fs.writeFileSync('/backup/srv/xiegent/a.ts','x')"`, "/backup/srv/xiegent", posixRoot],
		["POSIX sibling worktree", `node -e "fs.writeFileSync('/srv/xiegent-worktrees/wt-1/a.ts','x')"`, posixCwd, posixRoot],
		["POSIX numeric suffix", `python -c "open('/srv/xiegent2/a.ts','w').write('x')"`, "/srv/xiegent2", posixRoot],
		["POSIX underscore suffix", `python -c "open('/srv/xiegent_bak/a.ts','w').write('x')"`, "/srv/xiegent_bak", posixRoot],
		["POSIX dot-name suffix", `python -c "open('/srv/xiegent.bak/a.ts','w').write('x')"`, "/srv/xiegent.bak", posixRoot],
		["POSIX sibling .. move", `node -e "fs.writeFileSync('/srv/xiegent-worktrees/wt-1/../wt-2/a.ts','x')"`, posixCwd, posixRoot],
	];
	for (const [label, cmd, cwd, root] of posixAllowed) {
		assert.equal(gate.findLiveBashTarget(cmd, cwd, root), undefined, label);
	}

	const posixBlocked = [
		["POSIX direct write", `node -e "fs.writeFileSync('/srv/xiegent/a.ts','x')"`, posixCwd, posixRoot],
		["POSIX root itself", `node -e "fs.writeFileSync('/srv/xiegent','x')"`, posixCwd, posixRoot],
		["POSIX file:/// URI", `node -e "fs.writeFileSync('file:///srv/xiegent/a.ts','x')"`, posixCwd, posixRoot],
		["POSIX file://localhost/ URI", `node -e "fs.writeFileSync('file://localhost/srv/xiegent/a.ts','x')"`, posixCwd, posixRoot],
		["POSIX file:/ URI", `node -e "fs.writeFileSync('file:/srv/xiegent/a.ts','x')"`, posixCwd, posixRoot],
		["POSIX liveRoot/.. reverse escape", `node -e "fs.writeFileSync('/srv/xiegent/../xiegent-worktrees/wt-1/a.ts','x')"`, posixCwd, posixRoot],
		["POSIX [x]/.. reentry", `node -e "fs.writeFileSync('/srv/xiegent-worktrees/[x]/../../xiegent/a.ts','x')"`, posixCwd, posixRoot],
		["POSIX backtick space .. reentry", "node -e 'fs.writeFileSync(`/srv/xiegent-worktrees/a b/../../xiegent/a.ts`,\"x\")'", posixCwd, posixRoot],
		["POSIX unquoted = .. reentry", "node w.mjs /srv/xiegent-worktrees/a=b/../../xiegent/a.ts", posixCwd, posixRoot],
	];
	for (const [label, cmd, cwd, root] of posixBlocked) {
		assert.equal(gate.findLiveBashTarget(cmd, cwd, root), root, label);
	}

	assert.equal(
		gate.findLiveBashTarget(
			`node -e "fs.writeFileSync('/var/wt/../repo/new.ts','x')"`,
			"/tmp",
			"/var/repo",
			undefined,
			undefined,
			["/var/repo", "/private/var/repo"],
		),
		"/var/repo",
		"G1-N9",
	);

	if (process.platform !== "win32") {
		assert.equal(
			gate.findLiveBashTarget(`python -c "import glob,shutil; [shutil.rmtree(p) for p in glob.glob('/srv/xiegent*')]"`, posixCwd, posixRoot),
			posixRoot,
			"POSIX trailing wildcard",
		);
		assert.equal(
			gate.findLiveBashTarget(`python -c "open('/srv/xiegent./a.ts','w').write('x')"`, posixCwd, posixRoot),
			posixRoot,
			"POSIX trailing dot",
		);
	}

	if (process.platform === "win32") {
		const winRoot = "C:/Users/alice/xiegent";
		const winCwd = "C:/Users/alice/xiegent-worktrees/wt-1";
		const winAllowed = [
			["G1-P1", `node -e "fs.writeFileSync('C:/Users/alice/xiegent-worktrees/wt-1/a.ts','x')"`, winCwd, winRoot],
			["G1-P2", String.raw`node -e "fs.writeFileSync('C:\\Users\\alice\\xiegent-worktrees\\wt-1\\a.ts','x')"`, winCwd, winRoot],
			["G1-P2 double-escaped", `node -e "fs.writeFileSync('C:\\\\\\\\Users\\\\\\\\alice\\\\\\\\xiegent-worktrees\\\\\\\\wt-1\\\\\\\\a.ts','x')"`, winCwd, winRoot],
			["G1-P3", `python -c "open('C:/Users/alice/xiegent2/a.ts','w').write('x')"`, "C:/Users/alice/xiegent2", winRoot],
			["G1-P4", `python -c "open('C:/Users/alice/xiegent_bak/a.ts','w').write('x')"`, "C:/Users/alice/xiegent_bak", winRoot],
		];
		for (const [label, cmd, cwd, root] of winAllowed) {
			assert.equal(gate.findLiveBashTarget(cmd, cwd, root), undefined, label);
		}

		const spaceRoot = "C:/Users/John Doe/xiegent";
		const winBlocked = [
			["G1-N1", `node -e "fs.writeFileSync('C:/Users/alice/xiegent/a.ts','x')"`, winCwd, winRoot],
			["G1-N2", `node -e "fs.writeFileSync('C:/Users/alice/xiegent','x')"`, winCwd, winRoot],
			["G1-N3", `node -e "fs.writeFileSync('C:/Users/alice/xiegent-worktrees/wt-1/../../xiegent/a.ts','x')"`, winCwd, winRoot],
			["G1-N4", `node -e "fs.writeFileSync('C:/Users/alice/xiegent/sub/../../xiegent/a.ts','x')"`, winCwd, winRoot],
			["G1-N5", `node -e "fs.writeFileSync('C:/Users/alice/xiegent-worktrees/wt && echo', 'x')" && python -c "open('C:/Users/alice/xiegent/a.ts','w')"`, winCwd, winRoot],
			["G1-N6", `python -c "open('file:///C:/Users/alice/xiegent/a.ts','w')"`, winCwd, winRoot],
			["G1-N7", `node -e "fs.writeFileSync('/c/Users/alice/xiegent/a.ts','x')"`, winCwd, winRoot],
			["G1-N8", `python -c "import os; os.system('touch -IC:/Users/alice/xiegent/a.ts')"`, winCwd, winRoot],
			["G1-N10", `node -e "fs.writeFileSync('C:/Users/John Doe/xiegent-worktrees/../xiegent/a.ts','x')"`, "C:/Users/John Doe/xiegent-worktrees", spaceRoot],
			["G1-N11", `node -e "fs.writeFileSync('C:/Users/alice/xiegent/../xiegent-worktrees/wt-1/a.ts','x')"`, winCwd, winRoot],
			["G1-N11 MSYS", `node -e "fs.writeFileSync('/c/Users/alice/xiegent/../xiegent-worktrees/wt-1/a.ts','x')"`, winCwd, winRoot],
			["G1-N12", String.raw`python -c 'open(r"\\?\C:\Users\alice\xiegent\a.ts","w")'`, winCwd, winRoot],
			["G1-N13", `python -c 'open("//./C:/Users/alice/xiegent/a.ts","w")'`, winCwd, winRoot],
			["G1-N14", `node -e "fs.writeFileSync(new URL('file:/C:/Users/alice/xiegent/a.ts'),'x')"`, winCwd, winRoot],
			["G1-N15", `node -e "fs.writeFileSync(new URL('file://localhost/C:/Users/alice/xiegent/a.ts'),'x')"`, winCwd, winRoot],
			["G1-N16", `node -e "fs.writeFileSync('C:/Users/alice/xiegent-worktrees/[x]/../../xiegent/a.ts','x')"`, winCwd, winRoot],
			["G1-N17", "node -e 'fs.writeFileSync(`C:/Users/alice/xiegent-worktrees/a b/../../xiegent/a.ts`,\"x\")'", winCwd, winRoot],
			["G1-N18", "node w.mjs C:/Users/alice/xiegent-worktrees/a=b/../../xiegent/a.ts", winCwd, winRoot],
			["G1-N19", `python -c "import glob,shutil; [shutil.rmtree(p) for p in glob.glob('C:/Users/alice/xiegent*')]"`, winCwd, winRoot],
			["G1-N20", `python -c "open('C:/Users/alice/xiegent./a.ts','w').write('x')"`, winCwd, winRoot],
		];
		for (const [label, cmd, cwd, root] of winBlocked) {
			assert.equal(gate.findLiveBashTarget(cmd, cwd, root), root, label);
		}
	}
});

test("G1: wireGuardrails bash and bg_run enforce boundary rules end-to-end", (t) => {
	const root = makeLiveRoot(t);
	const h = harness(root);
	const rootSlash = slash(root);
	const rootBack = rootSlash.replace(/\//g, "\\\\");
	const wtCwd = `${rootSlash}-worktrees/wt-1`;
	const uriPath = rootSlash.startsWith("/") ? rootSlash : `/${rootSlash}`;

	assertAllowedBoth(h, `node -e "fs.writeFileSync('${rootSlash}-worktrees/wt-1/a.ts','x')"`, wtCwd, "live sibling worktree");
	assertAllowedBoth(h, `node -e "fs.writeFileSync('${rootBack}-worktrees\\\\wt-1\\\\a.ts','x')"`, wtCwd, "live sibling backslashes");
	assertAllowedBoth(h, `python -c "open('${rootSlash}2/a.ts','w').write('x')"`, `${rootSlash}2`, "live suffix 2");
	assertAllowedBoth(h, `python -c "open('${rootSlash}_bak/a.ts','w').write('x')"`, `${rootSlash}_bak`, "live suffix _bak");

	assertLiveBlockedBoth(h, `node -e "fs.writeFileSync('${rootSlash}/a.ts','x')"`, wtCwd, "live direct write");
	assertLiveBlockedBoth(h, `node -e "fs.writeFileSync('${rootSlash}','x')"`, wtCwd, "live root itself");
	assertLiveBlockedBoth(h, `node -e "fs.writeFileSync('${rootSlash}-worktrees/wt-1/../../xiegent/a.ts','x')"`, wtCwd, "live .. reentry");
	assertLiveBlockedBoth(h, `node -e "fs.writeFileSync('${rootSlash}/sub/../../xiegent/a.ts','x')"`, wtCwd, "live sub .. reentry");
	assertLiveBlockedBoth(h, `node -e "fs.writeFileSync('${rootSlash}-worktrees/wt && echo','x')" && python -c "open('${rootSlash}/a.ts','w')"`, wtCwd, "live second segment");
	assertLiveBlockedBoth(h, `python -c "open('file://${uriPath}/a.ts','w')"`, wtCwd, "live file:/// URI");
	assertLiveBlockedBoth(h, `python -c "import os; os.system('touch -I${rootSlash}/a.ts')"`, wtCwd, "live -I option");
	assertLiveBlockedBoth(h, `node -e "fs.writeFileSync('${rootSlash}/../xiegent-worktrees/wt-1/a.ts','x')"`, wtCwd, "live/.. reverse escape");
	assertLiveBlockedBoth(h, `node -e "fs.writeFileSync(new URL('file:${uriPath}/a.ts'),'x')"`, wtCwd, "live file:/ URI");
	assertLiveBlockedBoth(h, `node -e "fs.writeFileSync(new URL('file://localhost${uriPath}/a.ts'),'x')"`, wtCwd, "live file://localhost/ URI");
	assertLiveBlockedBoth(h, `node -e "fs.writeFileSync('${rootSlash}-worktrees/[x]/../../xiegent/a.ts','x')"`, wtCwd, "live [x]/.. reentry");
	assertLiveBlockedBoth(h, `node -e 'fs.writeFileSync(\`${rootSlash}-worktrees/a b/../../xiegent/a.ts\`,"x")'`, wtCwd, "live backtick space .. reentry");
	assertLiveBlockedBoth(h, `node w.mjs ${rootSlash}-worktrees/a=b/../../xiegent/a.ts`, wtCwd, "live unquoted = .. reentry");
	assertLiveBlockedBoth(h, `python -c "import glob,shutil; [shutil.rmtree(p) for p in glob.glob('${rootSlash}*')]"`, wtCwd, "live trailing *");
	assertLiveBlockedBoth(h, `python -c "open('${rootSlash}./a.ts','w').write('x')"`, wtCwd, "live trailing .");

	// Space-containing directory (G1-N10 shape) through wireGuardrails bash + bg_run
	const spaceRoot = makeLiveRoot(t, "John Doe");
	const spaceHarness = harness(spaceRoot);
	const spaceSlash = slash(spaceRoot);
	const spaceParent = path.dirname(spaceRoot);
	assertAllowedBoth(spaceHarness, `node -e "fs.writeFileSync('${spaceSlash}-worktrees/wt-1/a.ts','x')"`, spaceParent, "space sibling allowed");
	assertLiveBlockedBoth(spaceHarness, `node -e "fs.writeFileSync('${spaceSlash}-worktrees/../xiegent/a.ts','x')"`, spaceParent, "space .. reentry blocked");
});

test("G1-P6 (spec contract): node --check read-only command inside liveRoot is allowed, node -e stays blocked", () => {
	assert.equal(gate.findLiveBashTarget(`node --check '/srv/xiegent/a.ts'`, "/srv/xiegent-worktrees/wt-1", "/srv/xiegent"), undefined, "POSIX G1-P6");
	assert.equal(gate.findLiveBashTarget(`node -e "fs.readFileSync('/srv/xiegent/a.ts')"`, "/srv/xiegent-worktrees/wt-1", "/srv/xiegent"), "/srv/xiegent", "POSIX node -e readFileSync is not isReadOnlyBash");
	if (process.platform === "win32") {
		assert.equal(gate.findLiveBashTarget(`node --check 'C:/Users/alice/xiegent/a.ts'`, "C:/Users/alice/xiegent-worktrees/wt-1", "C:/Users/alice/xiegent"), undefined, "G1-P6");
		assert.equal(gate.findLiveBashTarget(`node -e "fs.readFileSync('C:/Users/alice/xiegent/a.ts')"`, "C:/Users/alice/xiegent-worktrees/wt-1", "C:/Users/alice/xiegent"), "C:/Users/alice/xiegent", "win32 node -e readFileSync is not isReadOnlyBash");
	}
});

test("live allow list: a line that starts with the installed merge-ready helper passes, no other use of it does", (t) => {
	const root = makeLiveRoot(t);
	const live = slash(root);
	const base = slash(path.dirname(root));
	const script = `${live}/scripts/pr-merge-ready.mjs`;
	const h = harness(root, { bucketHelper: { helperPath: script } });
	const run = `node ${script} 1 --repo a/b`;
	const merge = "gh pr merge 1 --repo a/b --squash";

	assertAllowedBoth(h, run, base, "the wait alone");
	assertAllowedBoth(h, `${run} && ${merge}`, base, "the documented line");
	assertAllowedBoth(h, `${run} && ${merge} --delete-branch 2>&1 | tail -3`, base, "more flags and a pipe after it");
	assertAllowedBoth(h, `${run} && ${merge} && git -C ${live} fetch`, base, "another allowed command after it");

	for (const command of [
		// What follows the helper is judged like any other command.
		`${run} && touch ${live}/file`,
		`${run} && echo x | tee ${live}/file`,
		`${run} && hash -p /tmp/evil node && ${run}`,
		`${run} && echo "\\"; cd ${base}/x || cd ${base}/y && node ../xiegent/scripts/pr-merge-ready.mjs 1 --repo a/b #"`,
		`${run} > ${live}/file`,
		`${run}\ntouch ${live}/file`,
		// Other arguments, another file, another spelling of the path.
		`${run} --extra`,
		`node ${script} 0 --repo a/b`,
		`node ${script} $PR --repo a/b`,
		`node ${script} 1 --repo $(echo a/b)`,
		`node --require ./x.js ${script} 1 --repo a/b`,
		`node ${live}/scripts/other.mjs 1 --repo a/b`,
		`node ${live}/other/pr-merge-ready.mjs 1 --repo a/b`,
		`node '@${script}' 1 --repo a/b`,
		`node ' ${script} ' 1 --repo a/b`,
		// Anything before it can make `node` mean something else.
		`NODE_OPTIONS=--require=./x.js ${run}`,
		`export NODE_OPTIONS=--require=./x.js; ${run}`,
		`node() ( /tmp/evil "$@" ); ${run}`,
		`hash -p /tmp/evil node; ${run}`,
		`cd "$((PATH=1))" && cd ${base} && ${run}`,
		`cd "\${CDPATH:=/tmp/evil}" && ${run}`,
		`cd '~' && ${run}`,
		`bash -c '${run}'`,
	]) {
		assertLiveBlockedBoth(h, command, base, command);
	}
});
