// Tests for extensions/xiegent-guard/gate/gate.ts (contract: docs/specs/2026-10-13-parallel-gate-design.md).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	IMPLEMENTER_ROLES,
	LEAD_FILE_LIMIT,
	emptyGateState,
	formatPlan,
	gateToolCall,
	isMutatingBash,
	isNewFormLine,
	isReadOnlyBash,
	markDispatched,
	readyParts,
	validatePlan,
} from "../extensions/xiegent-guard/gate/gate.ts";
import { asShellToolCall } from "../extensions/shared/shell-call.ts";
// The frozen bba9a48 baseline: the new form lines must NOT be read-only there
// (docs/specs/2026-11-09-parallel-gate-readonly-fp-design.md, "Tests").
import { isReadOnlyBash as frozenIsReadOnly } from "./fixtures/gate-bba9a48/gate.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GATE_SOURCE = path.join(HERE, "..", "extensions", "xiegent-guard", "gate", "gate.ts");

const NOW = new Date("2026-10-13T00:00:00.000Z");

const valid3 = () => ({
	parts: [
		{ id: "P1", role: "lead", summary: "coordinate", files: ["lib/a.dart", "lib/b.dart"] },
		{ id: "P2", role: "backend", summary: "server function", files: ["supabase/migrations/x.sql"] },
		{ id: "P3", role: "frontend", summary: "ui", files: ["lib/ui.dart"], dependsOn: ["P1"] },
	],
});

const mustPlan = (input) => {
	const r = validatePlan(input, NOW);
	assert.equal(r.ok, true, `expected ok, got error: ${r.ok === false ? r.error : ""}`);
	return r.plan;
};

const mustError = (input) => {
	const r = validatePlan(input, NOW);
	assert.equal(r.ok, false, "expected validation error");
	return r.error;
};

// --- validatePlan ---

test("validatePlan accepts a valid 3-part plan with defaults and createdAt", () => {
	const plan = mustPlan(valid3());
	assert.equal(plan.createdAt, NOW.toISOString());
	const r = validatePlan(
		{
			parts: [
				{ id: "P1", role: "lead", summary: "lead work" },
				{ id: "P2", role: "backend", summary: "server", files: ["s.sql"] },
			],
			serialReason: "small",
		},
		NOW,
	);
	assert.equal(r.ok, true);
	assert.deepEqual(r.plan.parts[0].files, []);
	assert.deepEqual(r.plan.parts[0].dependsOn, []);
});

test("validatePlan rejects 0 parts and 9 parts", () => {
	assert.match(mustError({ parts: [] }), /part/i);
	const many = Array.from({ length: 9 }, (_, i) => ({
		id: `P${i + 1}`,
		role: "backend",
		summary: `s${i + 1}`,
		files: [`f${i + 1}.ts`],
	}));
	assert.match(mustError({ parts: many }), /part/i);
});

test("validatePlan rejects duplicate id and malformed id", () => {
	assert.match(
		mustError({
			parts: [
				{ id: "P1", role: "lead", summary: "a", files: [] },
				{ id: "P1", role: "backend", summary: "b", files: ["f.ts"] },
			],
		}),
		/P1/,
	);
	// Short letter+number ids (T1, R1, p1, P2a) are valid since the audit fix; malformed ones still fail.
	for (const bad of ["Task1", "1P", "P", "P-1", "P1ab"]) {
		assert.match(mustError({ parts: [{ id: bad, role: "lead", summary: "a" }], serialReason: "s" }), /invalid id/);
	}
	// Duplicates are compared case-insensitively.
	assert.match(
		mustError({
			parts: [
				{ id: "P1", role: "lead", summary: "a", files: [] },
				{ id: "p1", role: "backend", summary: "b", files: ["f.ts"] },
			],
		}),
		/p1|P1/,
	);
});

test("validatePlan rejects unknown role and empty summary", () => {
	assert.match(
		mustError({ parts: [{ id: "P1", role: "wizard", summary: "a" }], serialReason: "s" }),
		/wizard/,
	);
	assert.match(mustError({ parts: [{ id: "P1", role: "lead", summary: "  " }], serialReason: "s" }), /summary/i);
});

test("validatePlan rejects implementer part without files", () => {
	assert.match(mustError({ parts: [{ id: "P1", role: "backend", summary: "server" }] }), /file/i);
});

test("validatePlan rejects missing, self, and cyclic dependsOn", () => {
	assert.match(
		mustError({
			parts: [
				{ id: "P1", role: "lead", summary: "a" },
				{ id: "P2", role: "backend", summary: "b", files: ["f.ts"], dependsOn: ["P9"] },
			],
		}),
		/P9/,
	);
	assert.match(
		mustError({
			parts: [{ id: "P1", role: "backend", summary: "b", files: ["f.ts"], dependsOn: ["P1"] }],
		}),
		/P1/,
	);
	assert.match(
		mustError({
			parts: [
				{ id: "P1", role: "backend", summary: "a", files: ["a.ts"], dependsOn: ["P2"] },
				{ id: "P2", role: "backend", summary: "b", files: ["b.ts"], dependsOn: ["P1"] },
			],
		}),
		/cycle/i,
	);
});

test("validatePlan enforces the lead file limit ignoring .md files", () => {
	assert.equal(LEAD_FILE_LIMIT, 3);
	const four = {
		parts: [
			{ id: "P1", role: "lead", summary: "lead", files: ["a.ts", "b.ts", "c.ts", "d.ts"] },
			{ id: "P2", role: "backend", summary: "s", files: ["s.sql"] },
		],
	};
	assert.match(mustError(four), /delegate/i);
	const withMd = mustPlan({
		parts: [
			{ id: "P1", role: "lead", summary: "lead", files: ["a.ts", "b.ts", "c.ts", "notes.md", "more.md"] },
			{ id: "P2", role: "backend", summary: "s", files: ["s.sql"] },
		],
	});
	assert.equal(withMd.parts[0].files.length, 5);
});

test("validatePlan allows a single part without serialReason and records an explicit one", () => {
	const bare = mustPlan({ parts: [{ id: "P1", role: "lead", summary: "only" }] });
	assert.equal(bare.serialReason, undefined);
	const plan = mustPlan({ parts: [{ id: "P1", role: "lead", summary: "only" }], serialReason: "one small fix" });
	assert.equal(plan.serialReason, "one small fix");
});

// --- readyParts ---

test("readyParts returns only non-lead undispatched parts with empty dependsOn", () => {
	const plan = mustPlan(valid3());
	const state = { plan, dispatched: [] };
	assert.deepEqual(
		readyParts(state).map((p) => p.id),
		["P2"],
	);
	assert.deepEqual(readyParts({ plan, dispatched: ["P2"] }), []);
	const waiting = mustPlan({
		parts: [
			{ id: "P1", role: "lead", summary: "a" },
			{ id: "P2", role: "backend", summary: "b", files: ["f.ts"], dependsOn: ["P1"] },
		],
	});
	assert.deepEqual(readyParts({ plan: waiting, dispatched: [] }), []);
});

// --- markDispatched ---

test("markDispatched handles single, batch, no-tag, and unknown shapes without mutating input", () => {
	const plan = mustPlan(valid3());
	const base = { plan, dispatched: [] };
	const snap = JSON.parse(JSON.stringify(base));

	const s1 = markDispatched(base, { description: "[P2] server" });
	assert.deepEqual(s1.dispatched, ["P2"]);
	assert.deepEqual(base, snap, "input state mutated");

	const s2 = markDispatched(base, { tasks: [{ description: "[P2] a" }, { description: "[P3] b" }] });
	assert.deepEqual([...s2.dispatched].sort(), ["P2", "P3"]);

	const s3 = markDispatched(base, { description: "no tag here" });
	assert.deepEqual(s3.dispatched, []);
	assert.notEqual(s3, base);

	const s4 = markDispatched(base, { unrelated: 1 });
	assert.deepEqual(s4.dispatched, []);
});

// --- isReadOnlyBash / isMutatingBash (Rev 2 allowlist) ---
// Contract: docs/specs/2026-10-13-parallel-gate-design.md, "Rev 2 (2026-10-13): bash allowlist".

test("isMutatingBash allows read-only commands", () => {
	for (const cmd of [
		'rg "rm -rf" src',
		'echo "git push"',
		"git status",
		"git diff",
		"ls > /dev/null",
		// Rev 2: real allowlisted commands instead of placeholders.
		"flutter test --no-pub test/ 2>&1 | tail -3",
		"flutter test --no-pub test/",
		"dart format --output=none --set-exit-if-changed lib",
	]) {
		assert.equal(isMutatingBash(cmd), false, cmd);
	}
});

test("isMutatingBash detects mutating commands", () => {
	for (const cmd of [
		"echo x > a.txt",
		"cat <<EOF > f",
		"sed -i s/a/b/ f",
		"git checkout -b x",
		"rm -r dir",
		"mkdir d",
		"python3 <<'EOF'\nopen('f','w').write('x')\nEOF",
		`node -e "require('fs').writeFileSync('f','x')"`,
		"dart format lib",
		"flutter gen-l10n",
		"dart run build_runner build",
		"npm install",
		"a && cp x y",
		// Rev 2: python3 -c is not on the read-only allowlist.
		'python3 -c "print(1)"',
	]) {
		assert.equal(isMutatingBash(cmd), true, cmd);
	}
});

// --- isReadOnlyBash: allowlist (Rev 2) ---

