/**
 * Bash write guard for xiegent-reads.
 *
 * Agents must not modify guarded source files through the bash tool
 * (sed -i, perl -i, shell redirects, tee, inline python/node/ruby scripts,
 * cp/mv/install/rsync), because those edits bypass the read guard and the
 * Jev review, which only see the edit/write tools. Generators such as
 * `dart format`, `flutter gen-l10n` and `dart run` stay allowed.
 *
 * Pure module: no imports, no side effects, never throws.
 */

export const GUARDED_EXT: readonly string[] = [
	".dart",
	".arb",
	".yaml",
	".yml",
	".ts",
	".tsx",
	".js",
	".mjs",
	".cjs",
	".kt",
	".kts",
	".swift",
	".gradle",
	".plist",
];

/** Path prefixes that are never guarded (scratch / temp locations). */
const TMP_PREFIXES = ["/tmp/", "/private/tmp/", "/var/folders/", "$TMPDIR", "${TMPDIR}"];

/** Command names that are never violations (checked after env assignments). */
const ALLOWLIST = new Set([
	"flutter",
	"git",
	"npm",
	"npx",
	"pnpm",
	"yarn",
	"pod",
	"gradle",
	"gradlew",
	"xcodebuild",
]);

/** Interpreters for the inline-code rule. */
const INTERPRETERS = new Set(["python", "python3", "node", "ruby", "perl", "deno", "bun"]);

/** Write calls for the inline-code rule (`open(` needs a write mode, checked separately). */
const WRITE_HITS = [
	"write_text(",
	"write_bytes(",
	"writeFileSync(",
	"writeFile(",
	"appendFileSync(",
	"File.write(",
	"fs.write",
	".write(",
];

/** A shell token; `quoted` means it came from a fully quoted string. */
type Tok = { t: string; q: boolean };

/** One shell segment; `body` is an attached heredoc body (stdin data or inline code). */
type Seg = { head: string; body: string };

function fail(what: string, target: string): string {
	return (
		`Do not modify source files through bash (${what}: ${target}). ` +
		`Use the edit tool (or write for new files) so the read guard and the Jev review see the change. ` +
		`Generators such as dart format, flutter gen-l10n and dart run stay allowed.`
	);
}

/** True when the path names a guarded source file. */
function isGuardedPath(p: string): boolean {
	const s = p.trim();
	if (s === "") return false;
	if (!GUARDED_EXT.some((e) => s.toLowerCase().endsWith(e))) return false;
	for (const t of TMP_PREFIXES) {
		if (s.startsWith(t)) return false;
	}
	const n = s.startsWith("./") ? s.slice(2) : s;
	if (n.startsWith(".dart_tool/") || n.startsWith("build/")) return false;
	if (n.includes("/.dart_tool/") || n.includes("/build/")) return false;
	return true;
}

/** Split a segment into tokens, keeping track of quoting. */
function tokenize(seg: string): Tok[] {
	const out: Tok[] = [];
	const re = /'([^']*)'|"([^"]*)"|`([^`]*)`|[^\s'"`]+/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(seg)) !== null) {
		if (m[1] !== undefined) out.push({ t: m[1], q: true });
		else if (m[2] !== undefined) out.push({ t: m[2], q: true });
		else if (m[3] !== undefined) out.push({ t: m[3], q: true });
		else out.push({ t: m[0], q: false });
	}
	return out;
}

function baseName(word: string): string {
	const w = word.startsWith("./") ? word.slice(2) : word;
	const i = w.lastIndexOf("/");
	return i >= 0 ? w.slice(i + 1) : w;
}

/** Heredoc openers (`<<EOF`, `<<'EOF'`, `<<-EOF`) on one line; never matches `<<<`. */
function heredocMarkers(line: string): string[] {
	const out: string[] = [];
	const re = /(?<!<)<<-?(?!<)\s*(?:"([^"\s]+)"|'([^'\s]+)'|([^\s;|&<>()'"]+))/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(line)) !== null) {
		out.push(m[1] ?? m[2] ?? m[3]);
	}
	return out;
}

