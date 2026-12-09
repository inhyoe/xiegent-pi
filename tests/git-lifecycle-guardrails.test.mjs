// Requirement 2: gh pr merge --auto hard block through wireGuardrails for bash and bg_run.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
delete process.env.PI_TASK_DEPTH;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const gate = await import(pathToFileURL(path.join(HERE, "..", "extensions", "xiegent-guard", "guardrails", "gate.ts")).href);
const indexModule = await import(pathToFileURL(path.join(HERE, "..", "extensions", "xiegent-guard", "guardrails", "index.ts")).href);
const REAL_TMP = fs.realpathSync.native(os.tmpdir());
const PLAIN_DIR = fs.realpathSync.native(fs.mkdtempSync(path.join(REAL_TMP, "git-lifecycle-guard-")));
const HELPER_GUIDE_PATH = path.resolve(HERE, "..", "scripts", "pr-merge-ready.mjs").replaceAll("\\", "/");
const GUIDE =
	"node <절대 경로>/scripts/pr-merge-ready.mjs <n> --repo <owner/name> && gh pr merge <n> --repo <owner/name> --squash\n" +
	"  gh pr checks <n> --watch --fail-fast; gh pr checks <n> --json bucket --jq 'length>0 and all(.[]; .bucket==\"pass\" or .bucket==\"skipping\")' | grep -qx true && gh pr merge <n> --squash";
