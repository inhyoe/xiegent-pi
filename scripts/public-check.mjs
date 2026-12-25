// Public repository check (spec R6): before push and in CI, blocks owner-private values from the public repository.
//   node scripts/public-check.mjs               checks the files git tracks (git ls-files) as they are in the working
//                                               tree, and the git objects a push to origin publishes (`path@<blob>`
//                                               when they differ): the HEAD tree and every path of the commits origin
//                                               lacks, the whole history when origin has no branch
//   --ci                                        the tree only, not the history (in CI every commit is already pushed)
//   node scripts/public-check.mjs --dir <path>  checks every file under <path>; symbolic links are not followed
//   --allow <file> replaces scripts/public-check-allow.json, the sha256 of each allowed secret: the range its rule matches.
//   --print-hashes adds a sha256 to each hit line (for a secret, the one its allow entry needs), never the value.
// Private rules: $XIEGENT_PUBLIC_CHECK_PRIVATE or ~/.xiegent/memory/public-check.json, {"literals":[],"regex":[]};
// without that file only the private rules are skipped.
// Prints one `file:line: rule` per hit and never the value. Line 0 is the file's path; a path a private rule matches
// is printed as `path#<first 12 hex of its sha256>`.
// Exit 0 clean, 1 hits, 2 a broken allow or private file, an invalid regex, a private regex over its time limit, a
// --dir that is a symbolic link, or a file or git object that cannot be read.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { scanSecrets } from "../extensions/shared/secret-scan.ts";

