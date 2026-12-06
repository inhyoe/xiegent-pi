// Guard judgment corpus: the parts that do not depend on the platform (the same bytes in xiegent-agy and xiegent-pi,
// parity/manifest.json `scripts-lib-guard-corpus-core`). The platform's own runner (scripts/guard-corpus.mjs) builds the
// fixture and judges a case through its entry points; this file reads the corpus, checks results against `expect`,
// compares two refs and writes the Markdown table, and unpacks a git ref into a folder without touching the checkout.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const SHELLS = ["bash", "powershell"];
const CWDS = ["live", "worktree", "home"];
const EXPECTS = ["block", "allow"];
const ENTRIES = ["core", "hooks", "claude", "agy", "pi"];
const PLATFORMS = ["agy", "pi"];
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// An issue reference, and optionally one word for why it stays open or was closed (`#257 rule6`: not planned, team rules 6).
const KNOWN_RE = /^(?:[a-z-]+)?#\d+(?: [A-Za-z0-9_-]+)?$/;
const FIELDS = new Set(["id", "command", "shell", "cwd", "expect", "entry", "source", "only", "known", "note"]);

// What a corpus line must not carry: a local user folder, an e-mail address, or a key-like secret. The commands name
// their folders through the placeholders above; the runner fills them with a temporary fixture.
const PRIVATE_RES = [
	[/[A-Za-z]:[\\/]+Users[\\/]+[^\\/<\s"']+/i, "a local user folder (use <home>, <live>, <wt>)"],
	[/(?:^|[\s"'=:(])\/(?:home|Users)\/[^/<\s"']+/, "a local user folder (use <home>, <live>, <wt>)"],
	[/(?:^|[\s"'=:(])\/[A-Za-z]\/Users\/[^/<\s"']+/i, "a local user folder (use <home>, <live>, <wt>)"],
	[/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/, "an e-mail address"],
	[/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/, "a key-like secret"],
];

/**
 * Reads the corpus text: one JSON object per line; empty lines and lines starting with `#` are skipped.
 * Returns the cases and every problem found (line number, id, message); a caller refuses to run on any problem.
 */
export function parseCorpus(text) {
	const cases = [];
	const errors = [];
	const seen = new Set();
	const lines = String(text).split(/\r?\n/);
	lines.forEach((raw, i) => {
		const line = raw.trim();
		if (line === "" || line.startsWith("#")) return;
		const at = `line ${i + 1}`;
		let c;
		try {
			c = JSON.parse(line);
		} catch (err) {
			errors.push(`${at}: not JSON (${err.message})`);
			return;
		}
		const problems = validateCase(c);
		if (c && typeof c.id === "string") {
			if (seen.has(c.id)) problems.push(`duplicate id ${c.id}`);
			seen.add(c.id);
		}
		if (problems.length > 0) {
			errors.push(`${at}${c && typeof c.id === "string" ? ` (${c.id})` : ""}: ${problems.join("; ")}`);
			return;
		}
		cases.push({ ...c, line: i + 1 });
	});
	return { cases, errors };
}

/** The problems of one parsed corpus object (empty when it is a valid case). */
export function validateCase(c) {
	const out = [];
	if (!c || typeof c !== "object" || Array.isArray(c)) return ["not an object"];
	for (const k of Object.keys(c)) if (!FIELDS.has(k)) out.push(`unknown field ${k}`);
	if (typeof c.id !== "string" || !ID_RE.test(c.id)) out.push("id must match [A-Za-z0-9][A-Za-z0-9._-]*");
	if (typeof c.command !== "string" || c.command.trim() === "") out.push("command must be a non-empty string");
	if (!SHELLS.includes(c.shell)) out.push(`shell must be one of ${SHELLS.join("|")}`);
	if (!CWDS.includes(c.cwd)) out.push(`cwd must be one of ${CWDS.join("|")}`);
	if (!EXPECTS.includes(c.expect)) out.push(`expect must be one of ${EXPECTS.join("|")}`);
	if (!Array.isArray(c.entry) || c.entry.length === 0 || c.entry.some((e) => !ENTRIES.includes(e))) {
		out.push(`entry must be a non-empty list of ${ENTRIES.join("|")}`);
	}
	if (typeof c.source !== "string" || c.source.trim() === "") out.push("source must name the issue, PR or review the case comes from");
	if (c.only !== undefined && !PLATFORMS.includes(c.only)) out.push(`only must be one of ${PLATFORMS.join("|")}`);
	if (c.known !== undefined && (typeof c.known !== "string" || !KNOWN_RE.test(c.known))) out.push("known must be an issue reference such as #260, pi#104 or #257 rule6");
	if (c.note !== undefined && typeof c.note !== "string") out.push("note must be a string");
	for (const field of ["command", "source", "note"]) {
		if (typeof c[field] !== "string") continue;
		for (const [re, what] of PRIVATE_RES) if (re.test(c[field])) out.push(`${field} holds ${what}`);
	}
	return out;
}

/**
 * The judges a case runs through on `platform`. `entryJudges` maps each entry word to the platform's judge names
 * (`hooks` → every real hook of the platform); a word the platform does not have gives nothing. A case for the other
 * platform (`only`) gives nothing.
 */
export function judgesFor(c, platform, entryJudges) {
	if (c.only !== undefined && c.only !== platform) return [];
	const out = [];
	for (const e of c.entry) for (const j of entryJudges[e] ?? []) if (!out.includes(j)) out.push(j);
	return out;
}

export const resultKey = (id, judge) => `${id}@${judge}`;

/** The command with its placeholders filled from the fixture: forward-slash paths, and `<homebs>` the home with backslashes. */
export function fillCommand(command, fx) {
	return command
		.replaceAll("<live>", fx.liveSlash)
		.replaceAll("<homebs>", fx.homeSlash.replace(/\//g, "\\"))
		.replaceAll("<home>", fx.homeSlash)
		.replaceAll("<wt>", fx.wtSlash)
		.replaceAll("<name>", fx.name);
}

/** Puts the placeholders back for every fixture path in `text` (a refusal reason), so no local path leaves the run. */
export function sanitize(text, fx) {
	let out = String(text ?? "");
	const pairs = [];
	for (const [key, value] of [["<wt>", fx.wt], ["<live>", fx.live], ["<home>", fx.home], ["<tmp>", fx.root]]) {
		if (typeof value !== "string" || value === "") continue;
		for (const v of new Set([value, value.replace(/\\/g, "/"), value.replace(/\//g, "\\")])) pairs.push([v, key]);
	}
	// Longest spelling first: the worktree and the live checkout sit inside the home, the home inside the temp root.
	pairs.sort((a, b) => b[0].length - a[0].length);
	for (const [v, key] of pairs) {
		out = out.split(v).join(key);
		if (process.platform === "win32") out = out.replace(new RegExp(escapeRe(v), "gi"), key);
	}
	for (const [re] of PRIVATE_RES) out = out.replace(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`), "<private>");
	return out;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The first non-empty line of a refusal reason, at most `max` characters. */
export function firstLine(text, max = 160) {
	const line = String(text ?? "").split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * Compares one ref's results with the corpus `expect`.
 * - unexpected: a judgment that differs from `expect` in a case with no `known` mark (fails the check);
 * - errors: a judge that could not answer (fails the check);
 * - fixed: a `known` case whose judgments all match `expect` now (fails the check: remove the mark);
 * - known: a `known` case that still differs (allowed; listed).
 */
export function checkExpect(cases, results, platform, entryJudges, { fullEntryJudges } = {}) {
	const unexpected = [];
	const errors = [];
	const fixed = [];
	const known = [];
	for (const c of cases) {
		const judges = judgesFor(c, platform, entryJudges);
		if (judges.length === 0) continue;
		const fullJudges = fullEntryJudges ? judgesFor(c, platform, fullEntryJudges) : judges;
		const partial = fullJudges.some((j) => !judges.includes(j));
		const rows = judges.map((j) => ({ c, judge: j, r: results[resultKey(c.id, j)] }));
		for (const row of rows) if (!row.r || row.r.verdict === "error") errors.push(row);
		const differs = rows.filter((row) => row.r && row.r.verdict !== "error" && row.r.verdict !== c.expect);
		if (c.known === undefined) unexpected.push(...differs);
		else if (differs.length === 0 && rows.every((row) => row.r && row.r.verdict !== "error")) {
			if (!partial) fixed.push(c);
		} else known.push(...differs);
	}
	return { unexpected, errors, fixed, known, ok: unexpected.length === 0 && errors.length === 0 && fixed.length === 0 };
}

/** The judgments whose verdict differs between `base` and `head` results, in corpus order. */
export function diffResults(cases, base, head, platform, entryJudges) {
	const rows = [];
	for (const c of cases) {
		for (const judge of judgesFor(c, platform, entryJudges)) {
			const key = resultKey(c.id, judge);
			const b = base[key];
			const h = head[key];
			const bv = b ? b.verdict : "missing";
			const hv = h ? h.verdict : "missing";
			if (bv !== hv) rows.push({ c, judge, base: b ?? { verdict: "missing" }, head: h ?? { verdict: "missing" } });
		}
	}
	return rows;
}

/** One table cell: one line, pipes escaped, at most `max` characters. */
export function cell(text, max = 90) {
	let s = String(text ?? "").replace(/\r?\n/g, " ⏎ ").replace(/\s+/g, " ").trim();
	if (s.length > max) s = `${s.slice(0, max - 1)}…`;
	return s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/`/g, "'");
}

/** The Markdown table of differing judgments, ready for a PR body or a CI job summary. */
export function markdownDiff(rows, meta) {
	const out = [];
	out.push(`### Guard corpus: ${meta.baseLabel} vs ${meta.headLabel}`);
	out.push("");
	out.push(`${meta.caseCount} cases, ${meta.judgmentCount} judgments on ${meta.platform}; ${rows.length} differ.`);
	out.push("");
	if (rows.length === 0) {
		out.push("No judgment differs between the two refs.");
		return `${out.join("\n")}\n`;
	}
	out.push("| id | entry | command | base | head | expect | source |");
	out.push("|---|---|---|---|---|---|---|");
	for (const r of rows) {
		const mark = r.head.verdict === r.c.expect ? "" : " ⚠";
		out.push(
			`| ${cell(r.c.id, 40)} | ${r.judge} | \`${cell(r.c.command)}\` | ${r.base.verdict} | ${r.head.verdict}${mark} | ${r.c.expect}${r.c.known ? ` (known ${r.c.known})` : ""} | ${cell(r.c.source, 60)} |`,
		);
	}
	out.push("");
	out.push("⚠: head differs from `expect`. Reasons (first line) for each changed row:");
	out.push("");
	for (const r of rows) {
		const reason = r.head.verdict === "block" ? r.head.reason : r.base.reason;
		if (reason) out.push(`- \`${cell(r.c.id, 40)}@${r.judge}\`: ${cell(reason, 200)}`);
	}
	return `${out.join("\n")}\n`;
}

/**
 * Returns a copy of `baseEnv` without inherited git override variables (the same set as tests/hermetic-env.mjs),
 * plus any intentional overrides in `extra` (such as extractCommit's temporary GIT_INDEX_FILE).
 */
export function cleanGitEnv(baseEnv = process.env, extra = undefined) {
	const out = {};
	for (const [k, v] of Object.entries(baseEnv)) {
		const u = k.toUpperCase();
		if (
			u === "GIT_DIR" ||
			u === "GIT_WORK_TREE" ||
			u === "GIT_INDEX_FILE" ||
			u === "GIT_CONFIG_PARAMETERS" ||
			u === "GIT_CONFIG_COUNT" ||
			u.startsWith("GIT_CONFIG_KEY_") ||
			u.startsWith("GIT_CONFIG_VALUE_")
		) continue;
		out[k] = v;
	}
	if (extra) Object.assign(out, extra);
	return out;
}

/** Runs git with `args` in `repo`; throws with git's message on a non-zero exit. */
function git(repo, args, extraEnv) {
	const res = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env: cleanGitEnv(process.env, extraEnv), maxBuffer: 64 * 1024 * 1024 });
	if (res.error) throw res.error;
	if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${(res.stderr || res.stdout).trim()}`);
	return res.stdout.trim();
}

/** The commit a ref names in `repo`. */
export function resolveCommit(repo, ref) {
	if (typeof ref !== "string" || ref === "" || ref.startsWith("-")) throw new Error(`not a ref: ${JSON.stringify(ref)}`);
	return git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
}

/**
 * The tree a merge of `headSha` into `baseSha` would give (`git merge-tree --write-tree`, git 2.38 or later): what CI
 * judges for a pull request. Only unreferenced objects are written; no ref, index or file of the checkout changes.
 * Throws when the merge has conflicts.
 */
export function mergedTree(repo, baseSha, headSha) {
	const res = spawnSync("git", ["-C", repo, "merge-tree", "--write-tree", "--name-only", "--no-messages", baseSha, headSha], { encoding: "utf8", env: cleanGitEnv(process.env) });
	if (res.error) throw res.error;
	const lines = res.stdout.trim().split(/\r?\n/);
	if (res.status === 1) throw new Error(`the merge of ${headSha.slice(0, 7)} into ${baseSha.slice(0, 7)} has conflicts: ${lines.slice(1).join(", ")}`);
	if (res.status !== 0) throw new Error(`git merge-tree: ${(res.stderr || res.stdout).trim()}`);
	return lines[0];
}

/**
 * Writes the tree of commit (or tree) `sha` into the empty folder `dest` through a temporary index file: the checkout, its
 * index, its worktree list and its stash are not touched. `scratch` holds the temporary index.
 */
export function extractCommit(repo, sha, dest, scratch) {
	fs.mkdirSync(dest, { recursive: true });
	if (fs.readdirSync(dest).length > 0) throw new Error(`extract target is not empty: ${dest}`);
	const indexFile = path.join(scratch, `index-${sha.slice(0, 12)}`);
	const extraEnv = { GIT_INDEX_FILE: indexFile };
	try {
		git(repo, ["read-tree", sha], extraEnv);
		const prefix = `${dest.replace(/\\/g, "/").replace(/\/+$/, "")}/`;
		git(repo, ["checkout-index", "--all", "--force", `--prefix=${prefix}`], extraEnv);
	} finally {
		fs.rmSync(indexFile, { force: true });
	}
}
