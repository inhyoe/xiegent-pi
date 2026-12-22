// R4 (docs/specs/2026-11-14-subagent-arch-design.md): the lead's memory section is byte-identical
// every turn. First-turn notices (unmerged legacy, failureNotice) go out as a returned
// xiegent-memory:notice message, and a successful tidy refreshes only the child role caches.
// Every case drives the REAL extension factories on a fake pi; reverting R4-1 (notice back in the
// section) fails the message/section-equality assertions, reverting R4-1b (tidy rebuild) fails the
// turn-2 section equality in R4-S3.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { SLOW } from "./slow.mjs";
import { tmpDir, tmpHome } from "./tmp.mjs";

const BRIDGE_KEY = Symbol.for("xiegent.memory");

// retro/index.ts bakes its log path from os.homedir() at import time, so point ~ at a temp dir first.
const savedHomeEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
tmpHome("xmem-stable-home-");
const { default: xiegentMemory } = await import("../extensions/xiegent-memory/index.ts");
const { default: xiegentRetro } = await import("../extensions/xiegent-memory/retro/index.ts");
const { applyWrite, ensureRepo, legacySha8, projectId, serializeRules } = await import("../extensions/xiegent-memory/store.ts");

const ENV_KEYS = ["PI_TASK_DEPTH", "PI_CODING_AGENT_DIR", "XIEGENT_MEMORY_HOME", "XIEGENT_RETRO"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const savedBridge = globalThis[BRIDGE_KEY];

function restoreAll(saved) {
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
}

afterEach(() => {
	restoreAll(savedEnv);
	delete globalThis[BRIDGE_KEY];
	if (savedBridge !== undefined) globalThis[BRIDGE_KEY] = savedBridge;
});
after(() => restoreAll(savedHomeEnv));

function git(dir, ...args) {
	return execFileSync(
		"git",
		["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
		{ cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	).trim();
}

/** A temp memory home (its own git repo) plus an agent dir with memory enabled; env points at them. */
function freshStore() {
	// Keep dirname(home) inside a fresh tmp dir so logs and seen files do not leak via os.tmpdir().
	const home = path.join(tmpDir("xmem-stable-store-"), "memory");
	ensureRepo(home);
	const agentDir = tmpDir("xmem-stable-agent-");
	fs.writeFileSync(path.join(agentDir, "xiegent-memory.json"), JSON.stringify({ enabled: true }));
	process.env.XIEGENT_MEMORY_HOME = home;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_TASK_DEPTH = "0";
	process.env.XIEGENT_RETRO = "on"; // the gate is opt-in
	return home;
}

/** Wires factories on separate fake pis; `turn` runs every before_agent_start handler on one event. */
function harness(cwd, factories) {
	const notes = [];
	const ctx = {
		cwd,
		hasUI: true,
		ui: { notify: (msg, level) => notes.push({ msg, level }), confirm: async () => true },
		sessionManager: { getBranch: () => [] },
		modelRegistry: undefined,
	};
	const parts = factories.map((factory) => {
		const handlers = new Map();
		const tools = new Map();
		const commands = new Map();
		factory({
			on: (name, handler) => {
				const list = handlers.get(name) ?? [];
				list.push(handler);
				handlers.set(name, list);
				return () => {};
			},
			registerTool: (tool) => tools.set(tool.name, tool),
			registerCommand: (name, spec) => commands.set(name, spec),
			sendMessage: () => {},
			sendUserMessage: () => {},
		});
		return { handlers, tools, commands };
	});
	const fire = async (part, name, event) => {
		const results = [];
		for (const handler of part.handlers.get(name) ?? []) results.push(await handler(event, ctx));
		return results;
	};
	return {
		notes,
		ctx,
		parts,
		fire,
		async sessionStart() {
			for (const part of parts) await fire(part, "session_start", { type: "session_start", reason: "startup" });
		},
		/** One turn over all factories, in registration order; returns each factory's handler results. */
		async turn(prompt) {
			const event = { type: "before_agent_start", prompt, messageType: "user", systemPromptOptions: { sections: {} } };
			const results = [];
			for (const part of parts) results.push(await fire(part, "before_agent_start", event));
			return { event, results };
		},
	};
}

const sectionOf = (event) => event.systemPromptOptions.sections.memory;
const noticeOf = (results) => results.flat().map((r) => r?.message).find((m) => m?.customType === "xiegent-memory:notice");

// --------------------------------------------------------------- R4-S1 legacy notice

test("R4-S1: the unmerged-legacy notice is a first-turn message only, and the section never changes", async () => {
	const home = freshStore();
	// A real repo, plus a same-slug legacy dir (no meta.json) whose sha8 proves nothing about it.
	const repo = path.join(tmpDir("xmem-stable-repo-"), "Atlas");
	fs.mkdirSync(repo);
	execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q"], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
	git(repo, "remote", "add", "origin", "https://github.com/Owner/Atlas.git");
	fs.writeFileSync(path.join(repo, "README.md"), "# repo\n");
	git(repo, "add", "--", "README.md");
	git(repo, "commit", "-qm", "init");
	const cwd = fs.realpathSync(repo); // macOS: /var -> /private/var, as git reports it
	const slug = projectId(cwd).replace(/-[0-9a-f]{8}$/, "");
	const name = `${slug}-${legacySha8("/elsewhere/Atlas")}`;
	const legacy = path.join(home, "projects", name);
	fs.mkdirSync(path.join(legacy, "notes"), { recursive: true });
	fs.writeFileSync(path.join(legacy, "rules.md"), serializeRules({ description: "Atlas", all: ["legacy rule"], coding: [], review: [] }));
	git(home, "add", "-A", "--", "projects");
	git(home, "commit", "-qm", "legacy per-checkout memory");
	assert.equal(fs.existsSync(path.join(legacy, "meta.json")), false);

	const h = harness(cwd, [xiegentMemory]);
	await h.sessionStart();
	const t1 = await h.turn("첫 요청입니다");
	const t2 = await h.turn("둘째 요청입니다");

	assert.equal(sectionOf(t2.event), sectionOf(t1.event), "memory sections are byte-identical");
	assert.doesNotMatch(sectionOf(t1.event), /unmerged legacy/, "the section carries no notice");
	const notice = noticeOf(t1.results);
	assert.ok(notice, "first turn returns the notice message");
	assert.equal(notice.display, false);
	assert.match(notice.content, new RegExp(`unmerged legacy dirs look like this project: ${name}`));
	assert.equal(noticeOf(t2.results), undefined, "second turn returns no notice message");
});

// --------------------------------------------------------------- R4-S1 failure notice

test("R4-S1: the failureNotice is a first-turn message only, and the section never changes", async () => {
	const home = freshStore();
	const cwd = tmpDir("xmem-stable-work-");
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "STABLE_BASE_LINE", cwd });
	const fail = (t, error) => JSON.stringify({ t, trigger: "reflection", proposals: [], applied: 0, error });
	fs.writeFileSync(
		path.join(path.dirname(home), "tidy-log.jsonl"),
		`${[fail("2026-11-05T14:03:03.109Z", "boom one"), fail("2026-11-06T14:03:03.109Z", "boom two")].join("\n")}\n`,
	);

	const h = harness(cwd, [xiegentMemory]);
	await h.sessionStart();
	assert.equal(h.notes.length, 1, "the user is warned once at session_start");
	assert.equal(h.notes[0].level, "warning");

	const t1 = await h.turn("첫 요청입니다");
	const t2 = await h.turn("둘째 요청입니다");
	assert.match(sectionOf(t1.event), /STABLE_BASE_LINE/);
	assert.equal(sectionOf(t2.event), sectionOf(t1.event), "memory sections are byte-identical");
	assert.doesNotMatch(sectionOf(t1.event), /tidy failed/, "the section carries no failure notice");
	const notice = noticeOf(t1.results);
	assert.ok(notice, "first turn returns the notice message");
	assert.match(notice.content, /xiegent-memory: tidy failed 2 time\(s\) in a row/);
	assert.equal(notice.content, h.notes[0].msg);
	assert.equal(noticeOf(t2.results), undefined, "second turn returns no notice message");
	assert.equal(h.notes.length, 1, "still exactly one user notify");
});

// --------------------------------------------------------------- R4-S2 retro

test("R4-S2: retro returns messages only (no systemPrompt key), sections equal", async () => {
	const home = freshStore();
	const cwd = tmpDir("xmem-stable-work-");
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "STABLE_BASE_LINE", cwd });

	const h = harness(cwd, [xiegentMemory, xiegentRetro]);
	await h.sessionStart();
	// Turn 1: retro-pointed. Turn 2: short answer.
	const t1 = await h.turn("또 실패했어. 이 문제를 제대로 고쳐줘");
	const t2 = await h.turn("네");

	for (const [label, turn] of [["turn 1", t1], ["turn 2", t2]]) {
		// results[0] is memory; [1] retro must never carry a systemPrompt key.
		for (const r of turn.results[1]) {
			if (r === undefined) continue;
			assert.ok(!("systemPrompt" in r), `${label}: no systemPrompt key in ${JSON.stringify(Object.keys(r))}`);
		}
	}
	const kinds1 = t1.results.flat().map((r) => r?.message?.customType).filter(Boolean);
	assert.ok(kinds1.includes("xiegent-retro"), `turn 1 has the retro message: ${kinds1}`);
	const kinds2 = t2.results.flat().map((r) => r?.message?.customType).filter(Boolean);
	assert.deepEqual(kinds2, [], "turn 2 has no injected messages");
	assert.equal(sectionOf(t2.event), sectionOf(t1.event), "memory sections are byte-identical");
	assert.match(sectionOf(t1.event), /STABLE_BASE_LINE/);
});

