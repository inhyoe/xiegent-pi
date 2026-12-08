// Role-to-model table (orca-xiegent spec 2026-12-04, section 1; xiegent-pi job 1-C).
// config/role-model-table.json is the one place the spec's section 1 lives: pi alone (mode A) and an Orca
// worker read the same table. pi alone (mode A) and an Orca pane lead (mode B) route through it (extensions/xiegent-task/role-routing.ts,
// tests/role-routing*.test.mjs, tests/quality-first-mapping.test.mjs); modes C and D still read config/xiegent-task.json.
// Role orders: docs/specs/2026-12-05-quality-first-model-mapping-design.md, Requirement 1 (taskTypes rows unchanged).
//
// This test is the oracle: SPEC_1_1 / SPEC_1_3 below are copied from the spec text, not from the table.
// `lookup` and `validateTable` live here on purpose: a reader in another repository (orca-xiegent `pick`)
// writes its own; this repository ships no code that reads the table.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const TABLE_FILE = path.join(repoRoot, "config", "role-model-table.json");
const readText = (...parts) => fs.readFileSync(path.join(repoRoot, ...parts), "utf8");
const readTable = () => JSON.parse(fs.readFileSync(TABLE_FILE, "utf8"));
const clone = (value) => JSON.parse(JSON.stringify(value));

// The real model ids (spec 1-1 and 1-2). A typo in the table must not pass: every id is compared with this list.
const OPUS = "claude-opus-5-5";
const SONNET = "claude-sonnet-5-5";
const FABLE = "claude-fable-5-2";
const NEON = "gemini-4-neon";
const HYDROGEN = "gemini-4-hydrogen";
const ASTRA = "gpt-6.2-astra";
const SOL = "gpt-6.2-sol";
const TERRA = "gpt-6.1-terra";
const DEEPSEEK = "deepseek-v4.1-flash-fast";
// Balanced spec 2026-12-06, Requirement 1: the agy paths of Opus and Sonnet are their own keys (one key, one pi.ref).
const AGY_OPUS = "agy-claude-opus-5-5";
const AGY_SONNET = "agy-claude-sonnet-5-5";
const KNOWN_MODEL_IDS = [OPUS, SONNET, FABLE, NEON, HYDROGEN, ASTRA, SOL, TERRA, DEEPSEEK, AGY_OPUS, AGY_SONNET];

const CLIS = ["claude", "codex", "agy", "pi"];
const COMPANIES = ["anthropic", "openai", "google", "deepseek"];
const FIXED_EFFORTS = ["low", "medium", "high", "xhigh"]; // "max" is not used (team rules section 3)
const STAGES = ["hard", "other"];

// Spec 1-1 (table) with the 1-2 orders filled in. effort: Jev = chosen per task, fixed = owner's value.
const JEV = { rule: "jev" };
const xhigh = { rule: "fixed", value: "xhigh" };
const SPEC_1_1 = {
	planner: { cli: ["claude", "codex"], hard: [OPUS, ASTRA], other: [SONNET, OPUS], effort: xhigh },
	backend: { cli: ["agy", "claude", "codex"], hard: [ASTRA, OPUS, AGY_OPUS], other: [NEON, SONNET, SOL], effort: JEV },
	debugger: { cli: ["agy", "claude", "codex"], hard: [ASTRA, OPUS, AGY_OPUS], other: [NEON, SONNET, SOL], effort: JEV },
	reviewer: { cli: "by-model", selection: "company-pair", hard: [OPUS, AGY_OPUS, FABLE, ASTRA, NEON, DEEPSEEK], other: [OPUS, AGY_OPUS, FABLE, ASTRA, NEON, DEEPSEEK], effort: xhigh },
	verifier: { cli: "by-model", selection: "company-pair", hard: [OPUS, NEON, ASTRA, SOL], other: [OPUS, NEON, ASTRA, SOL], effort: xhigh },
	"security-reviewer": { cli: ["claude"], hard: [FABLE, OPUS], other: [FABLE, OPUS], effort: xhigh },
	frontend: { cli: ["claude", "agy"], hard: [SONNET, AGY_SONNET], other: [SONNET, AGY_SONNET], effort: JEV },
	designer: { cli: ["claude", "agy"], hard: [SONNET, AGY_SONNET], other: [SONNET, AGY_SONNET], effort: JEV },
	explore: { cli: ["pi", "claude"], hard: [DEEPSEEK, SONNET], other: [DEEPSEEK, SONNET], effort: JEV },
	librarian: { cli: ["pi", "claude"], hard: [DEEPSEEK, SONNET], other: [DEEPSEEK, SONNET], effort: JEV },
	devops: { cli: ["codex", "claude", "pi"], hard: [TERRA, SONNET, DEEPSEEK], other: [TERRA, SONNET, DEEPSEEK], effort: JEV },
	qa: { cli: ["pi", "claude"], hard: [DEEPSEEK, SONNET], other: [DEEPSEEK, SONNET], effort: JEV },
};

