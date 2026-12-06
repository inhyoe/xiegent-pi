// Use-case scenario: a child is told to call a tool by the name it actually receives.
// Bug type "the prompt's tool name differs from the real tool name" (5 retro cases). Source: #250 (8a181ae) and
// the retro notes/csearch-subagent-tool-name-mismatch.md: the four role prompts said `semantic_search` while the
// child was given `mcp__csearch__semantic_search`, so children made 0 calls in 547 sessions.
//
// 장면: 리드가 explore·debugger·planner·reviewer 하위를 띄우면, 하위가 실제로 받는 MCP 도구 이름이 그 역할
// 프롬프트에 그대로(백틱으로 감싼 전체 이름) 적혀 있다. 그 도구를 받지 않는 역할의 프롬프트에는 그 이름이 없다.
//
// Real path, no stubs: the role prompt is read by the harness's own parser (parseAgentFile, the one loadAgents
// uses) from the shipped agents/*.md, and the tool list is the `--tools` argument the real runChild builds; a stub
// spawn captures the arguments and the prompt file and starts no process. Expected names come from the product
// (the spawn arguments), never from this file.
//
// Revert proof (design 3.2-4): revert 8a181ae (the four agents/*.md lines) -> "every MCP tool the child receives
// is named in its role prompt" fails for explore, debugger, planner and reviewer.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createChildState, runChild } from "../extensions/xiegent-task/child-run.ts";
import { parseAgentFile } from "../extensions/xiegent-task/index.ts";
import { tmpDir } from "./tmp.mjs";

const AGENTS_DIR = fileURLToPath(new URL("../extensions/xiegent-task/agents/", import.meta.url));
const ROLE_FILES = fs.readdirSync(AGENTS_DIR).filter((f) => f.endsWith(".md")).sort();
const MCP_TOKEN = /`(mcp__[A-Za-z0-9_]+)`/g;

/** A user setup with csearch configured in the agent dir's mcp.json (the only condition the harness checks). */
function setup() {
	const root = tmpDir("xg-scenario-role-tools-");
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { csearch: { command: "csearch", args: ["mcp"] } } }));
	return { root, agentDir, cwd };
}

/** Starts the child the way the task tool does and returns what it would receive: tool names and prompt text. */
async function childLaunch(fx, target, def) {
	const spec = {
		label: "l",
		target,
		prompt: "p",
		systemPrompt: def.prompt,
		tools: def.tools?.length ? def.tools : ["read"],
		cwd: fx.cwd,
		timeoutMs: 10_000,
		model: "commandcode/deepseek/deepseek-v4.1-flash-fast",
	};
	let seen;
	const stubSpawn = (_command, args) => {
		const promptFile = args[args.indexOf("--append-system-prompt") + 1];
		seen = { tools: args[args.indexOf("--tools") + 1].split(","), prompt: fs.readFileSync(promptFile, "utf8") };
		throw new Error("stop after capturing spawn args");
	};
	await runChild(spec, createChildState(spec), 4, undefined, () => {}, {
		spawnFn: stubSpawn,
		codegraphOpts: { agentDir: fx.agentDir, cwd: fx.cwd, homeDir: fx.root, pathDirs: [], log: () => {}, baseEnv: { XIEGENT_DOCS_MCP: "off", PI_CODING_AGENT_DIR: fx.agentDir } },
	}).catch(() => {});
	assert.ok(seen, `runChild must reach the spawn for ${target}`);
	return seen;
}

test("하위를 띄울 때 하위가 받는 MCP 도구 이름은 그 역할 프롬프트에 그 이름 그대로 적혀 있고, 프롬프트가 적은 MCP 이름은 그 하위가 받는 도구다", async () => {
	const fx = setup();
	const withMcp = [];
	for (const file of ROLE_FILES) {
		const def = parseAgentFile(path.join(AGENTS_DIR, file));
		assert.ok(def, `the harness must parse ${file}`);
		const launch = await childLaunch(fx, `agent:${def.name}`, def);
		const granted = launch.tools.filter((t) => t.startsWith("mcp__"));
		const named = [...launch.prompt.matchAll(MCP_TOKEN)].map((m) => m[1]);
		for (const tool of granted) {
			assert.ok(named.includes(tool), `every MCP tool the child receives is named in its role prompt: ${def.name} gets ${tool}, its prompt names ${JSON.stringify(named)}`);
		}
		for (const tool of named) {
			assert.ok(granted.includes(tool), `the role prompt names an MCP tool the child does not get: ${def.name} prompt names ${tool}, it gets ${JSON.stringify(granted)}`);
		}
		if (granted.length) withMcp.push(def.name);
	}
	// Not vacuous: with csearch configured the four search roles receive the tool, and no other role does.
	assert.deepEqual(withMcp.sort(), ["debugger", "explore", "planner", "reviewer"], "the scene covers the roles that receive an MCP tool");
});

test("역할 이름이 'agent:' 접두·대소문자·공백이 달라도 같은 도구를 받고, 그 이름이 프롬프트에 있다", async () => {
	const fx = setup();
	const def = parseAgentFile(path.join(AGENTS_DIR, "explore.md"));
	const launch = await childLaunch(fx, " agent:Explore ", def);
	const granted = launch.tools.filter((t) => t.startsWith("mcp__"));
	assert.equal(granted.length, 1, `the explore child receives one MCP tool: ${JSON.stringify(launch.tools)}`);
	assert.ok([...launch.prompt.matchAll(MCP_TOKEN)].some((m) => m[1] === granted[0]), `the prompt names ${granted[0]} in full`);
});

test("csearch를 설정하지 않은 사용자는 하위에게 MCP 검색 도구가 가지 않는다(대조)", async () => {
	const fx = setup();
	fs.rmSync(path.join(fx.agentDir, "mcp.json"));
	const def = parseAgentFile(path.join(AGENTS_DIR, "explore.md"));
	const launch = await childLaunch(fx, "agent:explore", def);
	assert.deepEqual(launch.tools.filter((t) => t.startsWith("mcp__")), [], "no mcp.json entry, no MCP search tool");
});
