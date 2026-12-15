// Extension groups (extensions/{xiegent-guard,xiegent-review,xiegent-ux,xiegent-memory} + extensions/shared/group.ts):
// package.json points at ten entries, each group entry must register exactly what its subs registered one by
// one, and a throwing sub must not take the group down. Everything runs through the real factories with a fake
// pi API; no module is stubbed.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { tmpDir } from "./tmp.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// The subs are lead-only: several of them return early when PI_TASK_DEPTH >= 1 (child task) and some honour
// XIEGENT_*=off. A lead session is the case under test, so the process environment is cleared for it and
// restored afterwards. There is no injection point for this: the factories read process.env themselves.
const SAVED_ENV = new Map();
for (const key of Object.keys(process.env)) {
	if (/^(PI_TASK_|XIEGENT_|ORCA_)/.test(key)) {
		SAVED_ENV.set(key, process.env[key]);
		delete process.env[key];
	}
}
after(() => {
	for (const key of Object.keys(process.env)) {
		if (key.startsWith("ORCA_") && !SAVED_ENV.has(key)) delete process.env[key];
	}
	for (const [key, value] of SAVED_ENV) process.env[key] = value;
	delete process.env.XIEGENT_PARALLEL_GATE;
	if (SAVED_ENV.has("XIEGENT_PARALLEL_GATE")) process.env.XIEGENT_PARALLEL_GATE = SAVED_ENV.get("XIEGENT_PARALLEL_GATE");
});

const GROUPS = {
	"xiegent-review/index.ts": ["redact/index.ts", "jev/index.ts", "warden/index.ts", "lead-429/index.ts", "replycheck/index.ts", "continue/index.ts", "completion-gate/index.ts"],
	"xiegent-memory/group.ts": ["recall-carry.ts", "index.ts", "retro/index.ts", "skilldraft/index.ts"],
	"xiegent-ux/index.ts": ["language/index.ts", "visual/index.ts", "clarify/index.ts", "question-hub/index.ts", "notify/index.ts", "bg/index.ts", "handoff/index.ts", "git-lifecycle/index.ts", "thinking-pin/index.ts", "colab-status/index.ts", "model-notes/index.ts", "three-tier/index.ts", "agy-spec/index.ts", "portable-env/index.ts", "env-sync/index.ts", "auto-reload/index.ts", "skill-commands/index.ts", "cache-warm-identity/index.ts", "skill-dedupe/index.ts"],
	"xiegent-guard/index.ts": ["noninteractive/index.ts", "longcall/index.ts", "gate/index.ts", "reads/index.ts", "design-gate/index.ts", "guardrails/index.ts", "write-guard/index.ts"],
};