// Spec 1-3: first candidate per task type (key, role, stage, first).
const SPEC_1_3 = [
	["multi-file-coherence", "backend", "hard", NEON],
	["cli-ops-failure-modes", "backend", "hard", ASTRA],
	["guard-security-long-session", "backend", "hard", OPUS],
	["scoped-small-edit", "backend", "other", SOL],
	["read-and-understand-edit", "backend", "other", SONNET],
	["strict-short-format", "backend", "other", HYDROGEN],
	["intermittent-bug", "debugger", "hard", ASTRA],
	["symptom-only-bug", "debugger", "hard", NEON],
	["failure-network-concurrency-cause", "debugger", "hard", OPUS],
	["ordinary-cause-finding", "debugger", "other", SONNET],
];

const own = (object, key) => typeof key === "string" && object !== null && typeof object === "object" && Object.hasOwn(object, key);

/**
 * What a table reader must do: reject an unknown role and an empty or unknown Jev stage instead of guessing.
 * Names are looked up as own properties only: "__proto__" and "constructor" are not roles.
 */
function lookup(table, role, stage) {
	if (!own(table.roles, role)) throw new Error(`unknown role: ${JSON.stringify(role)}`);
	const entry = table.roles[role];
	if (!STAGES.includes(stage)) throw new Error(`Jev stage must be "hard" or "other", got ${JSON.stringify(stage)}`);
	const order = entry[stage];
	if (!Array.isArray(order) || order.length === 0) throw new Error(`role ${role} has an empty ${stage} stage`);
	return { first: entry.selection === "company-pair" ? undefined : order[0], order, effort: entry.effort, cli: entry.cli };
}

/** First model of the stage order that a pi child can run when it must edit files (spec 4-A: agy is read-only there). */
function firstForPiChild(table, role, stage, { needsEdit }) {
	const { order } = lookup(table, role, stage);
	return order.find((id) => own(table.models, id) && table.models[id].pi && (!needsEdit || table.models[id].pi.canEdit));
}

