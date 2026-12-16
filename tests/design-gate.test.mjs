// Tests for extensions/xiegent-guard/design-gate/gate.ts + index.ts (contract in task).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
	DEFAULTS,
	answerFromAskUser,
	blockReason,
	decodeApproval,
	encodeApproval,
	ENV_KEY,
	globToRegExp,
	isDesignPath,
	isProtectedPath,
	loadConfig,
	parseApproval,
} from "../extensions/xiegent-guard/design-gate/gate.ts";
import registerGate from "../extensions/xiegent-guard/design-gate/index.ts";
import { isProtectedFileIdentity } from "../extensions/xiegent-guard/design-gate/gate.ts";

const PATHS = [
	"lib/presentation/views/**",
	"lib/presentation/widgets/**",
	"lib/theme/**",
];
const NOW = 1_700_000_000_000;

const ENV_KEYS = [
	"XIEGENT_DESIGN_APPROVAL",
	"PI_TASK_DEPTH",
	"XIEGENT_DESIGN_GATE",
	"HOME",
];
let savedEnv = {};
beforeEach(() => {
	savedEnv = {};
	for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
});
afterEach(() => {
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
});

/** Fresh project root with .pi/design-gate.json; HOME isolated to a fresh dir. */
function setup(configJson = { paths: PATHS }) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "dg-root-"));
	fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
	fs.writeFileSync(
		path.join(root, ".pi", "design-gate.json"),
		JSON.stringify(configJson),
	);
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "dg-home-"));
	process.env.HOME = home;
	delete process.env.XIEGENT_DESIGN_GATE;
	delete process.env.PI_TASK_DEPTH;
	delete process.env.XIEGENT_DESIGN_APPROVAL;
	return { root, home };
}

/** Temp root with no .pi/design-gate.json (protected paths are still gated). */
function setupBare() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "dg-bare-"));
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "dg-home-"));
	process.env.HOME = home;
	delete process.env.XIEGENT_DESIGN_GATE;
	delete process.env.PI_TASK_DEPTH;
	delete process.env.XIEGENT_DESIGN_APPROVAL;
	return { root, home };
}

const baseConfig = () => ({ paths: PATHS });

function collectHandlers() {
	const handlers = {};
	registerGate({ on: (name, fn) => (handlers[name] = fn) });
	return handlers;
}

const designEdit = (handlers, root) =>
	handlers.tool_call(
		{ toolName: "edit", input: { path: "lib/presentation/views/home.dart" } },
		{ cwd: root },
	);

/** A valid env approval value (encoded), expiring in one hour. */
function validEnvValue(now = Date.now()) {
	return encodeApproval({
		kind: "approve",
		at: now,
		expiresAt: now + 3600_000,
		text: "디자인 승인",
	});
}

function expiredEnvValue(now = Date.now()) {
	return encodeApproval({
		kind: "approve",
		at: now - 7200_000,
		expiresAt: now - 1000,
		text: "디자인 승인",
	});
}

// ---------- DEFAULTS ----------

test("DEFAULTS carries the documented phrases, ttls and figma page", () => {
	assert.equal(DEFAULTS.approvePhrase, "디자인 승인");
	assert.equal(DEFAULTS.skipPhrase, "디자인 생략");
	assert.equal(DEFAULTS.ttlHours, 6);
	assert.equal(DEFAULTS.skipTtlHours, 1);
	assert.equal(DEFAULTS.figmaPage, "Design proposals");
});

// ---------- globToRegExp / isDesignPath ----------

test("isDesignPath matches configured view, nested widget and theme files", () => {
	const cfg = baseConfig();
	assert.equal(isDesignPath(cfg, "lib/presentation/views/home.dart"), true);
	assert.equal(
		isDesignPath(cfg, "lib/presentation/widgets/buttons/primary.dart"),
		true,
	);
	assert.equal(isDesignPath(cfg, "lib/theme/app_colors.dart"), true);
});

test("isDesignPath rejects viewmodels, test files and dotdot paths", () => {
	const cfg = baseConfig();
	assert.equal(isDesignPath(cfg, "lib/presentation/viewmodels/x.dart"), false);
	assert.equal(isDesignPath(cfg, "test/home_test.dart"), false);
	assert.equal(isDesignPath(cfg, "../x"), false);
	assert.equal(isDesignPath(cfg, "../../etc/passwd"), false);
});

test("isDesignPath: exclude wins over paths", () => {
	const cfg = { paths: PATHS, exclude: ["lib/theme/**"] };
	assert.equal(isDesignPath(cfg, "lib/theme/app_colors.dart"), false);
	assert.equal(isDesignPath(cfg, "lib/presentation/views/home.dart"), true);
});

test("globToRegExp: ** crosses segments, * stays in one, ? is one char, anchored", () => {
	assert.ok(globToRegExp("src/**").test("src/a/b.ts"));
	assert.ok(globToRegExp("src/*.ts").test("src/a.ts"));
	assert.ok(!globToRegExp("src/*.ts").test("src/sub/a.ts"));
	assert.ok(globToRegExp("file.??.ts").test("file.ab.ts"));
	assert.ok(!globToRegExp("file.??.ts").test("file.a.ts"));
	assert.ok(!globToRegExp("src/*.ts").test("xsrc/a.ts"));
});

// ---------- loadConfig ----------

test("loadConfig finds the config from a nested subdirectory", () => {
	const { root } = setup();
	const nested = path.join(root, "a", "b");
	fs.mkdirSync(nested, { recursive: true });
	const found = loadConfig(nested);
	assert.ok(found);
	assert.equal(found.root, root);
	assert.deepEqual(found.config.paths, PATHS);
});

