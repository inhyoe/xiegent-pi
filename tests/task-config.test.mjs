// Regression guard for config/xiegent-task.json (extensions/xiegent-task/index.ts).
// f9f4fea dropped agents.qa.fallback, so a 429 on dlab/deepseek-v4-1-flash failed QA tasks
// instead of resting the model and moving to the backup chain.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parallelGuardConfig, parseTaskConfig, roleConfig, splitGuardConfig } from "../extensions/xiegent-task/spec.ts";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const configPath = path.resolve(repoRoot, process.env.XIEGENT_TASK_CONFIG ?? "config/xiegent-task.json");
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));

const agents = config.agents ?? {};

test("qa has a non-empty fallback chain", () => {
	const fallback = agents.qa?.fallback;
	assert.ok(Array.isArray(fallback), "agents.qa.fallback must be an array");
	assert.ok(fallback.length > 0, "agents.qa.fallback must not be empty");
});

test("every agent fallback entry is a usable provider/id different from the model, without duplicates", () => {
	for (const [name, agent] of Object.entries(agents)) {
		const fallback = agent?.fallback;
		if (fallback === undefined) continue;
		assert.ok(Array.isArray(fallback), `agents.${name}.fallback must be an array`);
		for (const entry of fallback) {
			assert.equal(typeof entry, "string", `agents.${name}.fallback entries must be strings`);
			assert.ok(entry.trim().length > 0, `agents.${name}.fallback entries must not be empty`);
			assert.ok(entry.includes("/"), `agents.${name}.fallback entry "${entry}" must be shaped provider/id`);
			assert.notEqual(entry, agent.model, `agents.${name}.fallback must not repeat its own model "${entry}"`);
		}
		assert.equal(new Set(fallback).size, fallback.length, `agents.${name}.fallback must not contain duplicates`);
	}
});

test("concurrency and timeout limits are sane", () => {
	assert.equal(typeof config.maxConcurrent, "number", "maxConcurrent must be a number");
	assert.ok(config.maxConcurrent >= 8, "maxConcurrent must be at least 8");
	assert.equal(typeof config.timeoutMinutes, "number", "timeoutMinutes must be a number");
	assert.ok(config.timeoutMinutes > 0, "timeoutMinutes must be positive");
});

// parseTaskConfig (extensions/xiegent-task/spec.ts): the shipped config must stay clean, and a
// typo must surface as a warning instead of silently falling back.
test("parseTaskConfig on the shipped config yields zero warnings", () => {
	const { config: parsed, warnings } = parseTaskConfig(config);
	assert.deepEqual(warnings, []);
	assert.equal(parsed.maxConcurrent, config.maxConcurrent);
	assert.equal(parsed.splitGuard, false);
	// route is optional: the shipped config may route backend by difficulty or may not.
	// When present it must parse to a probability threshold; route parsing itself is covered by route*.test.mjs.
	const backendRoute = roleConfig(parsed, "backend")?.route;
	if (backendRoute !== undefined) {
		assert.equal(typeof backendRoute.threshold, "number", "backend.route.threshold must be a number");
		assert.ok(backendRoute.threshold > 0 && backendRoute.threshold <= 1, "backend.route.threshold must be in (0, 1]");
	}
	assert.ok(roleConfig(parsed, "qa")?.fallback?.length > 0);
	assert.equal(roleConfig(parsed, "missing"), undefined);
});

test("a typo role key warns and names the key, without dropping the role", () => {
	const { config: parsed, warnings } = parseTaskConfig({ agents: { backend: { model: "p/m", fallbak: ["p/x"] } } });
	assert.ok(warnings.some((w) => w.includes('"fallbak"')), JSON.stringify(warnings));
	assert.equal(parsed.agents.backend.model, "p/m");
	assert.equal(parsed.agents.backend.fallback, undefined);
});

test("an unknown top-level key warns and the field keeps its default", () => {
	const { config: parsed, warnings } = parseTaskConfig({ maxConcurent: 9 });
	assert.ok(warnings.some((w) => w.includes('"maxConcurent"')), JSON.stringify(warnings));
	assert.equal(parsed.maxConcurrent, 4);
});

