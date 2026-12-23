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
const OPUS = "claude-opus-5-6";
const SONNET = "claude-sonnet-5-6";
// The 5.5 entries stay for explicit legacy tables and implementation refs; the agy paths still run 5.5.
const OPUS_55 = "claude-opus-5-5";
const SONNET_55 = "claude-sonnet-5-5";
const FABLE = "claude-fable-5-2";
const NEON = "gemini-4-neon";
const HYDROGEN = "gemini-4-hydrogen";
const HYDROGEN_NATIVE = "gemini-4-hydrogen-native";
const ASTRA = "gpt-6.3-astra";
const SOL = "gpt-6.2-sol";
const TERRA = "gpt-6.1-terra";
const DEEPSEEK = "deepseek-v4.1-flash-fast";
// Balanced spec 2026-12-06, Requirement 1: the agy paths of Opus and Sonnet are their own keys (one key, one pi.ref).
const AGY_OPUS = "agy-claude-opus-5-5";
const AGY_SONNET = "agy-claude-sonnet-5-5";
// Owner request 2026-12-22: the agy path of native Neon.
const AGY_NEON = "agy-gemini-4-neon";
const KNOWN_MODEL_IDS = [OPUS, SONNET, OPUS_55, SONNET_55, FABLE, NEON, AGY_NEON, HYDROGEN, HYDROGEN_NATIVE, ASTRA, SOL, TERRA, DEEPSEEK, AGY_OPUS, AGY_SONNET];

const CLIS = ["claude", "codex", "agy", "pi"];
const COMPANIES = ["anthropic", "openai", "google", "deepseek"];
const FIXED_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
// Owner decision 2026-12-11: max thinking only for the lower models (Sol, Sonnet, Terra, DeepSeek, Neon); never Opus or Astra.
const NO_MAX = [OPUS, ASTRA, AGY_OPUS];
const STAGES = ["hard", "other"];

