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
 *
 * The guard of the `.git` folders uses it by the same rules. It refused edit scripts because a regex in their code (`.*`) could name `.git`, or
 * because a text they write speaks of `.git/config`. Those run with every `.git` folder and the push verification records write-protected.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isOff } from "../../shared/flags.ts";
import { SHIELD_NOTE_START } from "../../shared/shield-note.ts";
import { VERIFY_RECORD_FILENAME } from "./gate.ts";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** One argument may not grow past the system's limit for all of them (1 MiB on macOS), and the quoting adds to it. */
const MAX_COMMAND_CHARS = 200_000;

/** Programs that pass work to a process which runs outside the sandbox. Read as words of the text: naming one in prose only keeps the refusal. */
const HANDS_OVER_RE =
	/(?:^|[\s;|&("'`/])(?:orca|agy|antigravity|open|osascript|launchctl|tmux|screen|zellij|at|batch|crontab|ssh|docker|podman|colima|lima|limactl|orb|kubectl|sudo|su|doas|code|cursor|zed|watchman|gradlew?|brew)(?=$|[\s"'`;|&),])/im;

/** Commands that say they remove, move or change whole trees. The system stops the ones that do not say it, but only halfway through. */
const REMOVES_RE =
	/(?<![\w.-])(?:rm|rmdir|mv|unlink|shred|truncate|dd|ditto|rimraf|trash)(?![\w-])|(?<![\w.-])ch(?:mod|own|grp|flags)\s[^\n;|&]{0,400}-\w*R|-delete\b|--(?:del|remove-source-files)|\b(?:rm|rmdir|unlink|rename)(?:Sync)?\s*\(|rmtree|rm_rf?\b|remove_(?:dir|entry|tree)|\b(?:os|shutil)\.(?:remove|unlink|rename|replace|move)|\bfrom\s+(?:os|shutil)\s+import\b[^\n]{0,400}?\b(?:remove|unlink|rename|replace|move)|\b(?:remove|move|emptyDir)Sync\s*\(|\b(?:File|Dir|FileUtils)\.(?:delete|unlink|remove|rm|mv|move)/;

/** git subcommands that write a repository. A linked worktree keeps its data below the main checkout, so these could fail halfway. */
const GIT_WRITES_RE =
	/\bgit\b(?:[^\n;|&]|\\\n){0,400}?\s(?:add|am|apply|bisect|branch|checkout(?:-index)?|cherry-pick|clean|clone|commit|config|fetch|gc|init|maintenance|merge|mv|notes|pull|push|rebase|remote|repack|reset|restore|revert|rm|sparse-checkout|stash|submodule|switch|tag|update-index|update-ref|worktree)(?=$|[\s"'`;|&)])/m;

/** The same in the argument lists of code: `run(["git", "commit"])`, `execFileSync("git", ["add"])`, `git("push")`. A list may put each word on its own line. */
const GIT_CALL_WRITES_RE =
	/(?:["'`](?:[^"'`\s]*\/)?git["'`]\s*,|\bgit\()(?:[^\n;|&]|(?<=[,[(])\n){0,400}?["'`](?:(?:add|am|apply|checkout(?:-index)?|cherry-pick|clean|clone|commit|drop|fetch|gc|init|merge|mv|pop|prune|pull|push|read-tree|rebase|remove|repack|reset|restore|revert|rm|stage|switch|update-index|update-ref)["'`]|stash["'`]\s*[\])]|branch["'`]\s*,\s*["'`](?:[^-"'`]|-[dDfmM])|tag["'`]\s*,\s*["'`](?:[^-"'`]|-[adfs])|config["'`]\s*,\s*["'`][^-"'`][^"'`\n]*["'`]\s*,\s*["'`])/;

/** Less common ones, read only right behind git and its options because their names are ordinary words, and programs that run git to write. */
const REPOSITORY_WRITES_RE =
	/\bgit(?:\s+-(?:[cC]\s+\S+|(?![cC]\s)\S+)){0,8}\s+(?:stage|read-tree|pack-refs|prune|replace|filter-branch|filter-repo|subtree|symbolic-ref\s+[^-\s]\S*\s+refs\/\S+|reflog\s+(?:expire|delete)|lfs\s+(?:checkout|fetch|install|migrate|prune|pull|push|track))(?![\w-])|\bgh\s+(?:pr\s+checkout|repo\s+(?:clone|fork|sync))(?![\w-])|\b(?:npm|pnpm|yarn)\s+version\s+[\w-]|\b(?:pre-commit|husky|lefthook)\s+(?:init|install|uninstall)(?![\w-])/;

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
	if ([HANDS_OVER_RE, REMOVES_RE, GIT_WRITES_RE, GIT_CALL_WRITES_RE, REPOSITORY_WRITES_RE].some((re) => re.test(command))) return false;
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

/** What a command must not write: the live checkout at `root` (a real path), every `.git` folder and verification record, or both. */
export interface Protection {
	root?: string;
	gitDirs?: boolean;
}

/** `command` in a shell of the same kind, under the protection. With a `root`, files can be removed only below `scratch`. */
export function shieldedCommand(command: string, { root, gitDirs }: Protection, scratch: readonly string[] = scratchFolders()): string {
	const elsewhere = `(require-not (require-any ${scratch.map((_, i) => `(subpath (param "SCRATCH${i}"))`).join("")}))`;
	// The last rule that matches decides, so the checkout stays protected inside a temp folder too.
	const profile = [
		// The system starts no setuid program inside a sandbox: these two only show processes and write no file, so they run outside it.
		'(version 1)(allow default)(allow process-exec* (literal "/bin/ps") (literal "/usr/bin/top") (with no-sandbox))',
		...(root === undefined ? [] : [`(deny file-write-unlink ${elsewhere})`, `(deny file-write* (require-all (regex #"/\\.git(/|$)") ${elsewhere}))`, '(deny file-write* (subpath (param "LIVE")))']),
		// (`.GIT` is the same folder on a disk that ignores case.)
		...(gitDirs === true ? [`(deny file-write* (regex #"/\\.[gG][iI][tT](/|$)") (regex #"/${VERIFY_RECORD_FILENAME.replaceAll(".", "\\.")}$"))`] : []),
	].join("");
	const params = (root === undefined ? [] : [`LIVE=${root}`, ...scratch.map((p, i) => `SCRATCH${i}=${p}`)]).map((p) => `-D ${quoted(p)}`);
	return `exec ${[SANDBOX_EXEC, ...params].join(" ")} -p ${quoted(profile)} "\${BASH:-/bin/bash}" -c ${quoted(command)}`;
}

/**
 * Added to the result of a protected command that shows no refused write. A pipe or a redirection can hide one, and the exit code with it: a test
 * file that creates git repositories in temp folders failed in 21 places, and nothing in the output said why.
 */
export function shieldHint({ root, gitDirs }: Protection): string {
	const folders = [...(root === undefined ? [] : [root]), ...(gitDirs === true ? ["every .git folder, also in temp folders,"] : [])].join(" and ");
	const records = gitDirs === true ? ` and writes to ${VERIFY_RECORD_FILENAME} blocked` : "";
	const ran = `${SHIELD_NOTE_START}${folders} write-protected${records}, because its text names such a path or a pattern that could be one. `;
	const gitTarget = gitDirs === true ? `a .git folder or to ${VERIFY_RECORD_FILENAME}` : "a .git folder";
	if (root === undefined) {
		return (
			`${ran}If a step failed without a reason (a test that runs \`git init\`), run it as a command of its own ` +
			`only if it does not write directly into ${gitTarget}; to change a repository, use git itself.`
		);
	}
	// Run alone, a step whose text does not name the checkout or .git has no protection: the advice must not send a write there.
	return (
		`${ran}Outside the temp and cache folders it could not remove or rename files${gitDirs === true ? "" : " or write into a .git folder"} either. ` +
		`If a step failed without a reason, run it as a command of its own only if it does not write below ${root} or directly into ${gitTarget}; ` +
		`to change files below ${root}, use \`git worktree add\` and work in that worktree, and to change a repository, use git itself.`
	);
}

/** Added to the result of a protected command that a refused write made fail. */
export function shieldNote({ root, gitDirs }: Protection): string {
	const nested = "A program that sets up a sandbox of its own fails with that message too. ";
	if (root === undefined) {
		return (
			`${SHIELD_NOTE_START}every .git folder and the push verification records write-protected: its code names a .git path, or a pattern ` +
			'that could be one, and the text did not show that it only reads. Writes there fail with "Operation not permitted". ' +
			`${nested}What came before the failed step has run. To change a repository, use git itself in a command of its own.`
		);
	}
	return (
		`${SHIELD_NOTE_START}${root} write-protected: it is the xiegent checkout pi has loaded, and the text of the command did not ` +
		'show that it only reads. Reads work. These fail with "Operation not permitted": writes below that folder and, outside the temp and cache folders, ' +
		`removing or renaming files${gitDirs === true ? "; in every folder, writes into a .git folder and to a push verification record" : " and writes into a .git folder"}. ` +
		`${nested}What came before the failed step has run. Run the part that does not need that folder as ` +
		"a command of its own; to change files there, use `git worktree add` and work in that worktree. If the edit is deliberate, run /allow-live-edit on first."
	);
}