/** Every problem found in a table; [] when it is sound. */
function validateTable(table, knownIds = KNOWN_MODEL_IDS) {
	const problems = [];
	const models = table.models ?? {};
	for (const [id, model] of Object.entries(models)) {
		if (!knownIds.includes(id)) problems.push(`unknown model id ${id}`);
		if (!CLIS.includes(model.cli)) problems.push(`model ${id} has an unknown cli ${JSON.stringify(model.cli)}`);
		if (!COMPANIES.includes(model.company)) problems.push(`model ${id} has an unknown company ${JSON.stringify(model.company)}`);
		// OpenAI models ship without a pi model (an owner's ~/.pi/agent/role-model-table.json adds it); every other model needs one.
		if (model.company === "openai" && model.pi === undefined) continue;
		if (typeof model.pi?.ref !== "string" || typeof model.pi?.canEdit !== "boolean") problems.push(`model ${id} has no pi { ref, canEdit }`);
	}
	for (const role of Object.keys(SPEC_1_1)) if (!table.roles?.[role]) problems.push(`role ${role} is missing`);
	for (const [role, entry] of Object.entries(table.roles ?? {})) {
		if (!(role in SPEC_1_1)) problems.push(`role ${role} is not in the spec`);
		if (entry.cli !== "by-model" && !(Array.isArray(entry.cli) && entry.cli.length > 0 && entry.cli.every((c) => CLIS.includes(c)))) {
			problems.push(`role ${role} has a bad cli ${JSON.stringify(entry.cli)}`);
		}
		for (const stage of STAGES) {
			const order = entry[stage];
			if (!Array.isArray(order) || order.length === 0) {
				problems.push(`role ${role} has an empty ${stage} stage`);
				continue;
			}
			for (const id of order) {
				if (!knownIds.includes(id)) problems.push(`role ${role} ${stage} names unknown model ${id}`);
				else if (!own(models, id)) problems.push(`role ${role} ${stage} names ${id}, which is not in models`);
				else if (Array.isArray(entry.cli) && !entry.cli.includes(models[id].cli)) problems.push(`role ${role} ${stage}: ${id} runs on ${models[id].cli}, not on ${entry.cli.join("/")}`);
			}
			if (new Set(order).size !== order.length) problems.push(`role ${role} ${stage} lists a model twice`);
		}
		const effort = entry.effort;
		if (effort?.rule === "fixed") {
			if (!FIXED_EFFORTS.includes(effort.value)) problems.push(`role ${role} has a fixed effort without a valid value`);
		} else if (effort?.rule !== "jev") problems.push(`role ${role} has no effort rule`);
	}
	for (const type of table.taskTypes ?? []) {
		const stageOrder = table.roles?.[type.role]?.[type.stage];
		if (!Array.isArray(stageOrder)) problems.push(`task type ${type.key} names role ${type.role}/${type.stage}, which has no order`);
		else if (!stageOrder.includes(type.first)) problems.push(`task type ${type.key}: first ${type.first} is not in ${type.role} ${type.stage}`);
	}
	return problems;
}

// --- Requirement 1: the table file holds spec 1-1, 1-2 and 1-3 ---

test("R1.1 the table file exists and holds every role of spec 1-1 with CLI, hard order, other order and effort rule", () => {
	assert.ok(fs.existsSync(TABLE_FILE), "config/role-model-table.json exists");
	const table = readTable();
	assert.equal(table.version, 1);
	const rows = Object.fromEntries(Object.entries(table.roles).map(([role, e]) => [role, { cli: e.cli, ...(e.selection ? { selection: e.selection } : {}), hard: e.hard, other: e.other, effort: e.effort }]));
	assert.deepEqual(rows, SPEC_1_1);
});

test("R1.2 the orders are exact: backend and debugger, hard and other (Astra > Max Opus > agy Opus; agy Neon > Max Sonnet > Sol)", () => {
	const table = readTable();
	assert.deepEqual(lookup(table, "backend", "hard").order, [ASTRA, OPUS, AGY_OPUS]);
	assert.deepEqual(lookup(table, "backend", "other").order, [NEON, SONNET, SOL]);
	assert.deepEqual(lookup(table, "debugger", "hard").order, [ASTRA, OPUS, AGY_OPUS]);
	assert.deepEqual(lookup(table, "debugger", "other").order, [NEON, SONNET, SOL]);
	// agy Sonnet is not in the usual order: it is inserted only after a Max Sonnet 429 (role-routing.test.mjs).
	assert.ok(!lookup(table, "backend", "other").order.includes(AGY_SONNET));
});

test("R1.2b balanced spec R1 model contract: canonicalModel and pi.effortByUse (write, review, default) of agy Opus, agy Sonnet and Neon", () => {
	const { models } = readTable();
	assert.deepEqual(
		[AGY_OPUS, AGY_SONNET, NEON].map((id) => [id, models[id].label, models[id].cli, models[id].company, models[id].canonicalModel, models[id].pi.ref, models[id].pi.canEdit, models[id].pi.effortByUse]),
		[
			[AGY_OPUS, "Opus 5.5 (agy)", "agy", "anthropic", OPUS, "agy/claude-opus-5-5", true, { write: "high", review: "high", default: "high" }],
			[AGY_SONNET, "Sonnet 5.5 (agy)", "agy", "anthropic", SONNET, "agy/claude-sonnet-5-5", true, { write: "high", review: "high", default: "high" }],
			[NEON, "Neon", "agy", "google", NEON, "agy/gemini-4-neon", true, { write: "medium", review: "xhigh", default: "xhigh" }],
		],
	);
	// The Max entries keep their refs: the agy paths are added, not swapped in.
	assert.equal(models[OPUS].pi.ref, "anthropic/claude-opus-5-5");
	assert.equal(models[SONNET].pi.ref, "anthropic/claude-sonnet-5-5");
});