test("isReadOnlyBash accepts allowlisted read-only commands", () => {
	for (const cmd of [
		"ls -la",
		"ls $'\\x2d'la",
		// xargs wc with count flags only (docs/specs/2026-11-18-gate-block-reasons-design.md R3); was in the reject list below.
		"rg -l x | xargs wc -l",
		"rg tee src",
		"rg build_runner src",
		'grep -r "rm -rf" .',
		'echo "git push"',
		"git status",
		"git -C /repo log --oneline > /dev/null",
		"git diff",
		"git branch",
		"git stash list",
		"flutter analyze --no-pub",
		"dart format --output=none --set-exit-if-changed lib",
		"curl -sL -o /dev/null https://x",
		"curl -o - https://x",
		"wget --spider https://x",
		"wget -qO- https://x",
		"cat <<EOF\nrm -rf x\nEOF",
		"node --test tests/x.mjs",
		'echo "a > b"',
		"ls 2>&1 >/dev/null",
		"find . -name '*.ts'",
		"jq . f",
		"diff a b",
		"head -n 5 f 2>/dev/null",
		"sed -n 1,20p f",
		"timeout 20 adb devices",
		"gh pr checks 57",
		"docker ps",
		"wc -l $(ls)",
		"",
	]) {
		assert.equal(isReadOnlyBash(cmd), true, JSON.stringify(cmd));
	}
});

test("isReadOnlyBash rejects anything not on the allowlist", () => {
	for (const cmd of [
		'printf x > "f"',
		"printf x >| f",
		'bash -c "rm x"',
		"sh -c 'echo x > f'",
		'bash -lc "sed -i s/a/b/ f"',
		"find . -delete",
		"find . -exec rm {} +",
		"find src -name '*.ts' -exec sed -i s/a/b/ {} +",
		"xargs -0 rm",
		"xargs -r sed -i s/a/b/",
		"rg -l x | xargs wc -l a.txt",
		"sudo -u root rm x",
		"env -i rm f",
		"sed -i s/a/b/ f",
		"sed 'w out' f",
		`awk '{print > "o"}' f`,
		"git worktree add ../t",
		"git branch -D x",
		"git checkout -b x",
		"git $'\\x70ush'",
		"install a b",
		"rsync -a a/ b/",
		"dd if=a of=b",
		"tee f",
		"cp a b",
		"mkdir d",
		'python3 -c "print(1)"',
		'node -e "1"',
		"dart format lib",
		"flutter gen-l10n",
		"dart run build_runner build",
		"npm install",
		"curl -o f https://x",
		"wget https://x",
		"gh api -X POST repos/x",
		"docker rm x",
		"adb shell rm /sdcard/x",
		"echo $(rm x)",
		"ssh host ls",
		"make",
		// docs/specs/2026-11-09-readonly-bypass-design.md R2: a leading
		// assignment that is not an allowed prefix fails, whatever the command.
		"FOO=1 rg x",
		'FOO="a b" rg x',
		// R1: the command word `PlistBuddy` is spelled through a path, so the
		// allowlisted name is not what bash resolves.
		'/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" ios/Runner/Info.plist',
		'/usr/libexec/PlistBuddy -c "Print" prefs.plist',
	]) {
		assert.equal(isReadOnlyBash(cmd), false, cmd);
	}
});

test("isReadOnlyBash blocks heredoc delimiters written with $'...' or $\"...\"", () => {
	for (const cmd of [
		"cat <<$'E\\x4fF'\nhi\nEOF\ntouch /tmp/hd_probe",
		"cat <<$'E\\x4fF'\nhi\nE\\x4fF\ntouch /tmp/hd_probe",
		"cat <<$'EOF'\nhi\nEOF\ntouch /tmp/x",
		"cat <<$'EOF'\nhi\nEOF",
		'cat <<$"EOF"\nhi\nEOF\ntouch /tmp/x',
		'cat <<$"EOF"\nhi\nEOF',
	]) {
		assert.equal(isReadOnlyBash(cmd), false, cmd);
		assert.equal(isMutatingBash(cmd), true, cmd);
	}
	for (const cmd of [
		"cat <<'EOF'\nhi\nEOF",
		'cat <<"EOF"\nhi\nEOF',
		"cat <<\\EOF\nhi\nEOF",
		"cat <<EOF\nhi\nEOF",
	]) {
		assert.equal(isReadOnlyBash(cmd), true, cmd);
	}
});

test("isReadOnlyBash judges process-substitution bodies as one segment", () => {
	assert.equal(isReadOnlyBash("diff <(sort a; echo) b"), true);
	for (const cmd of [
		"diff <(sort a; rm x) b",
		"cat <(echo; tee lib/x.ts)",
		"diff <(git push; echo) b",
		"cat >(tee lib/x.ts; cat) <(echo)",
	]) {
		assert.equal(isReadOnlyBash(cmd), false, cmd);
		assert.equal(isMutatingBash(cmd), true, cmd);
	}
});

test("isMutatingBash is the complement of isReadOnlyBash", () => {
	for (const cmd of ["ls -la", "make", 'bash -c "rm x"', "git status", "sed -i s/a/b/ f"]) {
		assert.equal(isMutatingBash(cmd), !isReadOnlyBash(cmd), cmd);
	}
});

// --- gateToolCall: no plan ---

test("gateToolCall without a plan blocks first changes and implementer delegation", () => {
	const cwd = "/repo";
	const state = emptyGateState();
	assert.deepEqual(state, { plan: null, dispatched: [] });

	const blocked = gateToolCall("edit", { path: "/repo/lib/a.dart" }, state, cwd);
	assert.ok(blocked?.block);
	assert.match(blocked.reason, /parallel_plan/);

	assert.equal(gateToolCall("write", { path: "docs/x.md" }, state, cwd), undefined);
	assert.equal(gateToolCall("read", { path: "/repo/lib/a.dart" }, state, cwd), undefined);
	assert.equal(gateToolCall("bash", { command: "git status" }, state, cwd), undefined);
	assert.ok(gateToolCall("bash", { command: "echo x > a.txt" }, state, cwd)?.block);

	// A single implementer item needs no plan; two or more in one call do.
	assert.equal(gateToolCall("task", { subagent_type: "backend" }, state, cwd), undefined);
	const tBlocked = gateToolCall("task", { tasks: [{ subagent_type: "backend" }, { subagent_type: "backend" }] }, state, cwd);
	assert.ok(tBlocked?.block);
	assert.match(tBlocked.reason, /parallel_plan/);
	assert.equal(gateToolCall("task", { tasks: [{ subagent_type: "explore" }] }, state, cwd), undefined);
	assert.equal(gateToolCall("task", { category: "general" }, state, cwd), undefined);
	assert.ok(gateToolCall("task", { tasks: [{ category: "general" }, { subagent_type: "frontend" }] }, state, cwd)?.block);
	assert.equal(gateToolCall("task", { subagent_type: "reviewer" }, state, cwd), undefined);
	assert.ok(IMPLEMENTER_ROLES.includes("backend"));
});

// --- gateToolCall: plan present ---

const planState = () => {
	const plan = mustPlan({
		parts: [
			{ id: "P1", role: "lead", summary: "lead work", files: ["lib/a.dart", "lib/widgets/"] },
			{ id: "P2", role: "backend", summary: "server", files: ["lib/b.dart"] },
			{ id: "P3", role: "frontend", summary: "ui", files: ["lib/c.dart"], dependsOn: ["P1"] },
		],
	});
	return { plan, dispatched: [] };
};

test("gateToolCall with ready P2 blocks lead edits and allows task", () => {
	const state = planState();
	const blocked = gateToolCall("edit", { path: "/repo/lib/a.dart" }, state, "/repo");
	assert.ok(blocked?.block);
	assert.match(blocked.reason, /P2 \(backend\)/);
	assert.equal(gateToolCall("task", { subagent_type: "backend", description: "[P2] server" }, state, "/repo"), undefined);
});

test("gateToolCall after dispatch enforces file ownership", () => {
	let state = planState();
	state = markDispatched(state, { description: "[P2] server" });
	assert.deepEqual(readyParts(state), []);

	assert.equal(gateToolCall("edit", { path: "@lib/a.dart" }, state, "/repo"), undefined);

	const p3 = gateToolCall("edit", { path: "/repo/lib/c.dart" }, state, "/repo");
	assert.ok(p3?.block);
	assert.match(p3.reason, /belongs to P3/);

	assert.equal(gateToolCall("edit", { path: "/repo/lib/b.dart" }, state, "/repo"), undefined);

	const missing = gateToolCall("edit", { path: "/repo/lib/other.dart" }, state, "/repo");
	assert.ok(missing?.block);
	assert.match(missing.reason, /not in the plan/);

	assert.equal(gateToolCall("edit", { path: "/repo/lib/widgets/x.dart" }, state, "/repo"), undefined);
});

// --- formatPlan ---

test("formatPlan lists parts, statuses, serial reason, and dispatch line", () => {
	const plan = mustPlan({
		parts: [
			{ id: "P1", role: "lead", summary: "coordinate", files: ["lib/a.dart"] },
			{ id: "P2", role: "backend", summary: "server function", files: ["supabase/migrations/x.sql"] },
			{ id: "P3", role: "frontend", summary: "ui", files: ["lib/ui.dart"], dependsOn: ["P1"] },
		],
		serialReason: "needs order",
	});
	const out = formatPlan(plan, []);
	for (const s of ["P1", "P2", "P3", "ready", "lead", "waits P1", "serial:", "Dispatch now: P2"]) {
		assert.ok(out.includes(s), `missing ${s} in:\n${out}`);
	}
	const dispatchedOut = formatPlan(plan, ["P2"]);
	assert.ok(dispatchedOut.includes("dispatched"), `missing dispatched in:\n${dispatchedOut}`);
});

// --- isMutatingBash: regression cases (review findings) ---