test("loadConfig is undefined without config, with invalid JSON, or empty paths", () => {
	const bare = fs.mkdtempSync(path.join(os.tmpdir(), "dg-bare-"));
	assert.equal(loadConfig(bare), undefined);
	assert.equal(loadConfig(path.join(bare, "sub", "deep")), undefined);

	const badRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dg-bad-"));
	fs.mkdirSync(path.join(badRoot, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(badRoot, ".pi", "design-gate.json"), "{oops");
	assert.equal(loadConfig(badRoot), undefined);

	for (const json of [{ paths: [] }, {}, { paths: "lib/**" }]) {
		const { root } = setup(json);
		assert.equal(loadConfig(root), undefined, JSON.stringify(json));
	}
});

// ---------- parseApproval ----------

test("parseApproval approves whitespace-insensitive phrases with a 6h ttl", () => {
	const cfg = baseConfig();
	for (const text of ["디자인 승인", "디자인승인해요", "ok 디자인  승인 가자"]) {
		const a = parseApproval(text, cfg, NOW);
		assert.ok(a, text);
		assert.equal(a.kind, "approve");
		assert.equal(a.at, NOW);
		assert.equal(a.expiresAt, NOW + 6 * 3600e3);
	}
	const exact = parseApproval("디자인 승인", cfg, NOW);
	assert.equal(exact.text, "디자인 승인");
});

test("parseApproval: a bare 승인 and unrelated text are not approvals", () => {
	const cfg = baseConfig();
	assert.equal(parseApproval("승인", cfg, NOW), undefined);
	assert.equal(parseApproval("진행해", cfg, NOW), undefined);
});

test("parseApproval: skip phrase gives a 1h skip", () => {
	const a = parseApproval("디자인 생략", baseConfig(), NOW);
	assert.ok(a);
	assert.equal(a.kind, "skip");
	assert.equal(a.at, NOW);
	assert.equal(a.expiresAt, NOW + 1 * 3600e3);
});

test("parseApproval respects custom phrases/ttl and truncates text to 200 chars", () => {
	const cfg = {
		...baseConfig(),
		approvePhrase: "가자",
		ttlHours: 2,
		skipPhrase: "쉬자",
		skipTtlHours: 3,
	};
	const a = parseApproval("좋아 가자!", cfg, NOW);
	assert.ok(a);
	assert.equal(a.kind, "approve");
	assert.equal(a.expiresAt, NOW + 2 * 3600e3);
	const s = parseApproval("이제 쉬자", cfg, NOW);
	assert.ok(s);
	assert.equal(s.kind, "skip");
	assert.equal(s.expiresAt, NOW + 3 * 3600e3);

	// A sentence break after the phrase: since the affirmative allow-list, words glued to the phrase are not an approval.
	const long = `디자인 승인. ${"가".repeat(300)}`;
	const t = parseApproval(long, baseConfig(), NOW);
	assert.ok(t);
	assert.equal(t.text.length, 200);
	assert.equal(t.text, long.slice(0, 200));
});

// ---------- ENV_KEY / encodeApproval / decodeApproval ----------

test("ENV_KEY is XIEGENT_DESIGN_APPROVAL", () => {
	assert.equal(ENV_KEY, "XIEGENT_DESIGN_APPROVAL");
});

test("encode/decode round trip preserves the approval", () => {
	const approval = {
		kind: "approve",
		at: NOW,
		expiresAt: NOW + 1000,
		text: "디자인 승인",
	};
	assert.deepEqual(decodeApproval(encodeApproval(approval), NOW), approval);
	const skip = {
		kind: "skip",
		at: NOW,
		expiresAt: NOW + 3600_000,
		text: "디자인 생략",
	};
	assert.deepEqual(decodeApproval(encodeApproval(skip), NOW), skip);
});

test("decode returns undefined for missing, corrupt, wrong-shape and expired values", () => {
	assert.equal(decodeApproval(undefined, NOW), undefined);
	assert.equal(decodeApproval("{bad", NOW), undefined);
	assert.equal(
		decodeApproval(JSON.stringify({ kind: "approve" }), NOW),
		undefined,
	);
	assert.equal(
		decodeApproval(
			JSON.stringify({ kind: "maybe", at: NOW, expiresAt: NOW + 1, text: "x" }),
			NOW,
		),
		undefined,
	);
	const expired = encodeApproval({
		kind: "approve",
		at: NOW - 2000,
		expiresAt: NOW - 1000,
		text: "디자인 승인",
	});
	assert.equal(decodeApproval(expired, NOW), undefined);
	assert.equal(decodeApproval(expired, NOW - 1000), undefined); // now >= expiresAt
});

// ---------- isProtectedPath / blockReason / answerFromAskUser ----------

test("isProtectedPath covers the config file and this extension's files", () => {
	assert.equal(isProtectedPath(".pi/design-gate.json"), true);
	assert.equal(isProtectedPath("extensions/xiegent-guard/design-gate/index.ts"), true);
	assert.equal(isProtectedPath("/abs/x/xiegent-guard/design-gate/gate.ts"), true);
	assert.equal(isProtectedPath("lib/a.dart"), false);
});

test("isProtectedPath covers the xiegent-guard group entry, which decides whether design-gate loads", () => {
	assert.equal(isProtectedPath("xiegent-guard/index.ts"), true);
	assert.equal(isProtectedPath("extensions/xiegent-guard/index.ts"), true);
	assert.equal(isProtectedPath("/abs/x/extensions/xiegent-guard/index.ts"), true);
	// Look-alikes stay editable.
	assert.equal(isProtectedPath("extensions/xiegent-guard/index.tsx"), false);
	assert.equal(isProtectedPath("extensions/not-xiegent-guard/index.ts"), false);
	assert.equal(isProtectedPath("extensions/xiegent-review/index.ts"), false);
});

test("isProtectedPath is case-insensitive (Windows / default macOS treat these as the same file)", () => {
	assert.equal(isProtectedPath(".PI/DESIGN-GATE.JSON"), true);
	assert.equal(isProtectedPath("X:/X/.Pi/Design-Gate.Json"), true);
	assert.equal(isProtectedPath("EXTENSIONS/XIEGENT-GUARD/INDEX.TS"), true);
	assert.equal(isProtectedPath("Extensions/XieGent-GuArd/Index.Ts"), true);
	assert.equal(isProtectedPath("extensions/XIEGENT-GUARD/DESIGN-GATE/GATE.TS"), true);
	// Look-alikes stay editable in any case too.
	assert.equal(isProtectedPath("EXTENSIONS/XIEGENT-GUARD/INDEX.TSX"), false);
	assert.equal(isProtectedPath("EXTENSIONS/NOT-XIEGENT-GUARD/INDEX.TS"), false);
	assert.equal(isProtectedPath("EXTENSIONS/XIEGENT-REVIEW/INDEX.TS"), false);
});

test("blockReason names the path, figma page and both phrases", () => {
	const reason = blockReason("lib/presentation/views/home.dart", {
		paths: PATHS,
	});
	assert.ok(reason.includes("lib/presentation/views/home.dart"));
	assert.ok(reason.includes("Design proposals"));
	assert.ok(reason.includes("디자인 승인"));
	assert.ok(reason.includes("디자인 생략"));
	assert.ok(reason.split("\n").some((line) => line.includes("Do not bypass")));
});

test("answerFromAskUser extracts text after the first prefix, trimmed", () => {
	assert.equal(answerFromAskUser("User answered: 디자인 승인"), "디자인 승인");
	assert.equal(answerFromAskUser("blah\nUser answered:   ok  "), "ok");
	assert.equal(answerFromAskUser("디자인 승인"), undefined);
});

// ---------- index wiring ----------

test("index registers input, tool_result and tool_call handlers", () => {
	const h = collectHandlers();
	assert.equal(typeof h.input, "function");
	assert.equal(typeof h.tool_result, "function");
	assert.equal(typeof h.tool_call, "function");
});

test("(a) factory at depth 0 clears a pre-set env approval; design edit blocked", async () => {
	const { root } = setup();
	process.env.XIEGENT_DESIGN_APPROVAL = validEnvValue();
	delete process.env.PI_TASK_DEPTH;
	const handlers = collectHandlers();
	assert.equal(process.env.XIEGENT_DESIGN_APPROVAL, undefined);
	const res = await designEdit(handlers, root);
	assert.ok(res);
	assert.equal(res.block, true);
	assert.ok(String(res.reason).includes("디자인 승인"));
	assert.ok(String(res.reason).includes("Do not bypass"));
});

test("(b) input '디자인 승인' sets the env and unlocks the design edit", async () => {
	const { root } = setup();
	const handlers = collectHandlers();
	await handlers.input(
		{ text: "디자인 승인", source: "interactive" },
		{ cwd: root },
	);
	assert.ok(process.env.XIEGENT_DESIGN_APPROVAL);
	assert.ok(decodeApproval(process.env.XIEGENT_DESIGN_APPROVAL, Date.now()));
	assert.equal(await designEdit(handlers, root), undefined);
});

test("(c) ask_user tool_result 'User answered: 디자인 승인' unlocks", async () => {
	const { root } = setup();
	const handlers = collectHandlers();
	await handlers.tool_result(
		{
			toolName: "ask_user",
			content: [{ type: "text", text: "User answered: 디자인 승인" }],
		},
		{ cwd: root },
	);
	assert.ok(decodeApproval(process.env.XIEGENT_DESIGN_APPROVAL, Date.now()));
	assert.equal(await designEdit(handlers, root), undefined);
});

test("(d) depth 1: factory keeps the env; inherited approval allows, missing blocks, input ignored", async () => {
	const { root } = setup();
	process.env.PI_TASK_DEPTH = "1";
	process.env.XIEGENT_DESIGN_APPROVAL = validEnvValue();
	const handlers = collectHandlers();
	assert.ok(process.env.XIEGENT_DESIGN_APPROVAL);
	assert.equal(await designEdit(handlers, root), undefined);

	delete process.env.XIEGENT_DESIGN_APPROVAL;
	const blocked = await designEdit(handlers, root);
	assert.equal(blocked.block, true);

	await handlers.input(
		{ text: "디자인 승인", source: "interactive" },
		{ cwd: root },
	);
	assert.equal(process.env.XIEGENT_DESIGN_APPROVAL, undefined);
	assert.equal((await designEdit(handlers, root)).block, true);
});

test("(e) input from source extension is ignored", async () => {
	const { root } = setup();
	const handlers = collectHandlers();
	await handlers.input(
		{ text: "디자인 승인", source: "extension" },
		{ cwd: root },
	);
	assert.equal(process.env.XIEGENT_DESIGN_APPROVAL, undefined);
	assert.equal((await designEdit(handlers, root)).block, true);
});

test("(f) bash is never blocked by this extension", async () => {
	const { root } = setup();
	const handlers = collectHandlers();
	const bash = (command) =>
		handlers.tool_call({ toolName: "bash", input: { command } }, { cwd: root });
	assert.equal(await bash("ls"), undefined);
	assert.equal(await bash("cat extensions/xiegent-guard/design-gate/gate.ts"), undefined);
});

test("(g) protected paths are gated without approval and allowed with one, even with no config", async () => {
	const { root } = setupBare();
	const handlers = collectHandlers();
	const edit = (p) =>
		handlers.tool_call({ toolName: "edit", input: { path: p } }, { cwd: root });
	assert.equal((await edit(".pi/design-gate.json")).block, true);
	assert.equal((await edit("extensions/xiegent-guard/design-gate/index.ts")).block, true);
	process.env.XIEGENT_DESIGN_APPROVAL = validEnvValue();
	assert.equal(await edit(".pi/design-gate.json"), undefined);
	assert.equal(await edit("extensions/xiegent-guard/design-gate/index.ts"), undefined);
});

test("(g2) an edit to the xiegent-guard group entry is blocked without approval and allowed with one", async () => {
	const { root } = setupBare();
	const handlers = collectHandlers();
	const target = path.join(root, "extensions", "xiegent-guard", "index.ts");
	for (const toolName of ["edit", "write"]) {
		for (const p of ["extensions/xiegent-guard/index.ts", target]) {
			const res = await handlers.tool_call({ toolName, input: { path: p } }, { cwd: root });
			assert.equal(res?.block, true, toolName + " " + p);
		}
	}
	// Run from inside the group dir: the relative path is just index.ts, the absolute path still matches.
	const inner = await handlers.tool_call({ toolName: "edit", input: { path: "index.ts" } }, { cwd: path.dirname(target) });
	assert.equal(inner?.block, true);
	// A sibling group's index.ts is not protected.
	assert.equal(await handlers.tool_call({ toolName: "edit", input: { path: "extensions/xiegent-review/index.ts" } }, { cwd: root }), undefined);
	process.env.XIEGENT_DESIGN_APPROVAL = validEnvValue();
	assert.equal(await handlers.tool_call({ toolName: "edit", input: { path: "extensions/xiegent-guard/index.ts" } }, { cwd: root }), undefined);
});

/** Flip the case of every letter: a reliably mixed-case spelling on any input. */
const swapCase = (s) => s.replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));

