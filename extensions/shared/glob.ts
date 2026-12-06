/**
 * Shared glob-to-RegExp (unified xiegent-warden + xiegent-design-gate semantics).
 *
 * Scanner-based: `*` stays within one path segment (`[^/]*`), `?` matches one
 * non-`/` char, `{a,b}` alternation (nestable), everything else escaped.
 * - `**\/` matches any depth including none (`a/**\/b` matches `a/b`).
 * - A trailing `/**` also matches the bare directory (`dir/**` matches `dir`).
 * - A bare `**` matches everything.
 * Anchored (`^...$`); `/` separators.
 */
function esc(c: string): string {
	return "^$\\.*+?()[]{}|".includes(c) ? "\\" + c : c;
}

function splitTopLevel(s: string, sep: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < s.length; i++) {
		if (s[i] === "{") depth++;
		else if (s[i] === "}") depth = Math.max(0, depth - 1);
		else if (s[i] === sep && depth === 0) {
			parts.push(s.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(s.slice(start));
	return parts;
}

function globSrc(glob: string): string {
	let out = "";
	let i = 0;
	while (i < glob.length) {
		const c = glob[i];
		if (c === "*") {
			if (glob[i + 1] === "*") {
				if (glob[i + 2] === "/") {
					out += "(?:.*/)?";
					i += 3;
				} else if (i + 2 >= glob.length && out.endsWith("/")) {
					out = out.slice(0, -1) + "(?:/.*)?";
					i += 2;
				} else {
					out += ".*";
					i += 2;
				}
			} else {
				out += "[^/]*";
				i += 1;
			}
		} else if (c === "?") {
			out += "[^/]";
			i += 1;
		} else if (c === "{") {
			let depth = 1;
			let j = i + 1;
			while (j < glob.length && depth > 0) {
				if (glob[j] === "{") depth++;
				else if (glob[j] === "}") depth--;
				j++;
			}
			if (depth > 0) {
				out += esc(c);
				i += 1;
			} else {
				out += "(?:" + splitTopLevel(glob.slice(i + 1, j - 1), ",").map(globSrc).join("|") + ")";
				i = j;
			}
		} else {
			out += esc(c);
			i += 1;
		}
	}
	return out;
}

export function globToRegExp(glob: string): RegExp {
	return new RegExp("^" + globSrc(glob) + "$");
}