test("R1.3 spec 1-3: ten task types, each with the spec's first candidate and an avoid note", () => {
	const table = readTable();
	assert.deepEqual(table.taskTypes.map((t) => [t.key, t.role, t.stage, t.first]), SPEC_1_3);
	for (const type of table.taskTypes) {
		assert.ok(typeof type.label === "string" && type.label.length > 0, `${type.key} has a label`);
		assert.ok(typeof type.avoid === "string" && type.avoid.length > 0, `${type.key} has an avoid note`);
	}
	assert.equal(new Set(table.taskTypes.map((t) => t.key)).size, table.taskTypes.length, "task type keys are unique");
	// Balanced spec R1: an ordinary debugger starts on Neon; the taskTypes record (not used for routing) keeps its spec 1-3 first.
	assert.equal(lookup(table, "debugger", "other").first, NEON);
	assert.equal(table.taskTypes.find((t) => t.key === "ordinary-cause-finding").first, SONNET);
});

test("R1.4 spec 1-3 handoff rules: next in order on a company limit, account problem or error before edit; no company switch after a commit", () => {
	const { handoff } = readTable();
	assert.deepEqual(handoff.nextInOrder.only, ["company-limit", "account-problem", "error-before-edit"]);
	assert.deepEqual(handoff.nextInOrder.limitSignals, ["http-429", "usage-80-85-percent"]);
	assert.deepEqual(handoff.sameCompany, { switchAccountFirst: true, accounts: { claude: 2, codex: 2 } });
	assert.deepEqual(handoff.afterCommit, { switchCompany: false, onLimit: ["same-company-other-account", "wait"] });
	assert.equal(handoff.prLine, "구현 모델: <model id>");
});

// --- Requirement 2: the scenarios of spec Requirement 1-A come out of a table lookup ---

test("R2.1 backend hard: first candidate is Astra (codex)", () => {
	const table = readTable();
	const got = lookup(table, "backend", "hard");
	assert.equal(got.first, ASTRA);
	assert.equal(table.models[got.first].cli, "codex");
});

test("R2.2 backend not hard: first candidate is Neon (agy)", () => {
	const table = readTable();
	const got = lookup(table, "backend", "other");
	assert.equal(got.first, NEON);
	assert.equal(table.models[got.first].cli, "agy");
});

test("R2.3 planner: Opus > Astra when hard, Sonnet > Opus otherwise, effort fixed at xhigh in both stages", () => {
	const table = readTable();
	for (const [stage, order] of [["hard", [OPUS, ASTRA]], ["other", [SONNET, OPUS]]]) {
		const got = lookup(table, "planner", stage);
		assert.deepEqual(got.order, order);
		assert.deepEqual(got.effort, { rule: "fixed", value: "xhigh" });
	}
});

test("R2.4 explore, librarian and qa: DeepSeek > Sonnet; devops: Terra > Sonnet > DeepSeek; in both stages", () => {
	const table = readTable();
	for (const [role, order, cli] of [
		["explore", [DEEPSEEK, SONNET], ["pi", "claude"]],
		["librarian", [DEEPSEEK, SONNET], ["pi", "claude"]],
		["qa", [DEEPSEEK, SONNET], ["pi", "claude"]],
		["devops", [TERRA, SONNET, DEEPSEEK], ["codex", "claude", "pi"]],
	]) {
		for (const stage of STAGES) {
			const got = lookup(table, role, stage);
			assert.deepEqual(got.order, order, `${role} ${stage}`);
			assert.deepEqual(got.cli, cli, `${role} cli`);
		}
	}
});

test("R2.5 security-reviewer: Fable 5.2 first, Opus as the replacement, effort xhigh", () => {
	const table = readTable();
	for (const stage of STAGES) {
		const got = lookup(table, "security-reviewer", stage);
		assert.deepEqual(got.order, [FABLE, OPUS]);
		assert.deepEqual(got.effort, { rule: "fixed", value: "xhigh" });
	}
});