/** The protected files, plus every protected target's spellings and inner-cwd variants. */
const PROTECTED_TARGETS = [
	{
		name: "group entry",
		abs: (root) => path.join(root, "extensions", "xiegent-guard", "index.ts"),
		rel: "extensions/xiegent-guard/index.ts",
		innerDir: "extensions/xiegent-guard",
		innerFile: "index.ts",
	},
	{
		name: "design-gate source",
		abs: (root) => path.join(root, "extensions", "xiegent-guard", "design-gate", "gate.ts"),
		rel: "extensions/xiegent-guard/design-gate/gate.ts",
		innerDir: "extensions/xiegent-guard/design-gate",
		innerFile: "gate.ts",
	},
	{
		name: "gate config",
		abs: (root) => path.join(root, ".pi", "design-gate.json"),
		rel: ".pi/design-gate.json",
		innerDir: ".pi",
		innerFile: "design-gate.json",
	},
];

test("(g3) protected paths are blocked in any letter case, from a relative, absolute or inner cwd", async () => {
	const root = fs.realpathSync(setupBare().root);
	const handlers = collectHandlers();
	const edit = (p, cwd = root) =>
		handlers.tool_call({ toolName: "edit", input: { path: p } }, { cwd });
	const cases = [];
	for (const target of PROTECTED_TARGETS) {
		// The real files must exist: the gate also checks their real path.
		fs.mkdirSync(path.dirname(target.abs(root)), { recursive: true });
		fs.writeFileSync(target.abs(root), "// protected\n");
		const innerDir = path.join(root, ...target.innerDir.split("/"));
		cases.push(
			{ label: `${target.name} upper relative`, p: target.rel.toUpperCase(), cwd: root },
			{ label: `${target.name} mixed relative`, p: swapCase(target.rel), cwd: root },
			{ label: `${target.name} upper absolute`, p: target.abs(root).toUpperCase(), cwd: root },
			{ label: `${target.name} mixed absolute`, p: swapCase(target.abs(root)), cwd: root },
			{ label: `${target.name} inner cwd, upper name`, p: target.innerFile.toUpperCase(), cwd: innerDir },
			{
				label: `${target.name} upper cwd, mixed name`,
				p: swapCase(target.innerFile),
				cwd: innerDir.toUpperCase(),
			},
		);
	}
	for (const c of cases) {
		assert.equal((await edit(c.p, c.cwd))?.block, true, c.label);
	}
	// A valid approval unlocks all of them.
	process.env.XIEGENT_DESIGN_APPROVAL = validEnvValue();
	for (const c of cases) {
		assert.equal(await edit(c.p, c.cwd), undefined, c.label);
	}
});

