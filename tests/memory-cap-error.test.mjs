// The rules cap is owned by the store: CapError / isCapError carry the failure kind,
// callers never re-read the message. Driven through the store's public interface.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyWrite, CapError, ensureRepo, isCapError, memoryHome, SCOPE_CAP } from "../extensions/xiegent-memory/store.ts";
import { buildReflectionPrompt } from "../extensions/xiegent-memory/reflect-run.ts";
import { tmpDir } from "./tmp.mjs";

function freshHome() {
	process.env.XIEGENT_MEMORY_HOME = tmpDir("xmem-cap-home-");
	ensureRepo(memoryHome());
	return memoryHome();
}
const write = (home, n, cwd) => applyWrite(home, { scope: "global", target: "rules:all", action: "add", text: "x".repeat(n), cwd });

test("writes just under and exactly at the cap succeed; one byte over throws CapError", async () => {
	const cwd = tmpDir("xmem-cap-work-");
	await write(freshHome(), 15999, cwd);
	await write(freshHome(), 16000, cwd);
	await assert.rejects(write(freshHome(), 16001, cwd), (e) => {
		assert.ok(isCapError(e));
		assert.ok(e instanceof CapError);
		assert.equal(e.bytes, 16001);
		assert.equal(e.cap, 16000);
		assert.equal(e.message, "xiegent-memory: rules for this scope are 16001 bytes (cap 16000); clean them up first");
		return true;
	});
});

test("isCapError rejects look-alikes and non-errors without throwing", () => {
	const text = "xiegent-memory: rules for this scope are 16001 bytes (cap 16000); clean them up first";
	assert.equal(isCapError(new Error(text)), false);
	assert.equal(isCapError({ message: text, bytes: 16001, cap: 16000 }), false);
	assert.equal(isCapError(null), false);
	assert.equal(isCapError(undefined), false);
	assert.equal(isCapError(text), false);
});

test("isCapError accepts an error from another module copy (brand only)", () => {
	const other = Object.assign(new Error("x"), { bytes: 1, cap: 2, [Symbol.for("xiegent.memory.capError.v1")]: true });
	assert.equal(isCapError(other), true);
	assert.equal(isCapError(new CapError(16001, SCOPE_CAP)), true);
});

test("the near-cap prompt keeps the 16,000-byte wording", () => {
	const prompt = buildReflectionPrompt({ conversation: "c", rules: { global: "g", project: "p" }, notes: [], nearCap: ["global"] });
	assert.ok(prompt.includes("Near-cap cleanup for global: the global rules are over 80% of the 16,000-byte cap, so also merge"));
});
