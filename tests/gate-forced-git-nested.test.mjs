import assert from "node:assert/strict";
import { test } from "node:test";
import { FORCED_GIT_REASON, gitForcesOrAmends } from "../extensions/xiegent-guard/gate/gate.ts";
import xiegentGate from "../extensions/xiegent-guard/gate/index.ts";

test("the gate blocks a force push inside bash -c", () => {
	const handlers = {};
	xiegentGate({ on: (name, handler) => { handlers[name] = handler; } }, { env: {} });
	const command = 'bash -c "git push --force origin main"';
	assert.deepEqual(handlers.tool_call({ toolName: "bash", input: { command } }, { cwd: process.cwd() }), { block: true, reason: `[parallel-gate] ${FORCED_GIT_REASON}` });
});

for (const command of [
	'bash -c "git push --force origin main"',
	String.raw`sh -c "git commit \"--amend\" --no-edit"`,
	`bash -c "sh -c 'git push -f'"`,
	"eval 'git push' '--delete origin old'",
	"bash <<'EOF'\ngit push origin :old\nEOF",
	"bash <<'EOF' && echo ok\ngit push --force origin main\nEOF",
	"echo 'git push --force-with-lease' | sh",
	"cat <<'EOF' | bash\ngit commit --amend\nEOF",
	"sh <<< 'git push --mirror'",
	"find . -exec git push -f origin main \\;",
	"su -c 'git push --force'",
	"flock lock -c 'git commit --amend'",
	"watch 'git push -f'",
	"trap 'git push --delete origin old' EXIT",
	`echo "$(sh -c 'git push -f')"`,
]) {
	test(`blocks nested ${command}`, () => assert.equal(gitForcesOrAmends(command), true));
}

for (const command of [
	"git -c alias.p='push --force' p",
	"git -c alias.p=push p --force",
	"git -C repo -c alias.amend='commit --amend' amend -m fix",
	"git -c alias.rmbranch='push origin' rmbranch :old",
	"git -c alias.p='!git push -f' p origin main",
	"git -c alias.p='!git push' p --force origin main",
	`git -c alias.a='!sh -c "git commit --amend"' a`,
	"git -c alias.p=status -c alias.p=push p -f",
	"git -c alias.p=push -c alias.deploy='p -f' deploy",
]) {
	test(`blocks inline alias ${command}`, () => assert.equal(gitForcesOrAmends(command), true));
}

test("an unresolved ninth inline alias cannot hide a force push", () => {
	const command = "git -c alias.a=b -c alias.b=c -c alias.c=d -c alias.d=e -c alias.e=f -c alias.f=g -c alias.g=h -c alias.h=i -c alias.i='push --force' a origin main";
	assert.equal(gitForcesOrAmends(command), true);
});

for (const [body, expected] of [["git push --force origin main", true], ["echo hi", false]]) {
	test(`nine nested substitutions: ${body}`, () => {
		const command = ": $(".repeat(9) + body + ")".repeat(9);
		assert.equal(gitForcesOrAmends(command), expected);
	});
}

test("top-level force push remains blocked", () => assert.equal(gitForcesOrAmends("git push -f"), true));
test("an alias cannot hide a real force push", () => assert.equal(gitForcesOrAmends("git -c alias.push=status push -f"), true));

for (const command of [
	'bash -c "git push origin main"',
	'sh -c "git status"',
	"echo 'git push -f' | cat",
	"cat <<'EOF' > note.md\nnever run git push --force here\nEOF",
	"gh pr create --title x --body-file - <<'EOF'\ngit push --force\nEOF",
	"echo 'git push -f'; sh",
	"eval 'git push origin main'",
	"bash -c",
	"git -c alias.st=status st",
	"git -c core.x=y push",
	"git -c alias.p='push --force' status",
	"git -c alias.status='push --force' status",
	"git -c alias.push='push --force' push origin main",
	"git -c alias.p='push --force' -c alias.p=status p",
	"git -c alias.p='!git push' p origin main",
	"git -c alias.say='!echo' say 'x; git push -f'",
	"git -c alias.p=p p",
	"git -c alias.p= p",
	"git -c",
]) {
	test(`does not flag ${command}`, () => assert.equal(gitForcesOrAmends(command), false));
}
