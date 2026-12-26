// LLM Wiki core, store, target, validation, gitignore, lint, and log security tests
// Covers T5, T7, T10, T12, T13, T17, T20, T25, T26.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import xiegentMemory, { autoApplyBatch } from "../extensions/xiegent-memory/index.ts";
import { parseIngestProposals } from "../extensions/xiegent-memory/ingest-run.ts";
import { parseProposals } from "../extensions/xiegent-memory/reflect-run.ts";
import {
	acquireLock,
	appendWorklog,
	applyWikiBatch,
	applyWrite,
	commitRawFailed,
	ensureRepo,
	listPendingRaw,
	readWikiLog,
	releaseLock,
} from "../extensions/xiegent-memory/store.ts";
import {
	formatLogLine,
	parseWikiLog,
	pendingRawNamesFromLog,
	validateWikiPage,
} from "../extensions/xiegent-memory/wiki.ts";
import { tmpDir } from "./tmp.mjs";

const ENV_KEYS = ["PI_TASK_DEPTH", "PI_CODING_AGENT_DIR", "XIEGENT_MEMORY_HOME", "XIEGENT_WIKI", "XIEGENT_MEMORY_CONSENT"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
	delete globalThis[Symbol.for("xiegent.memory")];
});

function git(dir, ...args) {
	return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
		cwd: dir,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function freshEnv() {
	const root = tmpDir("xmem-wiki-core-");
	const home = path.join(root, "memory");
	fs.mkdirSync(home, { recursive: true });
	ensureRepo(home);
	const cwd = path.join(root, "work");
	fs.mkdirSync(cwd, { recursive: true });
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "xiegent-memory.json"), JSON.stringify({ enabled: true }));
	process.env.XIEGENT_MEMORY_HOME = home;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_TASK_DEPTH = "0";
	process.env.XIEGENT_MEMORY_CONSENT = "off";
	return { root, home, cwd, agentDir };
}

function makePage({
	title = "Sample Page",
	type = "topic",
	updated = "2026-12-06",
	summary = "One line summary",
	sources = ["session:s1.jsonl"],
	trust = "session",
	body = "## 요약\n핵심 요약\n\n## 내용\n본문 (session:s1.jsonl)\n",
} = {}) {
	const srcLines = sources.map((s) => `  - ${s}`).join("\n");
	return `---\ntitle: ${title}\ntype: ${type}\nupdated: ${updated}\nsummary: ${summary}\nsources:\n${srcLines}\ntrust: ${trust}\n---\n${body}`;
}

function createMemoryTool(home, cwd) {
	const tools = new Map();
	xiegentMemory(
		{
			on: () => () => {},
			registerTool: (t) => tools.set(t.name, t),
			registerCommand: () => {},
			sendMessage: () => {},
			sendUserMessage: () => {},
		},
		{ memoryHome: home, wikiNow: () => Date.UTC(2026, 11, 6, 10, 0, 0) },
	);
	const tool = tools.get("memory");
	assert.ok(tool);
	const ctx = {
		cwd,
		hasUI: false,
		ui: { notify: () => {}, confirm: async () => true },
		sessionManager: { getBranch: () => [], getSessionId: () => "s1", getSessionFile: () => undefined },
	};
	return (params) => tool.execute("c1", params, undefined, undefined, ctx);
}

// ---------------------------------------------------------------- T5
test("T5: invalid wiki targets and reserved names reject the whole batch and keep HEAD unchanged; raw/con.md rejected", async () => {
	const { home, cwd } = freshEnv();
	const headBefore = git(home, "rev-parse", "HEAD");
	const good = { scope: "project", target: "wiki/topics/good.md", action: "put", text: makePage() };
	const badTargets = [
		"wiki/topics/../../global/rules.md",
		"wiki/Topics/A.md",
		"wiki\\topics\\a.md",
		"wiki/index.md",
		"wiki/log.md",
		"raw/x.md",
		"rules:all",
		"wiki/topics/nul.md",
		"wiki/topics/COM1.md",
		"wiki/topics/com1.md",
		"wiki/topics/nested/a.md",
	];
	for (const bad of badTargets) {
		assert.throws(
			() => parseIngestProposals(JSON.stringify([good, { scope: "project", target: bad, action: "put", text: makePage() }])),
			/invalid target/,
			`parser must reject ${bad}`,
		);
		await assert.rejects(
			applyWikiBatch(home, {
				cwd,
				trigger: "settled",
				proposals: [good, { scope: "project", target: bad, action: "put", text: makePage() }],
				expect: {},
				now: new Date(2026, 11, 6, 10, 0),
			}),
			/invalid target/,
			`store must reject ${bad}`,
		);
		assert.equal(git(home, "rev-parse", "HEAD"), headBefore, `HEAD must stay unchanged for ${bad}`);
	}

	const callTool = createMemoryTool(home, cwd);
	for (const reserved of ["raw/con.md", "raw/nul.md", "raw/lpt1.md", "raw/Bad.md", "raw/../escape.md"]) {
		await assert.rejects(
			callTool({ action: "add", scope: "project", target: reserved, text: "출처: test (가져온 날 2026-12-06)\nhello" }),
			/bad raw target/,
			`raw add must reject ${reserved}`,
		);
	}
	assert.equal(git(home, "rev-parse", "HEAD"), headBefore);
});

// ---------------------------------------------------------------- T7
test("T7: page over 12,000 chars, missing frontmatter key, empty sources, and secret-shaped text are each rejected", async () => {
	const { home, cwd } = freshEnv();
	const headBefore = git(home, "rev-parse", "HEAD");
	const baseBody = "## 요약\n요약\n\n## 내용\n";

	// 1. 12,001 chars
	const header = "---\ntitle: Long\ntype: topic\nupdated: 2026-12-06\nsummary: Long page\nsources:\n  - session:s1\ntrust: session\n---\n";
	const padLen = 12_001 - header.length - baseBody.length;
	const overCap = header + baseBody + "a".repeat(padLen);
	assert.equal(overCap.length, 12_001);
	await assert.rejects(
		applyWikiBatch(home, { cwd, trigger: "settled", proposals: [{ scope: "project", target: "wiki/topics/long.md", action: "put", text: overCap }], expect: {} }),
		/exceeds 12000 characters/,
	);

	// 2. Missing frontmatter key (summary omitted)
	const missingKey = "---\ntitle: No Summary\ntype: topic\nupdated: 2026-12-06\nsources:\n  - session:s1\ntrust: session\n---\n## 요약\n내용\n";
	await assert.rejects(
		applyWikiBatch(home, { cwd, trigger: "settled", proposals: [{ scope: "project", target: "wiki/topics/missing.md", action: "put", text: missingKey }], expect: {} }),
		/missing frontmatter key summary/,
	);

	// 3. 0 sources
	const zeroSources = "---\ntitle: Zero\ntype: topic\nupdated: 2026-12-06\nsummary: No sources\nsources: []\ntrust: session\n---\n## 요약\n내용\n";
	await assert.rejects(
		applyWikiBatch(home, { cwd, trigger: "settled", proposals: [{ scope: "project", target: "wiki/topics/zero.md", action: "put", text: zeroSources }], expect: {} }),
		/sources must have at least one item/,
	);

	// 4. Secret-shaped content
	const secretText = makePage({
		body: `## 요약\n키 기록\n\n## 내용\napi_key = "${"sk-" + "a".repeat(32)}"\n`,
	});
	await assert.rejects(
		applyWikiBatch(home, { cwd, trigger: "settled", proposals: [{ scope: "project", target: "wiki/topics/sec.md", action: "put", text: secretText }], expect: {} }),
		/secret screen/,
	);

	// 5. Type/folder mismatch
	const wrongType = makePage({ type: "decision" });
	await assert.rejects(
		applyWikiBatch(home, { cwd, trigger: "settled", proposals: [{ scope: "project", target: "wiki/topics/mismatch.md", action: "put", text: wrongType }], expect: {} }),
		/type does not match folder/,
	);

	assert.equal(git(home, "rev-parse", "HEAD"), headBefore);
});