test("R2.6 reviewer (upper models and DeepSeek, quality-first Requirement 4) and verifier (spec section 2) are company pairs, so no single first candidate is named", () => {
	const table = readTable();
	for (const [role, want] of [["reviewer", [OPUS, AGY_OPUS, FABLE, ASTRA, NEON, DEEPSEEK]], ["verifier", [OPUS, NEON, ASTRA, SOL]]]) {
		const got = lookup(table, role, "hard");
		assert.equal(got.first, undefined, `${role} has no fixed first candidate`);
		assert.deepEqual([...got.order].sort(), [...want].sort());
	}
});

test("R2.7 balanced spec R1-R2: Neon can write when isolation allows it (canEdit is a capability); a read-only agy model stays out of a writing child", () => {
	const table = readTable();
	assert.equal(lookup(table, "backend", "hard").first, ASTRA, "the Orca worker starts with Astra too");
	// The shipped table names no pi model for OpenAI (#194): there a pi child starts on Max Opus. An owner's table that adds
	// the OpenAI refs (~/.pi/agent/role-model-table.json) starts it on Astra, as the Orca worker does.
	assert.equal(firstForPiChild(table, "backend", "hard", { needsEdit: true }), OPUS);
	assert.equal(firstForPiChild(table, "backend", "hard", { needsEdit: false }), OPUS);
	const owner = clone(table);
	for (const [id, m] of Object.entries(owner.models)) if (m.company === "openai") m.pi = { ref: `openai/${id}`, canEdit: true };
	assert.equal(firstForPiChild(owner, "backend", "hard", { needsEdit: true }), ASTRA);
	assert.equal(firstForPiChild(owner, "backend", "hard", { needsEdit: false }), ASTRA);
	assert.equal(firstForPiChild(table, "backend", "other", { needsEdit: true }), NEON);
	// A test table with a read-only (agy) model first: a writing child must pass over it, a reading one may take it.
	const readOnlyFirst = clone(table);
	readOnlyFirst.roles.backend.hard = [HYDROGEN, OPUS];
	assert.equal(firstForPiChild(readOnlyFirst, "backend", "hard", { needsEdit: true }), OPUS);
	assert.equal(firstForPiChild(readOnlyFirst, "backend", "hard", { needsEdit: false }), HYDROGEN);
});

// --- Requirement 3: real ids, checked against a second source where the repository has one ---

test("R3.1 the table's models are exactly the known real ids (a typo fails here)", () => {
	const table = readTable();
	assert.deepEqual(Object.keys(table.models).sort(), [...KNOWN_MODEL_IDS].sort());
	// The taskTypes rows stay as spec 1-3 wrote them (quality-first spec 2026-12-05, "안 하는 것"): exactly these three
	// now name an agy model the new orders leave out; nothing else is wrong.
	assert.deepEqual(validateTable(table), [
		"task type multi-file-coherence: first gemini-4-neon is not in backend hard",
		"task type strict-short-format: first gemini-4-hydrogen is not in backend other",
		"task type symptom-only-bug: first gemini-4-neon is not in debugger hard",
	]);
});

