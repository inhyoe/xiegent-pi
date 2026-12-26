/**
 * The variables a bash command sets first, to plain text (`S=/tmp/a.md; tool "$S"`), for guards that read the command without running it.
 * Everything else a shell can do with a variable stays unknown to them: following it would take a shell. No pi imports.
 */

// `(?!\w)`: a name is taken whole, so a value reads in one way only and a long one costs no more than its length.
const PLAIN = "(?:[\\p{L}\\p{N}_./@%+,:=-]|\\$\\w+(?!\\w)|\\$\\{\\w+\\})";
/** One assignment that is a statement of its own. The value holds no space, glob or quote, so bash passes it on as one word, quoted or not. */
const LEADING_RE = new RegExp(`\\s*(?:export[ \\t]+)?([A-Za-z_]\\w*)=(?:"(${PLAIN}+)"|'([\\p{L}\\p{N}_./@%+,:=-]+)'|((?:~/)?${PLAIN}+))[ \\t]*(?:;(?!;)|\\n|&&)`, "uy");
/** More assignments than this are not read: each name is looked for in the rest of the command. */
const MAX_LEADING = 32;
/** A longer value names no file, and values built from each other could double with every assignment. */
const MAX_VALUE = 4096;
/** Variables that change how the shell reads the rest, or that it sets itself. */
const SHELL_OWN_RE = /^(?:HOME|IFS|PATH|(?:OLD|CD)?PWD|CDPATH|ENV|_|SHLVL|S?RANDOM|SECONDS|LINENO|E?UID|PPID|OPT\w+|REPLY|BASH\w*|SHELLOPTS|POSIXLY_CORRECT)$/;
/** Text that may set a variable without naming it, or give the first statements a shell of their own (`S=a && b &`). */
const UNCERTAIN_RE = /(?<![\w-])(?:eval|source|trap|alias|declare|typeset|local|mapfile|readarray)(?![\w-])|(?:^|[\s;&|({])\.\s|(?<![&<>])&(?![&>\d])|\\\$/;

/**
 * The value of each such variable, where nothing later in the command can change it: its name occurs nowhere else as a word (`read S`, `S+=x`,
 * `for S in`, `S=b cmd`). A leading `~/` is kept as written. `end` is where the assignments end. No values when one of them is not certain.
 */
export function leadingAssignments(command: string): { values: ReadonlyMap<string, string>; end: number } {
	const none = { values: new Map<string, string>(), end: 0 };
	const values = new Map<string, string>();
	let end = 0;
	LEADING_RE.lastIndex = 0;
	for (let m = LEADING_RE.exec(command); m !== null; m = LEADING_RE.exec(command)) {
		if (values.has(m[1]) || SHELL_OWN_RE.test(m[1]) || values.size === MAX_LEADING) return none;
		let known = true;
		let size = 0;
		const value = (m[2] ?? m[3] ?? m[4]).replace(/\$(?:(\w+)|\{(\w+)\})/g, (_all, bare?: string, braced?: string) => {
			const part = values.get(bare ?? braced ?? "");
			size += part?.length ?? 0;
			known &&= part !== undefined && !part.startsWith("~") && size <= MAX_VALUE;
			return known && part !== undefined ? part : "";
		});
		if (!known || value.length > MAX_VALUE || value.includes(":~")) break;
		values.set(m[1], value);
		end = LEADING_RE.lastIndex;
	}
	const rest = command.slice(end);
	// `P=S; read "$P"` changes S by the name in P.
	const namesAnother = [...values.values()].some((v) => values.has(v));
	if (values.size === 0 || namesAnother || UNCERTAIN_RE.test(rest)) return none;
	for (const name of values.keys()) if (new RegExp(`(?<![\\w$]|\\$\\{)${name}(?!\\w)`).test(rest)) return none;
	return { values, end };
}