// ---------------------------------------------------------------- T10
test("T10: raw add enforces 32 KB limit, no duplicate, no replace/remove, secret screen, and commits raw + raw | log line together", async () => {
	const { home, cwd } = freshEnv();
	const callTool = createMemoryTool(home, cwd);

	// Over 32 KB (40 KB)
	await assert.rejects(
		callTool({ action: "add", scope: "project", target: "raw/big.md", text: "출처: https://example.com\n" + "x".repeat(40 * 1024) }),
		/exceeds 32 KB: split into big-1\.md, big-2\.md/,
	);

	// Secret-shaped content rejected
	await assert.rejects(
		callTool({ action: "add", scope: "project", target: "raw/secret.md", text: `출처: test\napi_key = "${"sk-" + "b".repeat(28)}"` }),
		/secret screen/,
	);

	// Valid add commits raw file and log.md raw | line in one commit
	const headBefore = git(home, "rev-parse", "HEAD");
	await callTool({
		action: "add",
		scope: "project",
		target: "raw/karpathy.md",
		text: "출처: https://example.com/wiki (가져온 날 2026-12-06)\nLLM Wiki notes.",
	});
	assert.equal(git(home, "rev-parse", "HEAD~1"), headBefore);
	const filesInCommit = git(home, "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").split("\n");
	assert.ok(filesInCommit.some((f) => f.endsWith("/raw/karpathy.md")), filesInCommit.join(","));
	assert.ok(filesInCommit.some((f) => f.endsWith("/wiki/log.md")), filesInCommit.join(","));
	const logText = readWikiLog(home, "project", cwd);
	assert.match(logText, /^## \[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\] raw \| karpathy$/m);

	// Duplicate name rejected
	await assert.rejects(
		callTool({ action: "add", scope: "project", target: "raw/karpathy.md", text: "another" }),
		/already exists/,
	);

	// replace and remove rejected
	await assert.rejects(
		callTool({ action: "replace", scope: "project", target: "raw/karpathy.md", old: "LLM Wiki", text: "Edited" }),
		/only allows add/,
	);
	await assert.rejects(
		callTool({ action: "remove", scope: "project", target: "raw/karpathy.md", old: "LLM Wiki" }),
		/only allows add/,
	);
});

// ---------------------------------------------------------------- T12
test("T12: lint counts broken links, orphans, and unsourced references in log.md and returns findings for next ingest", async () => {
	const { home, cwd } = freshEnv();
	const pageA = makePage({
		title: "Topic A",
		type: "topic",
		summary: "Links to missing b and missing raw",
		sources: ["session:s1.jsonl", "raw/missing-file.md"],
		body: "## 요약\n요약\n\n## 내용\n자세한 내용은 [[topics/b]]와 notes/not-listed.md 참조.\n",
	});
	const res = await applyWikiBatch(home, {
		cwd,
		trigger: "settled",
		proposals: [{ scope: "project", target: "wiki/topics/a.md", action: "put", text: pageA }],
		expect: {},
		now: new Date(2026, 11, 6, 11, 0),
	});
	const lint = res.lintByScope.project;
	assert.ok(lint);
	assert.equal(lint.orphan, 1);
	assert.equal(lint.broken, 1);
	assert.equal(lint.unsourced, 1);
	assert.equal(lint.rawFailed, 0);
	const logText = readWikiLog(home, "project", cwd);
	assert.match(logText, /^lint: orphan 1, broken 1, unsourced 1, raw-failed 0$/m);
	assert.ok(res.lintFindings.some((f) => f.includes("topics/b")));
	assert.ok(res.lintFindings.some((f) => f.includes("orphan")));
	assert.ok(res.lintFindings.some((f) => f.includes("unsourced")));
});

// ---------------------------------------------------------------- T13
test("T13: .gitignore ensures .obsidian/ and .trash/ on Reflection, memory tool, and worklog writes; modified tracked .obsidian stays out of memory commits; holds when lock is busy", async () => {
	async function setupRepoWithoutObsidianIgnore({ trackWorkspace = false } = {}) {
		const { home, cwd } = freshEnv();
		// Strip .obsidian/ and .trash/ from .gitignore to simulate an existing store.
		fs.writeFileSync(path.join(home, ".gitignore"), "node_modules/\n");
		git(home, "add", ".gitignore");
		git(home, "commit", "-qm", "strip obsidian from gitignore");
		fs.mkdirSync(path.join(home, ".obsidian"), { recursive: true });
		fs.writeFileSync(path.join(home, ".obsidian", "workspace.json"), '{"active":"a"}\n');
		if (trackWorkspace) {
			git(home, "add", "-f", ".obsidian/workspace.json");
			git(home, "commit", "-qm", "track obsidian workspace");
		}
		return { home, cwd };
	}

	// 1. memory tool (applyWrite)
	{
		const { home, cwd } = await setupRepoWithoutObsidianIgnore();
		const head0 = git(home, "rev-parse", "HEAD");
		await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "- rule via tool", cwd });
		const gi = fs.readFileSync(path.join(home, ".gitignore"), "utf8");
		assert.match(gi, /^\.obsidian\/$/m);
		assert.match(gi, /^\.trash\/$/m);
		const committedFiles = git(home, "log", "--name-only", "--format=", `${head0}..HEAD`).split("\n").filter(Boolean);
		assert.equal(committedFiles.some((f) => f.startsWith(".obsidian/")), false, `unexpected .obsidian in ${committedFiles}`);
		assert.equal(fs.existsSync(path.join(home, ".obsidian", "workspace.json")), true);
	}

	// 2. Reflection (autoApplyBatch)
	{
		const { home, cwd } = await setupRepoWithoutObsidianIgnore();
		const head0 = git(home, "rev-parse", "HEAD");
		await autoApplyBatch(home, [{ scope: "global", target: "rules:all", action: "add", text: "- rule via reflection", cwd }]);
		const committedFiles = git(home, "log", "--name-only", "--format=", `${head0}..HEAD`).split("\n").filter(Boolean);
		assert.equal(committedFiles.some((f) => f.startsWith(".obsidian/")), false);
	}

	// 3. worklog (appendWorklog)
	{
		const { home, cwd } = await setupRepoWithoutObsidianIgnore();
		const head0 = git(home, "rev-parse", "HEAD");
		await appendWorklog(home, cwd, "- 요청: 테스트\n- 한 일: 확인\n- 결과: 통과\n- 남은 일: 없음", new Date(2026, 11, 6, 10, 0));
		const committedFiles = git(home, "log", "--name-only", "--format=", `${head0}..HEAD`).split("\n").filter(Boolean);
		assert.equal(committedFiles.some((f) => f.startsWith(".obsidian/")), false);
	}

	// 4. Modifying an already-tracked .obsidian/workspace.json stays out of memory commits and memory-scope git status is clean
	{
		const { home, cwd } = await setupRepoWithoutObsidianIgnore({ trackWorkspace: true });
		fs.writeFileSync(path.join(home, ".obsidian", "workspace.json"), '{"active":"modified"}\n');
		const head0 = git(home, "rev-parse", "HEAD");
		await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "- after tracked obsidian edit", cwd });
		const committedFiles = git(home, "log", "--name-only", "--no-renames", "--format=", `${head0}..HEAD`).split("\n").filter(Boolean);
		assert.equal(committedFiles.some((f) => /^\.(obsidian|trash)\//i.test(f)), false, `obsidian leaked into commit: ${committedFiles}`);
		const memStatus = git(
			home,
			"status",
			"--porcelain",
			"--",
			".",
			":(exclude,icase)overlay",
			":(exclude,icase).obsidian",
			":(exclude,icase).trash",
		);
		assert.equal(memStatus, "", `memory-scope git status must be clean, got: ${memStatus}`);
		assert.equal(fs.readFileSync(path.join(home, ".obsidian", "workspace.json"), "utf8"), '{"active":"modified"}\n');
	}

	// 5. Another process holds the lock at startup; when released, first write enforces .gitignore under lock
	{
		const { home, cwd } = await setupRepoWithoutObsidianIgnore();
		const foreignLock = await acquireLock(home, 1000);
		const head0 = git(home, "rev-parse", "HEAD");
		const writePromise = applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "- after lock", cwd }, 5000);
		await new Promise((r) => setTimeout(r, 150));
		// While locked, .gitignore has not been touched yet
		assert.doesNotMatch(fs.readFileSync(path.join(home, ".gitignore"), "utf8"), /\.obsidian\//);
		releaseLock(home, foreignLock.token);
		await writePromise;
		assert.match(fs.readFileSync(path.join(home, ".gitignore"), "utf8"), /^\.obsidian\/$/m);
		const committedFiles = git(home, "log", "--name-only", "--format=", `${head0}..HEAD`).split("\n").filter(Boolean);
		assert.equal(committedFiles.some((f) => f.startsWith(".obsidian/")), false);
	}
});

// ---------------------------------------------------------------- T17
test("T17: Reflection parseProposals rejects put action and wiki/ targets; memory tool rejects writing wiki/", async () => {
	const { home, cwd } = freshEnv();
	assert.throws(
		() => parseProposals(JSON.stringify([{ scope: "project", target: "wiki/topics/a.md", action: "put", text: makePage() }])),
		/unknown action/,
	);
	assert.throws(
		() => parseProposals(JSON.stringify([{ scope: "project", target: "wiki/topics/a.md", action: "add", text: "x" }])),
		/bad target/,
	);
	const callTool = createMemoryTool(home, cwd);
	for (const action of ["add", "replace", "remove"]) {
		await assert.rejects(
			callTool({ action, scope: "project", target: "wiki/topics/a.md", text: makePage(), old: "x" }),
			/wiki targets can only be written by wiki ingest/,
		);
	}
	await assert.rejects(
		callTool({ action: "add", scope: "project", target: "wiki/index.md", text: "hack" }),
		/wiki targets can only be written by wiki ingest/,
	);
});

// ---------------------------------------------------------------- T20
test("T20: 10-item batch whose 9th item targets rules:all rejects the whole batch (validate all before cap-8)", async () => {
	const { home, cwd } = freshEnv();
	const headBefore = git(home, "rev-parse", "HEAD");
	const items = [];
	for (let i = 1; i <= 10; i++) {
		items.push({
			scope: "project",
			target: i === 9 ? "rules:all" : `wiki/topics/p-${i}.md`,
			action: "put",
			text: makePage({ title: `Page ${i}` }),
		});
	}
	assert.throws(() => parseIngestProposals(JSON.stringify(items)), /invalid target/);
	await assert.rejects(
		applyWikiBatch(home, { cwd, trigger: "settled", proposals: items, expect: {}, now: new Date(2026, 11, 6, 10, 0) }),
		/invalid target/,
	);
	assert.equal(git(home, "rev-parse", "HEAD"), headBefore);
});