test("R3.2 pi refs of Anthropic and DeepSeek models are ids config/xiegent-task.json already runs; agy refs match its agy/ categories", () => {
	const table = readTable();
	const task = JSON.parse(readText("config", "xiegent-task.json"));
	const configured = new Set();
	for (const entry of Object.values(task.agents)) for (const id of [entry.model, ...(entry.fallback ?? [])]) if (id) configured.add(id);
	const agyConfigured = Object.values(task.categories).map((c) => c.model).filter((m) => typeof m === "string" && m.startsWith("agy/"));
	for (const [id, model] of Object.entries(table.models)) {
		if (model.company === "openai") continue; // no pi model in the shipped table (R3.3)
		const ref = model.pi.ref;
		if (ref.startsWith("anthropic/") || ref.startsWith("commandcode/")) assert.ok(configured.has(ref), `${id}: ${ref} is not a model id in config/xiegent-task.json`);
		if (ref.startsWith("agy/") && model.canonicalModel !== undefined && model.canonicalModel !== id) {
			// agy Claude: not in the shipped categories (writing is a personal overlay only); its ref is agy/<canonical model>.
			assert.equal(ref, `agy/${model.canonicalModel}`, `${id}: agy Claude ref`);
			assert.equal(model.pi.canEdit, true, `${id}: an R2 write path`);
		} else if (ref.startsWith("agy/")) {
			assert.ok(agyConfigured.some((m) => m.startsWith(`${ref}-`)), `${id}: no agy/ category in config/xiegent-task.json starts with ${ref}-`);
			assert.equal(model.pi.canEdit, id === NEON, `${id}: only Neon of the shipped agy models is an R2 write path`);
		} else assert.equal(model.pi.canEdit, true, `${id}: a pi child on this model can edit`);
	}
	// The shipped table gives the OpenAI ids no pi model (an owner's ~/.pi/agent/role-model-table.json can): pi skips them as not-in-table.
});

test("R3.3 every model pins its exact worker CLI and pi.ref (spec 1-1 and config/xiegent-task.json)", () => {
	const table = readTable();
	// Worker CLI per model (spec 1-1): pin all nine so Astra/Hydrogen swaps cannot hide inside backend/debugger's 3-CLI list.
	const clis = Object.fromEntries(Object.entries(table.models).map(([id, m]) => [id, m.cli]));
	assert.deepEqual(clis, {
		[OPUS]: "claude",
		[SONNET]: "claude",
		[FABLE]: "claude",
		[NEON]: "agy",
		[HYDROGEN]: "agy",
		[ASTRA]: "codex",
		[SOL]: "codex",
		[TERRA]: "codex",
		[DEEPSEEK]: "pi",
		[AGY_OPUS]: "agy",
		[AGY_SONNET]: "agy",
	});
	// Exact pi.ref per model (Anthropic/DeepSeek/agy from config/xiegent-task.json, OpenAI from spec 1-2): pin all nine so swapping two valid ids fails.
	const piRefs = Object.fromEntries(Object.entries(table.models).map(([id, m]) => [id, m.pi?.ref]));
	assert.deepEqual(piRefs, {
		[OPUS]: "anthropic/claude-opus-5-5",
		[SONNET]: "anthropic/claude-sonnet-5-5",
		[FABLE]: "anthropic/claude-fable-5-2",
		[NEON]: "agy/gemini-4-neon",
		[HYDROGEN]: "agy/gemini-4-hydrogen",
		[ASTRA]: undefined,
		[SOL]: undefined,
		[TERRA]: undefined,
		[DEEPSEEK]: "commandcode/deepseek/deepseek-v4.1-flash-fast",
		[AGY_OPUS]: "agy/claude-opus-5-5",
		[AGY_SONNET]: "agy/claude-sonnet-5-5",
	});
});

// --- Broken inputs ---

test("B1 a role that is not in the table is rejected, not defaulted", () => {
	const table = readTable();
	for (const role of ["ghost", "", undefined, "Backend", "backend ", "__proto__", "constructor"]) {
		assert.throws(() => lookup(table, role, "hard"), /unknown role/, `role ${JSON.stringify(role)}`);
	}
});

test("B2 an empty or unknown Jev stage is rejected, not read as 'not hard'", () => {
	const table = readTable();
	for (const stage of ["", undefined, null, "HARD", "easy", " hard"]) {
		assert.throws(() => lookup(table, "backend", stage), /Jev stage must be/, `stage ${JSON.stringify(stage)}`);
	}
});

test("B3 a table whose stage is empty, missing or not a list fails validation and lookup", () => {
	for (const broken of [[], undefined, "gemini-4-neon", null]) {
		const table = readTable();
		if (broken === undefined) delete table.roles.backend.hard;
		else table.roles.backend.hard = broken;
		assert.ok(validateTable(table).some((p) => /backend has an empty hard stage/.test(p)), `broken ${JSON.stringify(broken)}`);
		assert.throws(() => lookup(table, "backend", "hard"), /empty hard stage/);
	}
});