// --------------------------------------------------------------- R4-S3 tidy refresh

test("R4-S3: a successful tidy between turns refreshes only the child role caches", SLOW, async () => {
	const home = freshStore();
	const cwd = tmpDir("xmem-stable-work-");
	for (const line of ["TIDY_OLD_LINE", "filler rule one", "filler rule two", "filler rule three"]) {
		await applyWrite(home, { scope: "global", target: "rules:coding", action: "add", text: line, cwd });
	}

	// Fake tidy child: piInvocation runs process.argv[1]; it answers one replace proposal.
	const childDir = tmpDir("xmem-stable-child-");
	const child = path.join(childDir, "fake-tidy-child.mjs");
	fs.writeFileSync(
		child,
		`let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (buf += d));
process.stdin.on("end", () => {
	const proposals = [{ scope: "global", target: "rules:coding", action: "replace", old: "TIDY_OLD_LINE", text: "TIDY_NEW_LINE", reason: "rename the line" }];
	const message = { role: "assistant", content: [{ type: "text", text: JSON.stringify(proposals) }], stopReason: "stop" };
	process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");
});
`,
	);

	const h = harness(cwd, [xiegentMemory]);
	await h.sessionStart();
	const t1 = await h.turn("첫 요청입니다");
	assert.match(sectionOf(t1.event), /TIDY_OLD_LINE/);
	assert.match(globalThis[BRIDGE_KEY].forRole("backend"), /TIDY_OLD_LINE/);

	const savedArgv1 = process.argv[1];
	process.argv[1] = child; // runTidyModel spawns process.execPath with process.argv[1]
	try {
		const memoryCommand = h.parts[0].commands.get("memory");
		assert.ok(memoryCommand, "the /memory command is registered");
		await memoryCommand.handler("tidy", h.ctx);
	} finally {
		process.argv[1] = savedArgv1;
	}
	assert.ok(h.notes.some((n) => /memory tidy: archived 0 notes, merged 1 rules/.test(n.msg)), `tidy applied: ${JSON.stringify(h.notes)}`);

	const t2 = await h.turn("둘째 요청입니다");
	// Reverting R4-1b (rebuild on tidy) makes the turn-2 section carry TIDY_NEW_LINE and fails this.
	assert.equal(sectionOf(t2.event), sectionOf(t1.event), "the lead section is unchanged by the tidy");
	assert.match(globalThis[BRIDGE_KEY].forRole("backend"), /TIDY_NEW_LINE/, "children see the tidied rules");
	assert.doesNotMatch(globalThis[BRIDGE_KEY].forRole("backend"), /TIDY_OLD_LINE/);
});

