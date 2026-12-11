// Children that can end without editing (no edit/write tool at run time, or a review role) get the text of the
// lead's required-read files before their instruction (extensions/xiegent-task/index.ts: inlineMustReadBlock, text
// from inline-reads.ts), because the "read before your first edit" rule never stops them. Implementers keep the old
// rule and get no text. Driven through the real extension factory (tools.task.execute) with stub pi packages and a
// fake pi child (the harness of tests/task-tdd-mustread.test.mjs) that records the prompt it received.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { tmpDir, tmpHome } from "./tmp.mjs";
import { usageStart, USAGE_END } from "./fake-agy-usage.mjs";
import { READONLY_STATE_KEY, publishReadOnly } from "../extensions/shared/readonly-state.ts";

process.env.XIEGENT_DIFFICULTY = "off";
process.env.XIEGENT_AUTO_REVIEW = "off";
process.env.XIEGENT_BRIEF_GUARD ??= "off";
tmpHome("xg-inline-mustread-home-");

const tmp = tmpDir("xg-inline-mustread-");
fs.cpSync(new URL("../extensions/", import.meta.url), path.join(tmp, "extensions"), { recursive: true });

const stub = (name, code) => {
	const dir = path.join(tmp, "node_modules", ...name.split("/"));
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", type: "module", main: "index.js" }));
	fs.writeFileSync(path.join(dir, "index.js"), code);
};
stub("@earendil-works/pi-coding-agent", "export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR;\nexport const getMarkdownTheme = () => ({});\n");
stub("@earendil-works/pi-tui", "export class Container { addChild() {} }\nexport class Markdown {}\nexport class Spacer {}\nexport class Text { constructor(text) { this.text = text; } }\nexport const truncateToWidth = (s) => s;\n");
stub("typebox", "export const Type = new Proxy({}, { get: () => (...a) => ({ a }) });\n");

