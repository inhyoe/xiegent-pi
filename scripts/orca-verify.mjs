// Consume only Orca's structured last message. A worker verdict is NOT a lead verification.
import { readFileSync } from "node:fs";

function worker(input, dispatch) {
	const r = input?.result;
	const state = r?.status?.worker;
	const execution = input?.ok === true && dispatch && r?.dispatchId === dispatch &&
		["succeeded", "failed", "stopped", "cancelled", "running", "starting", "queued"].includes(state) ? state : "unknown";
	const pending = { execution, reported: "UNVERIFIED", next: "verify" };
	if (["failed", "stopped", "cancelled"].includes(execution)) return { ...pending, next: "fix" };
	if (execution !== "succeeded") return execution === "unknown" ? pending : { ...pending, next: "wait" };
	const messages = r.transcript?.messages;
	const last = Array.isArray(messages) && messages.at(-1);
	if (r.source !== "transcript" || last?.role !== "assistant" || !Array.isArray(last.blocks)) return pending;
	const block = last.blocks.at(-1);
	if (block?.type !== "text" || typeof block.text !== "string") return pending;
	const lines = last.blocks.filter((b) => b?.type === "text").flatMap((b) => String(b.text).trimEnd().split(/\r?\n/));
	if (lines.filter((line) => /^\s*Verification:/i.test(line)).length !== 1) return pending;
	const match = /^Verification: (PASS|FAIL) (0|[1-9]\d{0,8})\/([1-9]\d{0,8})$/.exec(block.text.trimEnd().split(/\r?\n/).at(-1));
	if (!match) return pending;
	const [, reported, ok, count] = match;
	const passed = Number(ok), total = Number(count);
	if (passed > total || (reported === "PASS") !== (passed === total)) return pending;
	return { execution, reported, passed, total, next: reported === "FAIL" ? "fix" : "verify-independently" };
}

const [mode, dispatch] = process.argv.slice(2);
if (mode === "worker") {
	let input;
	try { input = JSON.parse(readFileSync(0, "utf8")); } catch { /* incomplete or non-JSON output is not evidence */ }
	const result = worker(input, dispatch);
	console.log(JSON.stringify(result));
	process.exitCode = result.next === "verify-independently" ? 0 : result.next === "fix" ? 1 : 2;
} else {
	console.error("Usage: orca orchestration worker-read --dispatch ID --json --full --limit 1 | node scripts/orca-verify.mjs worker ID");
	process.exitCode = 2;
}