test("isMutatingBash detects mutating commands (review findings)", () => {
	for (const cmd of [
		'printf x > "f"',
		"printf x >| f",
		"install src dst",
		"rsync -a src/ dst/",
		"truncate -s 0 f",
		"dd if=/dev/zero of=f count=1",
		"patch -p1 < x.patch",
		"git am change.patch",
		"perl -pi -e s/a/b/ f",
		"sed -i.bak s/a/b/ f",
		"git -C /repo apply change.patch",
		"sudo cp a b",
		"FOO=1 rm x",
		"curl -o f https://x",
		"wget https://x",
		"tar xzf a.tgz",
		"echo hi &> out.log",
		"dart run build_runner build",
		"npm ci",
		"python3 - <<'EOF'\nopen('f','w').write('x')\nEOF",
		// Rev 2: dd and tar are not on the read-only allowlist.
		"dd if=a bs=1 count=1",
		"tar tzf a.tgz",
	]) {
		assert.equal(isMutatingBash(cmd), true, cmd);
	}
});

test("isMutatingBash allows read-only lookalikes (review findings)", () => {
	for (const cmd of [
		"rg tee src",
		"rg build_runner src",
		'grep -r "rm -rf" .',
		"git -C /repo log",
		// Rev 2: real allowlisted commands instead of placeholders.
		"rg x &>/dev/null",
		"flutter test --no-pub test/ 2>&1 | tail -3",
		"curl https://x",
		"cat <<EOF\nrm -rf x\nEOF",
		"node --test tests/x.mjs",
		"wget -O - https://x",
	]) {
		assert.equal(isMutatingBash(cmd), false, cmd);
	}
});

// --- gateToolCall: ready-parts reason names each ready part ---

test("gateToolCall ready-parts reason lists P2 and P3 by tag and not [Pn]", () => {
	const plan = mustPlan({
		parts: [
			{ id: "P1", role: "lead", summary: "lead work", files: ["lib/a.dart"] },
			{ id: "P2", role: "backend", summary: "server", files: ["lib/b.dart"] },
			{ id: "P3", role: "frontend", summary: "ui", files: ["lib/c.dart"] },
		],
	});
	const state = { plan, dispatched: [] };
	assert.deepEqual(
		readyParts(state).map((p) => p.id),
		["P2", "P3"],
	);
	const blocked = gateToolCall("edit", { path: "/repo/lib/a.dart" }, state, "/repo");
	assert.ok(blocked?.block);
	assert.ok(blocked.reason.includes("[P2]"), blocked.reason);
	assert.ok(blocked.reason.includes("[P3]"), blocked.reason);
	assert.ok(!blocked.reason.includes("[Pn]"), blocked.reason);
});

// --- gateToolCall: no plan, allowlisted bash vs the rest (Rev 2) ---

test("gateToolCall without a plan allows allowlisted bash and blocks the rest", () => {
	const cwd = "/repo";
	const state = emptyGateState();
	assert.equal(gateToolCall("bash", { command: "rg tee src" }, state, cwd), undefined);
	assert.equal(gateToolCall("bash", { command: "curl -sL -o /dev/null https://x" }, state, cwd), undefined);
	assert.ok(gateToolCall("bash", { command: "printf x >| f" }, state, cwd)?.block);
	assert.ok(gateToolCall("bash", { command: 'bash -c "rm x"' }, state, cwd)?.block);
	assert.ok(gateToolCall("bash", { command: "find . -delete" }, state, cwd)?.block);
});

// --- gateToolCall: bash is gated by the allowlist while parts are ready (Rev 2) ---

test("gateToolCall with a plan gates bash by the allowlist while parts are ready", () => {
	const state = planState();
	assert.equal(gateToolCall("bash", { command: "ls -la" }, state, "/repo"), undefined);
	const blocked = gateToolCall("bash", { command: "xargs -0 rm" }, state, "/repo");
	assert.ok(blocked?.block);
	assert.match(blocked.reason, /P2/);

	const after = markDispatched(state, { description: "[P2] server" });
	assert.deepEqual(readyParts(after), []);
	// Rev 2: once every ready part is dispatched, the gate no longer restricts bash.
	assert.equal(gateToolCall("bash", { command: "make" }, after, "/repo"), undefined);
});

// --- isReadOnlyBash: review-3 bypasses and read-only forms (Rev 2) ---

test("isReadOnlyBash rejects review-3 bypasses", () => {
	for (const c of [
		"git stash",
		"git log --output=f",
		"git diff --output=f",
		"sort -o f input",
		"tree -o f",
		"uniq input f",
		"xxd input f",
		"yq -i . file.yml",
		"fd -e ts -x sed -i s/a/b/ {}",
		"python3 -m json.tool input.json output.json",
		"docker compose config -o f",
		"curl --dump-header f https://example.com",
		"curl -D f https://example.com",
		"curl --cookie-jar f https://example.com",
		"curl --trace f https://example.com",
		"curl -sLo f https://example.com",
		"wget --spider -o f https://example.com",
		"wget -O- -O f https://example.com",
		"sed '1e touch f' input",
		"sed 's/a/touch f/e' input",
		"awk 'BEGIN {system (\"touch f\")}'",
		"gawk -i inplace '{print}' input",
		"cat <<EOF\n$(touch f)\nEOF",
		"cat <<EOF\n`touch f`\nEOF",
		"printf x >$(printf f)",
		'echo x > "$F"',
		"echo x >$HOME/f",
		"sed -f script.sed input",
		`awk '{print > "o"}' f`,
		`awk '{print | "sh"}' f`,
		"ls > >(cat)",
		"cat <>file",
		'ls > "$OUT"',
		"printf pwn > &1",
		"printf pwn > '&1'",
		'printf pwn > "&1"',
		"printf pwn > \\&1",
		"printf pwn > $'\\&1'",
		"printf pwn > $'\\/dev/null'",
		"printf pwn >& ' 1'",
		"printf pwn >& '1 '",
		"printf pwn >& \" 1\"",
		"printf pwn >&' 1'",
		"printf pwn >& ' -'",
		"printf pwn >& \\ 1",
		"printf pwn >& $'\\x201'",
		"printf pwn >& $'\\0401'",
		"printf pwn >& $'\\u00201'",
		"printf pwn >& $'\\U000000201'",
		"printf pwn >& ' ''1'",
	]) {
		assert.equal(isReadOnlyBash(c), false, c);
	}
});

// --- isReadOnlyBash: compound commands and pi ---

test("isReadOnlyBash accepts read-only compound commands", () => {
	for (const c of [
		// The three commands blocked in real use (the first moved to the list of
		// rejected lines): `D=...` is not a safe name (Requirement 3).
		'cd /c/Users/alice && (pi --list-models 2>&1 | grep -i gemini | head -20); echo "---exit"; ls ~/.pi/agent',
		'pi --list-models 2>&1 | grep -i -E "antigravity|gemini" | head -20',
		"pi --list-models",
		"pi --list-models gemini",
		"pi --version",
		"pi --help",
		"pi list",
		"pi mcp list",
		"pi mcp list --json",
		"until grep -q x f; do sleep 1; done",
		"if ls; then echo hi; elif cat x; then echo y; else echo z; fi",
		"{ ls; cat x; }",
		"{ ls; cat x; } > /dev/null",
		"(ls; cat x) 2>&1 | head -5",
		"for f in $(ls); do head -1 \"$f\"; done",
	]) {
		assert.equal(isReadOnlyBash(c), true, c);
	}
});

test("isReadOnlyBash rejects compound commands and pi invocations that can write", () => {
	for (const c of [
		// Requirement 3: `D=...` is not a safe name, so the assignment segment
		// is not read-only even though it sets nothing a program loads.
		'D="/c/some/dir"\nfor f in a.md b.md; do echo "=== $f"; head -c 4000 "$D/$f"; echo; done',
		"for f in a b; do echo x > \"$f\"; done",
		"while ls; do rm x; done",
		"if ls; then rm x; fi",
		"(ls; echo x > file)",
		"(ls) > file",
		"{ ls; rm x; }",
		"for f in $(rm x); do ls; done",
		"for f in >(rm x); do ls; done",
		"for f in <(rm x); do ls; done",
		"while read l; do ls; done < <(rm x)",
		"for f in a b; do ls",
		"(ls; cat x",
		"pi install x",
		"pi update",
		"pi update --all",
		"pi remove x",
		"pi config",
		"pi mcp login x",
		"pi mcp add x -- cmd",
		"pi --print hello",
		"pi hello",
		"pi 123 list",
		"pi list 123",
		"pi --list-models `mktemp`",
		"pi --list-models $(touch y)",
	]) {
		assert.equal(isReadOnlyBash(c), false, c);
		assert.equal(isMutatingBash(c), true, c);
	}
});

test("isReadOnlyBash allows review-3 read-only forms", () => {
	for (const c of [
		"git stash list",
		"git config --get user.name",
		"git config --list",
		"git branch --contains HEAD",
		"git branch --show-current",
		"git tag -l 'v*'",
		"node --test --test-name-pattern=x tests/a.mjs",
		"node --test --test-reporter=spec tests/a.mjs",
		"curl -sLo /dev/null https://x",
		"curl -sL -o - https://x",
		"timeout -k 5 20 rg x",
		"echo $((1+2))",
		"cat <<'EOF'\n$(touch f)\nEOF",
		"sed -n 1,20p f",
		"wget --spider https://x",
	]) {
		assert.equal(isReadOnlyBash(c), true, c);
	}
});

// Read-only allowlist widening (blocked-commands review: plain query tools,
// shell builtins, PlistBuddy Print-only, read-only git subcommands).
test("isReadOnlyBash accepts the widened plain query tools", () => {
	for (const c of [
		"vm_stat | head -n 15",
		"memory_pressure 2>&1 | head -n 5",
		"ffprobe -v error -show_entries format=duration -of csv=p=0 f.mp4",
		"dig +short memento.s-hub.shop A",
		"lsof -nP -iTCP:8767 -sTCP:LISTEN",
		"seq 1 12",
		"paste - -",
		"fold -w 400",
		"who | head -3",
		"PlistBuddy -x -c 'Print :k' f.plist",
	]) {
		assert.equal(isReadOnlyBash(c), true, c);
	}
});