// Spec 1-1 (table) with the 2026-12-11 role-mapping orders filled in. effort: Jev = chosen per task, fixed = owner's value, range = Jev clamped to [min, max].
const xhigh = { rule: "fixed", value: "xhigh" };
// Owner decision 2026-12-11: each picked model gets its own thinking (effort.byModel).
const CODING = { rule: "jev", byModel: { [SOL]: { min: "high", max: "max" }, [NEON]: { min: "high", max: "xhigh" }, [SONNET]: { value: "max" }, [SONNET_55]: { value: "max" } } };
const UI = { rule: "jev", byModel: { [SONNET]: { value: "max" }, [SONNET_55]: { value: "max" }, [NEON]: { min: "high", max: "xhigh" } } };
const REVIEW = { rule: "range", min: "high", max: "xhigh", byModel: { [OPUS]: { min: "high", max: "high" }, [OPUS_55]: { min: "high", max: "high" }, [ASTRA]: { min: "xhigh", max: "xhigh" }, [NEON]: { min: "xhigh", max: "xhigh" } } };
const maxFixed = { rule: "fixed", value: "max" };
const SPEC_1_1 = {
	planner: { cli: ["claude", "pi", "codex"], hard: [SOL, NEON, SONNET], other: [SOL, NEON, SONNET], rotation: { [SOL]: 1, [NEON]: 1 }, effort: xhigh },
	backend: { cli: ["pi", "claude", "codex"], hard: [SOL, NEON, SONNET], other: [SOL, NEON, SONNET], rotation: { [SOL]: 1, [NEON]: 1 }, effort: CODING },
	debugger: { cli: ["pi", "claude", "codex"], hard: [SOL, NEON, SONNET], other: [SOL, NEON, SONNET], rotation: { [SOL]: 1, [NEON]: 1 }, effort: CODING },
	// Owner decision 2026-12-11: reviewer and verifier are Opus, Astra or Neon; reviewer takes equal turns in that order.
	reviewer: { cli: "by-model", selection: "company-pair", hard: [OPUS, ASTRA, NEON], other: [OPUS, ASTRA, NEON], rotation: { [OPUS]: 1, [ASTRA]: 1, [NEON]: 1 }, effort: REVIEW },
	verifier: { cli: "by-model", selection: "company-pair", hard: [OPUS, ASTRA, NEON], other: [OPUS, ASTRA, NEON], effort: REVIEW },
	"security-reviewer": { cli: ["claude"], hard: [FABLE, OPUS], other: [FABLE, OPUS], effort: xhigh },
	frontend: { cli: ["claude", "pi"], hard: [SONNET, NEON], other: [SONNET, NEON], effort: UI },
	designer: { cli: ["claude", "pi"], hard: [SONNET, NEON], other: [SONNET, NEON], effort: UI },
	explore: { cli: ["pi", "codex", "claude"], hard: [TERRA, DEEPSEEK], other: [DEEPSEEK, TERRA], effort: maxFixed },
	librarian: { cli: ["pi", "codex", "claude"], hard: [TERRA, DEEPSEEK], other: [DEEPSEEK, TERRA], effort: maxFixed },
	devops: { cli: ["codex", "claude", "pi"], hard: [SOL, NEON, SONNET], other: [SOL, NEON, SONNET], rotation: { [SOL]: 1, [NEON]: 1 }, effort: CODING },
	qa: { cli: ["pi", "codex", "claude"], hard: [TERRA, DEEPSEEK], other: [DEEPSEEK, TERRA], effort: maxFixed },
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
		} else if (effort?.rule === "range") {
			const lo = FIXED_EFFORTS.indexOf(effort.min);
			const hi = FIXED_EFFORTS.indexOf(effort.max);
			if (lo < 0 || hi < 0 || lo > hi) problems.push(`role ${role} has a range effort without a valid min..max`);
		} else if (effort?.rule !== "jev") problems.push(`role ${role} has no effort rule`);
		for (const [id, by] of Object.entries(effort?.byModel ?? {})) {
			if (!own(models, id)) problems.push(`role ${role} byModel names ${id}, which is not in models`);
			const valid = typeof by?.value === "string" ? FIXED_EFFORTS.includes(by.value) : FIXED_EFFORTS.indexOf(by?.min) >= 0 && FIXED_EFFORTS.indexOf(by?.min) <= FIXED_EFFORTS.indexOf(by?.max);
			if (!valid) problems.push(`role ${role} byModel ${id} has no valid value or min..max`);
			if (NO_MAX.includes(id) && [by?.value, by?.max].includes("max")) problems.push(`role ${role} gives ${id} max thinking`);
		}
		const stageIds = [...(entry.hard ?? []), ...(entry.other ?? [])];
		if (stageIds.some((id) => NO_MAX.includes(id)) && (effort?.value === "max" || effort?.max === "max")) problems.push(`role ${role} gives Opus or Astra max thinking`);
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
	const rows = Object.fromEntries(
		Object.entries(table.roles).map(([role, e]) => [
			role,
			{
				cli: e.cli,
				...(e.selection ? { selection: e.selection } : {}),
				hard: e.hard,
				other: e.other,
				...(e.rotation ? { rotation: e.rotation } : {}),
				effort: e.effort,
			},
		]),
	);
	assert.deepEqual(rows, SPEC_1_1);
});

test("R1.2 coding orders are exact: Sol and Neon rotate, then Sonnet; no Opus, Astra or agy", () => {
	const table = readTable();
	for (const role of ["backend", "debugger", "planner", "devops"]) {
		for (const stage of STAGES) assert.deepEqual(lookup(table, role, stage).order, [SOL, NEON, SONNET]);
		assert.deepEqual(Object.keys(table.roles[role].rotation), [SOL, NEON]);
	}
	// 2026-12-11 owner decision: coding roles never list Opus, Astra or agy models.
	for (const role of ["planner", "backend", "debugger", "devops", "frontend", "designer", "explore", "librarian", "qa"]) {
		for (const stage of STAGES) {
			const order = lookup(table, role, stage).order;
			for (const forbidden of [OPUS, ASTRA, AGY_OPUS, AGY_SONNET, AGY_NEON]) {
				assert.ok(!order.includes(forbidden), `${role} ${stage} must not include ${forbidden}`);
			}
		}
	}
});

