/**
 * Splitting the argument list after `git` into its global options, the
 * subcommand, and the subcommand's own arguments.
 *
 * Global options are the ones documented in git(1) (git 2.4x). Keeping one
 * parser here stops each guard from growing its own partial copy, where an
 * unrecognised option would be mistaken for the subcommand.
 *
 * The result always partitions the input:
 * - subcommand found: `args = [...globals, subcommand, ...rest]`
 * - no subcommand: `args = [...globals, ...rest]`
 *
 * `subcommand` is undefined when there is no subcommand to run:
 * - the arguments ran out after global options (`rest` is empty),
 * - a version/help option (`-v`/`--version`/`-h`/`--help`) ended the parse
 *   (the option is in `globals`, anything after it is in `rest`), or
 * - an unknown option appeared first (`rest` starts with that option).
 * Callers that allow or deny commands must treat undefined as "not a known
 * subcommand" and fail closed, except where `rest` being empty proves the
 * invocation cannot run a subcommand at all.
 *
 * Compatibility notes (matching the gate's original parser and git 2.50):
 * - attached `-c<name>=<value>` counts as a global option even though git
 *   itself rejects it, so a following word is never mistaken for its value;
 * - attached `-C<path>` is not a global option form (git rejects it), so it
 *   is unknown;
 * - `--` is unknown here: git's global option parser rejects it rather than
 *   treating it as an end-of-options marker.
 */

/** Global options that never take a value. */
const FLAG_GLOBALS = new Set([
	"-p",
	"--paginate",
	"-P",
	"--no-pager",
	"--no-replace-objects",
	"--no-lazy-fetch",
	"--no-optional-locks",
	"--no-advice",
	"--bare",
	"--literal-pathspecs",
	"--glob-pathspecs",
	"--noglob-pathspecs",
	"--icase-pathspecs",
	"--html-path",
	"--man-path",
	"--info-path",
]);

/** Options that end the invocation before any subcommand. */
const TERMINATING_GLOBALS = new Set(["-v", "--version", "-h", "--help"]);

/** Long options whose value may follow as the next word or after `=`. */
const VALUE_GLOBALS = new Set(["--git-dir", "--work-tree", "--namespace", "--config-env", "--attr-source"]);

/** Long options whose value must be attached with `=`. */
const EQ_VALUE_GLOBALS = new Set(["--list-cmds"]);

/** Long options with an optional value, only ever attached with `=`. */
const OPTIONAL_VALUE_GLOBALS = new Set(["--exec-path"]);

export function parseGitInvocation(args: string[]): { subcommand: string | undefined; rest: string[]; globals: string[] } {
	const globals: string[] = [];
	let i = 0;
	while (i < args.length) {
		const t = args[i];
		if (!t.startsWith("-")) {
			return { subcommand: t, rest: args.slice(i + 1), globals };
		}
		if (TERMINATING_GLOBALS.has(t)) {
			globals.push(t);
			return { subcommand: undefined, rest: args.slice(i + 1), globals };
		}
		if (t === "-C" || t === "-c") {
			globals.push(...args.slice(i, i + 2));
			i += 2;
			continue;
		}
		if (t.startsWith("-c") && t.length > 2) {
			globals.push(t);
			i++;
			continue;
		}
		if (FLAG_GLOBALS.has(t) || OPTIONAL_VALUE_GLOBALS.has(t)) {
			globals.push(t);
			i++;
			continue;
		}
		if (VALUE_GLOBALS.has(t)) {
			globals.push(...args.slice(i, i + 2));
			i += 2;
			continue;
		}
		const eq = t.indexOf("=");
		if (eq > 0) {
			const name = t.slice(0, eq);
			if (VALUE_GLOBALS.has(name) || EQ_VALUE_GLOBALS.has(name) || OPTIONAL_VALUE_GLOBALS.has(name)) {
				globals.push(t);
				i++;
				continue;
			}
		}
		return { subcommand: undefined, rest: args.slice(i), globals };
	}
	return { subcommand: undefined, rest: [], globals };
}
