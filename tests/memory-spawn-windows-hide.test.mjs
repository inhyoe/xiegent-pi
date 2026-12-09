// Reflection and tidy children must start with windowsHide: true. Without it, a
// console child of a process that has no console opens a visible window on
// Windows (2026-12-09: dozens of windows appeared while the memory tests ran).
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { runReflection } from "../extensions/xiegent-memory/reflect-run.ts";
import { runTidyModel } from "../extensions/xiegent-memory/tidy-run.ts";

/** Replaces child_process.spawn with a recorder that throws, so no child starts. */
async function captureSpawnOptions(run) {
	const saved = cp.spawn;
	const calls = [];
	cp.spawn = (command, args, options) => {
		calls.push({ command, args, options });
		throw new Error("spawn captured by test");
	};
	syncBuiltinESMExports();
	try {
		await assert.rejects(run(), /spawn captured by test/);
	} finally {
		cp.spawn = saved;
		syncBuiltinESMExports();
	}
	return calls;
}

for (const [name, run] of [
	["runReflection", () => runReflection("prompt", { model: "x/y", timeoutMs: 1000 })],
	["runTidyModel", () => runTidyModel("prompt", { model: "x/y", timeoutMs: 1000 })],
]) {
	test(`${name}: 자식 프로세스를 windowsHide: true로 띄운다`, async () => {
		const calls = await captureSpawnOptions(run);
		assert.equal(calls.length, 1, "exactly one child is spawned");
		assert.equal(calls[0].options.windowsHide, true);
		assert.equal(calls[0].options.shell, false, "shell stays off");
	});
}
