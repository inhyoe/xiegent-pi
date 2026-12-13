import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyPublicDefaults } from "../extensions/shared/public-defaults.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoDir = path.resolve(here, "..");
const homedir = os.homedir();
const agentDir =
	process.env.PI_CODING_AGENT_DIR && process.env.PI_CODING_AGENT_DIR !== ""
		? process.env.PI_CODING_AGENT_DIR
		: path.join(homedir, ".pi", "agent");

try {
	const res = applyPublicDefaults({ repoDir, agentDir, homedir });
	for (const p of res.created) {
		console.log(`created ${p}`);
	}
	for (const p of res.updated) {
		console.log(`updated ${p}`);
	}
	for (const p of res.kept) {
		console.log(`kept    ${p}`);
	}
	for (const w of res.warnings) {
		console.log(`WARNING ${w}`);
	}
} catch (err) {
	const msg = err instanceof Error ? err.message : String(err);
	console.error(`ERROR   ${msg}`);
	process.exitCode = 1;
}
