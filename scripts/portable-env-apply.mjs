import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { platformContext, resolvePrivateDir } from "../extensions/shared/portable-env.ts";
import { applyOverlay } from "../extensions/xiegent-ux/portable-env/overlay.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoDir = path.resolve(here, "..");
const homedir = os.homedir();
const privateDir = resolvePrivateDir(process.env, homedir);
const agentDir =
	process.env.PI_CODING_AGENT_DIR && process.env.PI_CODING_AGENT_DIR !== ""
		? process.env.PI_CODING_AGENT_DIR
		: path.join(homedir, ".pi", "agent");

const ctx = platformContext({ homedir, env: process.env });
const force = process.env.XIEGENT_FORCE_LINK === "1";

try {
	const res = await applyOverlay({
		repoDir,
		privateDir,
		agentDir,
		homedir,
		ctx,
		force,
	});
	for (const p of res.linked) {
		console.log(`linked  ${p}`);
	}
	for (const p of res.written) {
		console.log(`written ${p}`);
	}
	for (const w of res.warnings) {
		console.log(`WARNING ${w}`);
	}
	if (res.notice) {
		console.log(res.notice);
	}
} catch (err) {
	const msg = err instanceof Error ? err.message : String(err);
	console.error(`ERROR   ${msg}`);
	process.exitCode = 1;
}