const PRIVATE_DIRS = ["docs/specs/", "plans/", "bench/", "private-overlay-out/"];
// "oai" is the shared user of the ChatGPT sandbox; the impeccable launcher checks for its home folder.
const TEST_USERS = new Set(["alice", "bob", "u", "x", "test", "user", "someone", "someone-else", "other", "John", "fake-win-user", "FAKE-WIN-USER", "repo", "nobody", "agent", "oai", "Public", "..."]);
// Exact addresses that identify nobody: the unspecified address and four public DNS resolvers. Exact, not ranges.
const SHARED_IPS = new Set(["0.0.0.0", "8.8.8.8", "8.8.4.4", "1.1.1.1", "1.0.0.1"]);
const SHARED_IPV6 = new Set(["2001:4860:4860::8888", "2001:4860:4860::8844", "2606:4700:4700::1111", "2606:4700:4700::1001"]);
const EMAILS = new Set(["git@github.com", "git@ssh.github.com", "git@www.github.com", "user@github.com", "secret@github.com", "user@evil.com", "n@dataclasses.dataclass"]);
const EMAIL_DOMAINS = new Set(["db.local", "build-mac.local"]);
// RFC 2606 / 6761 names reserved for examples and tests.
const EXAMPLE_DOMAIN = /(?:^|\.)example\.(?:com|net|org)$|\.(?:example|invalid|test|localhost)$/;
// A line longer than this is reported, not scanned: it bounds every regex, a private one included.
const MAX_LINE = 1024 * 1024;
// A private regex that backtracks past this on one file fails the check (exit 2).
const REGEX_MS = 2000;
// Copies of the shared/redact.ts and shared/secret-scan.ts patterns, which those modules do not export: run on the
// original text, each gives the exact range its rule matches (match[0], label included), and that range is the value
// an allow entry hashes. Every rule runs on its own over the whole original text (as redact() does, so a bearer token
// after a line break counts); duplicates go only after. scanSecrets() stays the detector, so a copy that drifts leaves
// the whole line as the value (secretHits) and a secret is never missed.
// Token shapes of redact.ts, in its order (after whole private keys).
const TOKEN_RULES = [
	[/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g, "api-key"],
	[/\bctx7sk-[A-Za-z0-9_-]{16,}/g, "api-key"],
	[/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, "github-token"],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "github-token"],
	[/\bAKIA[0-9A-Z]{16}/g, "aws-key"],
	[/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "slack-token"],
	[/\bAIza[0-9A-Za-z_-]{35}/g, "google-key"],
	[/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "jwt"],
];
// redact.ts's bearer, URL password and env assignment (its placeholder look-ahead dropped: the original text holds no
// placeholder), then the secret-scan.ts rules redact.ts has no counterpart for.
const CONTEXT_RULES = [
	[/\bbearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, "token"],
	[/(?=:\/\/)(?<=\b[a-z][a-z0-9+.-]*):\/\/[^\s/@:]+:[^\s/@]+@/gi, "password"],
	[/\b[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]{0,128}\s*[=:]\s*["']?[^\s"'$]{8,}/g, "secret"],
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, "private-key"],
	[/\b(?:access_token|refresh_token|apiKey|api_key|client_secret|bot_token)\b["']?[ \t]*[:=][ \t]*"(?!\$\{[A-Z_][A-Z0-9_]*\}")[^"\r\n]+"/g, "literal-secret"],
	[/\b(?:access_token|refresh_token|apiKey|api_key|client_secret|bot_token)\b["']?[ \t]*[:=][ \t]*'(?!\$\{[A-Z_][A-Z0-9_]*\}')[^'\r\n]+'/g, "literal-secret"],
	[/\b(?:access_token|refresh_token|apiKey|api_key|client_secret|bot_token)\b["']?[ \t]*=[ \t]*(?!["'])(?!\$\{[A-Z_][A-Z0-9_]*\}(?:[ \t#\r\n]|$))[^\s#;,}\]]+/g, "literal-secret"],
];

// A separator: slash, backslash (any escaping depth) or its URL encoding. The look-behind keeps a run of
// separators to one start, so a long run stays linear. After a drive letter any case counts; without one only
// `/Users/` and `/home/` do, so `/users/123` in a URL and `${id}/home/` are not homes. A name starts with no dot.
// The drive may also be spelled as Git Bash (`/c/Users/`), WSL (`/mnt/c/Users/`) or a WSL share (`\\wsl$\<distro>\home\`).
const SEP = String.raw`(?:\\|/|%5[cC]|%2[fF])+`;
const NAME = String.raw`([^.\\/\s"'\x60<>|:*?%$,;()[\]{}][^\\/\s"'\x60<>|:*?%$,;()[\]{}]*)`;
const HOME_RE = new RegExp(
	[
		String.raw`\b[A-Za-z](?::|%3[aA])${SEP}(?:[Uu][Ss][Ee][Rr][Ss]|[Hh][Oo][Mm][Ee])${SEP}${NAME}`,
		String.raw`(?<![\w.~\\/%}-])${SEP}(?:Users|home)${SEP}${NAME}`,
		String.raw`(?<![\w.~\\/%}-])${SEP}(?:mnt${SEP})?[A-Za-z]${SEP}(?:Users|home)${SEP}${NAME}`,
		String.raw`\b[Ww][Ss][Ll](?:\$|\.localhost)${SEP}[^\\/\s"'\x60<>|%]+${SEP}(?:mnt${SEP}[A-Za-z]${SEP})?(?:Users|home)${SEP}${NAME}`,
	].join("|"),
	"g",
);
const EMAIL_RE = /(?<![\w.%+-])[\w.%+-]+@([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,})(?![\w-])/gi;
// Not after a word character or dot and not followed by one or a dash: `v1.2.3.4` and `1.2.3.4.5` are versions.
// An address after `user@` or `host-` counts too; a version spelled that way passes only through the allow file.
const IPV4_RE = /(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\w-]|\.\d)/g;
// A run of hex digits and colons with two colons or more; net.isIPv6 decides, and only global unicast (first
// group 2000 to 3fff) outside the documentation range (2001 then db8) counts.
// A sentence's closing dot may follow it; a dot before a word character (an IPv4 tail, a name) may not.
const IPV6_RE = /(?<![\w:.])(?=[0-9a-f]*:[0-9a-f]*:)[0-9a-f:]{3,39}(?![\w:]|\.\w)/gi;

/** A check that cannot be run as asked (exit 2). Thrown, so the process ends by returning, not by process.exit. */
class CheckError extends Error {}

function fail(message) {
	throw new CheckError(message);
}

function readJson(file, what) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		fail(`${what} is missing or not valid JSON`);
	}
}

function loadAllow(file) {
	const v = readJson(file, "allow file");
	if (!v || !Array.isArray(v.sha256) || !v.sha256.every((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h))) {
		fail('allow file must be {"sha256": ["<64 lowercase hex>", ...]}');
	}
	return new Set(v.sha256);
}

function loadPrivate() {
	const file = process.env.XIEGENT_PUBLIC_CHECK_PRIVATE || path.join(os.homedir(), ".xiegent", "memory", "public-check.json");
	if (!fs.existsSync(file)) {
		console.error("public-check: no private rule file, private rules skipped");
		return { literals: [], regex: [] };
	}
	const v = readJson(file, "private rule file");
	const strings = (a) => Array.isArray(a) && a.every((s) => typeof s === "string" && s !== "");
	if (!v || !strings(v.literals) || !strings(v.regex)) fail('private rule file must be {"literals": [strings], "regex": [strings]}');
	for (const s of v.regex) {
		try {
			new RegExp(s, "i");
		} catch {
			fail("a private regex is invalid");
		}
	}
	return { literals: v.literals.map((s) => s.normalize("NFKC").toLowerCase()), regex: v.regex };
}

const sha256 = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const NEWLINE = /\r\n|\n|\r/g;
const PRINTABLE_RUN = /[\x20-\x7e\t]{4,}/g;
/**
 * A file's text. UTF-16 with a byte order mark is decoded. Binary (NUL in the first 8000 bytes, as git decides) gives
 * its printable runs read as single bytes and as UTF-16LE, one per line, so a path or token stored in it is still seen.
 */
function textOf(buf) {
	if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
	if (buf[0] === 0xfe && buf[1] === 0xff) return Buffer.from(buf.subarray(2)).swap16().toString("utf16le");
	if (!buf.subarray(0, 8000).includes(0)) return buf.toString("utf8");
	const even = buf.length % 2 === 0 ? buf : buf.subarray(0, buf.length - 1);
	const runs = (s) => s.match(PRINTABLE_RUN) ?? [];
	return [...runs(buf.toString("latin1")), ...runs(even.toString("utf16le"))].join("\n");
}

function ipAllowed(a, b, c) {
	return (
		a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) ||
		(a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)
	);
}

/** `work` with each [start, end) range (sorted, not overlapping) overwritten by `"`, line breaks kept. */
function fillRanges(work, ranges) {
	let out = "";
	let at = 0;
	for (const [s, e] of ranges) {
		out += work.slice(at, s) + work.slice(s, e).replace(/[^\r\n]/g, '"');
		at = e;
	}
	return out + work.slice(at);
}

/** `ranges` ([start, end, ...]) sorted and joined where they overlap, as [start, end]. */
function mergeRanges(ranges) {
	const out = [];
	for (const [s, e] of [...ranges].sort((x, y) => x[0] - y[0])) {
		const last = out.at(-1);
		if (last && s <= last[1]) last[1] = Math.max(last[1], e);
		else out.push([s, e]);
	}
	return out;
}

/**
 * [start, end) of each whole private key, as redact.ts finds them (one linear pass: a BEGIN header, then the nearest
 * END footer), on the original text, so two keys in a row are two ranges.
 */
function privateKeyRanges(text) {
	const BEGIN = "-----BEGIN ";
	const END = "-----END ";
	const TAIL = "PRIVATE KEY-----";
	const out = [];
	let scan = 0;
	for (;;) {
		const b = text.indexOf(BEGIN, scan);
		if (b < 0) break;
		const headEnd = text.indexOf(TAIL, b + BEGIN.length);
		if (headEnd < 0) break;
		if (!/^[A-Z ]*$/.test(text.slice(b + BEGIN.length, headEnd))) {
			scan = b + BEGIN.length;
			continue;
		}
		const e = text.indexOf(END, headEnd + TAIL.length);
		if (e < 0) break;
		const endTail = text.indexOf(TAIL, e + END.length);
		if (endTail < 0) break;
		if (!/^[A-Z ]*$/.test(text.slice(e + END.length, endTail))) {
			scan = e + END.length;
			continue;
		}
		out.push([b, endTail + TAIL.length]);
		scan = endTail + TAIL.length;
	}
	return out;
}

/**
 * [line (0-based), rule, value] for each secret in `text`. Each rule's matches come from the original text on their
 * own, so an overlap never moves another rule's bounds; a range two rules match alike counts once. A match counts only
 * when scanSecrets() flags its lines (its runtime-read exemption). With every match filled, a line scanSecrets() still
 * flags is one more value, the whole line.
 */
function secretHits(text) {
	const starts = [0, ...[...text.matchAll(NEWLINE)].map((m) => m.index + m[0].length)];
	const lineOf = (s) => starts.findLastIndex((at) => at <= s);
	const keys = privateKeyRanges(text);
	const ranges = keys.map(([s, e]) => [s, e, "private-key"]);
	for (const [re, kind] of [...TOKEN_RULES, ...CONTEXT_RULES]) {
		for (const m of text.matchAll(re)) {
			// The header rule is for a header with no footer: one inside a whole key is that key.
			if (kind === "private-key" && keys.some(([s, e]) => m.index >= s && m.index < e)) continue;
			ranges.push([m.index, m.index + m[0].length, kind]);
		}
	}
	const out = [];
	const seen = new Set();
	const flagged = new Map();
	for (const [s, e, kind] of ranges) {
		if (seen.has(`${s}:${e}`)) continue;
		seen.add(`${s}:${e}`);
		const a = lineOf(s);
		const b = lineOf(Math.max(s, e - 1));
		if (!flagged.has(`${a}:${b}`)) flagged.set(`${a}:${b}`, scanSecrets(text.slice(starts[a], starts[b + 1] ?? text.length)).found);
		if (flagged.get(`${a}:${b}`)) out.push([a, `secret:${kind}`, text.slice(s, e)]);
	}
	const filled = fillRanges(text, mergeRanges(ranges));
	if (scanSecrets(filled).found) {
		const lines = text.split(NEWLINE);
		filled.split(NEWLINE).forEach((l, i) => {
			if (l.length > MAX_LINE) return; // reported as line-too-long
			const left = scanSecrets(l);
			if (left.found) out.push([i, `secret:${left.rules.join(",")}`, lines[i].trim()]);
		});
	}
	return out;
}

let allow;
let priv;
let regexContext;
let printHashes = false;

/** Paths relative to `root`, `/`-separated; a symbolic link is listed, never entered. */
function walk(root, rel = "") {
	return fs.readdirSync(path.join(root, rel), { withFileTypes: true }).flatMap((e) => {
		const r = rel ? `${rel}/${e.name}` : e.name;
		if (e.isDirectory()) return e.name === ".git" ? [] : walk(root, r);
		return [r];
	});
}

/** [rule, value] for each hit in one line but secrets (secretHits); line 0 of a file is its path. */
function lineHits(line) {
	if (line.length > MAX_LINE) return [["line-too-long", ""]];
	const out = [];
	const norm = line.normalize("NFKC");
	for (const m of norm.matchAll(HOME_RE)) {
		const name = m.slice(1).find((g) => g !== undefined);
		// A one-character name identifies nobody (it is also a regex flag after a `\/home\//` source).
		if ([...name].length > 1 && !TEST_USERS.has(name) && !TEST_USERS.has(name.replace(/\.+$/, ""))) out.push(["home-path", name]);
	}
	for (const m of norm.matchAll(EMAIL_RE)) {
		const domain = m[1].toLowerCase();
		if (!EMAILS.has(m[0].toLowerCase()) && !EMAIL_DOMAINS.has(domain) && !EXAMPLE_DOMAIN.test(domain)) out.push(["email", m[0]]);
	}
	for (const m of norm.matchAll(IPV4_RE)) {
		const o = m.slice(1, 5).map(Number);
		if (o.every((x) => x <= 255) && !ipAllowed(o[0], o[1], o[2]) && !SHARED_IPS.has(m[0])) out.push(["ipv4", m[0]]);
	}
	for (const m of norm.matchAll(IPV6_RE)) {
		const ip = m[0].toLowerCase();
		if (!net.isIPv6(ip) || SHARED_IPV6.has(ip)) continue;
		const [g0, g1] = ip.split(":").map((g) => parseInt(g || "0", 16));
		if (g0 >= 0x2000 && g0 <= 0x3fff && !(g0 === 0x2001 && g1 === 0xdb8)) out.push(["ipv6", m[0]]);
	}
	const lower = norm.toLowerCase();
	for (const lit of priv.literals) if (lower.includes(lit)) out.push(["private-literal", lit]);
	return out;
}

/** [index, match] for each string a private regex matches; over REGEX_MS fails (exit 2), naming no file. */
function privateMatches(strings) {
	if (priv.regex.length === 0) return [];
	regexContext.lines = strings.map((l) => (l.length > MAX_LINE ? "" : l.normalize("NFKC")));
	try {
		return vm.runInContext("lines.flatMap((l, i) => res.flatMap((re) => { const m = re.exec(l); return m ? [[i, m[0]]] : []; }))", regexContext, { timeout: REGEX_MS });
	} catch {
		fail(`a private regex ran over ${REGEX_MS} ms`);
	}
}

const hits = [];

/** Checks one file: its path, then its text (null: binary or absent). `tag` marks a git object. */
function scanFile(rel, text, tag = "") {
	const found = PRIVATE_DIRS.some((d) => rel.toLowerCase().startsWith(d)) ? [[0, "private-path", rel]] : [];
	const lines = text === null ? [] : text.split(NEWLINE);
	[rel, ...lines].forEach((line, n) => {
		for (const [rule, v] of lineHits(line)) found.push([n, rule, v]);
	});
	// Secrets over the whole text (a key's BEGIN and END lines together) and in the path, each value hashed as it is.
	const secrets = [...secretHits(rel), ...(text ? secretHits(text).map(([i, rule, v]) => [i + 1, rule, v]) : [])];
	for (const [n, rule, v] of secrets) if (!allow.has(sha256(v))) found.push([n, rule, v]);
	for (const [i, v] of privateMatches([rel, ...lines])) found.push([i, "private-regex", v]);
	if (found.length === 0) return;
	// A path any rule matches (an email, a token, a private value in a file name) is not printed: `path#` and the start
	// of its sha256 name the file instead, on every line of that file. Only `private-path` names a folder, not a value.
	const privatePath = found.some(([n, rule]) => n === 0 && rule !== "private-path");
	const shown = privatePath ? `path#${sha256(rel).slice(0, 12)}` : rel;
	for (const [n, rule, v] of found) {
		const hash = printHashes ? ` ${sha256(v)}` : "";
		hits.push(`${shown}${tag}:${n}: ${rule}${hash}`);
	}
}

/** A working-tree file's text: a link's target (the link is not followed), null for binary, undefined when absent. */
function readWorkTree(abs) {
	try {
		const st = fs.lstatSync(abs);
		if (st.isSymbolicLink()) return fs.readlinkSync(abs);
		return st.isFile() ? textOf(fs.readFileSync(abs)) : null;
	} catch (e) {
		if (e.code === "ENOENT") return undefined; // deleted in the working tree: its committed object is still checked
		fail(`a file cannot be read (${e.code})`);
	}
}

const git = (a, input) => execFileSync("git", a, { input, maxBuffer: 1 << 30, stdio: ["pipe", "pipe", "pipe"] });

/**
 * [sha, paths, content] for each blob a push to origin publishes: the HEAD tree and, with `history`, every path each
 * commit origin lacks adds or changes (`git log --raw HEAD --not --remotes=origin`, merges against each parent; the
 * whole history when origin has no branch), so a path a later commit renames is still named. An object that cannot be
 * read fails the check (exit 2).
 */
function pushObjects(history) {
	try {
		git(["rev-parse", "--verify", "-q", "HEAD"]);
	} catch {
		return []; // no commit yet: nothing to push
	}
	try {
		const paths = new Map(); // sha -> every path it has in HEAD or in a commit the remote lacks
		const add = (sha, rel) => (paths.get(sha) ?? paths.set(sha, new Set()).get(sha)).add(rel);
		for (const e of git(["ls-tree", "-r", "-z", "--full-tree", "HEAD"]).toString("utf8").split("\0")) {
			const m = /^\d+ blob ([0-9a-f]+)\t([\s\S]+)$/.exec(e);
			if (m) add(m[1], m[2]);
		}
		const log = ["log", "--format=", "--raw", "-z", "--no-renames", "--no-abbrev", "--diff-merges=separate", "HEAD", "--not", "--remotes=origin"];
		const raw = history ? git(log).toString("utf8").split("\0") : [];
		for (let i = 0; i < raw.length - 1; i++) {
			// `:<old mode> <new mode> <old sha> <new sha> <status>` then the path; a deletion's new sha is all zeros.
			const m = /^\n*:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) [A-Z]/.exec(raw[i]);
			if (!m) continue;
			if (m[1] !== "160000" && !/^0+$/.test(m[2])) add(m[2], raw[i + 1]);
			i++;
		}
		if (paths.size === 0) return [];
		const out = git(["cat-file", "--batch"], `${[...paths.keys()].join("\n")}\n`);
		const blobs = [];
		let at = 0;
		for (const [sha, rels] of paths) {
			const nl = out.indexOf(10, at);
			const [, type, size] = out.subarray(at, nl).toString("latin1").split(" ");
			if (nl < 0 || size === undefined) throw new Error("missing object");
			const end = nl + 1 + Number(size);
			if (type === "blob") blobs.push([sha, [...rels], out.subarray(nl + 1, end)]);
			at = end + 1;
		}
		return blobs;
	} catch {
		fail("a git object to check cannot be read");
	}
}

// Byte for byte: a working-tree file whose line breaks differ from the object's does not stand in for the object.
const contentKey = (text) => (text === undefined ? "absent" : text === null ? "binary" : sha256(text));

function main() {
	const args = process.argv.slice(2);
	let dir = null;
	let ci = false;
	let allowFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "public-check-allow.json");
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--dir" && args[i + 1]) dir = args[++i];
		else if (args[i] === "--allow" && args[i + 1]) allowFile = args[++i];
		else if (args[i] === "--print-hashes") printHashes = true;
		else if (args[i] === "--ci") ci = true;
		else fail(`unknown argument ${JSON.stringify(args[i])}`);
	}
	allow = loadAllow(allowFile);
	priv = loadPrivate();
	regexContext = vm.createContext({ sources: priv.regex, lines: [] });
	vm.runInContext("res = sources.map((s) => new RegExp(s, 'i'))", regexContext);

	if (dir) {
		const root = path.resolve(dir);
		let st;
		try {
			st = fs.lstatSync(root);
		} catch {
			fail("--dir does not exist");
		}
		// The start is not followed either: a link there would read a tree outside the one named.
		if (st.isSymbolicLink() || !st.isDirectory()) fail("--dir must be a folder, not a symbolic link");
		for (const rel of walk(root)) scanFile(rel, readWorkTree(path.join(root, rel)) ?? null);
	} else {
		let files;
		try {
			files = git(["ls-files", "-z"]).toString("utf8").split("\0").filter(Boolean);
		} catch {
			fail("git ls-files failed");
		}
		const worktree = new Map();
		for (const rel of files) {
			const text = readWorkTree(path.resolve(rel));
			worktree.set(rel, contentKey(text));
			scanFile(rel, text ?? null);
		}
		// What a push sends is the committed objects. A blob's text is checked once, unless a working-tree file already
		// holds it; every path it has is checked by name.
		for (const [sha, rels, buf] of pushObjects(!ci)) {
			const text = textOf(buf);
			const key = contentKey(text);
			const fresh = rels.filter((rel) => worktree.get(rel) !== key);
			let content = fresh.length === rels.length;
			for (const rel of fresh) {
				if (content) scanFile(rel, text, `@${sha.slice(0, 7)}`);
				else if (!worktree.has(rel)) scanFile(rel, null, `@${sha.slice(0, 7)}`);
				content = false;
			}
		}
	}

	// Only the hit lines: nothing else on stdout, and no summary.
	for (const h of hits) console.log(h);
	if (hits.length > 0) process.exitCode = 1;
}

// Every exit sets process.exitCode and returns, so stdout and stderr are flushed before the process ends.
try {
	main();
} catch (e) {
	if (!(e instanceof CheckError)) throw e;
	console.error(`public-check: ${e.message}`);
	process.exitCode = 2;
}
