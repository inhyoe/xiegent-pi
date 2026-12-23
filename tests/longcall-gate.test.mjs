// Tests for the longcall gate (extensions/xiegent-guard/longcall): the lead
// (depth 0) must not poll in the foreground. Blocked: a foreground sleep total
// of 60s or more, sleep inside a while/until loop, gh run watch,
// gh pr checks --watch and the `watch` command. The block reason recommends
// `bg_run({command: <cmd>, label: <name>})` and says not to sleep or tail-poll.
// Nothing else is wired: no note, no notification, no message tracking.
// Every case goes through the tool_call handler the default export registers.
// Modules are loaded with dynamic import: a failing import must fail the test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GATE_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "longcall", "gate.ts");
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "longcall", "index.ts");

const { parseDuration } = await import(pathToFileURL(GATE_PATH).href);
const indexModule = await import(pathToFileURL(INDEX_PATH).href);

/** Wires the default export on a fake pi and returns handlers by event name. */
function wireDefault(env = {}) {
	const keys = ["PI_TASK_DEPTH", "XIEGENT_LONGCALL"];
	const saved = {};
	for (const k of keys) saved[k] = process.env[k];
	for (const k of keys) delete process.env[k];
	for (const k of Object.keys(env)) process.env[k] = env[k];
	const handlers = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
	};
	try {
		indexModule.default(pi);
	} finally {
		for (const k of keys) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	}
	return { handlers };
}

const bashCall = (command, extra = {}) => ({ toolName: "bash", toolCallId: "c1", input: { command, ...extra } });

/** The lead's verdict on one bash command. */
const leadVerdict = (command) => wireDefault().handlers.tool_call[0](bashCall(command), {});

function assertBlocked(command) {
	const v = leadVerdict(command);
	assert.equal(v?.block, true, `must block: ${command}`);
	assert.ok(v.reason.startsWith("[longcall-gate]"), command);
	assert.ok(v.reason.includes(`bg_run({command: ${JSON.stringify(command.trim())}`), `bg_run advice with the command: ${command}`);
	assert.ok(v.reason.includes("Do not poll with sleep or tail"), command);
}
const assertAllowed = (command) => assert.equal(leadVerdict(command), undefined, `must pass: ${command}`);

test("parseDuration: units", () => {
	assert.equal(parseDuration("31"), 31);
	assert.equal(parseDuration("45s"), 45);
	assert.equal(parseDuration("2m"), 120);
	assert.equal(parseDuration("1h"), 3600);
	assert.equal(parseDuration(".6m"), 36, "GNU leading-dot float with a unit");
	assert.equal(parseDuration("1e2"), 100);
	assert.equal(parseDuration("$N"), undefined);
});

test("XIEGENT_LONGCALL=off wires nothing", () => {
	assert.deepEqual(Object.keys(wireDefault({ XIEGENT_LONGCALL: "off" }).handlers), []);
});

test("child sessions wire nothing, so a child is never blocked", () => {
	for (const depth of ["1", "2"]) {
		assert.deepEqual(Object.keys(wireDefault({ PI_TASK_DEPTH: depth }).handlers), [], `depth ${depth}`);
	}
});

test("lead: only tool_call is wired, and a long call gets no note or notification", () => {
	const { handlers } = wireDefault();
	assert.deepEqual(Object.keys(handlers), ["tool_call"]);
	const notes = [];
	const ctx = { ui: { notify: (text) => notes.push(text) } };
	for (const event of [
		bashCall("npm test", { timeout: 45 }),
		bashCall("npm test", { timeout: 2400 }),
		bashCall("timeout 1500 npm test"),
		bashCall("sleep 45"),
	]) {
		assert.equal(handlers.tool_call[0](event, ctx), undefined, JSON.stringify(event.input));
	}
	assert.deepEqual(notes, []);
});

test("lead: other tools and garbage input pass", () => {
	const toolCall = wireDefault().handlers.tool_call[0];
	assert.equal(toolCall({ toolName: "read", input: { path: "a.ts" } }, {}), undefined);
	assert.equal(toolCall({ toolName: "bg_run", input: { command: "sleep 600" } }, {}), undefined);
	for (const input of [undefined, null, {}, { command: 42 }, { command: "" }]) {
		assert.equal(toolCall({ toolName: "bash", input }, {}), undefined, JSON.stringify(input));
	}
});

test("lead: the foreground sleep total is blocked from 60 seconds", () => {
	for (const command of ["sleep 60", "sleep 1m", "sleep 30; sleep 30", "sleep 20 && sleep 40", "sleep 60; tail x.log", "sleep infinity"]) {
		assertBlocked(command);
	}
	for (const command of ["sleep 59", "sleep 5", "sleep 0.5", "sleep 20; sleep 39", "sleep 28; tail x.log"]) {
		assertAllowed(command);
	}
});

test("lead: sleep inside while/until is blocked at any duration, a loop without sleep passes", () => {
	for (const command of [
		"while true; do gh pr checks 1; sleep 10; done",
		"while ! test -f x; do sleep 1; done",
		"until gh run view 1 | grep -q completed; do sleep 0.5; done",
		"timeout 60 bash -c 'until x; do sleep 1; done'",
	]) {
		assertBlocked(command);
	}
	for (const command of [
		"while read -r f; do echo \"$f\"; done < list.txt",
		"(while true; do sleep 10; done) &",
	]) {
		assertAllowed(command);
	}
});

