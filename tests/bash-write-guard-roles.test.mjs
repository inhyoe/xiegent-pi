// Which processes the bash source-edit guard judges, through the real tool_call
// handler of extensions/xiegent-guard/reads/index.ts: the lead and the
// backend/frontend/devops children edit files anyway, so it skips them; every
// other child role, and a child whose role is unknown, stays guarded. A
// design-gate project keeps the guard for everyone until the user approves,
// because the design gate itself judges only edit/write.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { encodeApproval } from "../extensions/xiegent-guard/design-gate/gate.ts";
import xiegentReads from "../extensions/xiegent-guard/reads/index.ts";

const ENV_KEYS = ["PI_TASK_DEPTH", "PI_TASK_ROLE", "XIEGENT_READS", "XIEGENT_BASH_WRITE_GUARD", "XIEGENT_DESIGN_GATE", "XIEGENT_DESIGN_APPROVAL"];
const COMMAND = "sed -i s/a/b/ src/a.ts";

/** The handler's verdict on one shell call, with only `env` set and `cwd` as the project. */
function verdict(env, { cwd, toolName = "bash", command = COMMAND, callCwd } = {}) {
	const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
	for (const k of ENV_KEYS) delete process.env[k];
	Object.assign(process.env, env);
	try {
		const handlers = [];
		xiegentReads({ on: (name, handler) => name === "tool_call" && handlers.push(handler) });
		const input = toolName === "bg_run" ? { command, label: "t", ...(callCwd ? { cwd: callCwd } : {}) } : { command };
		return handlers[0]({ toolName, toolCallId: "c1", input }, { cwd });
	} finally {
		for (const k of ENV_KEYS) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	}
}

/** Runs `fn` in a fresh project folder, with a design gate config when asked. */
function withProject(designGate, fn) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "xiegent-bash-roles-"));
	try {
		if (designGate) {
			fs.mkdirSync(path.join(cwd, ".pi"));
			fs.writeFileSync(path.join(cwd, ".pi", "design-gate.json"), JSON.stringify({ paths: ["src/**"] }));
		}
		fn(cwd);
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
	}
}

test("the lead and the backend, frontend and devops children may edit source files through bash", () => {
	withProject(false, (cwd) => {
		for (const toolName of ["bash", "bg_run"]) {
			assert.equal(verdict({}, { cwd, toolName }), undefined, `lead ${toolName}`);
			for (const role of ["backend", "frontend", "devops"]) {
				assert.equal(verdict({ PI_TASK_DEPTH: "1", PI_TASK_ROLE: role }, { cwd, toolName }), undefined, `${role} ${toolName}`);
			}
		}
	});
});

test("every other child role stays guarded, and so does an unknown or missing one", () => {
	withProject(false, (cwd) => {
		for (const role of ["reviewer", "security-reviewer", "qa", "designer", "planner", "debugger", "explore", "librarian", "deep", "nonsense", "Backend", "backend,qa", ""]) {
			const env = { PI_TASK_DEPTH: "1", PI_TASK_ROLE: role };
			assert.equal(verdict(env, { cwd })?.block, true, `role ${JSON.stringify(role)}`);
			assert.equal(verdict(env, { cwd, command: "git status" }), undefined, `role ${JSON.stringify(role)}: a read passes`);
		}
		assert.equal(verdict({ PI_TASK_DEPTH: "1" }, { cwd })?.block, true, "no role");
	});
});

test("a waiting design gate holds a bg_run edit whether the session folder or the command's cwd has it", () => {
	withProject(true, (gated) => withProject(false, (free) => {
		const approval = encodeApproval({ kind: "approve", at: Date.now(), expiresAt: Date.now() + 60_000, text: "ok" });
		for (const [cwd, callCwd] of [[gated, free], [free, gated]]) {
			assert.equal(verdict({}, { cwd, callCwd, toolName: "bg_run" })?.block, true, `session ${cwd === gated ? "gated" : "free"}`);
			assert.equal(verdict({ XIEGENT_DESIGN_APPROVAL: approval }, { cwd, callCwd, toolName: "bg_run" }), undefined, "approved");
		}
		assert.equal(verdict({}, { cwd: free, callCwd: free, toolName: "bg_run" }), undefined, "no design gate in either folder");
	}));
});

test("a design-gate project blocks bash source edits for everyone until the user approves", () => {
	withProject(true, (cwd) => {
		const approval = encodeApproval({ kind: "approve", at: Date.now(), expiresAt: Date.now() + 60_000, text: "ok" });
		for (const env of [{}, { PI_TASK_DEPTH: "1", PI_TASK_ROLE: "backend" }]) {
			assert.equal(verdict(env, { cwd })?.block, true, JSON.stringify(env));
			assert.equal(verdict({ ...env, XIEGENT_DESIGN_APPROVAL: approval }, { cwd }), undefined, "approved");
			assert.equal(verdict({ ...env, XIEGENT_DESIGN_GATE: "off" }, { cwd }), undefined, "design gate off");
		}
	});
});
