// Child state stored in session details is masked with the xiegent-redact rules (extensions/xiegent-task/child-run.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { redact } from "../extensions/xiegent-review/redact/index.ts";
import { createRetrier, limitKind } from "../extensions/xiegent-task/retry.ts";
import { STDERR_MAX, appendStderr, createChildState, maskSecrets, runChild, stderrExcerpt, thinkingExcerpt } from "../extensions/xiegent-task/child-run.ts";
import { tmpDir as makeTmpDir, tmpHome } from "./tmp.mjs";

tmpHome("xg-mask-home-"); // the extension's session store resolves ~ through os.homedir()

// Behavioural harness for the child-reported-model write: the extension is loaded from a temp copy
// with stub pi packages and a fake child script (process.argv[1]), like tests/reload.test.mjs.
const harness = makeTmpDir("xg-mask-");
fs.cpSync(new URL("../extensions/", import.meta.url), path.join(harness, "extensions"), { recursive: true });
for (const [name, code] of [
	["@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n"],
	["@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text {}\nexport const truncateToWidth = (s) => s;\n"],
	["typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n"],
]) {
	const dir = path.join(harness, "node_modules", ...name.split("/"));
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(dir, "index.js"), code);
}
const agentDir = path.join(harness, "agent");
fs.mkdirSync(agentDir);
fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify({ agents: { reviewer: { model: "p/m" } }, retries: 0 }));
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
// The fake child reports a secret-shaped model (assembled from fragments, so this file holds none
// literally). The real runChild stores it via `if (msg.model) state.model = redact(...)`.
const maskChild = path.join(harness, "fake-pi.mjs");
fs.writeFileSync(
	maskChild,
	`const tail = "A".repeat(24);\nconst secretModel = String.fromCharCode(115, 107) + "-ant-" + tail;\nconst message = { role: "assistant", content: [{ type: "text", text: "PASS\\nchecked src/a.ts:1" }], stopReason: "stop", provider: "prov", model: secretModel, usage: { input: 1, output: 1 } };\nprocess.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");\n`,
);
process.argv[1] = maskChild;

const key = "AKIAABCDEFGHIJKLMNOP";

test("secrets in nested tool arguments are masked; other values are kept", () => {
	const args = { command: `grep -r ${key} .`, edits: [{ oldText: "a", newText: `KEY=${key}` }], limit: 5, flag: true };
	const out = maskSecrets(args);
	assert.equal(JSON.stringify(out).includes(key), false);
	assert.equal(out.command, "grep -r [REDACTED:aws-key] .");
	assert.equal(out.limit, 5);
	assert.equal(out.flag, true);
	assert.equal(out.edits[0].oldText, "a");
});

test("secret-shaped property names are masked too", () => {
	const out = maskSecrets({ pattern: "safe", [key]: "value" });
	assert.equal(JSON.stringify(out).includes(key), false);
	assert.equal(out.pattern, "safe");
});

test("thinking excerpt is masked before it is cut", () => {
	const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----";
	// 8,001 characters: cutting first would drop one dash of the BEGIN marker and leave the payload unmatched.
	const out = thinkingExcerpt(pem + "x".repeat(8001 - pem.length));
	assert.equal(out.includes("MIIEvQIBADANBgkqhkiG9w0BAQEFAASC"), false);
	assert.equal(out.length <= 8000, true);
});

// createChildState (the former newState) and the stderr helpers are imported from child-run.ts above.
// Secret shapes built at run time so this file holds none literally.
const awsKey = "AKIA" + "ABCDEFGHIJKLMNOP";
const pemBlock = (fill, n) => `-----BEGIN ${"PRIVATE"} KEY-----\n${fill.repeat(n)}\n-----END ${"PRIVATE"} KEY-----\n`;

test("initial state masks the prompt, label, and model; the spec keeps the original", () => {
	const spec = { label: `look up ${awsKey}`, target: "agent:explore", prompt: `find ${awsKey}`, model: `p/${awsKey}`, thinking: "low" };
	const s = createChildState(spec);
	assert.equal(JSON.stringify(s).includes(awsKey), false);
	assert.equal(spec.prompt, `find ${awsKey}`);
	assert.equal(createChildState({ ...spec, model: undefined }).model, undefined);
});

