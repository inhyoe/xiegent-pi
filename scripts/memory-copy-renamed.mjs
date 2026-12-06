// Copies a renamed repo's project memory into the new repo's memory project, once
// (docs/specs/2026-11-29-agy-pi-split.md, decision D12 and to-do 20).
//
//   cd <a checkout of the NEW repo> && node scripts/memory-copy-renamed.mjs --from xiegent-8fdbce76
//
// projects/<from>/rules.md and notes/ (with notes/archive) go into this checkout's memory project in
// ONE commit under the memory lock; the source dir stays where it is, for the old repo's checkouts.
// Nothing is overwritten: when this project already has rules.md or a note of the same name, the copy
// is refused and nothing changes (so a second run is refused too). The commit message starts with the
// marker (default [xiegent-split-2026-11-29]) so the split's commits can be found and reverted.
//
// Options: --from <old-dir> (required), --old-name <slug> (default: <old-dir> without -<sha8>),
// --marker <[tag]>, --home <memory store> (default: XIEGENT_MEMORY_HOME, else ~/.xiegent/memory),
// --cwd <checkout> (default: the current directory). Exit 0 on a copy, 1 on a refusal, 2 on bad usage.
import { memoryHome, mergeLegacyProjectByName, projectIdentity } from "../extensions/xiegent-memory/store.ts";

const DEFAULT_MARKER = "[xiegent-split-2026-11-29]";
const USAGE = "usage: node scripts/memory-copy-renamed.mjs --from <old-slug>-<sha8> [--old-name <slug>] [--marker <[tag]>] [--home <dir>] [--cwd <dir>]";
const KNOWN = new Set(["--from", "--old-name", "--marker", "--home", "--cwd"]);

/** Parses `--name value` pairs; returns undefined on an unknown option, a repeated one, or a missing value. */
function parseArgs(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i += 2) {
		const key = argv[i];
		const value = argv[i + 1];
		if (!KNOWN.has(key) || value === undefined || value.startsWith("--") || key in out) return undefined;
		out[key] = value;
	}
	return out;
}

const args = parseArgs(process.argv.slice(2));
if (!args || !args["--from"]) {
	console.error(USAGE);
	process.exit(2);
}
const from = args["--from"];
const oldName = args["--old-name"] ?? from.replace(/-[0-9a-f]{8}$/, "");
const marker = args["--marker"] ?? DEFAULT_MARKER;
const home = args["--home"] ?? memoryHome();
const cwd = args["--cwd"] ?? process.cwd();

const identity = projectIdentity(cwd);
console.log(`memory store: ${home}`);
console.log(`this checkout: ${identity.id} (origin ${identity.remote ?? "none"})`);
try {
	const res = await mergeLegacyProjectByName(home, cwd, from, { copyFromRenamed: oldName, marker });
	console.log(`copied projects/${res.merged} into projects/${res.into} (commit ${res.commit}); the source dir is unchanged`);
} catch (e) {
	console.error(e instanceof Error ? e.message : String(e));
	process.exit(1);
}
