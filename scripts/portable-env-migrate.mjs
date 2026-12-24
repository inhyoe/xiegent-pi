import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePrivateDir } from "../extensions/shared/portable-env.ts";
import { applyMigration, planMigration } from "../extensions/xiegent-ux/portable-env/migrate.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const homedir = os.homedir();
const repoDir = process.env.XIEGENT_REPO_DIR ? process.env.XIEGENT_REPO_DIR : path.resolve(here, "..");
const privateDir = resolvePrivateDir(process.env, homedir);
const agentDir =
	process.env.PI_CODING_AGENT_DIR && process.env.PI_CODING_AGENT_DIR !== ""
		? process.env.PI_CODING_AGENT_DIR
		: path.join(homedir, ".pi", "agent");
const backupRoot = process.env.XIEGENT_BACKUP_ROOT ? process.env.XIEGENT_BACKUP_ROOT : path.join(homedir, ".xiegent", "backups");
const apply = process.argv.slice(2).includes("--apply");

// One-time migration: rerunning it on another PC would overwrite the owner's overlay with that PC's
// settings and drop its `-` removals, so it refuses once the overlay settings exist.
const existingOverlay = path.join(privateDir, "overlay", "settings.overlay.json");
if (fs.existsSync(existingOverlay)) {
	console.error(`refused: ${existingOverlay} already exists - the migration already ran; edit the overlay in the private repo instead`);
	process.exit(1);
}

try {
	const plan = planMigration({ agentDir, homedir, repoDir, privateDir });
	for (const file of plan.files) {
		const dest = path.join(privateDir, ...file.relPath.split("/"));
		let status = "new";
		try {
			if (fs.lstatSync(dest).isFile()) status = fs.readFileSync(dest, "utf8") === file.text ? "unchanged" : "changed";
		} catch {
			status = "new";
		}
		console.log(`${status} ${file.relPath} ${Buffer.byteLength(file.text, "utf8")}`);
	}
	for (const s of plan.skipped) console.log(`skipped ${s.path}: ${s.reason}`);
	for (const w of plan.warnings) console.log(`warning ${w}`);
	if (plan.blocking.length > 0) {
		for (const b of plan.blocking) console.error(b);
		process.exitCode = 1;
	} else if (apply) {
		const res = applyMigration(plan, { backupRoot });
		console.log(`backup ${res.backupDir}`);
		console.log(`written ${res.written.length} unchanged ${res.unchanged.length}`);
	}
} catch (err) {
	console.error(err instanceof Error ? err.message : String(err));
	process.exitCode = 1;
}