// ---------------------------------------------------------------- T25
test("T25: source with newline, |, [[, < rejected without quoting model value; 81-char title and 201-char summary rejected", async () => {
	const payloads = [
		{ name: "newline", source: '"notes/Evil\\nFAKE_TOKEN_NL"', secretNeedle: "FAKE_TOKEN_NL" },
		{ name: "pipe", source: "notes/A | PIPE_SPOOF", secretNeedle: "PIPE_SPOOF" },
		{ name: "wikilink", source: "notes/A [[LINK_SPOOF]]", secretNeedle: "LINK_SPOOF" },
		{ name: "angle", source: "notes/A <TAG_SPOOF>", secretNeedle: "TAG_SPOOF" },
	];
	for (const p of payloads) {
		const res = validateWikiPage("wiki/topics/a.md", makePage({ sources: [p.source] }), { hasRawInRun: false });
		assert.equal(res.ok, false, p.name);
		assert.match(res.error, /wiki\/topics\/a\.md: source item has a forbidden character/);
		assert.equal(res.error.includes(p.secretNeedle), false, `error must not echo model value for ${p.name}: ${res.error}`);
	}

	// 81-char title
	const title81 = "T".repeat(81);
	const r81 = validateWikiPage("wiki/topics/a.md", makePage({ title: title81 }), { hasRawInRun: false });
	assert.equal(r81.ok, false);
	assert.match(r81.error, /title exceeds 80 characters/);
	assert.equal(r81.error.includes(title81), false);

	// 201-char summary
	const sum201 = "S".repeat(201);
	const r201 = validateWikiPage("wiki/topics/a.md", makePage({ summary: sum201 }), { hasRawInRun: false });
	assert.equal(r201.ok, false);
	assert.match(r201.error, /summary exceeds 200 characters/);
	assert.equal(r201.error.includes(sum201), false);
});

// 6 of 41 real ingest runs saved nothing over how a model spelled one page's frontmatter: these three spellings are read.
const saved = (text, target = "wiki/topics/a.md") => validateWikiPage(target, text, { hasRawInRun: false });

test("frontmatter: forbidden characters in title and summary are replaced so the value still reads naturally", () => {
	for (const [written, read] of [
		['"한 줄\\n다음 줄"', "한 줄 다음 줄"],
		["가\u2028나\u0007다", "가 나 다"],
		["A | B || C", "A / B / C"],
		["see [[topics/a]] and [[[x]]]", "see [topics/a] and [x]"],
		["Array<string> 사용", "Array‹string› 사용"],
		["빌드 -> 배포 => 끝, 1 <= n >= 0", "빌드 → 배포 → 끝, 1 ≤ n ≥ 0"],
	]) {
		const res = saved(makePage({ title: written, summary: written }));
		assert.equal(res.ok, true, JSON.stringify(res));
		assert.equal(res.page.frontmatter.title, read);
		assert.equal(res.page.frontmatter.summary, read);
		// The saved text is read again on the next ingest: it must not change once more.
		assert.equal(saved(res.finalText).finalText, res.finalText);
	}
	const onlyForbidden = saved(makePage({ title: '"\\u0007"' }));
	assert.equal(onlyForbidden.ok, false);
	assert.match(onlyForbidden.error, /title is empty/);
});

test("frontmatter: the length limit counts the replaced value, and ingest still shortens one that stays too long", () => {
	const parse = (text) => parseIngestProposals(JSON.stringify([{ scope: "project", target: "wiki/topics/a.md", action: "put", text }]))[0].text;
	const fits = makePage({ title: "가".repeat(76) + "[[나]]" }); // 81 characters written, 79 read
	assert.equal(parse(fits), fits, "a title that fits after the replacement is not shortened");
	assert.equal(saved(fits).page.frontmatter.title, "가".repeat(76) + "[나]");
	const long = makePage({ summary: "a|" + "나".repeat(250) });
	assert.match(saved(long).error, /summary exceeds 200 characters/);
	assert.equal(saved(parse(long)).page.frontmatter.summary, "a/" + "나".repeat(197) + "…");
});

test("frontmatter: a secret in a repaired title or summary is still refused and saves nothing", async () => {
	const { home, cwd } = freshEnv();
	const before = git(home, "rev-parse", "HEAD");
	const key = ["s", "k", "-proj-", "A1b2C3d4E5f6G7h8I9j0K1l2"].join("");
	const url = ["postgres", "://admin:", "Pa|ssw0rdLong9", "@db.example.com/x"].join("");
	const good = { scope: "project", target: "wiki/topics/good.md", action: "put", text: makePage() };
	for (const value of [
		`a | ${key}`,
		JSON.stringify(`a | ${key}`).replace("sk-", "\\u0073k-"),
		// The replaced character sits inside the password, and the escape hides the shape from the raw text.
		JSON.stringify(url).replace("://", "\\u003a//"),
	]) {
		for (const text of [makePage({ title: value }), makePage({ summary: value })]) {
			const proposals = parseIngestProposals(JSON.stringify([good, { ...good, target: "wiki/topics/bad.md", text }]));
			await assert.rejects(applyWikiBatch(home, { cwd, proposals, expect: {} }), /rejected by secret screen/);
			assert.equal(git(home, "rev-parse", "HEAD"), before);
		}
	}
	const clean = [good, { ...good, target: "wiki/topics/clean.md", text: makePage({ title: "a | b" }) }];
	assert.equal((await applyWikiBatch(home, { cwd, proposals: clean, expect: {} })).applied, 2, "the same batch without a secret is saved");
});

test("frontmatter: a missing type comes from the folder; a wrong, empty or swallowed type is still refused", () => {
	for (const [folder, type] of [["topics", "topic"], ["entities", "entity"], ["decisions", "decision"], ["sources", "source"]]) {
		const page = makePage({ type });
		const res = saved(page.replace(`type: ${type}\n`, ""), `wiki/${folder}/a.md`);
		assert.equal(res.ok, true, JSON.stringify(res));
		assert.equal(res.finalText, saved(page, `wiki/${folder}/a.md`).finalText);
		assert.match(res.finalText, new RegExp(`^type: ${type}$`, "m"));
	}
	assert.match(saved(makePage({ type: "decision" })).error, /type does not match folder/);
	assert.match(saved(makePage({ type: "guide" })).error, /invalid type/);
	assert.match(saved(makePage({ type: "" })).error, /invalid type/);
	// One indented line: the title would swallow it and be saved as "Sample Page type: topic".
	assert.match(saved(makePage().replace("\ntype:", "\n  type:")).error, /missing frontmatter key type/);
});