/** A pi API that only records registrations, enough for every sub of these groups. */
function fakePi() {
	const tools = new Map();
	const commands = new Map();
	const providers = new Map();
	const handlers = new Map(), events = [];
	const api = {
		on: (event, handler) => {
			events.push(event);
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerTool: (tool) => void tools.set(tool.name, tool),
		registerCommand: (name, options) => void commands.set(name, options),
		registerProvider: (name, config) => void providers.set(name, config),
		registerMessageRenderer: () => {},
		registerFlag: () => {},
		registerShortcut: () => {},
		sendMessage: async () => {},
		sendUserMessage: () => {},
	};
	return { api, tools, commands, providers, handlers, events };
}

/** Handler counts per event, the shape the group and its subs must agree on. */
const countsByEvent = (handlers) =>
	Object.fromEntries([...handlers].map(([event, list]) => [event, list.length]).sort(([a], [b]) => a.localeCompare(b)));

const names = (map) => [...map.keys()].sort();

/** Load one extension file by its path under extensions/ (e.g. "xiegent-guard/index.ts"). */
async function load(relPath) {
	const mod = await import(new URL(`../extensions/${relPath}`, import.meta.url).href);
	const pi = fakePi();
	await mod.default(pi.api);
	return pi;
}

test("package.json registers exactly ten extension entries whose files exist with this exact case", () => {
	const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
	const entries = pkg.pi.extensions;
	assert.equal(entries.length, 10, `pi.extensions has ${entries.length} entries: ${entries.join(", ")}`);
	assert.deepEqual(entries, [
		"./extensions/xiegent-task/index.ts",
		"./extensions/xiegent-review/index.ts",
		"./extensions/xiegent-memory/group.ts",
		"./extensions/xiegent-ux/index.ts",
		"./extensions/xiegent-guard/index.ts",
		"./extensions/xiegent-checkpoint/index.ts",
		"./extensions/orca-agent-status.ts",
		"./extensions/orca-prefill.ts",
		"./extensions/orca-titlebar-spinner.ts",
		"./extensions/role-model-recommend.ts",
	]);

	// Telegram skill menu lives only in its local optional package manifest, never in root or config/packages.json.
	assert.ok(!entries.some((e) => e.includes("telegram")), "telegram must not be in root pi.extensions");
	const stdPackages = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "packages.json"), "utf8"));
	assert.ok(
		!(stdPackages.packages ?? []).some((p) => String(typeof p === "string" ? p : p?.source ?? "").includes("telegram")),
		"telegram must not be in config/packages.json",
	);
	const tgManifestPath = path.join(ROOT, "extensions", "telegram-skill-menu", "package.json");
	const tgPkg = JSON.parse(fs.readFileSync(tgManifestPath, "utf8"));
	assert.deepEqual(tgPkg, {
		name: "xiegent-telegram-skill-menu",
		private: true,
		type: "module",
		pi: { extensions: ["./telegram-skill-menu.ts"] },
	});

	// CI runs on macOS, whose file systems fold case: "index.TS" would resolve there and not on Linux.
	// Every segment must appear verbatim in its directory's readdir.
	const missing = [];
	const verifyExactCase = (baseDir, relEntry) => {
		const segments = relEntry.replace(/^\.\//, "").split("/");
		let dir = baseDir;
		let ok = segments.length > 0;
		for (let i = 0; i < segments.length && ok; i++) {
			const last = i === segments.length - 1;
			const listing = fs.readdirSync(dir);
			if (!listing.includes(segments[i])) {
				ok = false;
				missing.push(`${relEntry}: "${segments[i]}" is not in ${path.relative(ROOT, dir) || "."} (found: ${listing.slice(0, 6).join(", ")})`);
				break;
			}
			const next = path.join(dir, segments[i]);
			if (last) ok = fs.statSync(next).isFile();
			else dir = next;
		}
		if (!ok && !missing.some((line) => line.startsWith(relEntry))) missing.push(`${relEntry}: not a file`);
	};
	for (const entry of entries) verifyExactCase(ROOT, entry);
	verifyExactCase(path.join(ROOT, "extensions", "telegram-skill-menu"), "./telegram-skill-menu.ts");
	assert.deepEqual(missing, [], missing.join("\n"));
});