test("a model not shaped provider/id warns and is ignored; bad fallback entries are dropped", () => {
	const { config: parsed, warnings } = parseTaskConfig({ agents: { backend: { model: "gpt-5", fallback: ["ok/m", "badmodel"] } } });
	assert.ok(warnings.some((w) => w.includes("gpt-5")), JSON.stringify(warnings));
	assert.ok(warnings.some((w) => w.includes("badmodel")), JSON.stringify(warnings));
	assert.equal(parsed.agents.backend.model, undefined);
	assert.deepEqual(parsed.agents.backend.fallback, ["ok/m"]);
});

test("an unknown thinking level warns and is ignored; a known one is kept", () => {
	const { config: parsed, warnings } = parseTaskConfig({ agents: { a: { model: "p/m", thinking: "ultra" }, b: { model: "p/m", thinking: "xhigh" } } });
	assert.ok(warnings.some((w) => w.includes("ultra")), JSON.stringify(warnings));
	assert.equal(parsed.agents.a.thinking, undefined);
	assert.equal(parsed.agents.b.thinking, "xhigh");
});

test("numbers below their minimum are clamped", () => {
	const { config: parsed } = parseTaskConfig({ maxConcurrent: 0, timeoutMinutes: 0, maxEffortTimeoutMinutes: -5, retries: -1 });
	assert.equal(parsed.maxConcurrent, 1);
	assert.equal(parsed.timeoutMinutes, 1);
	assert.equal(parsed.maxEffortTimeoutMinutes, 1);
	assert.equal(parsed.retries, 0);
});

test("wrong types warn and fall back to defaults instead of crashing", () => {
	const { config: parsed, warnings } = parseTaskConfig({ maxConcurrent: "many", retries: "two", agents: "nope" });
	assert.equal(warnings.length, 3, JSON.stringify(warnings));
	assert.equal(parsed.maxConcurrent, 4);
	assert.equal(parsed.retries, 2);
	assert.deepEqual(parsed.agents, {});
});

test("splitGuard false turns the derived guard off; a partial object is merged with the defaults", () => {
	assert.equal(parseTaskConfig({ splitGuard: false }).config.splitGuard, false);
	assert.equal(splitGuardConfig(parseTaskConfig({ splitGuard: false }).config), undefined);
	const merged = splitGuardConfig(parseTaskConfig({ splitGuard: { maxFiles: 2 } }).config);
	assert.deepEqual(merged, { roles: ["backend", "frontend"], maxFiles: 2, maxPromptChars: 5000 });
	assert.equal(parallelGuardConfig(parseTaskConfig({ parallelGuard: false }).config), undefined);
	assert.deepEqual(parallelGuardConfig(parseTaskConfig({}).config), { exemptRoles: ["devops"] });
});

test("panel and route are validated; route.threshold defaults to 0.7", () => {
	const { config: parsed, warnings } = parseTaskConfig({
		agents: { reviewer: { panel: [{ model: "p/a", thinking: "low" }, { model: "bad" }] }, backend: { model: "p/m", route: { simple: ["p/s"] } } },
	});
	assert.deepEqual(parsed.agents.reviewer.panel, [{ model: "p/a", thinking: "low" }]);
	assert.ok(warnings.some((w) => w.includes("bad")), JSON.stringify(warnings));
	assert.deepEqual(parsed.agents.backend.route, { simple: ["p/s"], threshold: 0.7 });
});

test("an empty or missing config yields the defaults", () => {
	for (const raw of [{}, undefined]) {
		const { config: parsed, warnings } = parseTaskConfig(raw);
		assert.deepEqual(warnings, []);
		assert.equal(parsed.maxConcurrent, 4);
		assert.equal(parsed.timeoutMinutes, 20);
		assert.equal(parsed.maxEffortTimeoutMinutes, 30);
		assert.equal(parsed.retries, 2);
		assert.deepEqual(parsed.agents, {});
		assert.deepEqual(parsed.categories, {});
	}
	const broken = parseTaskConfig("nope");
	assert.equal(broken.warnings.length, 1);
	assert.equal(broken.config.maxConcurrent, 4);
});