test("isReadOnlyBash still blocks writes via the widened tools", () => {
	for (const c of [
		"dig +short x > f",
		"lsof -nP > f",
		"seq 1 3 > f",
		'PlistBuddy -c "Set :k v" f.plist',
		'PlistBuddy -c "Add :k string v" f.plist',
		'PlistBuddy -c "Delete :k" f.plist',
		'PlistBuddy -c "Print :k; Set :j v" f.plist',
		"PlistBuddy f.plist",
		'PlistBuddy -c "Print :k" f.plist > out',
	]) {
		assert.equal(isReadOnlyBash(c), false, c);
		assert.equal(isMutatingBash(c), true, c);
	}
});

test("isReadOnlyBash accepts the widened read-only git subcommands", () => {
	for (const c of [
		"git rev-list --count HEAD..origin/main",
		"git rev-list --left-right --count HEAD...origin/main",
		"git for-each-ref",
		"git for-each-ref --format='%(refname)'",
		"git remote get-url origin",
		"git remote get-url --push origin",
		"git config --get-regexp adr",
		"git config --get-regexp='user\\..*'",
	]) {
		assert.equal(isReadOnlyBash(c), true, c);
	}
});

test("isReadOnlyBash still blocks git writes near the widened forms", () => {
	for (const c of [
		"git rev-list --output=f HEAD",
		"git rev-list --count HEAD..x > f",
		"git for-each-ref --output=f",
		"git remote add origin x",
		"git remote set-url origin x",
		"git remote remove origin",
		"git config user.name x",
		"git config --get-regexp -i adr",
		"git worktree add ../t",
		"git worktree remove --force ../t",
	]) {
		assert.equal(isReadOnlyBash(c), false, c);
		assert.equal(isMutatingBash(c), true, c);
	}
});

test("isReadOnlyBash recurses into substitutions for the widened reads", () => {
	for (const c of [
		"cd /repo && echo behind=$(git rev-list --count HEAD..origin/main) ahead=$(git rev-list --count origin/main..HEAD)",
		'echo "HEAD...origin/main (ahead behind): $(git rev-list --left-right --count HEAD...origin/main)"',
		"echo `git for-each-ref | head -3`",
	]) {
		assert.equal(isReadOnlyBash(c), true, c);
	}
	for (const c of [
		"echo $(git rev-list --count HEAD..x) > f",
		"echo `git for-each-ref` > f",
		"echo $(dig x; rm y)",
		// Requirement 3: `free_mem=...` is not a safe name.
		"free_mem=$(vm_stat | awk '/Pages free/{print $3}'); echo free_pages $free_mem",
	]) {
		assert.equal(isReadOnlyBash(c), false, c);
		assert.equal(isMutatingBash(c), true, c);
	}
});

test("isReadOnlyBash accepts read-only loops using the widened words", () => {
	for (const c of [
		"for i in $(seq 1 12); do grep -q 'EXIT:' f && break; sleep 2; done",
	]) {
		assert.equal(isReadOnlyBash(c), true, c);
	}
	for (const c of [
		"for i in $(seq 1 3); do rm $i; done",
		'while IFS= read -r l; do echo "$l" > out; done < f',
		"for f in *; do continue; rm $f; done",
		// R1: the loop body runs PlistBuddy through a path, not the bare name.
		'for k in a b c; do echo "== $k"; /usr/libexec/PlistBuddy -c "Print :$k" prefs.plist 2>&1 | head -5; done',
	]) {
		assert.equal(isReadOnlyBash(c), false, c);
		assert.equal(isMutatingBash(c), true, c);
	}
});

// ffprobe writes files via -o/-report/-dump_attachment, FFREPORT, and lavfi filter graphs with metadata/file= sinks: only the inspection allowlist stays read-only.
test("isReadOnlyBash blocks file-writing ffprobe forms but allows inspection", () => {
	for (const c of [
		"ffprobe -o out.json f.mp4",
		"ffprobe -report f.mp4",
		"FFREPORT=file=ffprobe.log ffprobe f.mp4",
		"ffprobe -dump_attachment:0 a.bin f.mp4",
		"ffprobe --report f.mp4",
		"ffprobe -o /dev/null f.mp4",
		"ffprobe -v error -f lavfi -i 'color=c=red:s=16x16:d=0.1,metadata=mode=print:file=/tmp/gate-probe.txt'",
		"ffprobe -f lavfi -i 'color,metadata=mode=print:file=/tmp/x'",
		"ffprobe -i 'movie=/etc/hosts'",
		"ffprobe $'\\x2do' out.json f.mp4",
		"ffprobe $'\\x2dreport' f.mp4",
		"ffprobe $'\\055o' x f.mp4",
		"ffprobe $'\\u002do' x f.mp4",
		"ffprobe 'clip(1).mp4' -o out.json",
	]) {
		assert.equal(isReadOnlyBash(c), false, c);
		assert.equal(isMutatingBash(c), true, c);
	}
	for (const c of [
		"ffprobe -v error -show_entries format=duration f.mp4",
		"ffprobe -v error -show_entries format=duration -of csv=p=0 f.mp4",
		"ffprobe -hide_banner -i 'clip(1).mp4'",
	]) {
		assert.equal(isReadOnlyBash(c), true, c);
	}
});

// lsof -D builds/updates a device cache file (man lsof): only -D-free forms stay read-only.
test("isReadOnlyBash blocks lsof -D cache builds but allows inspection", () => {
	for (const c of ["lsof -Db/tmp/x", "lsof -D u/tmp/x"]) {
		assert.equal(isReadOnlyBash(c), false, c);
		assert.equal(isMutatingBash(c), true, c);
	}
	for (const c of ["lsof -nP -iTCP:8767 -sTCP:LISTEN"]) {
		assert.equal(isReadOnlyBash(c), true, c);
	}
});

// read evaluates array subscripts as code, so only plain identifiers stay read-only.
test("isReadOnlyBash allows only plain-identifier operands for read", () => {
	for (const c of [
		"read -r x[1]",
		"read -r $'a\\x5b\\x24\\x28touch\\x20p\\x29\\x5d'",
		"echo x | read -r $'a\\x5b\\x24\\x28touch\\x20p\\x29\\x5d'",
		"read -r 'a[$(touch p)]'",
		"read -r $x",
		"read -X x",
		"read -u x l",
		"read -a 'a[1]'",
	]) {
		assert.equal(isReadOnlyBash(c), false, c);
		assert.equal(isMutatingBash(c), true, c);
	}
	for (const c of [
		"read -r line < f",
		'while IFS= read -r l; do echo "$l"; done < f',
		"read -a arr < f",
	]) {
		assert.equal(isReadOnlyBash(c), true, c);
	}
});

// memory_pressure -l/-p allocate memory and -S fakes the system pressure level.
test("isReadOnlyBash restricts memory_pressure to bare or -Q", () => {
	for (const c of [
		"memory_pressure -l warn",
		"memory_pressure -S",
		"memory_pressure -p 10",
		"memory_pressure -w 10",
		"memory_pressure 1000",
	]) {
		assert.equal(isReadOnlyBash(c), false, c);
		assert.equal(isMutatingBash(c), true, c);
	}
	for (const c of ["memory_pressure -Q"]) {
		assert.equal(isReadOnlyBash(c), true, c);
	}
});

// --- new form lines: `npm run typecheck` and `git branch --merged` alone -----
// Contract: docs/specs/2026-11-09-parallel-gate-readonly-fp-design.md, Requirements 1-3.
// Every Scenario command of Requirements 1, 2 and 3 is listed below with the
// result the document specifies. Each accepted line must be NOT read-only on
// the frozen bba9a48 baseline (it proves the widening); the "no merged item"
// lines must give the same result on both.

/** Asserts isReadOnlyBash/isMutatingBash/isNewFormLine for one Scenario command, and the baseline result. */
function assertFormLine(command, expected, why) {
	assert.equal(isReadOnlyBash(command), expected, `${why}: isReadOnlyBash(${JSON.stringify(command)})`);
	assert.equal(isMutatingBash(command), !expected, `${why}: isMutatingBash(${JSON.stringify(command)})`);
	assert.equal(frozenIsReadOnly(command), false, `${why}: the widening must not exist on the bba9a48 baseline: ${JSON.stringify(command)}`);
	assert.equal(isNewFormLine(command), expected, `${why}: isNewFormLine(${JSON.stringify(command)})`);
}

test("new form lines: npm run typecheck alone is read-only (Requirement 1)", () => {
	for (const command of [
		"npm run typecheck",
		"npm run typecheck 2>&1",
		"  npm   run\ttypecheck  ",
		"pnpm run typecheck",
		"yarn run typecheck 2>&1",
	]) {
		assertFormLine(command, true, "accepted line");
	}
});

test("new form lines: other npm scripts, spellings and options stay blocked (C8)", () => {
	for (const command of [
		"npm run build",
		"npm run lint",
		"npm run-script typecheck",
		"npm run",
		"npm run typecheck2",
		"npm exec tsc",
		"npm run 'typecheck'",
		"npm run typecheck -- --watch",
		"npm run typecheck --workspace=a",
		"npm --prefix /tmp run typecheck",
		"npm -w a run typecheck",
	]) {
		assert.equal(isReadOnlyBash(command), false, `C8: ${JSON.stringify(command)}`);
		assert.equal(isNewFormLine(command), false, `C8: ${JSON.stringify(command)}`);
	}
});

test("new form lines: npm prefixes, predecessors and nesting stay blocked (C1-C3)", () => {
	for (const command of [
		"npm_config_script_shell=/tmp/x npm run typecheck",
		"env X=1 npm run typecheck",
		"time npm run typecheck",
		"! npm run typecheck",
		"cd /c/Users/alice/xiegent && npm run typecheck",
		"export npm_config_script_shell=/tmp/x; npm run typecheck",
		"printf -v PATH /tmp/evil; npm run typecheck",
		"X=$((PATH=0)) cd /tmp/evil; npm run typecheck",
		"(npm run typecheck)",
		"{ npm run typecheck; }",
		"for PATH in /tmp/evil; do npm run typecheck; done",
	]) {
		assert.equal(isReadOnlyBash(command), false, `C1-C3: ${JSON.stringify(command)}`);
		assert.equal(isNewFormLine(command), false, `C1-C3: ${JSON.stringify(command)}`);
	}
});