test("lead: for-loop bodies multiply, non-literal lists are unbounded", () => {
	for (const command of [
		"for i in 1 2 3 4 5 6; do sleep 10; done",
		"for i in {1..100}; do sleep 1; done",
		"for i in $(seq 100); do sleep 1; done",
		"for f in *.log; do sleep 20; done",
	]) {
		assertBlocked(command);
	}
	for (const command of [
		"for i in 1 2 3; do sleep 1; done",
		"for i in 1 2 3 4 5; do sleep 10; done",
		"for f in a b; do echo $f; done",
		"(for i in 1 2 3 4 5; do sleep 30; done) &",
	]) {
		assertAllowed(command);
	}
});

test("lead: command words are judged, arguments are data", () => {
	for (const command of [
		"gh run watch 1",
		"gh -R o/r run watch 1",
		'gh run "watch" 1',
		"gh pr checks 1 --watch && gh pr merge 1",
		"gh pr checks 1 --watch=true",
		"watch -n 2 gh pr checks 1",
		"timeout 60 watch -n 5 ls",
		'bash -c "sleep 60"',
		'eval "sleep 60"',
		"sleep 60 &>/dev/null",
	]) {
		assertBlocked(command);
	}
	for (const command of [
		"echo 'sleep 60'",
		"grep 'sleep 60' README.md",
		'git log --grep="gh run watch"',
		'echo "--watch"',
		"npm test -- --watch=false",
		"gh pr checks 1 --watch=false",
		"gh pr checks 1",
		"npm test",
	]) {
		assertAllowed(command);
	}
});

test("lead: command substitutions run wherever they appear", () => {
	for (const command of ["$(sleep 60)", 'echo "$(sleep 60)"', "x=`sleep 60`"]) assertBlocked(command);
	// Single-quoted text is literal data, not a substitution.
	assertAllowed("echo '$(sleep 60)'");
});

// --- Backgrounding ---------------------------------------------------------
// The element holding the wait must itself be detached: `&` in a comment, a
// `;`-chained tail, `setsid -w` and a later bare `wait` all stay foreground.

test("lead: a wait that only looks backgrounded is blocked", () => {
	for (const command of [
		"sleep 60; true &",
		"sleep 60 & wait",
		"( sleep 1 ) & sleep 200; echo x",
		"( sleep 121 ) &\nwait",
		"gh run watch 1 # &",
		"gh run watch 1; echo done &",
		"(gh run watch 1 > /tmp/a.log 2>&1) & wait $!",
		"setsid -w gh run watch 1",
		"setsid --wait gh run watch 1",
		"setsid true && gh run watch 1",
		"setsid true | gh run watch 1",
		"setsid true; gh run watch 1",
		"gh run watch 1 | tee /tmp/w.log",
		"cd repo && { gh run watch 1; }",
		"( gh pr checks 1 --watch )",
		"( gh pr checks 1 --watch ) > /tmp/log 2>&1 && echo x",
		"( gh pr checks 1 --watch ) & gh pr checks 2 --watch",
		"echo '( x ) &'; gh pr checks 1 --watch",
		"( gh pr checks 1 --watch ) &> /tmp/log",
		"( gh pr checks 1 --watch ) >& /tmp/log",
		"{ gh pr checks 1 --watch; } >& /tmp/log",
	]) {
		assertBlocked(command);
	}
});

test("lead: a redirection target's own & is not a background operator", () => {
	// Only a simple target word is understood; anything else fails closed.
	for (const command of [
		'( gh pr checks 1 --watch ) > "a&b"',
		String.raw`( gh run watch 1 ) > "a\" & b"`,
		String.raw`( gh run watch 1 ) > "$( : "x & y"; echo /dev/null)"`,
		"( gh run watch 1 ) > 'a & b'",
		"( gh run watch 1 ) > `echo & `",
		String.raw`( gh run watch 1 ) > $'a\' & b'`,
		"( gh run watch 1 ) > ${x:-$( : } & echo /dev/null)}",
		"( gh run watch 1; echo done ) > >(cat) &",
		'( gh run watch 1 ) > "unterminated &',
		"( gh run watch 1 ) > /tmp/${x:-a & b}",
		"gh run watch 1 ${x:-a & b}",
	]) {
		assertBlocked(command);
	}
	for (const command of [
		'( gh run watch 1 ) > "/tmp/a b.log" 2>&1 &',
		"( gh run watch 1 ) > 'a & b' &",
		"( gh run watch 1 ) > /tmp/a.log &",
		"echo '${'; gh run watch 1 &",
		"echo ${HOME} && gh pr checks 1 --watch > /tmp/x.log 2>&1 &",
	]) {
		assertAllowed(command);
	}
});

test("lead: genuinely backgrounded waits pass", () => {
	for (const command of [
		"sleep 60 &",
		"sleep 60 && sleep 70 &",
		"( sleep 30; gh pr merge 1 ) &",
		"( sleep 121 > /tmp/x.log 2>&1; echo EXIT=$? >> /tmp/x.log ) > /dev/null 2>&1 &\necho started",
		"gh run watch 1&",
		"gh run watch 1 & disown",
		"nohup gh run watch 1 > /tmp/a 2>&1 &",
		"setsid gh run watch 1",
		"setsid true && setsid gh run watch 1",
		"gh run watch 1 && echo ok &",
		"gh run watch 1 | tee /tmp/w.log &",
		"true && { gh run watch 1; } &",
		"cd repo && ( gh run watch 1 > /tmp/a.log 2>&1; echo EXIT=$? >> /tmp/a.log ) &",
		"( gh pr checks 1 --watch && gh pr merge 1 ) > /tmp/a.log 2>&1 &",
		"{ gh pr checks 1 --watch; } > /tmp/log 2>&1 &",
	]) {
		assertAllowed(command);
	}
});