test("(g4) an edit through a link to the group entry is blocked", async (t) => {
	const root = fs.realpathSync(setupBare().root);
	const entry = PROTECTED_TARGETS[0].abs(root);
	fs.mkdirSync(path.dirname(entry), { recursive: true });
	fs.writeFileSync(entry, "// protected\n");
	const handlers = collectHandlers();
	const edit = (p) => handlers.tool_call({ toolName: "edit", input: { path: p } }, { cwd: root });
	let link;
	try {
		fs.symlinkSync(entry, path.join(root, "entry-link.ts"), "file");
		link = "entry-link.ts";
	} catch {
		// Windows without developer mode: a directory junction needs no privilege.
		try {
			fs.symlinkSync(path.dirname(entry), path.join(root, "guard-dir-link"), "junction");
			link = "guard-dir-link/index.ts";
		} catch (e) {
			t.skip(`cannot create a symlink or junction here: ${e.code}`);
			return;
		}
	}
	assert.equal((await edit(link))?.block, true, link);
	assert.equal((await edit(path.join(root, link)))?.block, true, "absolute " + link);
	process.env.XIEGENT_DESIGN_APPROVAL = validEnvValue();
	assert.equal(await edit(link), undefined, "approved " + link);
});

test("(h) viewmodel path is allowed without approval", async () => {
	const { root } = setup();
	const res = await collectHandlers().tool_call(
		{ toolName: "write", input: { path: "lib/presentation/viewmodels/x.dart" } },
		{ cwd: root },
	);
	assert.equal(res, undefined);
});