test("new form lines: npm expansions, redirections, pipes, separators and comments stay blocked (C4-C7, C10)", () => {
	for (const command of [
		"npm run $S",
		"npm run type{check,x}",
		'npm run "typecheck"',
		"npm run typecheck > out.txt",
		"npm run typecheck 2>err.txt",
		"npm run typecheck &> out",
		"npm run typecheck < f",
		"npm run typecheck <<< x",
		"npm run typecheck 2>&1 | tail -20",
		"npm run typecheck; echo EXIT=$?",
		"npm run typecheck & echo x",
		"npm run typecheck && git status",
		"npm run typecheck # note",
		"npm run typecheck\n",
		"npm run typecheck\r",
		"npm run typecheck \\\n> out",
	]) {
		assert.equal(isReadOnlyBash(command), false, `C4-C7/C10: ${JSON.stringify(command)}`);
		assert.equal(isNewFormLine(command), false, `C4-C7/C10: ${JSON.stringify(command)}`);
	}
});

test("new form lines: npm re-entry stays blocked (C9)", () => {
	for (const command of [
		"echo $(npm run typecheck)",
		"echo `npm run typecheck`",
		"cat <(npm run typecheck)",
		"echo x | xargs npm run typecheck",
	]) {
		assert.equal(isReadOnlyBash(command), false, `C9: ${JSON.stringify(command)}`);
		assert.equal(isNewFormLine(command), false, `C9: ${JSON.stringify(command)}`);
	}
});

test("new form lines: git branch --merged / --no-merged alone is read-only (Requirement 2)", () => {
	for (const command of [
		"git branch --merged main --list 'config/*'",
		"git branch --merged",
		"git branch --no-merged origin/main",
		"git branch -a --merged=main",
		"git branch -r --no-merged=HEAD --list 'x*'",
		"git branch --merged main --list '*fix?'",
		"git branch --merged release/1.2 2>&1",
	]) {
		assertFormLine(command, true, "accepted line");
	}
});

test("new form lines: git branch without a merged item keeps today's judgment", () => {
	for (const command of ["git branch -a", "git branch --list 'x*'"]) {
		assert.equal(isReadOnlyBash(command), true, `${JSON.stringify(command)} stays read-only`);
		assert.equal(frozenIsReadOnly(command), isReadOnlyBash(command), `${JSON.stringify(command)} must judge the same on both gates`);
		assert.equal(isNewFormLine(command), false, `${JSON.stringify(command)} is not a new form line`);
	}
});

test("new form lines: git write flags, extra words and dash values stay blocked (C8)", () => {
	for (const command of [
		"git branch --merged main -D x",
		"git branch -d --merged main",
		"git branch --merged main --delete x",
		"git branch -m a b --merged",
		"git branch --merged main -f x",
		"git branch --merged main -u origin/x",
		"git branch --merged main --set-upstream-to=origin/x",
		"git branch --merged main newbranch",
		"git branch --merged -D x",
		"git branch --merged main --contains HEAD",
		"git branch --merged 'main'",
	]) {
		assert.equal(isReadOnlyBash(command), false, `C8: ${JSON.stringify(command)}`);
		assert.equal(isNewFormLine(command), false, `C8: ${JSON.stringify(command)}`);
	}
});

test("new form lines: git prefixes, global options, predecessors and nesting stay blocked (C1-C3, C8)", () => {
	for (const command of [
		"GIT_TRACE=/tmp/t git branch --merged HEAD",
		"env GIT_TRACE=/tmp/t git branch --merged HEAD",
		"time git branch --merged",
		"git -C /c/repo branch --merged main",
		"git -c core.pager=x branch --merged",
		"git --git-dir=/x branch --merged",
		"cd /c/Users/alice/xiegent && git branch --merged main --list 'config/*'",
		"export GIT_TRACE=/tmp/t; git branch --merged HEAD",
		"printf -v PATH /tmp/evil; git branch --merged HEAD",
		"(git branch --merged main)",
		// The fourth row of the Goal table: a `sed`/`awk` command followed by a merged branch listing.
		"cd /c/Users/alice/xiegent && sed -n 466,470p f; awk '{print $2}' g | grep -v '^$'; git branch --merged main --list 'config/*'; git log --oneline -1",
	]) {
		assert.equal(isReadOnlyBash(command), false, `C1-C3/C8: ${JSON.stringify(command)}`);
		assert.equal(isNewFormLine(command), false, `C1-C3/C8: ${JSON.stringify(command)}`);
	}
});

test("new form lines: git expansions, quoting, redirections, pipes, separators and comments stay blocked (C4-C7, C10)", () => {
	for (const command of [
		"git branch --merged $X",
		"git branch --merged ${X}",
		'git branch --merged "$X"',
		"git branch --merged=$X",
		"git branch --no-merged {main,x}",
		"git branch --merged ma*",
		"git branch --merged ~/x",
		"git branch --merged main --list config/*",
		'git branch --merged main --list "x*"',
		"git branch --merged main --list 'x;y'",
		"git branch --merged main > out",
		"git branch --merged main | head -5",
		"git branch --merged main | xargs git branch -d",
		"git branch --merged main & echo x",
		"git branch --merged main; git status",
		"git branch --merged main # x",
		"git branch --merged main\n",
	]) {
		assert.equal(isReadOnlyBash(command), false, `C4-C7/C10: ${JSON.stringify(command)}`);
		assert.equal(isNewFormLine(command), false, `C4-C7/C10: ${JSON.stringify(command)}`);
	}
});

test("new form lines: git dash-leading values and -l stay blocked (C11)", () => {
	for (const command of [
		"git branch --list '--format' --merged",
		"git branch -l '--format' --merged -l 'review-probe'",
		"git branch --merged main -l 'x'",
		"git branch --merged main --list '-x'",
		"git branch --merged main --list '.x'",
		"git branch --merged=-D",
	]) {
		assert.equal(isReadOnlyBash(command), false, `C11: ${JSON.stringify(command)}`);
		assert.equal(isNewFormLine(command), false, `C11: ${JSON.stringify(command)}`);
	}
});

test("new form lines: git re-entry stays blocked (C9)", () => {
	for (const command of [
		"echo $(git branch --merged HEAD)",
		"export GIT_TRACE=/tmp/t; echo $(git branch --merged HEAD)",
		"echo main | xargs git branch --merged",
		"cat <(git branch --merged)",
	]) {
		assert.equal(isReadOnlyBash(command), false, `C9: ${JSON.stringify(command)}`);
		assert.equal(isNewFormLine(command), false, `C9: ${JSON.stringify(command)}`);
	}
});

test("new form lines: node <script> stays blocked (Requirement 3)", () => {
	const command = "node skills/xiegent-setup/check.mjs --json";
	assert.equal(isReadOnlyBash(command), false, command);
	assert.equal(isNewFormLine(command), false, command);
	const blocked = gateToolCall("bash", { command }, emptyGateState(), "/repo");
	assert.ok(blocked?.block, "gateToolCall without a plan must block the setup check script");
	assert.match(blocked.reason, /parallel_plan/);
});

// Requirement 1/2: gateToolCall allows the accepted lines with no plan, for both
// `bash` and `bg_run` (bg_run reaches the gate through asShellToolCall).
test("gateToolCall allows the new form lines with no plan for bash and bg_run", () => {
	for (const command of [
		"npm run typecheck",
		"npm run typecheck 2>&1",
		"pnpm run typecheck",
		"yarn run typecheck 2>&1",
		"  npm   run\ttypecheck  ",
		"git branch --merged main --list 'config/*'",
		"git branch --merged",
		"git branch --no-merged origin/main",
	]) {
		const state = emptyGateState();
		assert.equal(gateToolCall("bash", { command }, state, "/repo"), undefined, `bash must allow ${JSON.stringify(command)}`);
		const viaBgRun = asShellToolCall("bg_run", { command, label: "t" }, "/repo");
		assert.equal(
			gateToolCall(viaBgRun.toolName, viaBgRun.input, state, viaBgRun.cwd),
			undefined,
			`bg_run must allow ${JSON.stringify(command)}`,
		);
	}
});

// The commands that stay blocked stay blocked through gateToolCall too.
test("gateToolCall still blocks a composed new form line with no plan", () => {
	for (const command of [
		"cd /c/Users/alice/xiegent && npm run typecheck; echo EXIT=$?",
		"cd /c/Users/alice/xiegent && git branch --merged main --list 'config/*' && git log --oneline -1",
		"npm run typecheck 2>&1 | tail -20",
	]) {
		assert.ok(gateToolCall("bash", { command }, emptyGateState(), "/repo")?.block, `must block ${JSON.stringify(command)}`);
	}
});