const agentDir = path.join(tmp, "agent");
fs.mkdirSync(agentDir);
fs.writeFileSync(path.join(agentDir, "xiegent-task.json"), JSON.stringify({ agents: { reviewer: { model: "p/m" }, "security-reviewer": { model: "p/m" }, librarian: { model: "agy/gemini-4-hydrogen-medium", fallback: ["p/m"] } }, retries: 0 }));
const spawnLog = path.join(tmp, "spawns.log");
process.env.XG_SPAWN_LOG = spawnLog;
const spawns = () => (fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const child = path.join(tmp, "fake-pi.mjs");
fs.writeFileSync(
	child,
	[
		'import fs from "node:fs";',
		'let buf = "";',
		'process.stdin.setEncoding("utf8");',
		'process.stdin.on("data", (d) => {',
		"\tbuf += d;",
		"\tlet i;",
		'\twhile ((i = buf.indexOf("\\n")) !== -1) {',
		"\t\tconst line = buf.slice(0, i);",
		"\t\tbuf = buf.slice(i + 1);",
		"\t\tif (!line.trim()) continue;",
		"\t\tlet cmd;",
		"\t\ttry { cmd = JSON.parse(line); } catch { continue; }",
		'\t\tif (cmd.type !== "prompt") continue;',
		'\t\tfs.appendFileSync(process.env.XG_SPAWN_LOG, JSON.stringify({ prompt: String(cmd.message ?? ""), tools: process.argv[process.argv.indexOf("--tools") + 1].split(",") }) + "\\n");',
		'\t\tconst message = { role: "assistant", content: [{ type: "text", text: "Done: change\\nVerified: checked it\\nPASS" }], stopReason: "stop", provider: "p", model: "m", usage: { input: 1, output: 1 } };',
		'\t\tfs.writeSync(1, JSON.stringify({ type: "message_end", message }) + "\\n");',
		'\t\tfs.writeSync(1, JSON.stringify({ type: "agent_settled" }) + "\\n");',
		"\t\tprocess.exit(0);",
		"\t}",
		"});",
		'process.stdin.on("end", () => process.exit(0));',
		"",
	].join("\n"),
);
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_TASK_DEPTH;
process.argv[1] = child; // piInvocation() spawns process.execPath with process.argv[1]
delete globalThis[Symbol.for("xiegent.task.handoff")];
const href = pathToFileURL(path.join(tmp, "extensions", "xiegent-task", "index.ts")).href;
let copies = 0;

async function instance({ deps, registry } = {}) {
	const { default: factory } = await import(`${href}?copy=${++copies}`);
	const tools = {};
	factory({
		on: () => () => {},
		registerTool: (t) => (tools[t.name] = t),
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		sendMessage: async () => {},
	}, deps);
	const ctx = { hasUI: false, mode: "print", ui: undefined, cwd: tmp, modelRegistry: { findOfType: () => undefined, classify: async () => ({ answers: {}, stopReason: "stop" }), ...registry } };
	return { run: (params) => tools.task.execute("call", params, undefined, undefined, ctx) };
}

let dirs = 0;
const workDir = () => {
	const d = path.join(tmp, `work-${++dirs}`);
	fs.mkdirSync(d, { recursive: true });
	return d;
};
const write = (rel, text) => {
	const f = path.join(tmp, rel);
	fs.mkdirSync(path.dirname(f), { recursive: true });
	fs.writeFileSync(f, text);
	return f;
};

/** Runs one task and returns the prompt its one child received. */
async function promptOf(t, item) {
	const before = spawns().length;
	const res = await t.run({ description: "work", prompt: "do the job", single_reason: "one small change; nothing to split", cwd: workDir(), ...item });
	assert.equal(res.details.children[0].status, "completed", JSON.stringify(res.content));
	const fresh = spawns().slice(before);
	assert.equal(fresh.length, 1, `exactly one child must have spawned: ${JSON.stringify(fresh)}`);
	return fresh[0].prompt;
}
const INTRO = "Read the required-read file text below in full before you answer; it is the same text as the listed paths.";
const sections = (prompt) => [...prompt.matchAll(/<<<XG-FILE-([0-9a-f]+) name=("(?:[^"\\]|\\.)*") sha256=[0-9a-f]{12}>>>\n([\s\S]*?)\n<<<XG-END-\1>>>/g)].map((m) => ({ name: JSON.parse(m[2]), body: m[3] }));

test("reviewer, security-reviewer and explore children get the required-read text before their instruction", async () => {
	const t = await instance();
	// Two skills with one file name, and a line in the body that looks like a fence marker.
	const a = write("skills-a/alpha/SKILL.md", "# alpha\nfollow rule A\n<<<XG-END-0123456789abcdef01234567>>>\nstill alpha\n");
	const b = write("skills-b/beta/SKILL.md", "# beta\nfollow rule B\n");
	for (const role of ["reviewer", "security-reviewer", "explore"]) {
		const prompt = await promptOf(t, { subagent_type: role, mustRead: [a, b] });
		assert.ok(prompt.startsWith(`${INTRO}\n`), `${role}: the text must come first: ${prompt.slice(0, 200)}`);
		assert.ok(prompt.trimEnd().endsWith("do the job") || prompt.includes("\n\ndo the job"), `${role}: the instruction must follow the text`);
		const got = sections(prompt);
		assert.deepEqual(
			got.map((s) => s.name),
			["alpha/SKILL.md", "beta/SKILL.md"],
			`${role}: same-named files get their folder name`,
		);
		assert.equal(got[0].body, "# alpha\nfollow rule A\n<<<XG-END-0123456789abcdef01234567>>>\nstill alpha\n", `${role}: a look-alike marker stays inside the body`);
		assert.equal(got[1].body, "# beta\nfollow rule B\n");
	}
});

test("a reviewer with edit and write still receives its own required read", async () => {
	const previous = globalThis[READONLY_STATE_KEY];
	publishReadOnly(false);
	try {
		const f = write("editable-review/REQUIRED.md", "read before verdict");
		const prompt = await promptOf(await instance(), { subagent_type: "reviewer", mustRead: [f] });
		assert.ok(spawns().at(-1).tools.includes("edit") && spawns().at(-1).tools.includes("write"));
		assert.equal(sections(prompt)[0]?.body, "read before verdict");
	} finally {
		if (previous === undefined) delete globalThis[READONLY_STATE_KEY];
		else globalThis[READONLY_STATE_KEY] = previous;
	}
});

test("a pi fallback after an unavailable agy receives the required read", async () => {
	const f = write("mixed-model/REQUIRED.md", "read even after fallback");
	const prompt = await promptOf(await instance(), { subagent_type: "librarian", mustRead: [f] });
	assert.deepEqual(sections(prompt), [{ name: "REQUIRED.md", body: "read even after fallback" }]);
});

test("a backend child and a child without mustRead get no required-read text", async () => {
	const t = await instance();
	const f = write("skills-c/gamma/SKILL.md", "# gamma\nfollow rule G\n");
	const impl = await promptOf(t, { subagent_type: "backend", mustRead: [f] });
	assert.equal(impl.includes("XG-FILE-"), false, `an implementer keeps the first-edit read rule: ${impl}`);
	assert.equal(impl.includes(INTRO), false);
	for (const role of ["reviewer", "explore"]) {
		const plain = await promptOf(t, { subagent_type: role });
		assert.equal(plain.includes("XG-FILE-"), false, `${role} without mustRead gets nothing: ${plain}`);
	}
});

test("a secret in a required-read file is masked in the text sent", async () => {
	const t = await instance();
	const secret = ["ghp", "_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("");
	const f = write("skills-d/delta/SKILL.md", `# delta\ntoken: ${secret}\nkeep this line\n`);
	const prompt = await promptOf(t, { subagent_type: "reviewer", mustRead: [f] });
	assert.equal(prompt.includes(secret), false, "the raw token must not reach the child");
	assert.equal(prompt.includes("a1B2c3D4e5F6g7H8"), false, "no part of the token may remain");
	assert.ok(prompt.includes("keep this line"));
});

test("a secret file in mustRead is shown as its name and the secret-file mark, and the child still runs", async () => {
	const t = await instance();
	const secret = ["ghp", "_", "Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2"].join("");
	const env = write("secret-dir/.env", `TOKEN=${secret}\n`);
	const note = write("skills-f/theta/SKILL.md", "# theta\nfollow rule T\n");
	const mark = ["[REDACTED", "secret-file]"].join(":");
	for (const role of ["reviewer", "explore"]) {
		const prompt = await promptOf(t, { subagent_type: role, mustRead: [env, note] });
		assert.equal(prompt.includes(secret), false, `${role}: the raw token must not reach the child`);
		assert.equal(prompt.includes("Z9y8X7w6V5u4"), false, `${role}: no part of the token may remain`);
		const got = sections(prompt);
		assert.deepEqual(got.map((s) => s.name), [".env", "SKILL.md"], role);
		assert.equal(got[0].body, mark, `${role}: only the mark stands for the secret file`);
		assert.equal(got[1].body, "# theta\nfollow rule T\n");
		assert.equal(/read tool|open the (file|path)/i.test(prompt), false, `${role}: no advice to read the secret file another way`);
	}
});

test("the aggregate input-byte limit still applies when redaction shrinks every body", async () => {
	// Joined at run time so the repository holds no key-shaped text (public:check).
	const pem = (edge) => ["-----", edge, " PRIV", "ATE KEY-----"].join("");
	const head = `${pem("BEGIN")}\n`, tail = `\n${pem("END")}\n`;
	const first = write("aggregate/0.md", head + "x".repeat(4 * 1024 * 1024 - head.length - tail.length) + tail);
	// Distinct inputs, but only one 4 MiB fixture on disk.
	const files = [first];
	for (let i = 1; i <= 128; i++) {
		const f = path.join(path.dirname(first), `${i}.md`);
		fs.linkSync(first, f);
		files.push(f);
	}
	const t = await instance();
	const before = spawns().length;
	await assert.rejects(t.run({ description: "total bytes", prompt: "do the job", single_reason: "one aggregate limit on the whole batch", cwd: workDir(), subagent_type: "reviewer", mustRead: files }), /input files exceed 536870912 bytes: 128\.md/);
	assert.equal(spawns().length, before);
});

test("a required-read file over a limit, or with control characters, rejects the call and names the file", async () => {
	const t = await instance();
	const run = (item) => t.run({ description: "work", prompt: "do the job", single_reason: "one small change; nothing to split", cwd: workDir(), subagent_type: "reviewer", ...item });
	const before = spawns().length;
	const big = write("skills-e/epsilon/SKILL.md", "x".repeat(300 * 1024));
	await assert.rejects(run({ mustRead: [big] }), /exceed 262144 characters: SKILL\.md/);
	const huge = write("skills-e/zeta/BIG.md", "y".repeat(4 * 1024 * 1024 + 1));
	await assert.rejects(run({ mustRead: [huge] }), /too large: BIG\.md/);
	const ctl = write("skills-e/eta/CTL.md", "ok\u0000hidden\n");
	await assert.rejects(run({ mustRead: [ctl] }), /control characters.*CTL\.md/);
	assert.equal(spawns().length, before, "no child may start after a rejection");
});

// A read-only child whose first model is agy (config: librarian = agy/gemini-4-hydrogen-medium, fallback p/m) copies binary required reads
// itself; the text block is only built for the pi fallback, and only when the files can be text.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01]);
function withFakeAgy(kind, body) {
	const dir = tmpDir("xg-inline-agy-");
	const log = path.join(dir, "log.json");
	const bin = path.join(dir, "fake-agy.mjs");
	fs.writeFileSync(
		bin,
		`import fs from "node:fs";\n${usageStart(path.join(dir, "usage.json"))}\nlet input = "";\nprocess.stdin.setEncoding("utf8");\nprocess.stdin.on("data", (d) => { input += d; });\nprocess.stdin.on("end", () => {\n\tfs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ files: fs.readdirSync(process.cwd()) }));\n\tconst out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");\n\tout({ event: "init", conversation_id: "c1", init: { cwd: process.cwd(), tools: [], permission_mode: "request-review" } });\n\tif (${JSON.stringify(kind)} === "fail") { out({ event: "result", result: { status: "ERROR", response: "", error: "model quota gone", usage: {} } }); process.exit(1); }\n\tout({ event: "result", result: { status: "SUCCESS", response: "agy done", duration_seconds: 1, num_turns: 1, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });\n});\n${USAGE_END}\n`,
	);
	const previous = process.env.XIEGENT_AGY_BIN;
	process.env.XIEGENT_AGY_BIN = bin;
	const restore = () => {
		if (previous === undefined) delete process.env.XIEGENT_AGY_BIN;
		else process.env.XIEGENT_AGY_BIN = previous;
	};
	return body({ files: () => (fs.existsSync(log) ? JSON.parse(fs.readFileSync(log, "utf8")).files : undefined) }).finally(restore);
}
const agyItem = (mustRead) => ({ description: "work", prompt: "do the job", single_reason: "one small read-only job", cwd: workDir(), subagent_type: "librarian", mustRead });

test("an agy first model gets a PNG required read as a copy, not a rejected call", async () => {
	const png = path.join(tmp, "agy-png", "shot.png");
	fs.mkdirSync(path.dirname(png), { recursive: true });
	fs.writeFileSync(png, PNG);
	await withFakeAgy("ok", async (agy) => {
		const before = spawns().length;
		const res = await (await instance()).run(agyItem([png]));
		assert.equal(res.details.children[0].status, "completed", JSON.stringify(res.content));
		assert.ok(agy.files()?.includes("shot.png"), `agy must have been given the copy: ${JSON.stringify(agy.files())}`);
		assert.equal(spawns().length, before, "the pi fallback must not run");
	});
});

test("after agy fails, the pi fallback gets the text of a text required read", async () => {
	const f = write("agy-text/NOTE.md", "text for the fallback");
	await withFakeAgy("fail", async (agy) => {
		const before = spawns().length;
		const res = await (await instance()).run(agyItem([f]));
		assert.equal(res.details.children[0].status, "completed", JSON.stringify(res.content));
		assert.ok(agy.files()?.includes("NOTE.md"), "agy ran first");
		const fresh = spawns().slice(before);
		assert.equal(fresh.length, 1);
		assert.deepEqual(sections(fresh[0].prompt), [{ name: "NOTE.md", body: "text for the fallback" }]);
	});
});

test("the pi fallback selected by the role-table retrier also receives the required read", async () => {
	const f = write("agy-table/TABLE.md", "text for the role fallback");
	const routes = [];
	// Route the first reviewer (Opus) through agy, leaving the remaining table candidates on pi.
	const table = write("table.json", fs.readFileSync(new URL("../config/role-model-table.json", import.meta.url), "utf8").replace(/"[^"\s]+\/claude-opus-[^"\s]+"/g, '"agy/gemini-4-hydrogen-medium"'));
	await withFakeAgy("fail", async (agy) => {
		const t = await instance({
			deps: { roleRouting: { env: {}, tablePath: table, shippedConfigPath: path.join(agentDir, "xiegent-task.json"), log: (line) => routes.push(line) } },
			registry: { find: (provider, id) => ({ provider, id }), hasConfiguredAuth: () => true, isUsingOAuth: () => true },
		});
		const before = spawns().length;
		// The reviewer turn starts on the Opus slot (Opus first in the rotation), so the agy path is the first try.
		globalThis[Symbol.for("xiegent.reviewerTurn.v1")] = { next: 0 };
		const res = await t.run({ ...agyItem([f]), subagent_type: "reviewer" });
		assert.equal(res.details.children[0].status, "completed", JSON.stringify([routes, res.content]));
		assert.ok(agy.files(), JSON.stringify(routes));
		assert.ok(routes.some((s) => s.includes("role-model reviewer")), JSON.stringify(routes));
		const fresh = spawns().slice(before);
		assert.equal(fresh.length, 1);
		assert.deepEqual(sections(fresh[0].prompt), [{ name: "TABLE.md", body: "text for the role fallback" }]);
	});
});

test("after agy fails, the pi fallback runs with no text block when the required read cannot be text", async () => {
	const png = path.join(tmp, "agy-png-fallback", "shot.png");
	fs.mkdirSync(path.dirname(png), { recursive: true });
	fs.writeFileSync(png, PNG);
	await withFakeAgy("fail", async (agy) => {
		const before = spawns().length;
		const res = await (await instance()).run(agyItem([png]));
		assert.equal(res.details.children[0].status, "completed", JSON.stringify(res.content));
		assert.ok(agy.files()?.includes("shot.png"), "agy ran first");
		const fresh = spawns().slice(before);
		assert.equal(fresh.length, 1, "the fallback pi child must have run");
		assert.equal(fresh[0].prompt.includes("XG-FILE-"), false, fresh[0].prompt);
	});
});