test("(i) expired env approval blocks the design edit", async () => {
	const { root } = setup();
	process.env.XIEGENT_DESIGN_APPROVAL = expiredEnvValue();
	const handlers = collectHandlers();
	const res = await designEdit(handlers, root);
	assert.equal(res.block, true);
});

test("(j) XIEGENT_DESIGN_GATE=off allows the design edit", async () => {
	const { root } = setup();
	process.env.XIEGENT_DESIGN_GATE = "off";
	assert.equal(await designEdit(collectHandlers(), root), undefined);
});

// ---------- Part B: natural-phrase approvals ----------
// parseApprovalExact is new in gate.ts: it is loaded with a dynamic import so
// the tests above keep running (and passing) before the source patch lands.
// Every test below fails before the patch and passes after it.
const gateNsB = await import("../extensions/xiegent-guard/design-gate/gate.ts");
const { parseApprovalExact } = gateNsB;

test("(k) parseApproval: skip natural phrases give a 1h skip", () => {
	const cfg = baseConfig();
	for (const text of [
		"디자인 스킵",
		"디자인 건너뛰기",
		"디자인 건너뛰어",
		"디자인 없이",
		"디자인 필요 없어",
		"디자인 필요없어",
		"디자인이 필요 없어",
		"skip design",
		"design skip",
		"SKIP DESIGN",
	]) {
		const a = parseApproval(text, cfg, NOW);
		assert.ok(a, text);
		assert.equal(a.kind, "skip");
		assert.equal(a.at, NOW);
		assert.equal(a.expiresAt, NOW + 1 * 3600e3);
	}
});

test("(l) parseApproval: approve natural phrases give a 6h approval", () => {
	const cfg = baseConfig();
	for (const text of ["디자인 좋아", "디자인 ok", "디자인 OK", "디자인 오케이", "디자인 확정"]) {
		const a = parseApproval(text, cfg, NOW);
		assert.ok(a, text);
		assert.equal(a.kind, "approve");
		assert.equal(a.at, NOW);
		assert.equal(a.expiresAt, NOW + 6 * 3600e3);
	}
});

test("(m) parseApproval: one-syllable typos after 디자인 are accepted", () => {
	const cfg = baseConfig();
	const skip = parseApproval("디자인 새얅", cfg, NOW);
	assert.ok(skip, "a jamo-level typo of 생략");
	assert.equal(skip.kind, "skip");
	assert.equal(skip.expiresAt, NOW + 1 * 3600e3);
	const approve = parseApproval("디자인 승은", cfg, NOW);
	assert.ok(approve, "a one-syllable typo of 승인");
	assert.equal(approve.kind, "approve");
});

test("(n) parseApproval NEGATIVE: negations and bare 생략 are not skip", () => {
	const cfg = baseConfig();
	assert.equal(parseApproval("디자인 생략하지 마", cfg, NOW), undefined);
	assert.equal(parseApproval("생략하지 말고 디자인해", cfg, NOW), undefined);
	assert.equal(parseApproval("생략", cfg, NOW), undefined);
	assert.equal(parseApproval("스킵", cfg, NOW), undefined);
});

test("(n2) parseApproval NEGATIVE: reviewer false positives stay closed", () => {
	const cfg = baseConfig();
	// Reviewer reproductions: must all be undefined (each failed before the fix).
	assert.equal(parseApproval("디자인 확인 부탁해", cfg, NOW), undefined);
	assert.equal(parseApproval("디자인 생략 여부를 물어봐", cfg, NOW), undefined);
	assert.equal(parseApproval("Do not approve design", cfg, NOW), undefined);
	// Near-miss words are not approvals, even as the whole rest of the message.
	assert.equal(parseApproval("디자인 확인", cfg, NOW), undefined);
	assert.equal(parseApproval("디자인 승계", cfg, NOW), undefined);
	assert.equal(parseApproval("디자인 시인", cfg, NOW), undefined);
	// Questions / negations block even the canonical phrases.
	assert.equal(parseApproval("디자인 승인해야 하나?", cfg, NOW), undefined);
	assert.equal(parseApproval("디자인 생략할까?", cfg, NOW), undefined);
	assert.equal(parseApproval("디자인 스킵 안 돼", cfg, NOW), undefined);
	assert.equal(parseApproval("we should skip design review later", cfg, NOW), undefined);
	assert.equal(parseApproval("never approve design", cfg, NOW), undefined);
	// Kept open: typo approvals and mid-sentence canonical containment.
	assert.equal(parseApproval("디자인 새얅", cfg, NOW)?.kind, "skip");
	assert.equal(parseApproval("디자인 승은", cfg, NOW)?.kind, "approve");
	assert.equal(parseApproval("B방식으로, 디자인 승인", cfg, NOW)?.kind, "approve");
});