test("R1.2b balanced spec R1 model contract: canonicalModel and pi.effortByUse (write, review, default) of agy Opus, agy Sonnet, agy Neon and Neon", () => {
	const { models } = readTable();
	assert.deepEqual(
		[AGY_OPUS, AGY_SONNET, AGY_NEON, NEON].map((id) => [id, models[id].label, models[id].cli, models[id].company, models[id].canonicalModel, models[id].pi.ref, models[id].pi.canEdit, models[id].pi.effortByUse]),
		[
			[AGY_OPUS, "Opus 5.5 (agy)", "agy", "anthropic", OPUS_55, "agy/claude-opus-5-5", true, { write: "high", review: "high", default: "high" }],
			[AGY_SONNET, "Sonnet 5.5 (agy)", "agy", "anthropic", SONNET_55, "agy/claude-sonnet-5-5", true, { write: "high", review: "high", default: "high" }],
			[AGY_NEON, "Neon (agy)", "agy", "google", NEON, "agy/gemini-4-neon", true, { write: "medium", review: "xhigh", default: "xhigh" }],
			[NEON, "Neon", "pi", "google", NEON, "google-ai-ultra/gemini-4-neon", true, undefined],
		],
	);
	// The Max entries keep their refs: the agy paths are added, not swapped in.
	assert.equal(models[OPUS].pi.ref, "anthropic/claude-opus-5-6");
	assert.equal(models[SONNET].pi.ref, "anthropic/claude-sonnet-5-6");
	assert.equal(models[OPUS_55].pi.ref, "anthropic/claude-opus-5-5");
	assert.equal(models[SONNET_55].pi.ref, "anthropic/claude-sonnet-5-5");
});