/** Split one line on &&, ||, ; and | outside quotes. */
function splitOperators(line: string): string[] {
	const out: string[] = [];
	let cur = "";
	let quote: string | null = null;
	let esc = false;
	for (let k = 0; k < line.length; k++) {
		const c = line[k];
		if (esc) {
			cur += c;
			esc = false;
			continue;
		}
		if (c === "\\") {
			cur += c;
			esc = true;
			continue;
		}
		if (quote !== null) {
			cur += c;
			if (c === quote) quote = null;
			continue;
		}
		if (c === "'" || c === '"' || c === "`") {
			quote = c;
			cur += c;
			continue;
		}
		if (c === "&" && line[k + 1] === "&") {
			out.push(cur);
			cur = "";
			k++;
			continue;
		}
		if (c === "|" && line[k + 1] === "|") {
			out.push(cur);
			cur = "";
			k++;
			continue;
		}
		if (c === ";" || c === "|") {
			out.push(cur);
			cur = "";
			continue;
		}
		cur += c;
	}
	out.push(cur);
	return out;
}

/** Split the command into segments, keeping each heredoc body attached to its opener. */
function splitSegments(command: string): Seg[] {
	const lines = command.split(/\r?\n/);
	const heads: string[] = [];
	const bodies: string[] = [];
	let i = 0;
	while (i < lines.length) {
		const markers = heredocMarkers(lines[i]);
		if (markers.length === 0) {
			heads.push(lines[i]);
			bodies.push("");
			i++;
			continue;
		}
		const opener = i;
		const parts: string[] = [];
		i++;
		let qi = 0;
		while (i < lines.length && qi < markers.length) {
			if (lines[i].trim() === markers[qi]) {
				qi++;
				i++;
				continue;
			}
			parts.push(lines[i]);
			i++;
		}
		heads.push(lines[opener] ?? "");
		bodies.push(parts.join(" "));
	}
	const segs: Seg[] = [];
	for (let h = 0; h < heads.length; h++) {
		const pieces = splitOperators(heads[h]);
		let idx = pieces.findIndex((p) => heredocMarkers(p).length > 0);
		if (idx < 0) idx = 0;
		for (let j = 0; j < pieces.length; j++) {
			const t = pieces[j].trim();
			if (t === "") continue;
			segs.push({ head: t, body: j === idx ? bodies[h] : "" });
		}
	}
	return segs;
}