test("(o) parseApprovalExact: the whole first line must be the phrase", () => {
	const cfg = baseConfig();
	for (const [line, kind] of [
		["디자인 생략", "skip"],
		["디자인 승인", "approve"],
		["디자인 스킵", "skip"],
		["디자인 건너뛰기", "skip"],
		["디자인 건너뛰어", "skip"],
		["디자인 없이", "skip"],
		["디자인 필요 없어", "skip"],
		["디자인 새얅", "skip"],
		["디자인 좋아", "approve"],
		["디자인 ok", "approve"],
		["디자인 오케이", "approve"],
		["디자인 확정", "approve"],
		["skip design", "skip"],
		["design skip", "skip"],
	]) {
		const a = parseApprovalExact(line, cfg, NOW);
		assert.ok(a, line);
		assert.equal(a.kind, kind, line);
	}
	for (const line of ["디자인 생략 해줘", "B방식, 디자인 승인", "디바닌 생략", "디자인", "디자인 생략하지 마"]) {
		assert.equal(parseApprovalExact(line, cfg, NOW), undefined, line);
	}
});

test("(p) telegram turn with a skip variant unlocks; extra words stay blocked", async () => {
	const { root } = setup();
	const handlers = collectHandlers();
	assert.equal((await designEdit(handlers, root)).block, true);
	const turn = (line) => `[telegram] ${line}\n\n[time] 2026-10-25 22:12:34 Asia/Tokyo`;
	await handlers.input({ text: turn("디자인 스킵"), source: "extension" }, { cwd: root });
	assert.equal(await designEdit(handlers, root), undefined);
	const blocked = setup();
	const h2 = collectHandlers();
	assert.equal((await designEdit(h2, blocked.root)).block, true);
	await h2.input({ text: turn("디자인 생략 해줘"), source: "extension" }, { cwd: blocked.root });
	assert.equal((await designEdit(h2, blocked.root)).block, true);
});

test("(q) ask_user result with a natural skip phrase unlocks", async () => {
	const { root } = setup();
	const handlers = collectHandlers();
	await handlers.tool_result(
		{
			toolName: "ask_user",
			content: [{ type: "text", text: "User answered: 디자인 스킵" }],
		},
		{ cwd: root },
	);
	assert.ok(decodeApproval(process.env.XIEGENT_DESIGN_APPROVAL, Date.now()));
	assert.equal(await designEdit(handlers, root), undefined);
});

test("(r) blockReason tells the lead to offer ask_user 승인/생략 options", () => {
	const reason = blockReason("lib/presentation/views/home.dart", {
		paths: PATHS,
	});
	assert.ok(reason.includes("ask_user"));
	assert.ok(reason.includes("디자인 승인"));
	assert.ok(reason.includes("디자인 생략"));
	assert.ok(reason.includes("click"), "the reason must tell the lead to get a click instead of typed text");
});

test("lead tightening: synonyms count only right after 디자인, and conditions/negations open nothing", () => {
	const cfg = { paths: [] };
	const now = 1_000;
	// Accepted: keyword right after 디자인 (one particle allowed), and typos of the keyword.
	for (const t of ["디자인 스킵", "디자인은 생략해", "디자인 새얅", "디자인 건너뛰어", "디자인 없이 진행", "skip design"]) {
		assert.equal(parseApproval(t, cfg, now)?.kind, "skip", t);
	}
	for (const t of ["디자인 좋아", "디자인 확정", "디자인 ok", "design ok"]) {
		assert.equal(parseApproval(t, cfg, now)?.kind, "approve", t);
	}
	// Rejected: the word is not right after 디자인, or the sentence is conditional/negated/a question about it.
	for (const t of [
		"디자인이 확정되면 알려줘",
		"디자인 작업은 나중에 확정",
		"디자인 보고 좋아지면 알려줘",
		"디자인 시안 먼저 보여줘, 승인은 그 다음",
		"디자인 스킵하지 마",
		"디자인 생략하지 마",
		"생략하지 말고 디자인해",
		"디자인 필요 없으면 생략하면 돼?",
		"생략",
		"토큰 ok",
	]) {
		assert.equal(parseApproval(t, cfg, now), undefined, t);
	}
});

test("(s) parseApproval NEGATIVE: cancel/negation after the canonical phrase stays closed", () => {
	const cfg = baseConfig();
	for (const t of [
		"디자인 승인 취소",
		"디자인 승인한 적 없어",
		"디자인 생략 안 해",
		"디자인 승인 보류",
		"디자인 승인은 아직이야",
		"디자인 승인 안 해",
		"디자인 생략은 안 돼",
		"디자인 승인했다고 하지 마",
	]) {
		assert.equal(parseApproval(t, cfg, NOW), undefined, t);
	}
	for (const [t, kind] of [
		["디자인 승인", "approve"],
		["디자인 생략", "skip"],
		["B방식으로, 디자인 승인", "approve"],
		["디자인 승인합니다", "approve"],
		["디자인 승인! 진행해", "approve"],
	]) {
		const a = parseApproval(t, cfg, NOW);
		assert.ok(a, t);
		assert.equal(a.kind, kind, t);
	}
});

