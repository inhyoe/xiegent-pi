import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyPublicDefaults } from "../extensions/shared/public-defaults.ts";

const ko = process.env.XIEGENT_LANGUAGE === "ko";
const here = path.dirname(fileURLToPath(import.meta.url));
const repoDir = path.resolve(here, "..");
const homedir = os.homedir();
const envAgentDir = process.env.PI_CODING_AGENT_DIR?.trim();
const agentDir = envAgentDir || path.join(homedir, ".pi", "agent");

try {
	const res = applyPublicDefaults({ repoDir, agentDir, homedir, env: process.env });
	for (const p of res.created) {
		console.log(`${ko ? "생성    " : "created "}${p}`);
	}
	for (const p of res.updated) {
		console.log(`${ko ? "갱신    " : "updated "}${p}`);
	}
	for (const p of res.kept) {
		console.log(`${ko ? "유지    " : "kept    "}${p}`);
	}
	for (const w of res.warnings) {
		console.log(`${ko ? "경고    " : "WARNING "}${w}`);
	}
} catch (err) {
	const msg = err instanceof Error ? err.message : String(err);
	console.error(`${ko ? "오류    " : "ERROR   "}${msg}`);
	process.exitCode = 1;
}