test("R1.3 spec 1-3: ten task types, each with the spec's first candidate and an avoid note", () => {
	const table = readTable();
	assert.deepEqual(table.taskTypes.map((t) => [t.key, t.role, t.stage, t.first]), SPEC_1_3);
	for (const type of table.taskTypes) {
		assert.ok(typeof type.label === "string" && type.label.length > 0, `${type.key} has a label`);
		assert.ok(typeof type.avoid === "string" && type.avoid.length > 0, `${type.key} has an avoid note`);
	}
	assert.equal(new Set(table.taskTypes.map((t) => t.key)).size, table.taskTypes.length, "task type keys are unique");
	// The raw order starts with Sol; taskTypes (not used for routing) keeps its spec 1-3 first.
	assert.equal(lookup(table, "debugger", "other").first, SOL);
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

test("R2.1 backend hard: the raw order starts with Sol (codex)", () => {
	const table = readTable();
	const got = lookup(table, "backend", "hard");
	assert.equal(got.first, SOL);
	assert.equal(table.models[got.first].cli, "codex");
});

test("R2.2 backend not hard: first candidate is Sol (codex)", () => {
	const table = readTable();
	const got = lookup(table, "backend", "other");
	assert.equal(got.first, SOL);
	assert.equal(table.models[got.first].cli, "codex");
});

test("R2.3 planner: Sol and Neon rotate before Sonnet in both stages, effort fixed at xhigh", () => {
	const table = readTable();
	for (const stage of STAGES) {
		const got = lookup(table, "planner", stage);
		assert.deepEqual(got.order, [SOL, NEON, SONNET]);
		assert.deepEqual(got.effort, { rule: "fixed", value: "xhigh" });
	}
});

test("R2.4 explore, librarian and qa: Terra > DeepSeek when hard, DeepSeek > Terra otherwise, both at max; devops: Sol and Neon rotate before Sonnet", () => {
	const table = readTable();
	for (const role of ["explore", "librarian", "qa"]) {
		assert.deepEqual(lookup(table, role, "hard").order, [TERRA, DEEPSEEK], `${role} hard`);
		assert.deepEqual(lookup(table, role, "other").order, [DEEPSEEK, TERRA], `${role} other`);
		assert.deepEqual(lookup(table, role, "hard").cli, ["pi", "codex", "claude"], `${role} cli`);
		assert.deepEqual(lookup(table, role, "hard").effort, { rule: "fixed", value: "max" }, `${role} effort`);
	}
	for (const stage of STAGES) {
		const got = lookup(table, "devops", stage);
		assert.deepEqual(got.order, [SOL, NEON, SONNET], `devops ${stage}`);
		assert.deepEqual(got.cli, ["codex", "claude", "pi"], "devops cli");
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

test("R2.6 reviewer and verifier (Opus, Astra or Neon since 2026-12-11) are company pairs, so no single first candidate is named", () => {
	const table = readTable();
	for (const role of ["reviewer", "verifier"]) {
		for (const stage of STAGES) {
			const got = lookup(table, role, stage);
			assert.equal(got.first, undefined, `${role} ${stage} has no fixed first candidate`);
			assert.deepEqual(got.order, [OPUS, ASTRA, NEON]);
			assert.deepEqual(got.effort, REVIEW);
		}
	}
	assert.deepEqual(table.roles.reviewer.rotation, { [OPUS]: 1, [ASTRA]: 1, [NEON]: 1 });
	// Equal turns go Opus, Astra, Neon: the rotation's key order breaks the tie.
	assert.deepEqual(Object.keys(table.roles.reviewer.rotation), [OPUS, ASTRA, NEON]);
	assert.equal(table.roles.verifier.rotation, undefined);
});

test("R2.7 R5 public table & balanced spec R1-R2: Sol is first structurally with official Codex ref, Neon follows without Codex; native Hydrogen can write while agy Hydrogen stays read-only", () => {
	const table = readTable();
	assert.equal(lookup(table, "backend", "hard").first, SOL, "the raw backend hard order starts with Sol");
	assert.equal(firstForPiChild(table, "backend", "hard", { needsEdit: true }), SOL);
	assert.equal(firstForPiChild(table, "backend", "hard", { needsEdit: false }), SOL);
	assert.equal(lookup(table, "backend", "other").first, SOL, "the Orca worker starts backend other with Sol");
	assert.equal(firstForPiChild(table, "backend", "other", { needsEdit: true }), SOL);
	assert.equal(firstForPiChild(table, "backend", "other", { needsEdit: false }), SOL);
	// Without Codex/OpenAI pi candidates available, the next candidate is native Neon.
	const withoutOpenai = clone(table);
	for (const m of Object.values(withoutOpenai.models)) if (m.company === "openai") delete m.pi;
	assert.equal(firstForPiChild(withoutOpenai, "backend", "hard", { needsEdit: true }), NEON);
	assert.equal(firstForPiChild(withoutOpenai, "backend", "other", { needsEdit: true }), NEON);
	// A user overlay ref on OpenAI overrides the shipped ref while keeping Sol first.
	const owner = clone(table);
	for (const [id, m] of Object.entries(owner.models)) if (m.company === "openai") m.pi = { ref: `openai/${id}`, canEdit: true };
	assert.equal(firstForPiChild(owner, "backend", "other", { needsEdit: true }), SOL);
	assert.equal(firstForPiChild(owner, "backend", "other", { needsEdit: false }), SOL);
	assert.equal(owner.models[SOL].pi.ref, `openai/${SOL}`);
	// A test table with a read-only (agy) model first: a writing child must pass over it, a reading one may take it.
	const readOnlyFirst = clone(table);
	readOnlyFirst.roles.backend.hard = [HYDROGEN, NEON];
	assert.equal(firstForPiChild(readOnlyFirst, "backend", "hard", { needsEdit: true }), NEON);
	assert.equal(firstForPiChild(readOnlyFirst, "backend", "hard", { needsEdit: false }), HYDROGEN);
	// Native Hydrogen is a separate writable ref.
	const nativeHydrogenFirst = clone(table);
	nativeHydrogenFirst.roles.backend.hard = [HYDROGEN_NATIVE, NEON];
	assert.equal(firstForPiChild(nativeHydrogenFirst, "backend", "hard", { needsEdit: true }), HYDROGEN_NATIVE);
	assert.equal(firstForPiChild(nativeHydrogenFirst, "backend", "hard", { needsEdit: false }), HYDROGEN_NATIVE);
});

// --- Requirement 3: real ids, checked against a second source where the repository has one ---

test("R3.1 the table's models are exactly the known real ids (a typo fails here)", () => {
	const table = readTable();
	assert.deepEqual(Object.keys(table.models).sort(), [...KNOWN_MODEL_IDS].sort());
	// The taskTypes rows stay as spec 1-3 wrote them (advisory rows not used by routing): exactly these five now name a model
	// the 2026-12-11 coding orders leave out (Astra, Opus, Hydrogen); nothing else is wrong.
	assert.deepEqual(validateTable(table), [
		"task type cli-ops-failure-modes: first gpt-6.3-astra is not in backend hard",
		"task type guard-security-long-session: first claude-opus-5-6 is not in backend hard",
		"task type strict-short-format: first gemini-4-hydrogen is not in backend other",
		"task type intermittent-bug: first gpt-6.3-astra is not in debugger hard",
		"task type failure-network-concurrency-cause: first claude-opus-5-6 is not in debugger hard",
	]);
});

test("R3.2 pi refs match xiegent-task.json (Anthropic/DeepSeek/agy), official Codex (OpenAI), and writable native Hydrogen vs read-only agy Hydrogen", () => {
	const table = readTable();
	const task = JSON.parse(readText("config", "xiegent-task.json"));
	const configured = new Set();
	for (const entry of Object.values(task.agents)) for (const id of [entry.model, ...(entry.fallback ?? [])]) if (id) configured.add(id);
	const agyConfigured = Object.values(task.categories).map((c) => c.model).filter((m) => typeof m === "string" && m.startsWith("agy/"));
	for (const [id, model] of Object.entries(table.models)) {
		const ref = model.pi.ref;
		if (model.company === "openai") {
			assert.equal(ref, `openai-codex/${id}`, `${id}: official ChatGPT subscription Codex ref`);
			assert.equal(model.pi.canEdit, true, `${id}: a pi child on OpenAI Codex can edit`);
			continue;
		}
		// The 5.5 entries are legacy identities only: no shipped role or fallback names them any more.
		if ([OPUS_55, SONNET_55].includes(id)) assert.ok(!configured.has(ref), `${id}: ${ref} is legacy, not a shipped default`);
		else if (ref.startsWith("anthropic/") || ref.startsWith("commandcode/")) assert.ok(configured.has(ref), `${id}: ${ref} is not a model id in config/xiegent-task.json`);
		if (ref.startsWith("agy/") && model.canonicalModel !== undefined && model.canonicalModel !== id) {
			// agy Claude and agy Neon: no shipped category's model (agy Neon is only the cross-review fallback); the ref is agy/<canonical model>.
			assert.equal(ref, `agy/${model.canonicalModel}`, `${id}: agy twin ref`);
			assert.equal(model.pi.canEdit, true, `${id}: an R2 write path`);
		} else if (ref.startsWith("agy/")) {
			assert.ok(agyConfigured.some((m) => m.startsWith(`${ref}-`)), `${id}: no agy/ category in config/xiegent-task.json starts with ${ref}-`);
			assert.equal(model.pi.canEdit, false, `${id}: the agy multimodal model is read-only`);
		} else {
			if (id === HYDROGEN_NATIVE) assert.equal(model.canonicalModel, HYDROGEN, `${id}: native Hydrogen maps to canonicalModel ${HYDROGEN}`);
			assert.equal(model.pi.canEdit, true, `${id}: a pi child on this model can edit`);
		}
	}
});

test("R3.3 every model pins its exact worker CLI and pi.ref (spec 1-1, config/xiegent-task.json and R5 public table)", () => {
	const table = readTable();
	// Worker CLI per model: pin every entry so Astra/Hydrogen swaps cannot hide inside backend/debugger's 3-CLI list.
	const clis = Object.fromEntries(Object.entries(table.models).map(([id, m]) => [id, m.cli]));
	assert.deepEqual(clis, {
		[OPUS]: "claude",
		[SONNET]: "claude",
		[OPUS_55]: "claude",
		[SONNET_55]: "claude",
		[FABLE]: "claude",
		[NEON]: "pi",
		[HYDROGEN]: "agy",
		[HYDROGEN_NATIVE]: "pi",
		[ASTRA]: "codex",
		[SOL]: "codex",
		[TERRA]: "codex",
		[DEEPSEEK]: "pi",
		[AGY_OPUS]: "agy",
		[AGY_SONNET]: "agy",
		[AGY_NEON]: "agy",
	});
	// Exact pi.ref per model: pin every entry so swapping two valid ids fails.
	const piRefs = Object.fromEntries(Object.entries(table.models).map(([id, m]) => [id, m.pi?.ref]));
	assert.deepEqual(piRefs, {
		[OPUS]: "anthropic/claude-opus-5-6",
		[SONNET]: "anthropic/claude-sonnet-5-6",
		[OPUS_55]: "anthropic/claude-opus-5-5",
		[SONNET_55]: "anthropic/claude-sonnet-5-5",
		[FABLE]: "anthropic/claude-fable-5-2",
		[NEON]: "google-ai-ultra/gemini-4-neon",
		[HYDROGEN]: "agy/gemini-4-hydrogen",
		[HYDROGEN_NATIVE]: "google-ai-ultra/gemini-4-hydrogen",
		[ASTRA]: "openai-codex/gpt-6.3-astra",
		[SOL]: "openai-codex/gpt-6.2-sol",
		[TERRA]: "openai-codex/gpt-6.1-terra",
		[DEEPSEEK]: "commandcode/deepseek/deepseek-v4.1-flash-fast",
		[AGY_OPUS]: "agy/claude-opus-5-5",
		[AGY_SONNET]: "agy/claude-sonnet-5-5",
		[AGY_NEON]: "agy/gemini-4-neon",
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
	const typos = ["claude-opus-5-4", "gemini-4-neon-xhigh", "gpt-6.2-Sol", "gpt-6.1-sol", "gpt-6.2-astra", "gpt-6.3-Astra", "deepseek-v4.1-flash", "claude-fable-5-2 "];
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
	badEffort.roles.planner.effort = { rule: "fixed", value: "turbo" };
	assert.ok(validateTable(badEffort).includes("role planner has a fixed effort without a valid value"));
	// Opus and Astra never get max thinking, by the role's effort or by byModel; a byModel entry must be valid and name a table model.
	const opusMax = readTable();
	opusMax.roles["security-reviewer"].effort = { rule: "fixed", value: "max" };
	assert.ok(validateTable(opusMax).includes("role security-reviewer gives Opus or Astra max thinking"));
	const astraByModelMax = readTable();
	astraByModelMax.roles.reviewer.effort.byModel[ASTRA] = { min: "xhigh", max: "max" };
	assert.ok(validateTable(astraByModelMax).includes(`role reviewer gives ${ASTRA} max thinking`));
	const badByModel = readTable();
	badByModel.roles.backend.effort.byModel[SOL] = { min: "max", max: "high" };
	badByModel.roles.backend.effort.byModel["gpt-9"] = { value: "high" };
	assert.ok(validateTable(badByModel).includes(`role backend byModel ${SOL} has no valid value or min..max`));
	assert.ok(validateTable(badByModel).includes("role backend byModel names gpt-9, which is not in models"));
	const badRange = readTable();
	badRange.roles.reviewer.effort = { rule: "range", min: "xhigh", max: "high" };
	assert.ok(validateTable(badRange).includes("role reviewer has a range effort without a valid min..max"));
	const noEffort = readTable();
	delete noEffort.roles.backend.effort;
	assert.ok(validateTable(noEffort).includes("role backend has no effort rule"));

	const strayType = readTable();
	strayType.taskTypes[0].first = DEEPSEEK;
	assert.ok(validateTable(strayType).some((p) => /task type multi-file-coherence: first deepseek-v4\.1-flash-fast is not in backend hard/.test(p)));

	const badModelCli = readTable();
	badModelCli.models[OPUS].cli = "gemini";
	assert.ok(validateTable(badModelCli).some((p) => /model claude-opus-5-6 has an unknown cli/.test(p)));

	const badCompany = readTable();
	badCompany.models[SOL].company = "open-ai";
	assert.ok(validateTable(badCompany).some((p) => /model gpt-6\.2-sol has an unknown company/.test(p)));

	// The company of each model is what spec section 2 pairs on: pin it.
	const companies = Object.fromEntries(Object.entries(readTable().models).map(([id, m]) => [id, m.company]));
	assert.deepEqual(companies, { [OPUS]: "anthropic", [SONNET]: "anthropic", [OPUS_55]: "anthropic", [SONNET_55]: "anthropic", [FABLE]: "anthropic", [NEON]: "google", [HYDROGEN]: "google", [HYDROGEN_NATIVE]: "google", [ASTRA]: "openai", [SOL]: "openai", [TERRA]: "openai", [DEEPSEEK]: "deepseek", [AGY_OPUS]: "anthropic", [AGY_SONNET]: "anthropic", [AGY_NEON]: "google" });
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
	assert.match(text, /gpt-6\.3-astra/);
});