test("(t) factory: cancel/negation probes do not unlock the protected edit", async () => {
	for (const probe of ["디자인 승인 취소", "디자인 승인한 적 없어", "디자인 생략 안 해"]) {
		const { root } = setup();
		const handlers = collectHandlers();
		await handlers.input({ text: probe, source: "interactive" }, { cwd: root });
		assert.equal(process.env.XIEGENT_DESIGN_APPROVAL, undefined, probe);
		const res = await designEdit(handlers, root);
		assert.ok(res, probe);
		assert.equal(res.block, true, probe);
	}
});

// Reviewer finding: refusals and status statements that merely *mention* the
// phrase opened the gate. Canonical acceptance is now an allow-list of
// affirmative shapes (see canonicalAllowed in gate.ts).
test("(u) factory: ordinary refusals and status statements do not unlock", async () => {
	for (const probe of [
		"디자인 승인 안 했어",
		"아직 디자인 승인 전이야",
		"디자인 생략 안 할게",
		"디자인 승인 못 했어",
		"디자인 승인은 나중에 할게",
		"디자인 승인 전에 물어봐",
	]) {
		const { root } = setup();
		const handlers = collectHandlers();
		await handlers.input({ text: probe, source: "interactive" }, { cwd: root });
		assert.equal(process.env.XIEGENT_DESIGN_APPROVAL, undefined, probe);
		const res = await designEdit(handlers, root);
		assert.ok(res, probe);
		assert.equal(res.block, true, probe);
		assert.equal(parseApproval(probe, baseConfig(), NOW), undefined, probe);
	}
});

test("(v) factory: affirmative shapes of the canonical phrases still unlock", async () => {
	for (const [probe, kind] of [
		["디자인 승인", "approve"],
		["디자인 생략", "skip"],
		["B방식으로, 디자인 승인", "approve"],
		["디자인 승인합니다", "approve"],
		["디자인 승인! 진행해", "approve"],
		["디자인 승인할게", "approve"],
		["디자인 승인하고 진행해", "approve"],
		["디자인 승인했어", "approve"],
		["네, 디자인 승인", "approve"],
		["디자인 새얅", "skip"],
	]) {
		const { root } = setup();
		const handlers = collectHandlers();
		await handlers.input({ text: probe, source: "interactive" }, { cwd: root });
		const encoded = process.env.XIEGENT_DESIGN_APPROVAL;
		assert.ok(encoded, probe);
		assert.equal(decodeApproval(encoded, Date.now())?.kind, kind, probe);
		assert.equal(await designEdit(handlers, root), undefined, probe);
	}
});

// ---------- hard-link aliases of protected files ----------

/** fs.linkSync, or skip: undefined when the platform/FS refuses hard links. */
function tryHardLink(t, existing, linkPath) {
	try {
		fs.linkSync(existing, linkPath);
		return linkPath;
	} catch (e) {
		t.skip(`hard links are not supported here: ${e.code}`);
		return undefined;
	}
}

test("(g5) an edit through a hard link to a design-gate file is blocked", async (t) => {
	// macOS reaches the tmp dir through /var, whose real path is /private/var.
	const root = fs.realpathSync(setupBare().root);
	// The real protected file this test module was loaded from.
	const protectedFile = fs.realpathSync(
		path.join(import.meta.dirname, "..", "extensions", "xiegent-guard", "design-gate", "gate.ts"),
	);
	const handlers = collectHandlers();
	const edit = (p) =>
		handlers.tool_call({ toolName: "edit", input: { path: p } }, { cwd: root });
	const link = tryHardLink(t, protectedFile, path.join(root, "toolbox.ts"));
	if (link === undefined) return;
	// The link has a path, a relative spelling and a real path of its own.
	assert.equal(isProtectedPath(link), false);
	assert.equal((await edit(link))?.block, true, "absolute " + link);
	assert.equal((await edit(path.basename(link)))?.block, true, "relative " + link);
	const written = await handlers.tool_call(
		{ toolName: "write", input: { path: link } },
		{ cwd: root },
	);
	assert.equal(written?.block, true, "write " + link);
	process.env.XIEGENT_DESIGN_APPROVAL = validEnvValue();
	assert.equal(await edit(link), undefined, "approved " + link);
});

test("(g6) an edit through a hard link to the config file is blocked", async (t) => {
	const root = fs.realpathSync(setup().root);
	const cfg = path.join(root, ".pi", "design-gate.json");
	const link = tryHardLink(t, cfg, path.join(root, "cfg-alias.json"));
	if (link === undefined) return;
	// Only the identity matches: the name, the real path and the rel path are its own.
	assert.equal(isProtectedPath("cfg-alias.json"), false);
	assert.equal(isProtectedPath(link.split(path.sep).join("/")), false);
	const handlers = collectHandlers();
	const edit = () =>
		handlers.tool_call({ toolName: "edit", input: { path: path.basename(link) } }, { cwd: root });
	assert.equal((await edit())?.block, true);
	process.env.XIEGENT_DESIGN_APPROVAL = validEnvValue();
	assert.equal(await edit(), undefined);
});