test("frontmatter: an evenly indented block reads as if it had no indent; a single indented line is still refused", () => {
	const page = makePage({ sources: ["session:s1.jsonl", "notes/a.md"] });
	const [, head, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(page);
	for (const indent of ["  ", "\t"]) {
		const block = head.split("\n").map((l) => indent + l).join("\n");
		for (const text of [
			`---\n${block}\n---\n${body}`,
			`---\n\n${block}\n\n---\n${body}`,
			// The prompt's sample indents the marks too.
			`${indent}---\n${block}\n${indent}---\n${body}`,
			`---\n${block}\n---\n${body}`.replace(/\n/g, "\r\n"),
		]) {
			const res = saved(text);
			assert.equal(res.ok, true, JSON.stringify(res));
			assert.equal(res.finalText, saved(page).finalText);
		}
	}
	assert.match(saved(page.replace("title:", "  title:")).error, /unexpected indented line/);
	assert.match(saved(page.replace("trust:", "  trust:")).error, /multiline sources entry/);
});

test("frontmatter: ingest shortens an oversized title inside an evenly indented block", () => {
	const text = makePage({ title: "가".repeat(90) }).replace(/^---\n([\s\S]*?)\n---\n/, (_, head) => `---\n${head.replace(/^/gm, "  ")}\n---\n`);
	const [item] = parseIngestProposals(JSON.stringify([{ scope: "project", target: "wiki/topics/a.md", action: "put", text }]));
	assert.equal(saved(item.text).page.frontmatter.title, "가".repeat(79) + "…");
});

// 2026-12-07 first real ingest: `sources: session:<id>` (one line, as the prompt's "single-line values" reads) dropped the
// whole page as "invalid sources list". A one-line source and a block list without indentation are both accepted.
test("sources: a one-line value is one source, an unindented block list is a list; a broken bracket list is still refused", () => {
	const head = "---\ntitle: Sample Page\ntype: topic\nupdated: 2026-12-06\nsummary: One line summary\n";
	const body = "trust: session\n---\n## 요약\n핵심 요약\n\n## 내용\n본문 (session:s1.jsonl)\n";
	const one = validateWikiPage("wiki/topics/a.md", `${head}sources: session:s1.jsonl\n${body}`, { hasRawInRun: false });
	assert.equal(one.ok, true, JSON.stringify(one));
	assert.deepEqual(one.page.frontmatter.sources, ["session:s1.jsonl"]);
	const flat = validateWikiPage("wiki/topics/a.md", `${head}sources:\n- session:s1.jsonl\n- notes/x.md\n${body}`, { hasRawInRun: false });
	assert.equal(flat.ok, true, JSON.stringify(flat));
	assert.deepEqual(flat.page.frontmatter.sources, ["session:s1.jsonl", "notes/x.md"]);
	const broken = validateWikiPage("wiki/topics/a.md", `${head}sources: [session:s1.jsonl\n${body}`, { hasRawInRun: false });
	assert.equal(broken.ok, false);
	assert.match(broken.error, /invalid sources list/);
});

test("sources: duplicate sources keys merge in order with duplicates removed; duplicate title/summary still rejected", () => {
	const head = "---\ntitle: Sample Page\ntype: topic\nupdated: 2026-12-06\nsummary: One line summary\n";
	const body = "trust: session\n---\n## 요약\n핵심 요약\n\n## 내용\n본문 (session:s1.jsonl)\n";

	// Two block lists merge in order and deduplicate repeated values
	const twoBlocks = validateWikiPage(
		"wiki/topics/a.md",
		`${head}sources:\n  - session:s1.jsonl\n  - notes/a.md\nsources:\n  - notes/a.md\n  - notes/b.md\n${body}`,
		{ hasRawInRun: false },
	);
	assert.equal(twoBlocks.ok, true, JSON.stringify(twoBlocks));
	assert.deepEqual(twoBlocks.page.frontmatter.sources, ["session:s1.jsonl", "notes/a.md", "notes/b.md"]);
	assert.equal((twoBlocks.finalText.match(/^sources:/gm) ?? []).length, 1);

	// One-line value + block list (and reverse order) merge in order and deduplicate
	const mixedOneThenBlock = validateWikiPage(
		"wiki/topics/a.md",
		`${head}sources: session:s1.jsonl\nsources:\n  - notes/a.md\n  - session:s1.jsonl\n${body}`,
		{ hasRawInRun: false },
	);
	assert.equal(mixedOneThenBlock.ok, true, JSON.stringify(mixedOneThenBlock));
	assert.deepEqual(mixedOneThenBlock.page.frontmatter.sources, ["session:s1.jsonl", "notes/a.md"]);

	const mixedBlockThenOne = validateWikiPage(
		"wiki/topics/a.md",
		`${head}sources:\n  - notes/a.md\nsources: session:s2.jsonl\n${body}`,
		{ hasRawInRun: false },
	);
	assert.equal(mixedBlockThenOne.ok, true, JSON.stringify(mixedBlockThenOne));
	assert.deepEqual(mixedBlockThenOne.page.frontmatter.sources, ["notes/a.md", "session:s2.jsonl"]);

	// Inline list + block list with external source promotes trust to external
	const inlineAndExternal = validateWikiPage(
		"wiki/topics/a.md",
		`${head}sources: [session:s1.jsonl, notes/a.md]\nsources:\n  - notes/a.md\n  - raw/ext.md\n${body}`,
		{ hasRawInRun: false },
	);
	assert.equal(inlineAndExternal.ok, true, JSON.stringify(inlineAndExternal));
	assert.deepEqual(inlineAndExternal.page.frontmatter.sources, ["session:s1.jsonl", "notes/a.md", "raw/ext.md"]);
	assert.equal(inlineAndExternal.trust, "external");

	// Duplicate non-sources keys are still rejected
	const dupTitle = validateWikiPage(
		"wiki/topics/a.md",
		`---\ntitle: First\ntitle: Second\ntype: topic\nupdated: 2026-12-06\nsummary: One line summary\nsources:\n  - session:s1.jsonl\n${body}`,
		{ hasRawInRun: false },
	);
	assert.equal(dupTitle.ok, false);
	assert.match(dupTitle.error, /duplicate frontmatter key title/);

	const dupSummary = validateWikiPage(
		"wiki/topics/a.md",
		`${head}summary: Second summary\nsources:\n  - session:s1.jsonl\n${body}`,
		{ hasRawInRun: false },
	);
	assert.equal(dupSummary.ok, false);
	assert.match(dupSummary.error, /duplicate frontmatter key summary/);
});

// 2026-12-07 wiki-log: `title must be a single line` dropped whole ingest batches. Indented continuations fold with one space.
test("frontmatter: indented continuation lines of title/summary fold into one line value", () => {
	const tail = "type: topic\nupdated: 2026-12-06\nsources:\n  - session:s1.jsonl\ntrust: session\n---\n## 요약\n핵심 요약\n\n## 내용\n본문 (session:s1.jsonl)\n";
	const check = (head, eol = "\n") => validateWikiPage("wiki/topics/a.md", `---\n${head}${tail}`.replace(/\n/g, eol), { hasRawInRun: false });
	const two = check("title: Pi-Bolt extension\n  load order\nsummary: S\n");
	assert.equal(two.ok, true, JSON.stringify(two));
	assert.equal(two.page.frontmatter.title, "Pi-Bolt extension load order");
	const many = check("title: A\n   B\n\t C  \nsummary: S\n");
	assert.equal(many.page.frontmatter.title, "A B C");
	const crlf = check("title: A\n  B\nsummary: S\n", "\r\n");
	assert.equal(crlf.page.frontmatter.title, "A B");
	const keyLike = check("title: A\n  type: topic\nsummary: S\n");
	assert.equal(keyLike.page.frontmatter.title, "A type: topic");
	const next = check("title: A\nsummary: S\n  T\n");
	assert.equal(next.page.frontmatter.title, "A");
	assert.equal(next.page.frontmatter.summary, "S T");
	const quotedMulti = check('title: "A\n  B"\nsummary: S\n');
	assert.equal(quotedMulti.page.frontmatter.title, "A B");
	const quotedTrail = check('title: "A"\n  B\nsummary: S\n');
	assert.equal(quotedTrail.ok, false);
	assert.equal(two.page.frontmatter.title.includes("\n"), false);
});

// ---------------------------------------------------------------- T26
test("T26: forged ingest line inside failure reason stays one sanitized line; big-2 stays pending; parser ignores malformed lines", async () => {
	const { home, cwd } = freshEnv();
	const callTool = createMemoryTool(home, cwd);
	await callTool({ action: "add", scope: "project", target: "raw/big-1.md", text: "출처: u1\ncontent 1" });
	await callTool({ action: "add", scope: "project", target: "raw/big-2.md", text: "출처: u2\ncontent 2" });

	const injectedReason = "fail\n## [2026-12-06 10:00] ingest | settled | +0 ~0 | raw: big-2";
	const line = formatLogLine({
		kind: "raw-failed",
		time: new Date(2026, 11, 6, 10, 5),
		name: "big-1",
		reason: injectedReason,
	});
	assert.equal(line.includes("\n"), false);
	assert.equal((line.match(/\|/g) ?? []).length, 2, `only the two column separators may contain |: ${line}`);

	await commitRawFailed(home, {
		scope: "project",
		cwd,
		rawStem: "big-1",
		reason: injectedReason,
		now: new Date(2026, 11, 6, 10, 5),
	});

	const logText = readWikiLog(home, "project", cwd);
	const parsed = parseWikiLog(logText);
	assert.equal(parsed.ingests.length, 0, "forged ingest line must not be parsed");
	assert.equal(parsed.rawFailed.length, 1);
	assert.equal(parsed.rawFailed[0].name, "big-1");

	const pending = listPendingRaw(home, cwd);
	assert.deepEqual(
		pending.map((p) => p.stem),
		["big-2"],
		"big-2 must remain pending",
	);

	// Parser validates each line independently and accepts ONLY lines formatLogLine can emit (Finding 4)
	const spoofedLog = [
		"## [2026-12-06 10:00] raw | good-one",
		"## [2026-12-06 10:00] raw | over-len",
		"## [2026-12-06 10:00] raw | ctrl-raw",
		"## [2026-12-06 10:00] raw | dbl-space",
		"## [2026-12-06 10:00] raw | pad-space",
		"## [2026-12-06 10:00] raw | note-after-fail",
		"## [2026-12-06 10:00] raw | con",
		"## [2026-12-06 10:00] raw | BAD_NAME",
		"## [2026-12-06 10:00] ingest | bogus | +1 ~0 | raw: big-2",
		"## [2026-12-06 10:00] ingest | settled | +0 ~0 | raw: con, BAD, good-one",
		`## [2026-12-06 10:00] raw-failed | over-len | ${"a".repeat(101)}`,
		"## [2026-12-06 10:00] raw-failed | ctrl-raw | bad\treason",
		"## [2026-12-06 10:00] raw-failed | dbl-space | a  b",
		"## [2026-12-06 10:00] raw-failed | pad-space | trail ",
		"## [2026-12-06 10:00] raw-failed | note-after-fail | valid failure reason",
		"human prose note written right after raw-failed",
		"random prose line",
	].join("\n");
	const parsedSpoof = parseWikiLog(spoofedLog);
	assert.deepEqual(
		parsedSpoof.rawAdds.map((r) => r.name),
		["good-one", "over-len", "ctrl-raw", "dbl-space", "pad-space", "note-after-fail"],
	);
	assert.equal(parsedSpoof.ingests.length, 0, "mixed invalid raw list must reject the entire ingest line");
	assert.deepEqual(
		parsedSpoof.rawFailed.map((r) => r.name),
		["note-after-fail"],
		"only valid raw-failed must be accepted (unaffected by trailing prose); 101-char, control-char, double-space, and padded reasons must be ignored",
	);
	assert.deepEqual(
		pendingRawNamesFromLog(spoofedLog),
		["good-one", "over-len", "ctrl-raw", "dbl-space", "pad-space"],
		"note-after-fail must be completed (not pending) while malformed entries stay pending",
	);
});

// ---------------------------------------------------------------- Probe 1 (Finding 1)
test("Probe 1 (Finding 1): overlay/ rename, delete, add and .obsidian/.trash new+modified files stay out of memory commits and preserve overlay index", async () => {
	function setupOverlayAndObsidianRepo() {
		const { home, cwd } = freshEnv();
		fs.writeFileSync(path.join(home, ".gitignore"), "node_modules/\n");
		fs.mkdirSync(path.join(home, "overlay"), { recursive: true });
		fs.writeFileSync(path.join(home, "overlay", "a.json"), '{"v":"a"}\n');
		fs.writeFileSync(path.join(home, "overlay", "c.json"), '{"v":"c"}\n');
		fs.mkdirSync(path.join(home, ".obsidian"), { recursive: true });
		fs.writeFileSync(path.join(home, ".obsidian", "tracked.json"), '{"x":1}\n');
		fs.mkdirSync(path.join(home, ".trash"), { recursive: true });
		fs.writeFileSync(path.join(home, ".trash", "old.md"), "trash v1\n");
		git(home, "add", "-f", ".gitignore", "overlay/a.json", "overlay/c.json", ".obsidian/tracked.json", ".trash/old.md");
		git(home, "commit", "-qm", "seed overlay, obsidian, and trash");

		// Stage overlay/ rename + delete + add
		git(home, "mv", "overlay/a.json", "overlay/b.json");
		git(home, "rm", "-q", "overlay/c.json");
		fs.writeFileSync(path.join(home, "overlay", "d.json"), '{"v":"d"}\n');
		git(home, "add", "overlay/d.json");
		// Add new + edit tracked files under .obsidian/ and .trash/
		fs.writeFileSync(path.join(home, ".obsidian", "new.json"), '{"new":true}\n');
		fs.writeFileSync(path.join(home, ".obsidian", "tracked.json"), '{"x":2}\n');
		fs.writeFileSync(path.join(home, ".trash", "new-trash.md"), "new trash\n");
		fs.writeFileSync(path.join(home, ".trash", "old.md"), "trash v2\n");
		return { home, cwd };
	}

	// Case A: memory write succeeds without committing overlay/, .obsidian/, or .trash/ and keeps overlay index intact
	{
		const { home, cwd } = setupOverlayAndObsidianRepo();
		const stagedOverlayBefore = git(home, "diff", "--cached", "--name-status", "--no-renames", "--", "overlay");
		const stageMetaBefore = git(home, "ls-files", "--stage", "--", "overlay");
		const head0 = git(home, "rev-parse", "HEAD");

		await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "- rule with overlay and obsidian dirty", cwd });

		const headDiff = git(home, "show", "--name-status", "--no-renames", "--format=", "HEAD").split("\n").filter(Boolean);
		const rangeDiff = git(home, "log", "--name-status", "--no-renames", "--format=", `${head0}..HEAD`).split("\n").filter(Boolean);
		for (const line of [...headDiff, ...rangeDiff]) {
			const filePath = line.split("\t")[1] ?? line;
			assert.equal(
				/^(?:overlay|\.(?:obsidian|trash))\//i.test(filePath),
				false,
				`excluded path leaked into commit: ${line}`,
			);
		}
		assert.equal(
			git(home, "diff", "--cached", "--name-status", "--no-renames", "--", "overlay"),
			stagedOverlayBefore,
			"staged overlay diff must match before and after write",
		);
		assert.equal(
			git(home, "ls-files", "--stage", "--", "overlay"),
			stageMetaBefore,
			"staged overlay blob/mode entries must match before and after write",
		);
		assert.equal(
			git(home, "status", "--porcelain", "--", ".", ":(exclude,icase)overlay", ":(exclude,icase).obsidian", ":(exclude,icase).trash"),
			"",
			"memory-scope git status must be clean after write",
		);
	}

	// Case B: commit failure (pre-commit hook fails) leaves HEAD and staged overlay index intact
	{
		const { home, cwd } = setupOverlayAndObsidianRepo();
		const stagedOverlayBefore = git(home, "diff", "--cached", "--name-status", "--no-renames", "--", "overlay");
		const stageMetaBefore = git(home, "ls-files", "--stage", "--", "overlay");
		const head0 = git(home, "rev-parse", "HEAD");
		const hook = path.join(home, ".git", "hooks", "pre-commit");
		fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		await assert.rejects(
			applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "- rule failing hook", cwd }),
		);
		assert.equal(git(home, "rev-parse", "HEAD"), head0);
		assert.equal(
			git(home, "diff", "--cached", "--name-status", "--no-renames", "--", "overlay"),
			stagedOverlayBefore,
			"failed commit must leave staged overlay diff intact",
		);
		assert.equal(
			git(home, "ls-files", "--stage", "--", "overlay"),
			stageMetaBefore,
			"failed commit must leave staged overlay blob/mode intact",
		);
	}
});