// --------------------------------------------------------------- lead memory pin

const PIN_KEY = Symbol.for("xiegent.memory.leadPin.v1");
afterEach(() => {
	delete globalThis[PIN_KEY];
});

/** A one-factory harness whose session id comes from `id` (a value, or a function to throw). */
function pinned(cwd, id) {
	const h = harness(cwd, [xiegentMemory]);
	if (id !== undefined) h.ctx.sessionManager.getSessionId = typeof id === "function" ? id : () => id;
	return h;
}

/** Turn 1 in session s1 with PIN_OLD_LINE, then the store gains PIN_NEW_LINE. */
async function pinSetup() {
	const home = freshStore();
	const cwd = tmpDir("xmem-pin-work-");
	delete globalThis[PIN_KEY];
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "PIN_OLD_LINE", cwd });
	const first = pinned(cwd, "s1");
	const t1 = await first.turn("첫 요청");
	assert.match(sectionOf(t1.event), /PIN_OLD_LINE/);
	await applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "PIN_NEW_LINE", cwd });
	return { cwd, text: sectionOf(t1.event), first };
}

test("pin: a reloaded extension in the same session keeps the first memory text", async () => {
	const { cwd, text } = await pinSetup();
	const t2 = await pinned(cwd, "s1").turn("둘째 요청"); // second factory call = reload
	assert.equal(sectionOf(t2.event), text);
	assert.doesNotMatch(sectionOf(t2.event), /PIN_NEW_LINE/);
});