function harness({ liveRoot = PLAIN_DIR, child = false } = {}) {
	const handlers = {}; const commands = {};
	const pi = { on: (name, handler) => { (handlers[name] ??= []).push(handler); return () => {}; }, registerCommand: (name, spec) => { commands[name] = spec; } };
	indexModule.wireGuardrails(pi, gate.emptyGuardrailsState(), { liveRoot, child });
	const call = (toolName, input, cwd = PLAIN_DIR) => handlers.tool_call[0]({ toolName, input, toolCallId: "c1" }, { cwd });
	return { bash: (command, cwd = PLAIN_DIR) => call("bash", { command }, cwd), bgRun: (command, cwd = PLAIN_DIR) => call("bg_run", { label: "t", command, cwd }, PLAIN_DIR), command: async (name, args = "") => { assert.ok(commands[name], `/${name}`); await commands[name].handler(args, { cwd: PLAIN_DIR, ui: { notify: () => {} } }); } };
}
function blocked(result, label) { assert.ok(result?.block === true, `${label}: ${JSON.stringify(result)}`); assert.ok(String(result.reason).includes(GUIDE), label); }
function blockedBoth(h, command, cwd) { blocked(h.bash(command, cwd), `bash ${command}`); blocked(h.bgRun(command, cwd), `bg_run ${command}`); }
function allowedBoth(h, command, cwd) { assert.equal(h.bash(command, cwd), undefined, command); assert.equal(h.bgRun(command, cwd), undefined, command); }
// The bucket block has its own reason (no --auto mention), so it needs its own helper.
function blockedBucket(result, label) { assert.ok(result?.block === true, `${label}: ${JSON.stringify(result)}`); assert.equal(result.reason, gate.buildGhPrMergeBucketReason(HELPER_GUIDE_PATH), label); }
function blockedBucketBoth(h, command, cwd) { blockedBucket(h.bash(command, cwd), `bash ${command}`); blockedBucket(h.bgRun(command, cwd), `bg_run ${command}`); }
test("public symbols", () => {
	assert.equal(gate.GH_PR_MERGE_AUTO_GUIDE, GUIDE);
	assert.equal(gate.buildGhPrMergeAutoReason(), `[xiegent-guardrails] Blocked \`gh pr merge --auto\`: main has no branch protection rule, so \`--auto\` merges immediately before CI finishes. Wait for CI first, then verify every check bucket is pass or skipping, then merge:\n  ${GUIDE}`);
	assert.equal(typeof gate.findGhPrMergeAutoBlock, "function");
	assert.equal(gate.findGhPrMergeAutoBlock("gh pr merge 170 --auto")?.reason, gate.buildGhPrMergeAutoReason());
	assert.equal(gate.findGhPrMergeAutoBlock("gh pr merge 170 --squash --delete-branch"), undefined);
	assert.doesNotThrow(() => gate.findGhPrMergeAutoBlock('gh pr merge "170 --auto'));
	assert.doesNotThrow(() => gate.findGhPrMergeAutoBlock(`echo ${"x".repeat(40000)}`));
	// Requirement 4: the bucket scan never throws either.
	assert.doesNotThrow(() => gate.findGhPrMergeBucketBlock('gh pr merge "170'));
	assert.doesNotThrow(() => gate.findGhPrMergeBucketBlock("gh pr merge 170\u0000"));
	assert.doesNotThrow(() => gate.findGhPrMergeBucketBlock("echo " + "x".repeat(40000)));
	// Requirement 1 Scenario 3: the fixed reason text.
	assert.equal(gate.findGhPrMergeBucketBlock("gh pr merge 170 --squash")?.reason, "[xiegent-guardrails] Blocked `gh pr merge` without a check-bucket verification earlier in the same command: `gh pr checks` exits 0 when checks were cancelled (bucket `cancel`), so a cancelled-CI PR can merge. Verify required checks with the helper (or every bucket is pass or skipping) and chain the merge with `&&`:\n  " + GUIDE);
	assert.ok(gate.buildGhPrMergeBucketReason(HELPER_GUIDE_PATH).includes(`node ${HELPER_GUIDE_PATH} <n> --repo <owner/name> && gh pr merge <n> --repo <owner/name> --squash`));
});
test("R2-1 blocked", () => { const h = harness(); for (const c of ["gh pr merge 170 --squash --auto","gh pr merge 170 --au","gh pr merge 170 --aut","gh pr merge --auto=true 170","gh pr merge --enable-auto-merge=true 170","gh -Rowner/repo pr --auto merge 170","gh -R owner/repo pr merge 170 --auto","gh --repo=a/b pr merge 170 --auto","gh pr merge 170 -sd -auto","gh pr merge 170 -auto=1"]) blockedBoth(h, c); });
test("R2-2 blocked", (t) => {
	const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(REAL_TMP, "git-lifecycle-glob-"))); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); fs.writeFileSync(path.join(dir, "--auto"), "x"); fs.writeFileSync(path.join(dir, "--auto=true"), "x");
	const h = harness();
	for (const c of ["gh ${X:-pr} merge 170 --auto","${CLI:-gh} pr merge 170 --auto","gh p* m* 170 --auto","gh $SUB_ARGS --auto","gh pr merge 170 $UNSET_FLAGS","gh pr merge 170 --$OPT=true","gh pr merge 170 ${X:---auto=true}","gh pr merge 170 $(printf -- --auto=true)","F=--auto; gh pr merge 1 $F","env GH_PAGER=cat timeout 30 /usr/local/bin/gh pr merge 1 --auto",'env -S "gh pr merge 1 --auto"',String.raw`"C:\Program Files\GitHub CLI\GH.EXE" pr merge 1 --"au"$'\x74'o`,"bash -lc \"gh pr checks 1 && gh pr merge 1 --au\\\nto\"","echo $(gh pr merge 1 --auto)",'gh alias set m "pr merge --auto"','gh api graphql -f query="mutation { enablePullRequestAutoMerge(input:{pullRequestId:\\"1\\"}) { clientMutationId } }"',"gh pr {merge,view} 170 {--squash,--auto}",String.raw`gh pr merge 170 $'--\x61uto'`,"gh pr merge 170 --'au'to","(gh pr merge 1 --auto)","{ gh pr merge 1 --auto; }","cat <(gh pr merge 1 --auto)","cat >(gh pr merge 1 --auto)","echo `gh pr merge 1 --auto`",String.raw`printf 'gh pr merge 1 --auto\n' | sh`,"bash <<EOF\ngh pr merge 1 --auto\nEOF",'sh -c "gh pr merge 1 --auto"','zsh -c "gh pr merge 1 --auto"','dash -c "gh pr merge 1 --auto"','ksh -c "gh pr merge 1 --auto"','pwsh -Command "gh pr merge 1 --auto"','powershell -c "gh pr merge 1 --auto"','cmd /c "gh pr merge 1 --auto"','eval "gh pr merge 1 --auto"',"GH_REPO=a/b command gh pr merge 1 --auto","nohup nice -n 5 gh pr merge 1 --auto","timeout -k 5 30 gh pr merge 1 --auto","printf '170\n' | xargs gh pr merge --auto","2>&1 gh pr merge 1 --auto >/dev/null","gh pr merge 1 --auto\u0000"]) blockedBoth(h, c);
	for (const c of ["gh pr merge 170 --a*","gh pr merge 170 --a*=true","gh pr merge 170 --au*=1","gh pr merge 170 --*","gh pr merge 170 --*=true","gh pr merge 170 -*","gh pr merge 170 *","gh pr merge 170 *=true","gh pr merge 170 --?uto=true","gh pr merge 170 --[a]uto=true"]) blockedBoth(h, c, dir);
});
test("depth >8 fail closed", () => { const h=harness(); let c="gh pr merge 1 --auto"; for(let i=0;i<10;i++) c=`bash -c "${c.replace(/(["$`\\])/g,"\\$1")}"`; blockedBoth(h,c); });
test("review round 1 regressions", () => { const h=harness(); for(const c of ["env SUB_ARGS='pr merge 170 --auto' sh -c 'gh ${SUB_ARGS}'","gh ${SUB_ARGS}","F=--auto; (F=--squash); gh pr merge 1 $F","F=--auto; (F=--squash); (gh pr merge 1 $F)",String.raw`env printf 'gh pr merge 1 --auto\n' | sh`]) blockedBoth(h,c); });
test("Finding 2 conditional assignments fail closed", () => { const h=harness(); for(const c of ["F=--auto; false && F=--squash; gh pr merge 170 $F","F=--auto; true || F=--squash; gh pr merge 170 $F","F=--squash; true && F=--auto; gh pr merge 170 $F","F=--auto; if false; then F=--squash; fi; gh pr merge 170 $F","F=--auto; if false; then F=--squash; else F=--delete-branch; fi; gh pr merge 170 $F","F=--auto; echo x | F=--squash; gh pr merge 170 $F","A=--squash; true && A=--auto; B=--squash; true && B=--auto; C=--squash; true && C=--auto; D=--squash; true && D=--auto; E=--squash; true && E=--auto; gh pr merge 170 $A $B $C $D $E","F=--auto; false &&\nF=--squash; gh pr merge 170 $F","F=--auto; F=--squash | cat; gh pr merge 170 $F","F=--auto; F=--squash & gh pr merge 170 $F","F=--squash; true && F=--auto; gh pr merge 170 $F{,,,,,,,,,,,,,,,}"]) blockedBoth(h,c); });
test("toggles and child do not bypass", async () => { const h=harness(); await h.command("skip-verify-once"); blockedBoth(h,"gh pr merge 170 --auto"); blockedBucketBoth(h,"gh pr merge 170 --squash"); await h.command("allow-live-edit","on"); blockedBoth(h,"gh pr merge 170 --auto"); blockedBucketBoth(h,"gh pr merge 170 --squash"); blockedBoth(harness({child:true}),"gh pr merge 170 --auto"); blockedBucketBoth(harness({child:true}),"gh pr merge 170 --squash"); });
test("R2-3 allowed", () => { const h=harness(); for(const c of ["gh pr merge 170 --disable-auto","$EDITOR README.md",'echo "gh pr merge 170 --auto"',"printf '%s\n' '```bash' 'gh pr merge 170 --auto' '```'","cat <<'EOF'\n```\ngh pr merge 170 --auto\n```\nEOF","command -v gh","gh pr view 170 --auto"]) allowedBoth(h,c); for(const c of ["gh pr merge 170 --squash --delete-branch","gh pr merge -- --auto",'echo "gh pr merge 170 --auto"']) assert.equal(gate.findGhPrMergeAutoBlock(c), undefined); });
// Requirement 1/4/6 (issue #341): the allow (A1-A9) and block (B1-B28) table from
// docs/specs/2026-11-26-merge-bucket-guard-design.md, copied verbatim.
const BUCKET_ALLOWED = [
	`gh pr checks 170 --watch --fail-fast; gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true && gh pr merge 170 --squash`,
	`gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true && gh pr merge 170 --squash --delete-branch`,
	`gh pr checks 170 --json=bucket --jq='length > 0 and all(.[]; .bucket == "pass" or .bucket == "skipping")' | grep -q -x true && gh pr merge 170 --squash`,
	`gh pr checks "$PR" --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true && gh pr merge "$PR" --squash`,
	`gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true && echo ok && gh pr merge 170 --squash`,
	`gh pr merge 170 --disable-auto`,
	`echo "gh pr merge 170 --squash"`,
	`gh pr view 170`,
	`gh pr checks --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true && gh pr merge --squash`,
];
const BUCKET_BLOCKED = [
	`gh pr merge 170 --squash`,
	`gh pr checks 170 --watch --fail-fast && gh pr merge 170 --squash --delete-branch`,
	`gh pr checks 170 --watch; gh pr merge 170 --squash`,
	`gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true; gh pr merge 170 --squash`,
	`gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true || gh pr merge 170 --squash`,
	`gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true && gh pr merge 171 --squash`,
	`gh pr checks 170 --json bucket --jq 'all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true && gh pr merge 170 --squash`,
	`gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass")' | grep -qx true && gh pr merge 170 --squash`,
	`gh pr checks 170 --json bucket | grep -qx true && gh pr merge 170 --squash`,
	`gh pr checks 170 --json state --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true && gh pr merge 170 --squash`,
	`gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' && gh pr merge 170 --squash`,
	`gh pr merge 170 --squash && gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true`,
	`M="gh pr merge"; $M 170 --squash`,
	`bash -c "gh pr merge 170 --squash"`,
	`eval "gh pr merge 170 --squash"`,
	`gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true && bash -c "gh pr merge 170 --squash"`,
	`# gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true\ngh pr merge 170 --squash`,
	`echo "gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket==\"pass\" or .bucket==\"skipping\")' | grep -qx true" && gh pr merge 170 --squash`,
	`gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true\ngh pr merge 170 --squash`,
	`(gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true) && gh pr merge 170 --squash`,
	`gh \${SUB:-pr} merge 170 --squash`,
	String.raw`printf 'gh pr merge 170 --squash\n' | sh`,
	`gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qxv true && gh pr merge 170 --squash`,
	`gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx -e true -e false && gh pr merge 170 --squash`,
	`gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping" or .bucket=="cancel")' | grep -qx true && gh pr merge 170 --squash`,
	`gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping") or true' | grep -qx true && gh pr merge 170 --squash`,
	`gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | echo true | grep -qx true && gh pr merge 170 --squash`,
	`gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | sed s/false/true/ | grep -qx true && gh pr merge 170 --squash`,
	`gh pr checks 170 -R a/b --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true && gh pr merge 170 -R c/d --squash`,
	`F=--squash; (F=--auto); gh pr merge 1 $F`,
	`F=--squash; (F=--auto); (gh pr merge 1 $F)`,
	`F=--auto; F=--squash; gh pr merge 170 $F`,
	`PR=170; gh pr merge "$PR" -b "$BODY" --squash --delete-branch`,
	`gh pr merge 170 -sd`,
	`gh pr merge -- --auto`,
	`gh pr merge 170 --squash # never use --auto`,
	`gh \${X:-pr} merge 170 --squash --delete-branch`,
	// Review round 1 (#341): a bare `!` flips the pipeline status, and a conditional assignment's
	// other value must not pass as the grep step; the grep flag set is exactly {q, x}.
	`! gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true && gh pr merge 170 --squash`,
	`gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | ! grep -qx true && gh pr merge 170 --squash`,
	`F=-qx; false || F=-qxv; gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep $F true && gh pr merge 170 --squash`,
	`G=grep; false || G=true; gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | $G -qx true && gh pr merge 170 --squash`,
	`gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep true && gh pr merge 170 --squash`,
	`gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -q true && gh pr merge 170 --squash`,
];
test("bucket: allowed table", () => {
	const h = harness();
	for (const c of BUCKET_ALLOWED) {
		// A4 (unresolved "$PR" on both sides) is allowed by the bucket guard, but the
		// pre-existing --auto guard blocks the bare quoted "$PR" before this guard runs
		// (Requirement 2 keeps that guard unchanged), so assert A4 on the bucket symbol.
		if (c.includes('"$PR"')) assert.equal(gate.findGhPrMergeBucketBlock(c), undefined, c);
		else allowedBoth(h, c);
	}
});
test("bucket: blocked table", () => { const h = harness(); for (const c of BUCKET_BLOCKED) blockedBucketBoth(h, c); });
test("bucket: block wins over a present check chain only for --auto", () => {
	const h = harness();
	const c = `gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true && gh pr merge 170 --squash --auto`;
	assert.equal(h.bash(c)?.reason, gate.buildGhPrMergeAutoReason(), c);
	assert.equal(h.bgRun(c)?.reason, gate.buildGhPrMergeAutoReason(), c);
});
test("bucket: separator and quote boundaries", () => {
	const h = harness();
	const chain = `gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true`;
	allowedBoth(h, `${chain}&&gh pr merge 170 --squash`);
	allowedBoth(h, `${chain} &&\\\ngh pr merge 170 --squash`);
	allowedBoth(h, `gh pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep --quiet --line-regexp true && gh pr merge 170 --squash`);
	allowedBoth(h, `gh pr checks 170 --json bucket,state --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx -- true && gh pr merge 170 --squash`);
	blockedBucketBoth(h, `gh pr checks 170 --json bucket --jq "length>0 and all(.[]; .bucket=='pass' or .bucket=='skipping')" | grep -qx true && gh pr merge 170 --squash`);
	// A dynamic checks token is no check chain. Through the handler the --auto guard blocks it
	// first (the unset ${X} could be --auto), so assert the bucket verdict on its symbol.
	assert.equal(gate.findGhPrMergeBucketBlock(`gh \${X} pr checks 170 --json bucket --jq 'length>0 and all(.[]; .bucket=="pass" or .bucket=="skipping")' | grep -qx true && gh pr merge 170 --squash`)?.reason, gate.buildGhPrMergeBucketReason());
	blockedBucketBoth(h, `gh pr checks 170 --json bucket --jq "$JQ" | grep -qx true && gh pr merge 170 --squash`);
});
test("R1 (F2+F10): scan exception fails closed on metacharacters or gh+merge and fails open otherwise", () => {
	const boom = () => {
		throw new Error("boom");
	};
	const bucketReason = gate.buildGhPrMergeBucketReason();
	const autoReason = gate.buildGhPrMergeAutoReason();

	// R1-P1..P4: allowed on exception when non-string or neither metacharacters nor gh+merge
	assert.equal(gate.findGhPrMergeBucketBlock("echo hello", undefined, boom), undefined, "R1-P1");
	assert.equal(gate.findGhPrMergeBucketBlock("gh pr view 170", undefined, boom), undefined, "R1-P2");
	assert.equal(gate.findGhPrMergeAutoBlock("ls -la", boom), undefined, "R1-P3");
	assert.equal(gate.findGhPrMergeBucketBlock(null, undefined, boom), undefined, "R1-P4");
	assert.equal(gate.findGhPrMergeAutoBlock(null, boom), undefined, "auto null on exception");

	// R1-N1..N8: blocked on exception when gh+merge or shell metacharacters are present
	assert.equal(gate.findGhPrMergeBucketBlock("gh pr merge 170 --squash", undefined, boom)?.reason, bucketReason, "R1-N1");
	assert.equal(gate.findGhPrMergeBucketBlock("GH PR MERGE 170", undefined, boom)?.reason, bucketReason, "R1-N2");
	assert.equal(gate.findGhPrMergeAutoBlock("gh pr merge 170 --auto", boom)?.reason, autoReason, "R1-N3");
	assert.equal(gate.findGhPrMergeAutoBlock("gh pr merge 170 --au", boom)?.reason, autoReason, "R1-N4");
	assert.equal(gate.findGhPrMergeBucketBlock("g\\h pr mer\\ge 170 --squash", undefined, boom)?.reason, bucketReason, "R1-N5");
	assert.equal(gate.findGhPrMergeBucketBlock("g''h pr m''erge 170 --squash", undefined, boom)?.reason, bucketReason, "R1-N6");
	assert.equal(gate.findGhPrMergeBucketBlock("G=g; ${G}h pr merge 170 --squash", undefined, boom)?.reason, bucketReason, "R1-N7");
	assert.equal(gate.findGhPrMergeBucketBlock("g\0h pr merge 170 --squash", undefined, boom)?.reason, bucketReason, "R1-N8");

	// Revert-sensitive controls: commands normally allowed without exception must block when scan throws + metacharacters exist
	assert.equal(gate.findGhPrMergeBucketBlock('echo "hello"', undefined, boom)?.reason, bucketReason, "bucket quote metachar proves seam+catch");
	assert.equal(gate.findGhPrMergeBucketBlock("echo `id`", undefined, boom)?.reason, bucketReason, "bucket backtick metachar");
	assert.equal(gate.findGhPrMergeAutoBlock("echo 'hello'", boom)?.reason, autoReason, "auto quote metachar proves seam+catch");
});