function writeOrcaFixture(dir) {
	const win = process.platform === "win32";
	const bin = path.join(dir, win ? "orca.cmd" : "orca");
	fs.writeFileSync(bin, win ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	return bin;
}

test("Orca entries activate only in an Orca lead session with Orca installed (R2.2)", async () => {
	const orcaEntries = ["orca-agent-status.ts", "orca-prefill.ts", "orca-titlebar-spinner.ts"];
	const dir = tmpDir("xg-orca-");
	try {
		const bin = writeOrcaFixture(dir);
		process.env.XIEGENT_ORCA_BIN = bin;
		for (const rel of orcaEntries) {
			const outside = await load(rel);
			assert.equal(outside.tools.size, 0, `${rel}: no tools outside Orca`);
			assert.equal(outside.commands.size, 0, `${rel}: no commands outside Orca`);
			assert.equal(outside.handlers.size, 0, `${rel}: no handlers outside Orca`);
		}
		assert.equal(process.env.ORCA_PI_STATUS_OWNED, undefined, "no status env side effect outside Orca");
		assert.equal(process.env.ORCA_PI_TITLE_MARKER_OWNED, undefined, "no title marker env side effect outside Orca");

		process.env.ORCA_PANE_KEY = "test-orca-lead-pane";
		process.env.XIEGENT_ORCA_BIN = "";
		for (const rel of orcaEntries) {
			assert.equal((await load(rel)).handlers.size, 0, `${rel}: no handlers without Orca installed`);
		}

		process.env.XIEGENT_ORCA_BIN = bin;
		for (const rel of orcaEntries) {
			const inside = await load(rel);
			assert.ok(inside.handlers.size > 0, `${rel}: must register handlers in an Orca lead session`);
		}
	} finally {
		const owners = globalThis[Symbol.for("orca.pi.titlebar.owners")];
		if (owners instanceof Map) {
			owners.get("test-orca-lead-pane")?.();
			owners.delete("test-orca-lead-pane");
		}
		delete process.env.ORCA_PANE_KEY;
		delete process.env.ORCA_PI_STATUS_OWNED;
		delete process.env.ORCA_PI_TITLE_MARKER_OWNED;
		delete process.env.XIEGENT_ORCA_BIN;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("Orca status registers without a pane key in a structured lead session, but not in a child (R2.2)", async () => {
	const dir = tmpDir("xg-orca-");
	try {
		process.env.ORCA_STRUCTURED_SESSION = "1";
		process.env.XIEGENT_ORCA_BIN = "";
		assert.equal((await load("orca-agent-status.ts")).handlers.size, 0, "no structured-session handlers without Orca installed");

		process.env.XIEGENT_ORCA_BIN = writeOrcaFixture(dir);
		process.env.PI_TASK_DEPTH = "1";
		const child = await load("orca-agent-status.ts");
		assert.equal(child.tools.size, 0);
		assert.equal(child.commands.size, 0);
		assert.equal(child.handlers.size, 0);
		assert.equal(process.env.ORCA_PI_STATUS_OWNED, undefined);

		delete process.env.PI_TASK_DEPTH;
		const lead = await load("orca-agent-status.ts");
		assert.ok(lead.handlers.has("session_start"));
	} finally {
		delete process.env.PI_TASK_DEPTH;
		delete process.env.ORCA_STRUCTURED_SESSION;
		delete process.env.ORCA_PI_STATUS_OWNED;
		delete process.env.XIEGENT_ORCA_BIN;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

for (const [groupName, subs] of Object.entries(GROUPS)) {
	test(`${groupName} registers the same tools, commands and per-event handlers as its subs loaded one by one`, async () => {
		const groupDir = groupName.split("/")[0];
		const together = await load(groupName);
		const separate = fakePi();
		for (const sub of subs) {
			const mod = await import(new URL(`../extensions/${groupDir}/${sub}`, import.meta.url).href);
			await mod.default(separate.api);
		}
		assert.deepEqual(names(together.tools), names(separate.tools));
		assert.deepEqual(names(together.commands), names(separate.commands));
		if (groupName === "xiegent-ux/index.ts") assert.equal(names(together.commands).filter((name) => name === "worktrees").length, 1);
		assert.deepEqual(names(together.providers), names(separate.providers));
		assert.deepEqual(countsByEvent(together.handlers), countsByEvent(separate.handlers));
		if (groupName === "xiegent-review/index.ts") {
			assert.notDeepEqual((await load(`${groupDir}/lead-429/index.ts`)).events, (await load(`${groupDir}/replycheck/index.ts`)).events);
			assert.deepEqual(together.events, separate.events, "review handlers must run in sub registration order");
		}
		// A group of 5 subs really did load: an empty registration on both sides would pass the comparisons above.
		assert.ok(together.tools.size + together.commands.size + together.handlers.size > 0, "the group registered nothing");
	});
}

test("a long lead 429 with open todos warns once and claims without a follow-up", async t => {
	const { registerWakeSource, WAKE_STATE_KEY } = await import("../extensions/shared/wake-state.ts");
	const { claimFollowup, FOLLOWUP_CLAIM_KEY } = await import("../extensions/shared/followup-claim.ts");
	for (const key of [WAKE_STATE_KEY, FOLLOWUP_CLAIM_KEY, Symbol.for("xiegent.lead429.v1")]) {
		const saved = globalThis[key];
		delete globalThis[key];
		t.after(() => { if (saved === undefined) delete globalThis[key]; else globalThis[key] = saved; });
	}
	registerWakeSource("task", () => 0);
	registerWakeSource("bg", () => 0);
	const { api, handlers } = await load("xiegent-review/index.ts");
	const sent = [], notices = [];
	api.sendMessage = api.sendUserMessage = (...args) => sent.push(args);
	const branch = [{ role: "user", content: "시험 작성해줘" }, { role: "toolResult", toolName: "todo", isError: false,
		details: { action: "update", tasks: [{ id: 1, subject: "시험 작성", status: "pending" }] } },
		{ role: "assistant", stopReason: "error", errorMessage: "429", retryAfterMs: 86325000, provider: "p", model: "m" }];
	const ctx = { model: { provider: "p", id: "m" }, ui: { notify: (...args) => notices.push(args) },
		sessionManager: { getLeafId: () => "429-group", getBranch: () => branch } };
	for (const handle of handlers.get("agent_settled")) await handle({}, ctx);
	assert.deepEqual(sent, []);
	assert.deepEqual(notices.map(([, level]) => level), ["warning"]);
	assert.equal(claimFollowup("429-group", "continue"), false);
});

test("runGroup keeps loading after a sub throws, resolves, and reports the failure on session_start", async () => {
	const { runGroup } = await import(new URL("../extensions/shared/group.ts", import.meta.url).href);
	const pi = fakePi();
	const loaded = [];
	const errors = [];
	const realError = console.error;
	console.error = (...args) => void errors.push(args.join(" "));
	let settled;
	try {
		settled = await runGroup(pi.api, "xiegent-test", [
			["first", () => void loaded.push("first")],
			[
				"broken",
				() => {
					throw new Error("sub blew up");
				},
			],
			["last", () => void loaded.push("last")],
		]);
	} finally {
		console.error = realError;
	}

	// runGroup resolved (no rethrow) and the subs on both sides of the failure still ran.
	assert.equal(settled, undefined);
	assert.deepEqual(loaded, ["first", "last"]);
	assert.equal(pi.api !== undefined, true);
	// The failure reached stderr immediately, before any session exists.
	assert.equal(errors.length, 1, `console.error calls: ${errors.join(" | ")}`);
	assert.match(errors[0], /xiegent-test/);
	assert.match(errors[0], /broken/);
	assert.match(errors[0], /sub blew up/);

	// ...and it is surfaced once the UI is up: a session_start handler notifies every failure.
	const onStart = pi.handlers.get("session_start") ?? [];
	assert.equal(onStart.length, 1, "runGroup registers exactly one session_start notice");
	const notified = [];
	await onStart[0]({ type: "session_start" }, { ui: { notify: (line, level) => void notified.push([line, level]) } });
	assert.equal(notified.length, 1, JSON.stringify(notified));
	assert.equal(notified[0][1], "error");
	assert.match(notified[0][0], /xiegent-test: broken failed to load: sub blew up/);

	// A group where nothing failed registers no notice at all.
	const clean = fakePi();
	await runGroup(clean.api, "xiegent-test", [["ok", () => {}]]);
	assert.equal(clean.handlers.get("session_start"), undefined);
});

test("XIEGENT_PARALLEL_GATE=off drops parallel_plan from the guard group while the reads guard still registers", async () => {
	try {
		const guardOn = await load("xiegent-guard/index.ts");
		process.env.XIEGENT_PARALLEL_GATE = "off";
		const guardOff = await load("xiegent-guard/index.ts");

		assert.deepEqual(names(guardOn.tools), ["parallel_plan"]);
		assert.deepEqual(names(guardOff.tools), [], "the gate sub registered no tool when switched off");
		// Only the gate sub's own three handlers went away; the other four subs registered as before.
		const on = countsByEvent(guardOn.handlers);
		const off = countsByEvent(guardOff.handlers);
		const dropped = {};
		for (const event of new Set([...Object.keys(on), ...Object.keys(off)])) {
			const delta = (on[event] ?? 0) - (off[event] ?? 0);
			if (delta !== 0) dropped[event] = delta;
		}
		assert.deepEqual(dropped, { before_agent_start: 1, tool_call: 1, tool_result: 1 });
	} finally {
		delete process.env.XIEGENT_PARALLEL_GATE;
	}

	// The reads guard is what makes the difference observable, so prove it still runs: an unread required
	// file stops an edit, and dropping the requirement lets the same edit through.
	const root = tmpDir("xg-group-");
	try {
		const required = path.join(root, "MUST-READ.md");
		fs.writeFileSync(required, "line one\nline two\n");
		const event = { toolName: "write", toolCallId: "1", input: { path: path.join(root, "out.txt"), content: "x" } };

		process.env.XIEGENT_PARALLEL_GATE = "off";
		process.env.PI_TASK_MUST_READ = JSON.stringify([required]);
		const guard = await load("xiegent-guard/index.ts");
		const blocked = [];
		for (const handler of guard.handlers.get("tool_call") ?? []) {
			const result = await handler(event, { cwd: root });
			if (result?.block) blocked.push(result.reason);
		}
		assert.equal(blocked.length, 1, `block reasons: ${JSON.stringify(blocked)}`);
		assert.match(blocked[0], /MUST-READ\.md/);

		delete process.env.PI_TASK_MUST_READ;
		const free = await load("xiegent-guard/index.ts");
		const stillBlocked = [];
		for (const handler of free.handlers.get("tool_call") ?? []) {
			const result = await handler(event, { cwd: root });
			if (result?.block) stillBlocked.push(result.reason);
		}
		assert.deepEqual(stillBlocked, [], `with no required reads nothing blocks: ${JSON.stringify(stillBlocked)}`);
	} finally {
		delete process.env.PI_TASK_MUST_READ;
		delete process.env.XIEGENT_PARALLEL_GATE;
	}
});