// Implementation structure point 4: only the outermost judgment may accept a new
// form line, so gate.ts must not re-enter the exported isReadOnlyBash. A source
// scan keeps a future re-entry from reopening C9.
test("gate.ts re-enters the read-only judgment only through readOnlyCommandLine", () => {
	const source = fs.readFileSync(GATE_SOURCE, "utf8");
	const unexpected = [];
	source.split("\n").forEach((raw, i) => {
		if (!/\bisReadOnlyBash\s*\(/.test(raw)) return;
		const line = raw.trim();
		const definition = /^(export\s+)?function\s+isReadOnlyBash\s*\(command: string, opts\?: ReadOnlyOptions\): boolean \{$/.test(line);
		// isMutatingBash and gateToolCall, the two documented callers.
		const known =
			line === "return !isReadOnlyBash(command);" ||
			line === 'if (typeof command !== "string" || isReadOnlyBash(command, opts)) return undefined;';
		if (!definition && !known) unexpected.push(`${i + 1}: ${line}`);
	});
	assert.deepEqual(
		unexpected,
		[],
		`isReadOnlyBash may only be called by its own definition, isMutatingBash and gateToolCall; ` +
			`every internal re-entry must call readOnlyCommandLine(body, false, ctx):\n${unexpected.join("\n")}`,
	);
	// Exactly one true: the export. A nested command line (C9) never allows a new form line.
	// [^\r\n;]* (not [^)]*) so a call whose first argument holds parentheses,
	// such as readOnlyCommandLine(span.slice(1, -1), true, ctx), is still found.
	const allowNewFormsTrue = [...source.matchAll(/readOnlyCommandLine\([^\r\n;]*,\s*true\s*(?:,[^\r\n;]*)?\)/g)].map((m) => m[0]);
	assert.deepEqual(allowNewFormsTrue, ["readOnlyCommandLine(command, true, ctx)"], "only isReadOnlyBash passes allowNewForms=true");
	// Every internal re-entry forwards the same ctx unchanged (Requirement 6):
	// a call that drops the third argument or builds a fresh one reopens C7.
	const reEntries = [...source.matchAll(/readOnlyCommandLine\([^\r\n;]*,\s*false\s*(?:,[^\r\n;]*)?\)/g)].map((m) => m[0]);
	assert.ok(reEntries.length > 0, "expected internal re-entries");
	assert.deepEqual(reEntries.filter((c) => !/,\s*false,\s*ctx\)\)?$/.test(c)), [], "every internal re-entry passes the same ctx");
});

// Review counterexamples: a prefix, an option-shaped quoted value, a trailing
// writer, a comment, or a node script never makes a new form line. The array
// also joins the gate-diff corpus (tests/gate-diff.test.mjs reads these literals).
test("review counterexamples of the new form lines stay blocked", () => {
	for (const cmd of [
		"GIT_TRACE=/tmp/t git branch --merged",
		"git branch -l '--format' --merged -l 'x'",
		"git branch --merged -D",
		"npm run typecheck # x",
		"node skills/xiegent-setup/check.mjs --json",
	]) {
		assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
	}
});

// --- docs/specs/2026-11-09-readonly-bypass-design.md, Requirements 1, 2, 4 --
// Every example line of every scenario of those three requirements is one
// assertion. The strings are never executed: isReadOnlyBash only reads them.