test("stderr is masked whole before it is cut, so earlier blocks cannot lose their markers", () => {
	// Round-2 reproduction: one 5,000-character key block followed by 60 smaller blocks (about 65,000 characters).
	let buf = "";
	for (const chunk of [pemBlock("A", 5000), ...Array.from({ length: 60 }, () => pemBlock("B", 1000))]) buf = appendStderr(buf, chunk);
	const out = stderrExcerpt(buf);
	assert.equal(out.includes("A".repeat(100)), false);
	assert.equal(out.includes("B".repeat(100)), false);
	assert.equal(out.length <= 4000, true);
	// A secret split across chunk boundaries is still masked because chunks are joined before masking.
	const key = pemBlock("C", 300);
	assert.equal(stderrExcerpt(appendStderr(appendStderr("", key.slice(0, 20)), key.slice(20))).includes("C".repeat(50)), false);
});

test("stderr over the limit is dropped, not cut", () => {
	const over = appendStderr(appendStderr("", pemBlock("D", 1000)), "x".repeat(STDERR_MAX));
	assert.equal(over, undefined);
	assert.equal(appendStderr(over, "more"), undefined);
	assert.equal(stderrExcerpt(over).includes("D"), false);
	assert.match(stderrExcerpt(over), /not shown/);
});

// Every ChildState write site, exercised through the real runChild with a scripted fake child
// (process.argv[1], as in the harness above). Model writes (reported by the child, before each
// attempt, and before a retry) are covered behaviourally below: state.model is always the masked
// value on each attempt including fallbacks, and a child-reported model is stored masked.
let fakeSeq = 0;
const runFakeChild = async (body, specOver = {}) => {
	const script = path.join(harness, `fake-child-${++fakeSeq}.mjs`);
	fs.writeFileSync(script, body);
	const spec = { label: "t", target: "agent:explore", prompt: "do it", systemPrompt: "sys", tools: ["read"], cwd: harness, timeoutMs: 10_000, ...specOver };
	const state = createChildState(spec);
	const prev = process.argv[1];
	process.argv[1] = script;
	try {
		await runChild(spec, state, 4, undefined, () => {});
	} finally {
		process.argv[1] = prev;
	}
	return state;
};
const messageChild = (message) => `const message = ${JSON.stringify(message)};\nprocess.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");\n`;

test("runChild masks the text, tool name, and tool arguments it stores", async () => {
	const state = await runFakeChild(
		messageChild({
			role: "assistant",
			content: [
				{ type: "text", text: `found ${awsKey}` },
				{ type: "toolCall", name: `run ${awsKey}`, arguments: { command: `grep ${awsKey}`, limit: 3 } },
			],
			stopReason: "stop",
			usage: { input: 1, output: 1 },
		}),
	);
	assert.equal(state.status, "completed");
	assert.equal(state.output, redact(`found ${awsKey}`).text);
	assert.deepEqual(state.items[0], { type: "text", text: state.output });
	assert.equal(state.items[1].type, "tool");
	assert.equal(state.items[1].name, redact(`run ${awsKey}`).text);
	assert.deepEqual(state.items[1].args, { command: redact(`grep ${awsKey}`).text, limit: 3 });
	assert.equal(JSON.stringify(state).includes(awsKey), false);
});

test("runChild masks the provider error message it stores", async () => {
	const state = await runFakeChild(messageChild({ role: "assistant", content: [], stopReason: "error", errorMessage: `boom ${awsKey}` }));
	assert.equal(state.status, "error");
	assert.equal(state.error, redact(`boom ${awsKey}`).text);
	assert.equal(state.error.includes(awsKey), false);
});

test("runChild masks child stderr it stores as the error", async () => {
	const state = await runFakeChild(`process.stderr.write(${JSON.stringify(`failed ${awsKey}\n`)});\nprocess.exit(1);\n`);
	assert.equal(state.status, "error");
	assert.equal(state.error, redact(`failed ${awsKey}`).text);
	assert.equal(state.error.includes(awsKey), false);
});

test("runChild keeps a spawn failure as the error instead of the exit-code fallback", async () => {
	// The spawn 'error' text is appended to the same (masked) stderr buffer: a missing cwd makes the
	// spawn fail, and without that append the error would be the bare "exit code 1" fallback.
	const state = await runFakeChild(messageChild({ role: "assistant", content: [{ type: "text", text: "hi" }], stopReason: "stop" }), { cwd: path.join(harness, "no-such-dir") });
	assert.equal(state.status, "error");
	assert.match(state.error, /spawn/);
	assert.notEqual(state.error, "exit code 1");
});

test("a timed-out child reports the timeout, not its stderr", async () => {
	const state = await runFakeChild(`process.stderr.write(${JSON.stringify(awsKey)});\nsetTimeout(() => {}, 5000);\n`, { timeoutMs: 200 });
	assert.equal(state.status, "error");
	// PR #160 review, finding 4: a limit under 30 s used to read "0 min" (the wording defect of #143 on the pi child's side).
	assert.equal(state.error, "timed out after 1 s");
	assert.equal(JSON.stringify(state).includes(awsKey), false);
});