test("ingest: a page name over 64 characters is cut to fit instead of losing the run, keeping whole words, the date and the links to it", async () => {
	const { home, cwd } = freshEnv();
	const long = "csearch-handoff-followups-and-the-model-pin-with-partial-summaries-2026-12-24";
	const short = "csearch-handoff-followups-and-the-model-pin-with-2026-12-24";
	const put = (target, body) => ({ scope: "project", target, action: "put", text: makePage({ body: `## 요약\n핵심 요약\n\n## 내용\n${body} (session:s1.jsonl)\n` }) });
	const items = [
		put("wiki/topics/other.md", `[[topics/${long}]] [[${long}|이름]] [[wiki/topics/${long}.md#절]] [[topics/${long}-more]]`),
		put(`wiki/topics/${long}.md`, "본문"),
	];
	const parsed = parseIngestProposals(JSON.stringify(items));
	assert.equal(parsed[1].target, `wiki/topics/${short}.md`);
	assert.ok(parsed[0].text.includes(`[[topics/${short}]] [[topics/${short}|이름]] [[wiki/topics/${short}.md#절]] [[topics/${long}-more]]`), parsed[0].text);
	const res = await applyWikiBatch(home, { cwd, proposals: parsed, expect: {} });
	assert.equal(res.applied, 2);
	// A link without a folder gets one: a page of another folder may have the short name.
	const [linking] = parseIngestProposals(JSON.stringify([put(`wiki/topics/${"b".repeat(70)}.md`, `[[${"b".repeat(70)}]]`), put(`wiki/entities/${"b".repeat(64)}.md`, "본문")]));
	assert.ok(linking.text.includes(`[[topics/${"b".repeat(64)}]]`), linking.text);
	// 64 characters is still a whole name.
	const full = `wiki/topics/${"a".repeat(64)}.md`;
	assert.equal(parseIngestProposals(JSON.stringify([put(full, "본문")]))[0].target, full);
	// One word with no dash to cut at, and no date.
	assert.equal(parseIngestProposals(JSON.stringify([put(`wiki/entities/${"b".repeat(70)}.md`, "본문")]))[0].target, `wiki/entities/${"b".repeat(64)}.md`);
});