/** First guarded path in the tokens, in order. */
function firstGuarded(toks: Tok[]): string | undefined {
	for (const tok of toks) {
		if (tok.q) {
			const s = tok.t.trim();
			if (s !== "" && !s.startsWith("-") && isGuardedPath(s)) return s;
			continue;
		}
		for (const part of tok.t.split(/[(),;:'"=]+/)) {
			const s = part.trim().replace(/^[([]+/, "").replace(/[,;:)\]]+$/, "");
			if (s === "" || s.startsWith("-")) continue;
			if (isGuardedPath(s)) return s;
		}
	}
	return undefined;
}

/** sed with -i in any form (-i, -i '', -i.bak, --in-place). Words include the command at [0]. */
function sedInPlace(words: string[]): boolean {
	for (let k = 1; k < words.length; k++) {
		const w = words[k];
		if (w === "-i" || w === "--in-place" || w.startsWith("--in-place=")) return true;
		if (/^-i./.test(w)) return true;
		if (/^-[a-z]+$/.test(w) && w.includes("i")) return true;
	}
	return false;
}

/** perl with -i / -pi / -pie (and similar clusters). Words include the command at [0]. */
function perlInPlace(words: string[]): boolean {
	for (let k = 1; k < words.length; k++) {
		const w = words[k];
		if (w === "-i" || /^-i./.test(w)) return true;
		if (/^-[pne]*i[pne]*$/.test(w)) return true;
	}
	return false;
}

/** Inline-code indicator: -c, -e, --eval, a lone - (stdin), or a heredoc. */
function hasInline(headToks: Tok[], head: string, body: string): boolean {
	for (let k = 1; k < headToks.length; k++) {
		const t = headToks[k].t;
		if (t === "-c" || t === "-e" || t === "--eval" || t === "-" || t.startsWith("--eval=")) {
			return true;
		}
	}
	if (body !== "") return true;
	return /(?<!<)<<-?(?!<)/.test(head);
}

/** `open(` with a write-mode string (mode contains w/a/x/+). */
function openWithWriteMode(text: string): boolean {
	const m = /(?<![A-Za-z0-9_.])open\s*\(\s*(?:"[^"]*"|'[^']*'|`[^`]*`)\s*,\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/.exec(text);
	if (!m) return false;
	return /[wax+]/.test((m[1] ?? "") + (m[2] ?? "") + (m[3] ?? ""));
}

function hasWriteCall(text: string): boolean {
	for (const w of WRITE_HITS) {
		if (text.includes(w)) return true;
	}
	return openWithWriteMode(text);
}

/** Guarded target of a stdout `>` / `>>` redirect (stderr and /dev/null excluded). */
function redirectTarget(headToks: Tok[]): string | undefined {
	for (let k = 0; k < headToks.length; k++) {
		const tok = headToks[k];
		if (tok.q) continue;
		const m = tok.t.match(/^(.*?)([12]?>>?\|?|&>>?\|?)(.*)$/);
		if (!m) continue;
		const op = m[2];
		let target = m[3];
		if (target.startsWith("&")) continue; // >&2, 2>&1: fd duplication
		if (op.startsWith("2")) continue; // 2>, 2>>: stderr
		if (target === "") {
			const nxt = headToks[k + 1];
			if (!nxt) continue;
			target = nxt.t;
		}
		const t = target.trim();
		if (t === "" || t === "/dev/null") continue;
		if (isGuardedPath(t)) return t;
	}
	return undefined;
}

/** Last path argument (options and env assignments skipped). Words include the command at [0]. */
function lastPathArg(words: string[]): string | undefined {
	const args = words
		.slice(1)
		.filter((w) => w !== "" && !w.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
	if (args.length === 0) return undefined;
	return args[args.length - 1];
}

/** First guarded path in inline code: also looks inside quoted code strings. */
function firstGuardedInCode(text: string): string | undefined {
	for (const tok of tokenize(text)) {
		const parts = tok.q ? tok.t.split(/[\s(),;:'"`]+/) : tok.t.split(/[(),;:'"=]+/);
		for (const part of parts) {
			const s = part.trim().replace(/^[([]+/, "").replace(/[,;:)\]]+$/, "");
			if (s === "" || s.startsWith("-")) continue;
			if (isGuardedPath(s)) return s;
		}
	}
	return undefined;
}

function checkSegment(seg: Seg): string | undefined {
	const head = seg.head.trim();
	if (head === "") return undefined;
	const toks = tokenize(head);
	let k = 0;
	while (k < toks.length && !toks[k].q && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[k].t)) k++;
	const rest = toks.slice(k);
	if (rest.length === 0) return undefined;
	const base = baseName(rest[0].t);
	if (ALLOWLIST.has(base)) return undefined;
	const words = rest.map((t) => t.t);
	if (base === "dart" && words.length > 1 && (words[1] === "format" || words[1] === "fix" || words[1] === "run")) {
		return undefined;
	}

	if (base === "sed" && sedInPlace(words)) {
		const g = firstGuarded(toks);
		if (g !== undefined) return fail("sed -i", g);
	}
	if (base === "perl" && perlInPlace(words)) {
		const g = firstGuarded(toks);
		if (g !== undefined) return fail("perl -i", g);
	}
	if (base === "tee") {
		const g = firstGuarded(rest.slice(1));
		if (g !== undefined) return fail("tee", g);
	}
	if (INTERPRETERS.has(base) && hasInline(rest, head, seg.body)) {
		const full = seg.body === "" ? head : `${head} ${seg.body}`;
		const g = firstGuardedInCode(full);
		if (g !== undefined && hasWriteCall(full)) return fail(`inline ${base}`, g);
	}
	const redir = redirectTarget(toks);
	if (redir !== undefined) return fail("redirect", redir);
	if (base === "cp" || base === "mv" || base === "install" || base === "rsync") {
		const last = lastPathArg(words);
		if (last !== undefined && isGuardedPath(last)) return fail(base, last);
	}
	return undefined;
}

export function bashWriteViolation(command: string): string | undefined {
	if (typeof command !== "string" || command === "") return undefined;
	const segments = splitSegments(command);
	for (const seg of segments) {
		const hit = checkSegment(seg);
		if (hit !== undefined) return hit;
	}
	return undefined;
}