test("B4 a typo in a model id fails validation, in a stage order and in the models map", () => {
	const typos = ["claude-opus-5-4", "gemini-4-neon-xhigh", "gpt-6.2-Sol", "gpt-6.1-sol", "deepseek-v4.1-flash", "claude-fable-5-2 "];
	for (const typo of typos) {
		const inOrder = readTable();
		inOrder.roles.backend.hard[0] = typo;
		assert.ok(validateTable(inOrder).some((p) => p.includes(`unknown model ${typo}`)), `order typo ${typo}`);
		const inModels = readTable();
		inModels.models[typo] = inModels.models[OPUS];
		assert.ok(validateTable(inModels).some((p) => p.includes(`unknown model id ${typo}`)), `models typo ${typo}`);
	}
});

test("B5 other broken tables: a dropped role, an extra role, a model on the wrong CLI, a repeated model, a bad effort, a task type that points outside its order", () => {
	const dropped = readTable();
	delete dropped.roles.qa;
	assert.ok(validateTable(dropped).includes("role qa is missing"));

	const extra = readTable();
	extra.roles.ghost = clone(extra.roles.qa);
	assert.ok(validateTable(extra).includes("role ghost is not in the spec"));

	const wrongCli = readTable();
	wrongCli.roles.frontend.hard = [SOL];
	assert.ok(validateTable(wrongCli).some((p) => /frontend hard: gpt-6\.2-sol runs on codex, not on claude/.test(p)));

	const repeated = readTable();
	repeated.roles.backend.other = [SOL, SOL, SONNET];
	assert.ok(validateTable(repeated).includes("role backend other lists a model twice"));

	const badEffort = readTable();
	badEffort.roles.planner.effort = { rule: "fixed", value: "max" };
	assert.ok(validateTable(badEffort).includes("role planner has a fixed effort without a valid value"));
	const noEffort = readTable();
	delete noEffort.roles.backend.effort;
	assert.ok(validateTable(noEffort).includes("role backend has no effort rule"));

	const strayType = readTable();
	strayType.taskTypes[0].first = DEEPSEEK;
	assert.ok(validateTable(strayType).some((p) => /task type multi-file-coherence: first deepseek-v4\.1-flash-fast is not in backend hard/.test(p)));

	const badModelCli = readTable();
	badModelCli.models[OPUS].cli = "gemini";
	assert.ok(validateTable(badModelCli).some((p) => /model claude-opus-5-5 has an unknown cli/.test(p)));

	const badCompany = readTable();
	badCompany.models[SOL].company = "open-ai";
	assert.ok(validateTable(badCompany).some((p) => /model gpt-6\.2-sol has an unknown company/.test(p)));

	// The company of each model is what spec section 2 pairs on: pin it.
	const companies = Object.fromEntries(Object.entries(readTable().models).map(([id, m]) => [id, m.company]));
	assert.deepEqual(companies, { [OPUS]: "anthropic", [SONNET]: "anthropic", [FABLE]: "anthropic", [NEON]: "google", [HYDROGEN]: "google", [ASTRA]: "openai", [SOL]: "openai", [TERRA]: "openai", [DEEPSEEK]: "deepseek", [AGY_OPUS]: "anthropic", [AGY_SONNET]: "anthropic" });
});

// --- Requirement 4: the 11-19 "no GPT" decision text is gone (spec 4: the table, not a ban, decides) ---

test("R4.1 docs/models.md no longer says GPT is not used, and points at the table and the spec", () => {
	const text = readText("docs", "models.md");
	assert.doesNotMatch(text, /GPT 모델을 쓰지 않/);
	assert.doesNotMatch(text, /`gpt`나 `openai` 공급자 모델은 역할 매핑에 넣지 않/);
	assert.match(text, /config\/role-model-table\.json/);
	assert.match(text, /docs\/role-model-table\.md/);
});

test("R4.2 the new explanation document names the table file, the spec section and the OpenAI check", () => {
	const text = readText("docs", "role-model-table.md");
	assert.match(text, /config\/role-model-table\.json/);
	assert.match(text, /사양서 1절/);
	assert.match(text, /\/login openai/);
	assert.match(text, /gpt-6\.2-sol/);
	assert.match(text, /gpt-6\.2-astra/);
});