test("ingest: a cut page name never lands on another page", async () => {
	const { home, cwd } = freshEnv();
	const name = (tail) => `wiki/topics/${"word-".repeat(11)}${tail}-2026-12-24.md`;
	const put = (target, summary = "One line summary") => ({ scope: "project", target, action: "put", text: makePage({ summary }) });
	// Two names of one run that would become the same one.
	assert.throws(() => parseIngestProposals(JSON.stringify([put(name("one")), put(name("two"))])), /invalid target \(the name has 69 characters; at most 64\)/);
	const [first] = parseIngestProposals(JSON.stringify([put(name("one"), "First page")]));
	assert.throws(() => parseIngestProposals(JSON.stringify([put(first.target), put(name("two"))])), /invalid target \(the name has 69 characters/);
	const saved = await applyWikiBatch(home, { cwd, proposals: [first], expect: {} });
	assert.equal(saved.applied, 1);
	// A later run: the page is there, whether or not the model was shown it.
	const rel = git(home, "ls-files", "projects").split("\n").find((f) => f.endsWith(first.target));
	const file = path.join(home, rel);
	const before = fs.readFileSync(file, "utf8");
	const expect = { [rel]: createHash("sha256").update(before).digest("hex") };
	for (const known of [{}, expect]) {
		const [second] = parseIngestProposals(JSON.stringify([put(name("two"), "Second page")]));
		assert.equal(second.target, first.target);
		await assert.rejects(applyWikiBatch(home, { cwd, proposals: [second], expect: known }), /another page has that name; choose one of at most 64 characters/);
		assert.equal(fs.readFileSync(file, "utf8"), before);
	}
	// The same page put under its own name is still an update.
	assert.equal((await applyWikiBatch(home, { cwd, proposals: [put(first.target, "Updated")], expect })).updated, 1);
});

test("ingest: the error for a page name says what is wrong without quoting it", () => {
	const put = (target) => JSON.stringify([{ scope: "project", target, action: "put", text: makePage() }]);
	assert.throws(() => parseIngestProposals(put("wiki/topics/gemini-4.1.md")), /proposal 0: invalid target \(the name takes only a-z, 0-9 and -\)$/);
	assert.throws(() => parseIngestProposals(put("wiki/notes/a.md")), /proposal 0: invalid target \(use wiki\/<topics\|entities\|decisions\|sources>\/<name>\.md\)$/);
	assert.throws(() => parseIngestProposals(put("rules:all")), /invalid target \(use wiki/);
	assert.throws(() => parseIngestProposals(put("wiki/topics/con.md")), /invalid target \(the name is reserved on Windows\)$/);
	// Cut at its only dash, this one would be the reserved name.
	assert.throws(() => parseIngestProposals(put(`wiki/topics/con-${"b".repeat(70)}.md`)), /invalid target \(the name has 74 characters; at most 64\)$/);
});

// ---------------------------------------------------------------- R3 (#141): oversized wiki title repair at ingest parser boundary
test("R3: public validateWikiPage stays strict at 80/81 chars; parseIngestProposals leaves <=80 unchanged and repairs valid >80 without altering non-title text", async () => {
	const title80 = "A".repeat(80);
	const title81 = `${"A".repeat(80)}B`;
	const page80 = makePage({ title: title80, sources: ["session:s1.jsonl"] }).replace(/\n/g, "\r\n");
	const page81 = makePage({
		title: title81,
		summary: "Keep summary exact",
		sources: ["session:s1.jsonl", "notes/keep.md"],
		body: "## 요약\n핵심 요약\n\n## 내용\n본문 그대로 유지 (session:s1.jsonl)\n",
	});

	// Public validator stays strict on 80 vs 81
	assert.equal(validateWikiPage("wiki/topics/a.md", page80, { hasRawInRun: false }).ok, true);
	const strict81 = validateWikiPage("wiki/topics/a.md", page81, { hasRawInRun: false });
	assert.equal(strict81.ok, false);
	assert.match(strict81.error, /title exceeds 80 characters/);

	// <=80 title is returned byte-for-byte unchanged (including CRLF)
	const [parsed80] = parseIngestProposals(
		JSON.stringify([{ scope: "project", target: "wiki/topics/a.md", action: "put", text: page80, reason: "keep-flag" }]),
	);
	assert.equal(parsed80.text, page80);
	assert.equal(parsed80.reason, "keep-flag");

	// Valid 81-char title is shortened to 80 UTF-16 code units with ellipsis; non-title content stays intact
	const [parsed81] = parseIngestProposals(
		JSON.stringify([{ scope: "project", target: "wiki/topics/a.md", action: "put", text: page81, reason: "long-title" }]),
	);
	assert.equal(parsed81.reason, "long-title");
	assert.notEqual(parsed81.text, page81);
	const validated = validateWikiPage("wiki/topics/a.md", parsed81.text, { hasRawInRun: false });
	assert.equal(validated.ok, true, JSON.stringify(validated));
	assert.equal(validated.page.frontmatter.title, `${"A".repeat(79)}…`);
	assert.equal(validated.page.frontmatter.title.length, 80);
	// Everything outside the title line is unchanged
	assert.equal(parsed81.text.split("\n").slice(2).join("\n"), page81.split("\n").slice(2).join("\n"));

	// End-to-end atomic commit succeeds through applyWikiBatch
	const { home, cwd } = freshEnv();
	const res = await applyWikiBatch(home, { cwd, proposals: [parsed81], expect: {} });
	assert.equal(res.committed, true);
	assert.equal(res.applied, 1);
});

test("R3: title shortening preserves Korean (NFC/NFD), emoji flags, ZWJ sequences, and combining marks within UTF-16 length 80", () => {
	const cases = [
		{
			name: "Korean NFC 81 chars",
			title: `${"가".repeat(80)}나`,
			expected: `${"가".repeat(79)}…`,
		},
		{
			name: "Korean NFD Hangul jamo at boundary (no split jamo)",
			// 78 ASCII + 1 NFD syllable (3 UTF-16 code units: \u1112\u1161\u11AB) + extra -> total 82
			title: `${"a".repeat(78)}\u1112\u1161\u11ABz`,
			expected: `${"a".repeat(78)}…`,
		},
		{
			name: "Flag emoji straddling 79 boundary is dropped whole (no half regional indicator)",
			// 78 ASCII + KR flag (4 UTF-16 units) = 82
			title: `${"a".repeat(78)}\u{1F1F0}\u{1F1F7}`,
			expected: `${"a".repeat(78)}…`,
		},
		{
			name: "Flag emoji fitting inside 79 is kept whole (no lost flag)",
			// 75 ASCII + KR flag (4 UTF-16 units) + US flag (4 UTF-16 units) = 83
			title: `${"a".repeat(75)}\u{1F1F0}\u{1F1F7}\u{1F1FA}\u{1F1F8}`,
			expected: `${"a".repeat(75)}\u{1F1F0}\u{1F1F7}…`,
		},
		{
			name: "ZWJ family emoji at boundary is not split",
			// 74 ASCII + family ZWJ (11 UTF-16 units) = 85
			title: `${"a".repeat(74)}\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}`,
			expected: `${"a".repeat(74)}…`,
		},
		{
			name: "Combining mark (e + acute) at boundary is not split",
			// 78 ASCII + e\u0301 (2 UTF-16 units) + z = 81
			title: `${"a".repeat(78)}e\u0301z`,
			expected: `${"a".repeat(78)}…`,
		},
		{
			name: "Trailing space before cut is trimmed cleanly",
			title: `${"a".repeat(78)} ${"b".repeat(5)}`,
			expected: `${"a".repeat(78)}…`,
		},
	];

	for (const tc of cases) {
		const raw = makePage({ title: tc.title });
		const [parsed] = parseIngestProposals(
			JSON.stringify([{ scope: "project", target: "wiki/topics/grapheme.md", action: "put", text: raw }]),
		);
		const check = validateWikiPage("wiki/topics/grapheme.md", parsed.text, { hasRawInRun: false });
		assert.equal(check.ok, true, `${tc.name}: ${JSON.stringify(check)}`);
		assert.equal(check.page.frontmatter.title, tc.expected, tc.name);
		assert.ok(check.page.frontmatter.title.length <= 80, tc.name);
	}
});

test("R3: quoted and multiline folded oversized titles are repaired cleanly while preserving quotes and body", async () => {
	const quotedLong = `"Prefix: \\"quoted\\" ${"x".repeat(70)}"`;
	const singleQuotedLong = `'Prefix: ''quoted'' ${"y".repeat(70)}'`;
	const multilineRaw = [
		"---",
		`title: ${"First line title segment ".repeat(2).trim()}`,
		`  ${"Second folded segment ".repeat(3).trim()}`,
		"type: topic",
		"updated: 2026-12-06",
		"summary: One line summary",
		"sources:",
		"  - session:s1.jsonl",
		"trust: session",
		"---",
		"## 요약",
		"핵심 요약",
		"",
		"## 내용",
		"본문 (session:s1.jsonl)",
		"",
	].join("\n");

	for (const text of [makePage({ title: quotedLong }), makePage({ title: singleQuotedLong }), multilineRaw]) {
		const [parsed] = parseIngestProposals(
			JSON.stringify([{ scope: "project", target: "wiki/topics/quoted.md", action: "put", text }]),
		);
		const check = validateWikiPage("wiki/topics/quoted.md", parsed.text, { hasRawInRun: false });
		assert.equal(check.ok, true, JSON.stringify(check));
		assert.ok(check.page.frontmatter.title.length <= 80);
		assert.equal(check.page.frontmatter.title.endsWith("…"), true);
	}
});

test("R3: 12000/12001 normalized boundary (session=12000, external=12001) declines repair and rejects batch atomically with HEAD unchanged", async () => {
	const title80 = "T".repeat(80);
	const title81 = `${title80}X`;
	const baseBody = "## 요약\n핵심\n\n## 내용\n";
	// Use canonical quoted source so serialized form length is deterministic; verify via validateWikiPage on 80-char title (+1 char for 81-char title)
	const probe80 = makePage({ title: title80, sources: ['"session:s1.jsonl"'], body: `${baseBody}\n` });
	const probeSession = validateWikiPage("wiki/topics/boundary.md", probe80, { hasRawInRun: false, headTrust: "session" });
	const probeExternal = validateWikiPage("wiki/topics/boundary.md", probe80, { hasRawInRun: true, headTrust: "external" });
	assert.equal(probeSession.ok, true);
	assert.equal(probeExternal.ok, true);
	assert.equal(probeExternal.finalText.length - probeSession.finalText.length, 1);

	// Pad so 80-char title serializes to 11999 (session) / 12000 (external) -> 81-char title serializes to 12000 (session) / 12001 (external)
	const padLen = 11_999 - probeSession.finalText.length;
	assert.ok(padLen > 0);
	const check80Session = validateWikiPage(
		"wiki/topics/boundary.md",
		makePage({ title: title80, sources: ['"session:s1.jsonl"'], body: `${baseBody}${"b".repeat(padLen)}\n` }),
		{ hasRawInRun: false, headTrust: "session" },
	);
	const check80External = validateWikiPage(
		"wiki/topics/boundary.md",
		makePage({ title: title80, sources: ['"session:s1.jsonl"'], body: `${baseBody}${"b".repeat(padLen)}\n` }),
		{ hasRawInRun: true, headTrust: "external" },
	);
	assert.equal(check80Session.ok && check80Session.finalText.length, 11_999);
	assert.equal(check80External.ok && check80External.finalText.length, 12_000);

	// 81-char title: session normalized = 12000, external normalized = 12001 -> must decline repair
	const boundaryPage = makePage({ title: title81, sources: ['"session:s1.jsonl"'], body: `${baseBody}${"b".repeat(padLen)}\n` });
	assert.equal(boundaryPage.length, 12_000);

	const [declined] = parseIngestProposals(
		JSON.stringify([{ scope: "project", target: "wiki/topics/boundary.md", action: "put", text: boundaryPage }]),
	);
	assert.equal(declined.text, boundaryPage, "must not repair when external serialization is 12001");

	const { home, cwd } = freshEnv();
	const headBefore = git(home, "rev-parse", "HEAD");
	const good = { scope: "project", target: "wiki/topics/good.md", action: "put", text: makePage() };
	await assert.rejects(
		applyWikiBatch(home, { cwd, proposals: [good, declined], expect: {} }),
		/title exceeds 80 characters/,
	);
	assert.equal(git(home, "rev-parse", "HEAD"), headBefore, "HEAD must remain unchanged on boundary rejection");

	// Paired positive control: 1 char shorter (81-char title: session normalized = 11999, external normalized = 12000) IS repaired and committed
	const okPage = makePage({ title: title81, sources: ['"session:s1.jsonl"'], body: `${baseBody}${"b".repeat(padLen - 1)}\n` });
	assert.equal(okPage.length, 11_999);
	const [repaired] = parseIngestProposals(
		JSON.stringify([{ scope: "project", target: "wiki/topics/boundary-ok.md", action: "put", text: okPage }]),
	);
	assert.notEqual(repaired.text, okPage);
	const res = await applyWikiBatch(home, { cwd, proposals: [repaired], expect: {} });
	assert.equal(res.committed, true);
	assert.equal(res.applied, 1);
});

test("R3: raw run and external HEAD trust promotion are preserved when repairing oversized titles", async () => {
	const { home, cwd } = freshEnv();
	const callTool = createMemoryTool(home, cwd);
	await callTool({ action: "add", scope: "project", target: "raw/ext-src.md", text: "출처: u1\nexternal note" });

	const title81 = `${"R".repeat(80)}Z`;
	const rawProposalPage = makePage({ title: title81, trust: "session", sources: ["session:s1.jsonl"] });
	const [parsedForRaw] = parseIngestProposals(
		JSON.stringify([{ scope: "project", target: "wiki/topics/from-raw.md", action: "put", text: rawProposalPage }]),
	);
	const rawCommit = await applyWikiBatch(home, {
		cwd,
		proposals: [parsedForRaw],
		expect: {},
		raw: { scope: "project", stem: "ext-src" },
	});
	assert.equal(rawCommit.committed, true);

	// Verify saved file on disk has trust: external
	const relPath = git(home, "ls-tree", "-r", "--name-only", "HEAD").split("\n").find((p) => p.endsWith("wiki/topics/from-raw.md"));
	assert.ok(relPath);
	const savedAfterRaw = fs.readFileSync(path.join(home, relPath), "utf8");
	assert.match(savedAfterRaw, /^trust: external$/m);

	// Update existing external HEAD page in a non-raw conversation run with model claiming trust: session + 81-char title
	const { createHash } = await import("node:crypto");
	const headSha = createHash("sha256").update(fs.readFileSync(path.join(home, relPath))).digest("hex");

	const updatePage = makePage({ title: `${"U".repeat(80)}Z`, trust: "session", sources: ["session:s2.jsonl"] });
	const [parsedUpdate] = parseIngestProposals(
		JSON.stringify([{ scope: "project", target: "wiki/topics/from-raw.md", action: "put", text: updatePage }]),
	);
	const convCommit = await applyWikiBatch(home, {
		cwd,
		proposals: [parsedUpdate],
		expect: { [relPath]: headSha },
	});
	assert.equal(convCommit.committed, true);
	const savedAfterConv = fs.readFileSync(path.join(home, relPath), "utf8");
	assert.match(savedAfterConv, /^trust: external$/m, "external HEAD trust must not downgrade on title repair");
	assert.match(savedAfterConv, new RegExp(`^title: ${"U".repeat(79)}…$`, "m"));
});

test("R3: secrets across or past truncation boundary decline repair and reject whole batch; forbidden chars there are cut off", async () => {
	const { home, cwd } = freshEnv();
	const headBefore = git(home, "rev-parse", "HEAD");
	// Assemble secret patterns at runtime (never literal tokens in source)
	const fakeSk = ["s", "k", "-", "p", "r", "o", "j", "-", "A1b2C3d4E5f6G7h8I9j0K1l2"].join("");
	const fakeEscapedSk = ['"', "a".repeat(75), " ", "\\u0073", "k", "-", "p", "r", "o", "j", "-", "A1b2C3d4E5f6G7h8I9j0K1l2", '"'].join("");
	const fakeAssign = ["pass", "word", "=", "CorrectHorseBattery99"].join("");

	const dangerousTitles = [
		// Secret straddling the 80-char cut boundary
		`${"a".repeat(74)} ${fakeSk}`,
		// Secret fully past the 80-char cut boundary
		`${"a".repeat(82)} ${fakeSk}`,
		// Credential assignment past the cut boundary
		`${"a".repeat(82)} ${fakeAssign}`,
		// JSON-escaped secret revealed only in decoded title
		fakeEscapedSk,
	];
	const forbiddenTitles = [
		// Control char (BEL) hidden past 80 chars in quoted title
		`"${"a".repeat(82)}\\u0007"`,
		// Escaped newline hidden past 80 chars in quoted title
		`"${"a".repeat(82)}\\nsecond"`,
		// Unicode line separator U+2028 past 80 chars
		`${"a".repeat(82)}\u2028tail`,
		// Forbidden wiki link / pipe past 80 chars
		`${"a".repeat(82)}|pipe`,
		`${"a".repeat(82)}[[link]]`,
	];

	const good = { scope: "project", target: "wiki/topics/good.md", action: "put", text: makePage() };
	for (const badTitle of dangerousTitles) {
		const badPage = makePage({ title: badTitle });
		const parsed = parseIngestProposals(
			JSON.stringify([good, { scope: "project", target: "wiki/topics/bad.md", action: "put", text: badPage }]),
		);
		assert.equal(parsed[1].text, badPage, `dangerous oversized title must not be repaired: ${badTitle.slice(0, 20)}`);
		await assert.rejects(applyWikiBatch(home, { cwd, proposals: parsed, expect: {} }));
		assert.equal(git(home, "rev-parse", "HEAD"), headBefore, "HEAD must stay unchanged");
	}
	for (const title of forbiddenTitles) {
		const [item] = parseIngestProposals(
			JSON.stringify([{ scope: "project", target: "wiki/topics/cut.md", action: "put", text: makePage({ title }) }]),
		);
		assert.equal(item.text, makePage({ title: `${"a".repeat(79)}…` }));
	}
});

test("R3: batch semantics — normal+long commits; normal+dangerous, long+dangerous, duplicate field, bad target, broken JSON, and stale snapshot all reject atomically", async () => {
	const { home, cwd } = freshEnv();
	const head0 = git(home, "rev-parse", "HEAD");
	const title81 = `${"L".repeat(80)}M`;

	// 1. normal + valid long -> commits both
	const normalAndLong = parseIngestProposals(
		JSON.stringify([
			{ scope: "project", target: "wiki/topics/norm.md", action: "put", text: makePage({ title: "Normal Title" }) },
			{ scope: "project", target: "wiki/topics/long.md", action: "put", text: makePage({ title: title81 }) },
		]),
	);
	const okBatch = await applyWikiBatch(home, { cwd, proposals: normalAndLong, expect: {} });
	assert.equal(okBatch.committed, true);
	assert.equal(okBatch.applied, 2);
	const head1 = git(home, "rev-parse", "HEAD");
	assert.notEqual(head1, head0);

	// 2. long + duplicate title field -> whole batch rejected, HEAD unchanged (no partial commit)
	const dupTitlePage = `---\ntitle: ${title81}\ntitle: Second\ntype: topic\nupdated: 2026-12-06\nsummary: One line summary\nsources:\n  - session:s1.jsonl\ntrust: session\n---\n## 요약\n핵심\n`;
	const longAndDup = parseIngestProposals(
		JSON.stringify([
			{ scope: "project", target: "wiki/topics/long2.md", action: "put", text: makePage({ title: title81 }) },
			{ scope: "project", target: "wiki/topics/dup.md", action: "put", text: dupTitlePage },
		]),
	);
	assert.equal(longAndDup[1].text, dupTitlePage);
	await assert.rejects(applyWikiBatch(home, { cwd, proposals: longAndDup, expect: {} }), /duplicate frontmatter key title/);
	assert.equal(git(home, "rev-parse", "HEAD"), head1);

	// 3. long + type mismatch (both 81-char and <=80-char) -> whole batch rejected, HEAD unchanged
	const badTypeLongPage = makePage({ title: title81, type: "decision" });
	const longAndBadTypeLong = parseIngestProposals(
		JSON.stringify([
			{ scope: "project", target: "wiki/topics/long3.md", action: "put", text: makePage({ title: title81 }) },
			{ scope: "project", target: "wiki/topics/mismatch.md", action: "put", text: badTypeLongPage },
		]),
	);
	assert.equal(longAndBadTypeLong[1].text, badTypeLongPage);
	await assert.rejects(applyWikiBatch(home, { cwd, proposals: longAndBadTypeLong, expect: {} }), /title exceeds 80 characters/);
	assert.equal(git(home, "rev-parse", "HEAD"), head1);

	const badTypeShortPage = makePage({ title: "Short Title", type: "decision" });
	const longAndBadTypeShort = parseIngestProposals(
		JSON.stringify([
			{ scope: "project", target: "wiki/topics/long3b.md", action: "put", text: makePage({ title: title81 }) },
			{ scope: "project", target: "wiki/topics/mismatch2.md", action: "put", text: badTypeShortPage },
		]),
	);
	await assert.rejects(applyWikiBatch(home, { cwd, proposals: longAndBadTypeShort, expect: {} }), /type does not match folder/);
	assert.equal(git(home, "rev-parse", "HEAD"), head1);

	// 4. long + invalid target -> parseIngestProposals throws
	assert.throws(
		() =>
			parseIngestProposals(
				JSON.stringify([
					{ scope: "project", target: "wiki/topics/long4.md", action: "put", text: makePage({ title: title81 }) },
					{ scope: "project", target: "wiki/index.md", action: "put", text: makePage({ title: title81 }) },
				]),
			),
		/invalid target/,
	);

	// 5. broken JSON -> throws
	assert.throws(() => parseIngestProposals('[{"scope":"project"'), /invalid JSON/);

	// 6. stale snapshot with repaired long title -> rejected, HEAD unchanged
	const relNorm = git(home, "ls-tree", "-r", "--name-only", "HEAD").split("\n").find((p) => p.endsWith("wiki/topics/norm.md"));
	assert.ok(relNorm);
	const staleUpdate = parseIngestProposals(
		JSON.stringify([{ scope: "project", target: "wiki/topics/norm.md", action: "put", text: makePage({ title: title81 }) }]),
	);
	await assert.rejects(
		applyWikiBatch(home, { cwd, proposals: staleUpdate, expect: { [relNorm]: "0".repeat(64) } }),
		/stale wiki snapshot/,
	);
	assert.equal(git(home, "rev-parse", "HEAD"), head1);
});

test("R3: single-quoted oversized title with backslashes preserves single-quoted style when JSON escaping alone overflows 12000; never retries size/secret failures", async () => {
	// Decoded 81-char title with 1 single quote, 1 colon, and 6 backslashes:
	// YAML single-quoted length = 81 + 2 + 1 = 84; JSON.stringify length = 81 + 2 + 6 = 89 (+5 chars).
	const decodedPrefix = "it's a:b\\c\\d\\e\\f\\g\\";
	assert.equal(decodedPrefix.length, 19);
	const decoded81 = `${decodedPrefix}${"x".repeat(61)}Z`;
	assert.equal(decoded81.length, 81);
	const decoded80 = `${decodedPrefix}${"x".repeat(61)}`;
	const singleQuoted81 = `'${decoded81.replace(/'/g, "''")}'`;
	const singleQuoted80 = `'${decoded80.replace(/'/g, "''")}'`;
	const expectedShort = `${decodedPrefix}${"x".repeat(60)}…`;
	assert.equal(expectedShort.length, 80);

	// 8 leading newlines before ## 요약 are stripped by serializeWikiPage, so raw=12000 has canonical <=12000 for BOTH trusts
	const leadingBlankLines = "\n".repeat(8);
	const baseBody = `${leadingBlankLines}## 요약\n핵심\n\n## 내용\n`;
	const probe81 = makePage({ title: singleQuoted81, sources: ['"session:s1.jsonl"'], body: `${baseBody}\n` });
	const padLen = 12_000 - probe81.length;
	assert.ok(padLen > 0);
	const rawPage = makePage({ title: singleQuoted81, sources: ['"session:s1.jsonl"'], body: `${baseBody}${"b".repeat(padLen)}\n` });
	assert.equal(rawPage.length, 12_000);

	// Prove canonical size of 81-char title before repair is <=12000 under BOTH session and external trusts (check via 80-char equivalent + 1)
	const equiv80 = makePage({ title: singleQuoted80, sources: ['"session:s1.jsonl"'], body: `${baseBody}${"b".repeat(padLen)}\n` });
	const s80 = validateWikiPage("wiki/topics/sq.md", equiv80, { hasRawInRun: false, headTrust: "session" });
	const e80 = validateWikiPage("wiki/topics/sq.md", equiv80, { hasRawInRun: true, headTrust: "external" });
	assert.equal(s80.ok, true);
	assert.equal(e80.ok, true);
	assert.ok(s80.finalText.length + 1 <= 12_000, `pre-repair session canonical must be <=12000, got ${s80.finalText.length + 1}`);
	assert.ok(e80.finalText.length + 1 <= 12_000, `pre-repair external canonical must be <=12000, got ${e80.finalText.length + 1}`);
	// Prove JSON-escaped shortened title alone would overflow raw length past 12000
	assert.ok(rawPage.length - singleQuoted81.length + JSON.stringify(expectedShort).length > 12_000);

	const [repaired] = parseIngestProposals(
		JSON.stringify([{ scope: "project", target: "wiki/topics/sq.md", action: "put", text: rawPage }]),
	);
	assert.notEqual(repaired.text, rawPage, "valid single-quoted title overflowing only due to JSON escaping must be repaired");
	assert.ok(repaired.text.length <= 12_000);
	assert.match(repaired.text, /^title: 'it''s a:b\\c\\d\\e\\f\\g\\x+…'$/m);

	const recheckS = validateWikiPage("wiki/topics/sq.md", repaired.text, { hasRawInRun: false, headTrust: "session" });
	const recheckE = validateWikiPage("wiki/topics/sq.md", repaired.text, { hasRawInRun: true, headTrust: "external" });
	assert.equal(recheckS.ok, true, JSON.stringify(recheckS));
	assert.equal(recheckE.ok, true, JSON.stringify(recheckE));
	assert.equal(recheckS.page.frontmatter.title, expectedShort);
	assert.equal(recheckE.page.frontmatter.title, expectedShort);

	const { home, cwd } = freshEnv();
	const commitRes = await applyWikiBatch(home, { cwd, proposals: [repaired], expect: {} });
	assert.equal(commitRes.committed, true);
	const headAfterOk = git(home, "rev-parse", "HEAD");

	// Negative 1: when pre-repair external canonical size is 12001 (only 5 leading blank lines instead of 8), must NOT repair
	const tightBody = `${"\n".repeat(5)}## 요약\n핵심\n\n## 내용\n`;
	const tightProbe = makePage({ title: singleQuoted81, sources: ['"session:s1.jsonl"'], body: `${tightBody}\n` });
	const tightPad = 12_000 - tightProbe.length;
	const tightPage = makePage({ title: singleQuoted81, sources: ['"session:s1.jsonl"'], body: `${tightBody}${"b".repeat(tightPad)}\n` });
	assert.equal(tightPage.length, 12_000);
	const tightEquiv80 = makePage({ title: singleQuoted80, sources: ['"session:s1.jsonl"'], body: `${tightBody}${"b".repeat(tightPad)}\n` });
	const tightE80 = validateWikiPage("wiki/topics/sq-fail.md", tightEquiv80, { hasRawInRun: true, headTrust: "external" });
	assert.equal(tightE80.ok && tightE80.finalText.length + 1, 12_001);
	const [declinedSize] = parseIngestProposals(
		JSON.stringify([{ scope: "project", target: "wiki/topics/sq-fail.md", action: "put", text: tightPage }]),
	);
	assert.equal(declinedSize.text, tightPage, "must not retry/repair when pre-repair canonical external size exceeds 12000");
	await assert.rejects(applyWikiBatch(home, { cwd, proposals: [declinedSize], expect: {} }), /title exceeds 80 characters/);
	assert.equal(git(home, "rev-parse", "HEAD"), headAfterOk);

	// Negative 2: single-quoted backslash title with a secret past cut boundary must NOT be repaired
	const fakeSk = ["s", "k", "-", "p", "r", "o", "j", "-", "Z9y8X7w6V5u4T3s2R1q0P9o8"].join("");
	const secretTitle = `'${decodedPrefix}${"x".repeat(62)} ${fakeSk}'`;
	const secretPage = makePage({ title: secretTitle, sources: ['"session:s1.jsonl"'], body: `${baseBody}body\n` });
	const [declinedSecret] = parseIngestProposals(
		JSON.stringify([{ scope: "project", target: "wiki/topics/sq-secret.md", action: "put", text: secretPage }]),
	);
	assert.equal(declinedSecret.text, secretPage, "must not retry/repair when secret screen fails");
	await assert.rejects(applyWikiBatch(home, { cwd, proposals: [declinedSecret], expect: {} }));
	assert.equal(git(home, "rev-parse", "HEAD"), headAfterOk);
});

test("#145: strict 200/201 boundary; ingest repairs just the summary and keeps complete graphemes", () => {
	const target = "wiki/topics/summary.md";
	const parse = (text) => parseIngestProposals(JSON.stringify([{ scope: "project", target, action: "put", text }]))[0].text;
	const exact = makePage({ summary: "가".repeat(200) }).replace(/\n/g, "\r\n");
	assert.equal(parse(exact), exact);
	const over = makePage({ summary: "가".repeat(201) });
	assert.equal(validateWikiPage(target, over, { hasRawInRun: false }).ok, false);
	assert.equal(parse(over), makePage({ summary: "가".repeat(199) + "…" }));
	const prefix = "가".repeat(198);
	for (const summary of [prefix + "🇰🇷", prefix + "e\u0301z", prefix + "\n  folded", JSON.stringify(prefix + " 👨‍👩‍👧")]) {
		const page = makePage({ summary }).replace(/\n/g, "\r\n");
		assert.equal(parse(page), makePage({ summary: prefix + "…" }).replace(/\n/g, "\r\n"));
	}
});

test("#145: invalid or unsafe input cannot be rescued by shortening a summary; mixed history is unchanged", async () => {
	const { home, cwd } = freshEnv();
	const before = git(home, "rev-parse", "HEAD");
	const good = { scope: "project", target: "wiki/topics/good.md", action: "put", text: makePage() };
	const long = "나".repeat(201);
	const marker = ["pass", "word", "=", "DummyFixtureValue99"].join("");
	for (const text of [
		makePage({ summary: long + " " + marker }),
		makePage({ summary: JSON.stringify(long + " " + marker).replace("pass", "\\u0070ass") }),
		makePage({ summary: long, sources: ["notes/a|b.md"] }),
		makePage({ summary: long + "\nsummary: duplicate" }),
		makePage({ summary: long + "\ud800" }),
		makePage({ summary: long, title: "T".repeat(81) }),
		makePage({ summary: long, type: "decision" }),
		makePage({ summary: long, body: "## 요약\n" + "x".repeat(12_000) }),
	]) {
		const proposals = parseIngestProposals(JSON.stringify([good, { ...good, target: "wiki/topics/bad.md", text }]));
		assert.equal(proposals[1].text, text);
		await assert.rejects(applyWikiBatch(home, { cwd, proposals, expect: {} }));
		assert.equal(git(home, "rev-parse", "HEAD"), before);
	}
});

test("#145: both trust outcomes must fit the page cap before a summary may be shortened", () => {
	const target = "wiki/topics/summary.md";
	const build = (pad) => makePage({ summary: "나".repeat(201), sources: ['"session:s1.jsonl"'], body: "## 요약\n" + "x".repeat(pad) + "\n" });
	const parse = (text) => parseIngestProposals(JSON.stringify([{ scope: "project", target, action: "put", text }]))[0].text;
	const pad = 12_000 - build(0).length;
	assert.equal(parse(build(pad)), build(pad), "external would need 12,001 characters");
	assert.notEqual(parse(build(pad - 1)), build(pad - 1), "external fits in 12,000 characters");
});