test("pin: session_compact, another session id, another cwd and /memory reload take the new text", async () => {
	let s = await pinSetup();
	const compacted = pinned(s.cwd, "s1");
	await compacted.fire(compacted.parts[0], "session_compact", { type: "session_compact" });
	assert.match(sectionOf((await compacted.turn("x")).event), /PIN_NEW_LINE/);

	s = await pinSetup();
	assert.match(sectionOf((await pinned(s.cwd, "s2").turn("x")).event), /PIN_NEW_LINE/);

	s = await pinSetup();
	assert.match(sectionOf((await pinned(tmpDir("xmem-pin-other-"), "s1").turn("x")).event), /PIN_NEW_LINE/);

	s = await pinSetup();
	const h = pinned(s.cwd, "s1");
	await h.parts[0].commands.get("memory").handler("reload", h.ctx);
	assert.match(sectionOf((await h.turn("x")).event), /PIN_NEW_LINE/);
	assert.equal(globalThis[PIN_KEY].text, sectionOf((await h.turn("y")).event), "reload re-pins the new text");
});

test("pin: a compaction between turns, which sends no session_compact, takes the new text once", async () => {
	const { cwd, first } = await pinSetup();
	const branch = () => [{ type: "compaction", id: "c1", summary: "s", firstKeptEntryId: "c1" }];
	first.ctx.sessionManager.getBranch = branch;
	const text = sectionOf((await first.turn("x")).event);
	assert.match(text, /PIN_NEW_LINE/);
	await applyWrite(process.env.XIEGENT_MEMORY_HOME, { scope: "global", target: "rules:all", action: "add", text: "PIN_LATER_LINE", cwd });
	const reloaded = pinned(cwd, "s1");
	reloaded.ctx.sessionManager.getBranch = branch;
	assert.equal(sectionOf((await reloaded.turn("y")).event), text, "the same compaction keeps its text across a reload");
});

test("pin: changing only the session id in a running extension reads the new rules", async () => {
	const { first } = await pinSetup();
	first.ctx.sessionManager.getSessionId = () => "s2";
	assert.match(sectionOf((await first.turn("새 세션")).event), /PIN_NEW_LINE/);
});

test("pin: without a usable session id nothing is pinned", async () => {
	for (const id of [undefined, "", () => { throw new Error("boom"); }]) {
		const { cwd } = await pinSetup();
		delete globalThis[PIN_KEY];
		const t = await pinned(cwd, id).turn("x");
		assert.match(sectionOf(t.event), /PIN_NEW_LINE/);
		assert.equal(globalThis[PIN_KEY], undefined);
	}
});

// --------------------------------------------------------------- memory version without git

test("start: the children's memory version is HEAD read from .git without `git rev-parse HEAD`: loose, packed, detached, worktree", async (t) => {
	const home = freshStore();
	const cwd = tmpDir("xmem-ver-work-");
	await applyWrite(home, { scope: "global", target: "rules:coding", action: "add", text: "VERSION_LINE", cwd });
	const trace = path.join(tmpDir("xmem-ver-trace-"), "git-trace.log");
	t.after(() => delete process.env.GIT_TRACE);
	/** A new session's first turn, as the lead and an Orca worker both run it; then the version a child gets. */
	const versionAtStart = async () => {
		fs.writeFileSync(trace, "");
		process.env.GIT_TRACE = trace;
		const h = harness(cwd, [xiegentMemory]);
		await h.sessionStart();
		const { event } = await h.turn("첫 요청");
		const version = globalThis[BRIDGE_KEY].versionForRole("backend");
		delete process.env.GIT_TRACE;
		assert.match(sectionOf(event), /VERSION_LINE/);
		const headSpawns = fs.readFileSync(trace, "utf8").split("\n").filter((l) => /\brev-parse\b.*\bHEAD\b/.test(l));
		assert.deepEqual(headSpawns, [], "no git rev-parse HEAD at start");
		return version;
	};
	const head = () => git(process.env.XIEGENT_MEMORY_HOME, "rev-parse", "HEAD").slice(0, 7);

	assert.equal(await versionAtStart(), head(), "loose ref");
	git(home, "pack-refs", "--all");
	assert.equal(fs.existsSync(path.join(home, ".git", git(home, "symbolic-ref", "HEAD"))), false, "the branch ref is only in packed-refs");
	assert.equal(await versionAtStart(), head(), "packed ref");
	git(home, "checkout", "-q", "--detach");
	git(home, "commit", "-q", "--allow-empty", "-m", "detached");
	assert.equal(await versionAtStart(), head(), "detached HEAD");

	const worktree = path.join(tmpDir("xmem-ver-wt-"), "memory");
	git(home, "worktree", "add", "-q", "-b", "wt", worktree);
	git(worktree, "commit", "-q", "--allow-empty", "-m", "in the worktree");
	process.env.XIEGENT_MEMORY_HOME = worktree;
	assert.equal(fs.statSync(path.join(worktree, ".git")).isFile(), true);
	assert.notEqual(head(), git(home, "rev-parse", "HEAD").slice(0, 7));
	assert.equal(await versionAtStart(), head(), "worktree");
});