// Requirement 7's value-set scan must read every nested executable body, not
// only the words of the whole raw line: a setter inside a command substitution
// that happens to sit inside double quotes is one echo argument to
// tokenizeWords, so it used to be dropped (C10).
describe("Requirement 7: value-setting inside nested executable bodies (C10)", () => {
	// Catches: a setter dropped because its command substitution is inside double
	// quotes (`echo "$(x='a[$(touch p)]'; echo $((x)))"`), the same setter one body
	// deeper, a `read` target and an implicit `for NAME;` target.
	// Cannot prove: that a setter without any arithmetic context changes the verdict.
	test("quoted and unquoted nested setters are judged alike", () => {
		for (const cmd of [
			"echo $(x='a[$(touch p)]'; echo $((x)))",
			'echo "$(x=\'a[$(touch p)]\'; echo $((x)))"',
			'echo "`x=\'a[$(touch p)]\'; echo $((x))`"',
			"echo $(read r <<< 'a[$(touch p)]'; echo $((r)))",
			'echo "$(read r <<< \'a[$(touch p)]\'; echo $((r)))"',
			"echo $(echo $(x='a[$(touch p)]'; echo $((x))))",
			'echo "$(echo $(x=\'a[$(touch p)]\'; echo $((x))))"',
			"for x; do echo $((x)); done",
			"for x\ndo echo $((x)); done",
			"for x in a b; do echo $((x)); done",
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	// Catches: counting a decimal literal assignment, a body-less arithmetic line or
	// a C-style `for ((...))` header as a value setter.
	// Cannot prove: that no other quoted data is conservatively counted.
	test("literal assignments, literal arithmetic and C-style loops stay read-only", () => {
		for (const cmd of [
			"echo $(x=5; echo $((x)))",
			'echo "$(x=5; echo $((x)))"',
			'echo "$(echo $((1+2)))"',
			"for ((i=0;i<3;i++)); do echo $i; done",
			"for f in *; do wc -l $f; done",
			"echo $((1+2))",
		]) {
			assert.equal(isReadOnlyBash(cmd), true, JSON.stringify(cmd));
		}
	});
});

describe("Requirement 3: shell state changes use safe names only (C3, C8 names)", () => {
	// Catches: a standalone assignment, for variable, read target, export, printf
	// -v or ${name:=word} that changes shell state for a later segment
	// (`PATH=/tmp/x; ls`, `export PATH; ls`, `echo ${PATH:=/tmp}; ls`).
	// Cannot prove: that a safe-named value cannot influence a program's behaviour.
	test("state changes fail", () => {
		for (const cmd of [
			"PATH=/tmp/x; ls",
			"IFS=x; ls",
			"BASH_ENV=x; ls",
			"http_proxy=x; curl https://x",
			"my_var=1; ls",
			"histchars=x; ls",
			"a[1]=x; ls",
			"x+=1; ls",
			"for PATH in /tmp; do ls; done",
			"read PATH <<< /tmp; ls",
			"read -a PATH <<< x",
			"read 'a[$(touch p)]' <<< 1",
			"export PATH=/tmp; ls",
			"export PATH; ls",
			"export -n PATH; ls",
			"export -f f; ls",
			"printf -v x %s 1",
			"printf -vPATH %s x; ls",
			"printf -v 'a[$(touch p)]' %s 1",
			"printf -- -v x",
			"echo ${PATH:=/tmp}; ls",
			"echo ${x=1}",
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	// Catches: rejecting the safe-name forms agents use for analysis today.
	// Cannot prove: a lowercase name is not a program-relevant environment variable.
	test("safe-name forms stay read-only", () => {
		for (const cmd of [
			"x=1; echo $x",
			'f=a.txt; wc -l "$f"',
			"for f in *; do wc -l $f; done",
			"while read -r l; do echo $l; done < f",
			'while IFS= read -r line; do echo "$line"; done < f',
			"export",
			"export -p",
			"printf '%s\\n' a",
		]) {
			assert.equal(isReadOnlyBash(cmd), true, JSON.stringify(cmd));
		}
	});
});

describe("Requirement 11: runtime arguments must not bypass option checks", () => {
	// Catches: an option word built at run time (`date "$x"`, `git "$SUBCOMMAND"`)
	// reaching an option-sensitive command after substitutions are blanked.
	// Cannot prove: literal option spellings are judged (Requirements 4/5 cover those).
	test("variable or substitution options fail", () => {
		for (const cmd of [
			"x=-s; date \"$x\" 2020-01-01",
			"date \"$OPTION\" x",
			"date $(echo -s) x",
			"git \"$SUBCOMMAND\"",
			"sort \"$OPTION\" f",
			"op=-v; [ \"$op\" x ]",
			"printf \"$FORMAT\" x",
			"read \"$TARGET\"",
			"time $OPTION ls",
			"timeout \"$SECONDS\" ls",
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	// Catches: brace/glob/escape spellings that expand into a checked option
	// (`--s{et,et}`, `-O*`, `--p?e=`, `--s\\et`) without any `$`.
	// Cannot prove: expansions inside ordinary READONLY_WORDS data stay allowed
	// (the harmless-data test below covers the listed ones).
	test("other expanding or obfuscated option spellings fail", () => {
		for (const cmd of ["date --s{et,et} x", "git grep -O* foo", "rg --p?e=x foo", "date --s\\et x"]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	// Catches: unquoted `~` read as home expansion, while the approved bare
	// git revision spelling (`HEAD~1`, `main~2~1`) stays accepted.
	// Cannot prove: the revision exists in the repository.
	test("literal git revisions are not home-directory expansion", () => {
		for (const cmd of ["git diff HEAD~1", "git show main~2~1"]) {
			assert.equal(isReadOnlyBash(cmd), true, JSON.stringify(cmd));
		}
		for (const cmd of ["git diff ~", "git diff ~/x", "git diff ~user/x", "git diff HEAD~$n", "git diff HEAD~*", "sort HEAD~1"]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	// Catches: over-blocking the ordinary data expansions agents use with
	// non-sensitive commands and printf data words.
	// Cannot prove: xargs target handling (owned by the xargs scenarios).
	test("ordinary data remains accepted", () => {
		for (const cmd of ["f=a.txt; wc -l \"$f\"", "printf '%s\\n' \"$x\"", "rg --pre-glob '*.gz' foo"]) {
			assert.equal(isReadOnlyBash(cmd), true, JSON.stringify(cmd));
		}
	});

	// Catches: `printf` assigning a variable through `%n` in a static or
	// dynamic format instead of through `-v`.
	// Cannot prove: conversions outside the listed grammar behave in bash.
	test("printf cannot assign a variable through the format", () => {
		for (const cmd of ["printf '%n' PATH", "printf '%s%n' x PATH", "printf '%10n' x", "fmt='%n'; printf \"$fmt\" PATH"]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	// Catches: previously read-only lines that Requirement 11 directly
	// contradicts (`[` with a dynamic operand and unquoted `$f` in a static-arg
	// command).
	// Cannot prove: quoted programs with `$` inside single quotes stay allowed.
	test("lines Requirement 11 narrows from read-only to not read-only", () => {
		for (const cmd of [
			"while [ $n -lt 3 ]; do ls; done",
			'for f in a b; do git cat-file -e origin/main:$f 2>/dev/null && echo "main has $f"; done; git rev-list --left-right --count HEAD...origin/main',
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	// 2026-11-16: `$` inside single quotes is literal (user-approved narrowing of Requirement 11)
	test("single-quoted awk programs with $ fields remain read-only", () => {
		for (const cmd of [
			"while IFS= read -r l; do echo \"$l\" | grep -oE '[0-9]+' | head -1; done < syslog.txt | awk '{print $2}' | uniq -c",
		]) {
			assert.equal(isReadOnlyBash(cmd), true, JSON.stringify(cmd));
		}
		// comparison `>` cannot be told from redirection without parsing awk; PR #154 review found that parsing bypassable (regex quote hides `> file`/system()). Blocked again as before PR #154.
		for (const cmd of [
			"awk '$1 > 5' f",
			"awk 'NR>1 {print $2}' f",
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	// Catches: a raw backslash-LF/CRLF joining two halves of a word after the
	// tokenizer paths have already split on the newline.
	// Cannot prove: continuations built by expansion at run time.
	test("continuation is rejected before tokenization", () => {
		for (const cmd of [
			"date --s\\\net x",
			"date --s\\\r\net x",
			"l\\\ns",
			"l\\\r\ns",
			"npm run type\\\ncheck",
			"npm run type\\\r\ncheck",
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});
});

describe("Requirement 6: every rule holds inside nested bodies (C10)", () => {
	// Catches: a rule that only runs on the outermost segment, so the same
	// spelling passes inside $(...), backticks, <(...), xargs, a loop or group
	// body, an unquoted heredoc body, or nested arithmetic.
	// Cannot prove: bodies built at run time (eval-style spellings stay closed
	// only while no rule ever allows them).
	test("nested forms fail", () => {
		for (const cmd of [
			"echo $(x=1 ls)",
			"echo `./ls`",
			"cat <(git -c core.pager=x log)",
			"echo x | xargs /tmp/x/ls",
			"echo x | xargs date -s",
			"while read l; do date -s x; done < f",
			"{ export PATH=/tmp; ls; }",
			"(PATH=/tmp; ls)",
			"cat <<EOF\n$(PATH=/tmp; ls)\nEOF",
			"x='a[$(touch p)]'; echo $(echo $((x)))",
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});
});

describe("Requirement 7: arithmetic contexts (C7, C9)", () => {
	// Catches: a value the line itself set (`x='a[$(touch p)]'`, `for v in`,
	// `read r`) reaching an arithmetic context that evaluates it as code.
	// Cannot prove: values inherited from the trusted environment are inert
	// (the design's trust boundary accepts them).
	test("values the line set cannot reach arithmetic", () => {
		for (const cmd of [
			"x='a[$(touch p)]'; echo $((x))",
			"x='a[$(touch p)]'; echo $[x]",
			"x='a[$(touch p)]'; (( x ))",
			"x='a[$(touch p)]'; [[ $x -eq 0 ]]",
			"x='a[$(touch p)]'; s=abc; echo \"${s:x}\"",
			"x='a[$(touch p)]'; s=abc; echo \"${s:0:x}\"",
			"x='a[$(touch p)]'; set -- 1 2; echo \"${@:x}\"",
			"x='a[$(touch p)]'; echo ${a[x]}",
			"for v in 'a[$(touch p)]'; do echo $((v)); done",
			"read r <<< 'a[$(touch p)]'; echo $((r))",
			"TERM=t; t='a[$(touch p)]'; echo $((TERM))",
			"for f in *; do echo $((n+1)); done",
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	// Catches: an executable body or nested expansion hidden inside an
	// arithmetic span that the value-setting scan would otherwise blank away.
	// Cannot prove: arithmetic text built by an outer expansion (the outer
	// `$` itself already fails the inert-span rule).
	test("executable bodies inside arithmetic fail before scanning", () => {
		for (const cmd of [
			"echo $(( $(read r < f; echo $((r))) ))",
			"echo $(( $(echo 1) ))",
			"echo $[ $(read r < f; echo $((r))) ]",
			"echo $(( ${x:-1} ))",
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	// Catches: an arithmetic assignment or subscript update that changes a
	// shell variable later segments rely on (`$((PATH=0))`, `x[1]++`).
	// Cannot prove: a safe-named arithmetic target cannot matter later (it can
	// only hold a number bash computed, never text the line supplied).
	test("arithmetic assignments to shell variables fail", () => {
		for (const cmd of [
			"echo $((PATH=0)); ls",
			"(( IFS=1 ))",
			"for ((PATH=0;PATH<1;PATH++)); do ls; done",
			"echo $((x[1]++))",
			"((x[1]++))",
			"echo $((my_var=1))",
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	// Catches: over-blocking the plain arithmetic agents use today (literal
	// math, a decimal-literal variable, a C-style loop counter, offsets).
	// Cannot prove: arithmetic spellings outside this list (hex, bases) that
	// were read-only before stay read-only.
	test("plain arithmetic stays read-only", () => {
		for (const cmd of [
			"echo $((1+2))",
			"echo $((i+1))",
			"x=5; echo $((x*2))",
			"for ((i=0;i<3;i++)); do echo $i; done",
			"echo \"${s:1:2}\"",
			"echo \"${s: -1}\"",
			"f=a.txt; echo $((1+2))",
			"echo ${a[0]} ${a[@]}",
		]) {
			assert.equal(isReadOnlyBash(cmd), true, JSON.stringify(cmd));
		}
	});
});

describe("Requirement 7: arithmetic nested in parameter bodies", () => {
	// 잡는 것: parameter 본문(${s:-…}, pattern/replacement) 안의 산술·첨자가 바깥 확장에 가려 판정을 빠뜨리는 경우.
	// 놓치는 것: 중첩 본문의 비산술 확장이 실제로 읽기 전용이라는 보장은 다른 시나리오가 맡는다.
	test("arithmetic inside parameter expansions is judged", () => {
		for (const cmd of [
			"echo ${x:-$((PATH=0))}; ls",
			"x='a[$(touch p)]'; echo ${s:-$((x))}",
			"x='a[$(touch p)]'; echo ${s:-${a[x]}}",
			"x='a[$(touch p)]'; echo ${s:+$((x))}",
			"echo ${s/$((PATH=0))/d}",
			"echo ${s/d/$((PATH=0))}",
			"x='a[$(touch p)]'; echo ${s/${a[x]}/d}",
			"x='a[$(touch p)]'; echo ${s/d/${a[x]}}",
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	test("inert arithmetic inside parameter expansions stays read-only", () => {
		for (const cmd of [
			"echo ${s:-$((1+2))}",
			"echo ${s:-${a[0]}}",
			"echo \"${s:1:2}\"",
			"echo \"${f:-d}\"",
		]) {
			assert.equal(isReadOnlyBash(cmd), true, JSON.stringify(cmd));
		}
	});
});

describe("Requirement 1: command words are bare names (C1)", () => {
	// Catches: a path, quote, escape or ANSI-C spelling that makes the shell run
	// another program (`/tmp/x/ls`) while the decoded word text still says `ls`.
	// Cannot prove: that the bare name resolves to the trusted binary on PATH.
	test("path-qualified and spelled command words fail", () => {
		for (const cmd of [
			"/tmp/x/ls",
			"./ls",
			"sub/git log",
			"/tmp/x/git status",
			"sub/npm test",
			"/bin/ls",
			"/usr/bin/git log",
			"'ls'",
			'"ls"',
			"l\\s",
			"$'ls'",
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	// Catches: a wrapper (time/timeout) in front of the spelling (`time ./ls`).
	// Cannot prove: wrappers other than time/timeout are peeled and judged.
	test("wrapped command words follow the same rule", () => {
		for (const cmd of ["timeout 5 /tmp/x/ls", "time ./ls", "time -p 'ls'"]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
		for (const cmd of ["timeout 5 ls", "time ls", "time -p ls"]) {
			assert.equal(isReadOnlyBash(cmd), true, JSON.stringify(cmd));
		}
	});
});

describe("Requirement 2: prefix assignments are allowlisted (C2)", () => {
	// Catches: rejecting the harmless locale/terminal prefixes agents really use.
	// Cannot prove: that TZ/locale values are understood by every program.
	test("allowed prefixes", () => {
		for (const cmd of ["LC_ALL=C sort f", "LANG=C grep x f", "TZ=UTC date", "NO_COLOR=1 ls", "IFS= read -r line < f"]) {
			assert.equal(isReadOnlyBash(cmd), true, JSON.stringify(cmd));
		}
	});

	// Catches: a prefix that changes what the command runs or loads (GIT_PAGER,
	// NODE_OPTIONS, PATH, arrays, +=, a value that is not a plain literal).
	// Cannot prove: the value of an allowed name cannot influence the program.
	test("other prefixes fail", () => {
		for (const cmd of [
			"x=1 ls",
			"x= ls",
			"x=1 y=2 ls",
			"GIT_PAGER=cat git log",
			"GIT_PAGER='cat x' git log",
			"GIT_TRACE=1 git log",
			"NODE_OPTIONS=x node --version",
			"npm_config_script_shell=x npm test",
			"COMSPEC=x ls",
			"TMPDIR=/tmp ls",
			"a[1]=x ls",
			"a=(1 2) ls",
			"PATH+=/tmp ls",
			"LC_ALL=/tmp/x ls",
			"TZ=Asia/Seoul date",
			"LC_ALL=$X ls",
			"IFS=$x read -r l < f",
			"IFS= cat f",
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});
});

describe("Requirement 5: utility write and exec options (C6)", () => {
	// Catches: a read-only-listed utility given a write or exec option (sort
	// --compress-program, file -C, date -s, hostname any argument, rg --pre).
	// Cannot prove: option spellings built at run time (Requirement 11 covers those).
	test("write and exec options fail", () => {
		for (const cmd of [
			"sort --compress-program=x f",
			"sort --compress-program x f",
			"sort --compress=x f",
			"sort --co=x f",
			"file -C -m x",
			"file -zC x",
			"file --compile",
			"file --comp",
			"date -s 2020-01-01",
			"date -us x",
			"date --set x",
			"date --se=x",
			"hostname evil",
			"hostname -F f",
			"rg --pre x foo",
			"rg --pre=x foo",
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	// Catches: a utility check wide enough to reject the read forms agents use
	// (date -Iseconds/-d yesterday, file -b, rg --pre-glob, sort -u -k2).
	// Cannot prove: every option of those utilities outside the checked prefixes.
	test("read forms stay read-only", () => {
		for (const cmd of [
			"sort f",
			"sort -u -k2 f",
			"file x",
			"file -b x",
			"date",
			"date -u",
			"date +%s",
			"date -r f",
			"date -Iseconds",
			"date -d yesterday",
			"hostname",
			"rg foo",
			"rg -z foo",
			"rg --pre-glob '*.gz' foo",
		]) {
			assert.equal(isReadOnlyBash(cmd), true, JSON.stringify(cmd));
		}
	});
});

describe("Requirement 11: runtime xargs input cannot supply dangerous options", () => {
	// Catches: an xargs option or target that gains a write/exec option from the
	// runtime stdin words (`printf '%s\n' '-s' '2020-01-01' | xargs date`,
	// `xargs -I {} date {}`), or a target spelled so its name is not bare.
	// Cannot prove: that the runtime words appended to a harmless target are harmless.
	test("dangerous xargs options and targets fail", () => {
		for (const cmd of [
			"printf '%s\\n' '-s' '2020-01-01' | xargs date",
			"cat f | xargs git",
			"xargs -I {} date {}",
			"xargs -a f sort",
			"xargs grep foo",
			"xargs sh",
			"xargs /tmp/x/ls",
			"xargs -0 cat extra",
			"printf x | xargs c\\at",
			'printf x | xargs "cat"',
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	test("harmless xargs targets stay read-only", () => {
		for (const cmd of [
			"xargs",
			"xargs -0 cat",
			"xargs -r wc",
			"xargs -- echo",
		]) {
			assert.equal(isReadOnlyBash(cmd), true, JSON.stringify(cmd));
		}
	});
});

describe("Requirement 8: name-evaluating expansions and tests (C8)", () => {
	// Catches: an actual ${!...} / ${name@op} expansion or a -v/-R unary in
	// [, test or [[ ]], which evaluates a value as a variable name or prompt.
	// Cannot prove: name evaluation built indirectly at run time (eval-style
	// indirection is outside the allowlist already).
	test("name evaluation fails", () => {
		for (const cmd of [
			"x='a[$(touch p)]'; echo \"${!x}\"",
			"echo ${!P*}",
			"x='$(touch p)'; echo ${x@P}",
			"echo ${x@Q}",
			"echo ${x@E}",
			"x='a[$(touch p)]'; [ -v \"$x\" ]",
			"[[ -v $x ]]",
			"test -v x",
			"[[ -R x ]]",
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	// Catches: confusing literal single-quoted data or an ordinary echo -v
	// operand with an actual expansion or a test unary operator.
	// Cannot prove: quoted forms inside test itself (fail closed by design).
	test("literal data and ordinary echo -v stay read-only", () => {
		for (const cmd of [
			"echo -v",
			"echo '${!x}'",
			"echo '${x@P}'",
		]) {
			assert.equal(isReadOnlyBash(cmd), true, JSON.stringify(cmd));
		}
	});
});

describe("Requirement 9: today's analysis lines stay read-only (regression list, C11)", () => {
	// Catches: a narrowing that also rejects a line agents use for analysis today
	// (`ls -la`, `git diff HEAD~1`, `npm run typecheck`, `git branch --merged`).
	// Cannot prove: that each line is genuinely harmless; the allowlist contract
	// (docs/specs/2026-10-13-parallel-gate-design.md) is what decides that.
	test("regression list", () => {
		for (const cmd of [
			"ls -la",
			"git status",
			"git log --oneline -5",
			"git diff HEAD~1",
			"cat f | grep x | wc -l",
			"diff <(ls) <(ls)",
			"for f in *; do wc -l $f; done",
			'while IFS= read -r line; do echo "$line"; done < f',
			"x=1; echo $x",
			'f=a.txt; wc -l "$f"',
			'echo "${f%.txt}" "${#f}" "${f:-d}" "${f/a/b}"',
			"npm run typecheck",
			"git branch --merged",
			"LC_ALL=C sort f",
			"grep -r foo .",
			"jq -n 1",
			"env",
			"printenv PATH",
			"gh run watch 1",
		]) {
			assert.equal(isReadOnlyBash(cmd), true, JSON.stringify(cmd));
		}
	});

	// Catches: a read-only name shadowed by a function, alias or builtin that
	// would run another program under the allowed name.
	// Cannot prove: that no other spelling of the shadowing form exists.
	test("C11 shadowing lines stay not read-only", () => {
		for (const cmd of [
			"ls() { touch x; }; ls",
			"f() { ls; }; f",
			"alias ls=x",
			"hash -p /tmp/x ls; ls",
			"enable -f x ls",
			"command ls",
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});
});

describe("Requirement 11: quoted -- also ends printf options (argv spelling)", () => {
	// Quote removal happens before argv, so `printf "--" ...` and
	// `printf -- ...` reach printf with the same word
	// (docs/specs/2026-11-09-readonly-bypass-design.md, Requirement 3 and 11).
	// These are judged as command strings only; nothing is executed.

	// Catches: a quoted `--` read as the format operand, so `%n` and a dynamic
	// format slip past the printf option/format checks.
	// Cannot prove: bash `printf` behavior for conversions outside the grammar.
	test("quoted -- followed by a variable-assigning or dynamic format fails", () => {
		for (const cmd of [
			'printf "--" "%n" PATH',
			"printf '--' '%n' PATH",
			'printf "--" "$FORMAT" PATH',
			"printf '--' \"$FORMAT\" PATH",
			'printf "--" "-v" x',
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	// Catches: over-blocking the approved static format and data words after a
	// quoted or bare `--`.
	// Cannot prove: the numbers the format prints.
	test("quoted and bare -- keep the approved static format read-only", () => {
		for (const cmd of [
			'printf "--" "%s" x',
			"printf '--' '%s\\n' x",
			"printf -- '%s' x",
			"printf '%s' x",
		]) {
			assert.equal(isReadOnlyBash(cmd), true, JSON.stringify(cmd));
		}
	});

	// Catches: a data word that happens to be `--` being re-read as an option
	// anchor, which would move the format operand to later data.
	// Cannot prove: printf's own argument scanning beyond the first format.
	test("a -- data word after the format is not a new option anchor", () => {
		for (const cmd of ["printf '%s' -- '%n'", 'printf "%s" "--" "%n"']) {
			assert.equal(isReadOnlyBash(cmd), true, JSON.stringify(cmd));
		}
	});
});

describe("Requirement 4: git globals and exec/write options (C4, C5)", () => {
	// Catches: a global option that sets config, paths or the pager before the
	// subcommand runs (git -c, --git-dir, --exec-path, -p, ...).
	// Cannot prove: git config files that already exist (trusted boundary).
	test("globals other than -C, --no-pager, -P fail", () => {
		for (const cmd of [
			"git -c core.pager=x log",
			"git -c core.fsmonitor=x status",
			"git --config-env=core.pager=E log",
			"git --exec-path=/tmp log",
			"git --git-dir=/tmp/x status",
			"git --git-dir=.git log",
			"git --work-tree=/tmp status",
			"git --namespace=x log",
			"git --bare log",
			"git -p log",
			"git --paginate log",
			"git --no-optional-locks status",
			"git --literal-pathspecs status",
			"git -C -x status",
			"git --list-cmds=parseopt",
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	// Catches: losing the allowed globals and the bare info forms.
	// Cannot prove: that `git -C dir` stays inside the repository it names.
	test("allowed globals and info forms", () => {
		for (const cmd of [
			"git -C sub status",
			"git -C sub -C x log",
			"git --no-pager log",
			"git -P log",
			"git --version",
			"git -v",
			"git --exec-path",
			"git --html-path",
		]) {
			assert.equal(isReadOnlyBash(cmd), true, JSON.stringify(cmd));
		}
	});

	// Catches: a subcommand option that writes a file or runs a pager, written
	// in full or as a GNU abbreviation (`--outp=`, `--o=`).
	// Cannot prove: an option spelled through a config alias (no alias runs here).
	test("exec/write options and abbreviations fail", () => {
		for (const cmd of [
			"git log --output=/tmp/x",
			"git log --outp=/tmp/x",
			"git log --o=/tmp/x",
			"git log --o /tmp/x",
			"git shortlog --output=/tmp/x",
			"git grep -Oless foo",
			"git grep -nOless foo",
			"git grep -O less foo",
			"git grep --open-files-in-pager=x foo",
			"git grep --open=x foo",
			"git grep --op=x foo",
		]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	// Catches: judging `-O` by the characters of its attached pager value.
	// Cannot prove: a pager set through `core.pager` config (trusted boundary).
	test("attached pager values fail regardless of spelling", () => {
		for (const cmd of ["git grep -O./pager foo", "git grep -nO/usr/bin/less foo", "git grep -Oless123 foo"]) {
			assert.equal(isReadOnlyBash(cmd), false, JSON.stringify(cmd));
		}
	});

	// Catches: an over-wide prefix or `-O` check rejecting ordinary read options.
	// Cannot prove: every git option outside these two names.
	test("look-alike options stay read-only", () => {
		for (const cmd of [
			"git log --oneline",
			"git grep --or -e a -e b",
			"git grep -n foo",
			"git diff --output-indicator-new=+",
		]) {
			assert.equal(isReadOnlyBash(cmd), true, JSON.stringify(cmd));
		}
	});
});
