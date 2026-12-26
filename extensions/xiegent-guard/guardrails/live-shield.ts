/**
 * Runs a bash command with the live checkout write-protected by macOS instead of refusing it.
 *
 * The live guard judges the text of a command, so it also refuses many that only read: code that opens a config file of the checkout, a loop
 * over folders in a variable. For those the system can answer what the text cannot. Under `sandbox-exec` a read works, and these fail whatever
 * program makes them:
 * - any write below the checkout;
 * - outside the temp and cache folders, removing or renaming a file: the refusal also kept such a command from a neighbour of the checkout;
 * - outside them, any write into a `.git` folder: git could make its lock file there and then not remove it.
 *
 * The refusal stays where half a command must not run, or where the protection does not carry:
 * - the guard hits for more than a mention of the checkout in text it cannot follow: it read a write into it (`cp x <checkout>/`,
 *   `cd <checkout> && npm install`) or a removal of a folder around it, or it gave up reading a very long or deeply nested command;
 * - the command says that it removes or moves something, or changes a git repository;
 * - it may hand work to a process outside the sandbox (`ssh`, `osascript`, a terminal's command line);
 * - no `sandbox-exec`: Linux and Windows.
 * This is a safety net for a cooperating agent (docs/adr/0002-read-guard-threat-model.md), not a boundary against hidden code.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isOff } from "../../shared/flags.ts";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** One argument may not grow past the system's limit for all of them (1 MiB on macOS), and the quoting adds to it. */
const MAX_COMMAND_CHARS = 200_000;

/** Programs that pass work to a process which runs outside the sandbox. Read as words of the text: naming one in prose only keeps the refusal. */
const HANDS_OVER_RE =
	/(?:^|[\s;|&("'`/])(?:orca|agy|antigravity|open|osascript|launchctl|tmux|screen|zellij|at|batch|crontab|ssh|docker|podman|colima|lima|limactl|orb|kubectl|sudo|su|doas|code|cursor|zed|watchman|gradlew?|brew)(?=$|[\s"'`;|&),])/im;

/** Commands that say they remove, move or change whole trees. The system stops the ones that do not say it, but only halfway through. */
const REMOVES_RE =
	/(?<![\w.-])(?:rm|rmdir|mv|unlink|shred|truncate|dd|ditto|rimraf|trash)(?![\w-])|(?<![\w.-])ch(?:mod|own|grp|flags)\s[^\n;|&]{0,400}-\w*R|-delete\b|--(?:del|remove-source-files)|\b(?:rm|rmdir|unlink|rename)(?:Sync)?\s*\(|rmtree|rm_rf?\b|remove_(?:dir|entry|tree)|\b(?:os|shutil)\.(?:remove|unlink|rename|replace|move)|\b(?:File|Dir|FileUtils)\.(?:delete|unlink|remove|rm|mv|move)/;

/** git subcommands that write a repository. A linked worktree keeps its data below the main checkout, so these could fail halfway. */
const GIT_WRITES_RE =
	/\bgit\b[^\n;|&]{0,400}?\s(?:add|am|apply|bisect|branch|checkout|cherry-pick|clean|clone|commit|config|fetch|gc|init|maintenance|merge|mv|notes|pull|push|rebase|remote|repack|reset|restore|revert|rm|sparse-checkout|stash|submodule|switch|tag|update-index|update-ref|worktree)(?=$|[\s"'`;|&)])/m;

/** True where commands can be run under the protection: macOS with its sandbox tool, unless switched off. */
export function liveShieldAvailable(platform: NodeJS.Platform = process.platform): boolean {
	return platform === "darwin" && !isOff("XIEGENT_LIVE_SHIELD") && fs.existsSync(SANDBOX_EXEC);
}

/**
 * True when a command the live guard refuses may run write-protected. `targetBeyondMention` asks the guard again, with mentions of
 * the checkout in code and variables left out: what it still finds is a write. A judgement that fails keeps the refusal.
 */
export function mayRunShielded(command: string, targetBeyondMention: () => string | undefined): boolean {
	if (command.length > MAX_COMMAND_CHARS || command.includes("\0")) return false;
	if (HANDS_OVER_RE.test(command) || REMOVES_RE.test(command) || GIT_WRITES_RE.test(command)) return false;
	try {
		return targetBeyondMention() === undefined;
	} catch {
		return false;
	}
}

/** Folders whose files come and go: a shell removes its heredoc file, programs replace files by renaming. Real paths, as the sandbox compares them. */
function scratchFolders(): string[] {
	const real = (p: string): string => {
		try {
			return fs.realpathSync.native(p);
		} catch {
			return p;
		}
	};
	return [...new Set(["/tmp", "/var/tmp", "/var/folders", os.tmpdir(), path.join(os.homedir(), ".cache"), path.join(os.homedir(), "Library", "Caches")].map(real))];
}

const quoted = (word: string): string => `'${word.replace(/'/g, "'\\''")}'`;

/** `command` in a shell of the same kind, under the protection. `root` is a real path; files can be removed only below `scratch`. */
export function shieldedCommand(command: string, root: string, scratch: readonly string[] = scratchFolders()): string {
	const elsewhere = `(require-not (require-any ${scratch.map((_, i) => `(subpath (param "SCRATCH${i}"))`).join("")}))`;
	// The last rule that matches decides, so the checkout stays protected inside a temp folder too.
	const profile = [
		"(version 1)(allow default)",
		`(deny file-write-unlink ${elsewhere})`,
		`(deny file-write* (require-all (regex #"/\\.git(/|$)") ${elsewhere}))`,
		'(deny file-write* (subpath (param "LIVE")))',
	].join("");
	const params = [`LIVE=${root}`, ...scratch.map((p, i) => `SCRATCH${i}=${p}`)].map((p) => `-D ${quoted(p)}`).join(" ");
	return `exec ${SANDBOX_EXEC} ${params} -p ${quoted(profile)} "\${BASH:-/bin/bash}" -c ${quoted(command)}`;
}

/** Added to the result of a protected command that a refused write made fail. */
export function shieldNote(root: string): string {
	return (
		`[guardrails] This command ran with ${root} write-protected: it is the xiegent checkout pi has loaded, and the text of the command did not ` +
		'show that it only reads. Reads work. These fail with "Operation not permitted": writes below that folder and, outside the temp and cache folders, ' +
		"removing or renaming files and writes into a .git folder. What came before the failed step has run. Run the part that does not need that folder as " +
		"a command of its own; to change files there, use `git worktree add` and work in that worktree. If the edit is deliberate, run /allow-live-edit on first."
	);
}