test("PR #160 review finding 4: a pi child's timeout states seconds below one minute and minutes from one minute up", async () => {
	// The whole error line through the real runChild, at a limit that whole minutes would print as "0 min".
	const state = await runFakeChild("setTimeout(() => {}, 5000);\n", { timeoutMs: 1_200 });
	assert.equal(state.status, "error");
	assert.equal(state.error, "timed out after 2 s");
	// The boundaries of the wording both children share (child-run.ts timeoutText).
	const { timeoutText } = await import("../extensions/xiegent-task/child-run.ts");
	assert.equal(timeoutText(24_000), "24 s");
	assert.equal(timeoutText(29_999), "30 s");
	assert.equal(timeoutText(30_000), "30 s");
	assert.equal(timeoutText(59_001), "60 s");
	assert.equal(timeoutText(60_000), "1 min");
	assert.equal(timeoutText(89_999), "1 min");
	assert.equal(timeoutText(90_000), "2 min");
	assert.equal(timeoutText(20 * 60_000), "20 min");
});

test("a child with no text answer reports its last thinking, masked", async () => {
	const state = await runFakeChild(messageChild({ role: "assistant", content: [{ type: "thinking", thinking: `plan ${awsKey}` }], stopReason: "stop" }));
	assert.equal(state.status, "error");
	assert.equal(state.error, "finished without a text answer");
	assert.equal(state.output, `(no text answer; last thinking follows)\n\n${thinkingExcerpt(`plan ${awsKey}`)}`);
	assert.equal(state.output.includes(awsKey), false);
});

test("the final-format check runs on the unmasked text", async () => {
	// The pattern matches the raw answer but not its masked copy, so a check on the masked text
	// would wrongly prefix the format-failure diagnostic.
	const state = await runFakeChild(messageChild({ role: "assistant", content: [{ type: "text", text: awsKey }], stopReason: "stop" }), { finalFormat: "^AKIA[0-9A-Z]{16}$", finalHint: "the key itself" });
	assert.equal(state.status, "completed");
	assert.equal(state.output, redact(awsKey).text);
	assert.equal(state.output.includes("format check failed"), false);
});

test("the final-format diagnostic masks the hint it quotes", async () => {
	const state = await runFakeChild(messageChild({ role: "assistant", content: [{ type: "text", text: "hello" }], stopReason: "stop" }), { finalFormat: "^PASS", finalHint: `start like ${awsKey}` });
	assert.equal(state.status, "completed");
	assert.equal(state.output, `${redact(`[format check failed after 2 correction requests: expected start like ${awsKey}]`).text}\n\nhello`);
	assert.equal(state.output.includes(awsKey), false);
});

test("state.model is always the masked value on each attempt including fallbacks", async () => {
	const seen = [];
	const maskModel = (m) => {
		const masked = m === undefined ? undefined : `masked:${m}`;
		seen.push([m, masked]);
		return masked;
	};
	const rests = new Map();
	const script = [{ error: "429 Too Many Requests" }, { error: "exit code 1" }, { ok: true }];
	const calls = [];
	const runChild = async (spec, state) => {
		const step = script[calls.length] ?? { ok: true };
		calls.push(spec.model);
		// The retrier sets state.model through maskModel before each attempt; the child never sees the raw value.
		assert.equal(state.model, `masked:${spec.model}`);
		state.usage.toolCalls += step.tools ?? 0;
		Object.assign(state, step.ok ? { status: "completed", output: "done" } : { status: "error", error: step.error, limit: limitKind(step.error) });
		return state;
	};
	const { runWithRetry } = createRetrier({ runChild, rests, maskModel, isDone: (s) => s.status !== "queued" && s.status !== "running" });
	const s = { status: "queued", items: [], output: "", usage: { toolCalls: 0 }, failures: 0, model: undefined };
	await runWithRetry({ label: "t", prompt: "do it", tools: ["read"], model: "A", fallback: ["B", "C"] }, s, 4, 2, undefined, () => {});
	assert.equal(s.status, "completed");
	// A hit a usage limit, B failed plainly (read-only, so retried), then C answered.
	assert.deepEqual(calls, ["A", "B", "C"]);
	// Every model passed through the mask: before each attempt and when showing the next one.
	assert.deepEqual(seen.map(([m]) => m), ["A", "B", "B", "C", "C"]);
	for (const [raw, masked] of seen) assert.equal(masked, `masked:${raw}`);
	assert.equal(s.model, "masked:C");
});