test("(g7) NEGATIVE: a normal file (nlink 1) and a hard link to an unrelated file are not blocked", async (t) => {
	const root = fs.realpathSync(setupBare().root);
	const handlers = collectHandlers();
	const edit = (p) =>
		handlers.tool_call({ toolName: "edit", input: { path: p } }, { cwd: root });
	// nlink 1, even though the name mentions design-gate.
	fs.mkdirSync(path.join(root, "lib"), { recursive: true });
	fs.writeFileSync(path.join(root, "lib", "design-gate-notes.ts"), "// mine\n");
	assert.equal(await edit("lib/design-gate-notes.ts"), undefined);
	// A hard link pair among ordinary files: nlink 2, but not a protected inode.
	const a = path.join(root, "lib", "a.ts");
	fs.writeFileSync(a, "// a\n");
	const b = tryHardLink(t, a, path.join(root, "lib", "b.ts"));
	if (b === undefined) return;
	assert.equal(await edit("lib/b.ts"), undefined, "relative");
	assert.equal(await edit(b), undefined, "absolute");
});

test("(g8) a target that does not exist keeps the old behavior", async () => {
	const { root } = setup();
	const handlers = collectHandlers();
	const edit = (p) =>
		handlers.tool_call({ toolName: "edit", input: { path: p } }, { cwd: root });
	assert.equal(await edit("lib/other/new.txt"), undefined);
	assert.equal((await edit("lib/presentation/views/new_view.dart"))?.block, true);
	assert.equal((await edit(".pi/design-gate.json"))?.block, true);
});

// Reviewer finding: the protected identity set must not be cached across calls.
// git checkout and editors that write a new file and rename it give a protected
// file a new inode; a cached set then waves a hard link to the new file through.
test("(g9) a hard link to a protected file replaced by write-new+rename is still blocked", async (t) => {
	const root = fs.realpathSync(setupBare().root);
	const protectedDir = path.join(root, "design-gate");
	const protectedFile = path.join(protectedDir, "gate.ts");
	const groupEntry = path.join(root, "index.ts");
	fs.mkdirSync(protectedDir, { recursive: true });
	fs.writeFileSync(protectedFile, "// v1\n");
	fs.writeFileSync(groupEntry, "// entry\n");
	const roots = [protectedDir, groupEntry];
	// Populate any cache with a multiply-linked target that is not protected.
	const plain = path.join(root, "plain.ts");
	fs.writeFileSync(plain, "// plain\n");
	const plainLink = tryHardLink(t, plain, path.join(root, "plain-link.ts"));
	if (plainLink === undefined) return;
	assert.equal(isProtectedFileIdentity(plainLink, undefined, roots), false);
	// Atomic replace: write a new file, rename it over the protected one.
	const staged = path.join(root, "gate.ts.new");
	fs.writeFileSync(staged, "// v2\n");
	fs.renameSync(staged, protectedFile);
	const alias = tryHardLink(t, protectedFile, path.join(root, "alias.ts"));
	if (alias === undefined) return;
	assert.equal(isProtectedFileIdentity(alias, undefined, roots), true);
});

// Reviewer finding: the bounded walk stopped silently, so a hard link to a
// protected file past the cutoff was allowed (fail-open). An incomplete walk now
// fails closed for the multiply-linked target.
test("(g10) a truncated protected walk still blocks a hard link it did not reach", async (t) => {
	const root = fs.realpathSync(setupBare().root);
	const protectedDir = path.join(root, "design-gate");
	fs.mkdirSync(protectedDir, { recursive: true });
	// More files than the walk limit, in name order: the walk stops before the last.
	for (const name of ["z1.ts", "z2.ts", "z3.ts", "z4.ts"]) {
		fs.writeFileSync(path.join(protectedDir, name), "// " + name + "\n");
	}
	const skipped = path.join(protectedDir, "z4.ts");
	const alias = tryHardLink(t, skipped, path.join(root, "z4-alias.ts"));
	if (alias === undefined) return;
	assert.equal(isProtectedFileIdentity(alias, undefined, [protectedDir], 2), true);
});

// Reviewer FAIL: with roots undefined the default walk's own completeness was
// dropped, so a truncated default walk still let a hard link through.
test("(g11) a truncated default protected walk fails closed", async (t) => {
	const root = fs.realpathSync(setupBare().root);
	// A multiply-linked file that is not protected anywhere: only the default
	// walk's truncation can make this true.
	const plain = path.join(root, "plain.ts");
	fs.writeFileSync(plain, "// plain\n");
	const alias = tryHardLink(t, plain, path.join(root, "plain-alias.ts"));
	if (alias === undefined) return;
	// The real design-gate dir holds more files than 1, so this walk is cut short.
	assert.equal(isProtectedFileIdentity(alias, undefined, undefined, 1), true);
	// The complete default walk does not protect it.
	assert.equal(isProtectedFileIdentity(alias, undefined), false);
});



test("English gate guidance keeps the same explicit approve/skip choices and honors project labels", () => {
	const config = { paths: PATHS, ttlHours: 4, skipTtlHours: 2 };
	const reason = blockReason("lib/presentation/views/home.dart", config, "en");
	assert.match(reason, /Approve design.*4 hours/);
	assert.match(reason, /Skip design.*2 hours/);
	assert.equal(parseApproval("Approve design", config, 1)?.kind, "approve");
	assert.equal(parseApprovalExact("Approve design", config, 1)?.kind, "approve");
	assert.equal(parseApproval("Skip design", config, 1)?.kind, "skip");
	assert.equal(parseApproval("Do not approve design", config, 1), undefined);
	assert.match(blockReason("ui.dart", { ...config, approvePhrase: "Owner approval" }, "en"), /Owner approval/);
});