test("a model name reported by the child is masked before it is stored", async () => {
	const { default: factory } = await import(pathToFileURL(path.join(harness, "extensions", "xiegent-task", "index.ts")).href);
	const tools = {};
	factory({ on: () => () => {}, registerTool: (t) => (tools[t.name] = t), registerCommand: () => {}, registerMessageRenderer: () => {}, sendMessage: async () => {} });
	const res = await tools.task.execute(
		"call",
		{ description: "review", prompt: "review the change", subagent_type: "reviewer", single_reason: "one review of one change; nothing to split" },
		undefined,
		undefined,
		{ hasUI: false, cwd: harness },
	);
	assert.equal(res.details.children.length, 1);
	const child = res.details.children[0];
	assert.equal(child.status, "completed");
	// Same fragments as the fake child: the raw reported reference never appears literally in this file.
	const raw = `prov/${String.fromCharCode(115, 107) + "-ant-" + "A".repeat(24)}`;
	const masked = redact(raw).text;
	assert.match(masked, /\[REDACTED/, "the reported model must hit a redact rule");
	assert.equal(child.model, masked);
	assert.equal(JSON.stringify(child).includes(raw), false);
	assert.equal(res.content[0].text.includes(raw), false, "the rendered result must not leak the raw model either");
});

test("a panel label masks the whole model reference before taking its last segment", async () => {
	// Panel labels show the model's last path segment: mask the whole reference first, or a URL
	// password loses its scheme and escapes redact() in the stored label.
	const ref = "p/https://user:" + "demoPassword123@host";
	assert.equal(redact(ref).text.split("/").pop().includes("demoPassword123"), false);
	process.argv[1] = maskChild;
	const configPath = path.join(agentDir, "xiegent-task.json");
	const saved = fs.readFileSync(configPath, "utf8");
	fs.writeFileSync(configPath, JSON.stringify({ agents: { reviewer: { panel: [{ model: ref }] } }, retries: 0 }));
	try {
		const { default: factory } = await import(pathToFileURL(path.join(harness, "extensions", "xiegent-task", "index.ts")).href);
		const tools = {};
		factory({ on: () => () => {}, registerTool: (t) => (tools[t.name] = t), registerCommand: () => {}, registerMessageRenderer: () => {}, sendMessage: async () => {} });
		const res = await tools.task.execute(
			"call",
			{ description: "review", prompt: "review the change", subagent_type: "reviewer", single_reason: "one review of one change; nothing to split" },
			undefined,
			undefined,
			{ hasUI: false, cwd: harness },
		);
		assert.equal(res.details.children.length, 1);
		const child = res.details.children[0];
		assert.equal(child.status, "completed");
		assert.equal(child.label, `review [${redact(ref).text.split("/").pop()}]`);
		assert.equal(JSON.stringify(child).includes("demoPassword123"), false);
	} finally {
		fs.writeFileSync(configPath, saved);
	}
});

test("a runChild that throws before the spawn still releases its slot", async () => {
	// The temp-dir creation runs after the semaphore is acquired: if it throws, the slot must be
	// released so a following runChild (capacity 1) still acquires it and completes.
	process.argv[1] = maskChild;
	// os.tmpdir() reads TMPDIR on POSIX but TMP/TEMP on Windows, so point all three at the
	// missing dir for the mkdtemp inside runChild to throw on either platform.
	const tmpVars = ["TMPDIR", "TMP", "TEMP"];
	const prevTmp = tmpVars.map((k) => process.env[k]);
	for (const k of tmpVars) process.env[k] = path.join(harness, "no-such-dir", "missing");
	const badSpec = { label: "t", target: "agent:explore", prompt: "do it", systemPrompt: "sys", tools: ["read"], cwd: harness, timeoutMs: 10_000 };
	try {
		await assert.rejects(() => runChild(badSpec, createChildState(badSpec), 1, undefined, () => {}));
	} finally {
		tmpVars.forEach((k, i) => {
			if (prevTmp[i] === undefined) delete process.env[k];
			else process.env[k] = prevTmp[i];
		});
	}
	const script = path.join(harness, `fake-child-released.mjs`);
	fs.writeFileSync(script, messageChild({ role: "assistant", content: [{ type: "text", text: "recovered" }], stopReason: "stop" }));
	const spec = { label: "t", target: "agent:explore", prompt: "do it", systemPrompt: "sys", tools: ["read"], cwd: harness, timeoutMs: 10_000 };
	const state = createChildState(spec);
	const prev = process.argv[1];
	process.argv[1] = script;
	try {
		await runChild(spec, state, 1, undefined, () => {});
	} finally {
		process.argv[1] = prev;
	}
	assert.equal(state.status, "completed");
	assert.equal(state.output, "recovered");
});
