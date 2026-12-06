#!/usr/bin/env node
// Guard judgment diff: judges the same corpus with the guard code of two refs and prints, as a Markdown table, only the
// judgments that differ (for a PR body or a CI job summary). The same bytes in xiegent-agy and xiegent-pi
// (parity/manifest.json `scripts-guard-diff`); the judging is the platform's scripts/guard-corpus.mjs.
//
//   node scripts/guard-diff.mjs [baseRef] [headRef] [--repo <dir>] [--cases <file>] [--jobs <n>] [--entries <list>]
//                               [--merged] [--base-json <file>] [--head-json <file>] [--json <out>]
//
// baseRef defaults to origin/main, headRef to HEAD. The head `WORKTREE` judges the files of this checkout as they are
// (uncommitted changes included). Each other ref is unpacked into a temporary folder through a temporary index
// (git read-tree + checkout-index): the checkout, its index, worktree list and stash are not touched, and the folder is
// removed afterwards. --merged judges, on the head side, the tree a merge of headRef into baseRef gives (git merge-tree,
// git 2.38+; only unreferenced objects are written): what CI judges for a pull request, so a branch that is behind main
// does not show main's newer changes as its own. --base-json / --head-json reuse results scripts/guard-corpus.mjs --json wrote for that side.
// The corpus and the runner always come from this checkout, so both refs judge the same commands.
// Exit 0 whether or not judgments differ; 2 on bad arguments, an unknown ref or a failed run.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { diffResults, extractCommit, judgesFor, markdownDiff, mergedTree, parseCorpus, resolveCommit } from "./lib/guard-corpus-core.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const RUNNER = path.join(HERE, "guard-corpus.mjs");
const activeChildren = new Set();
let shuttingDown = false;

function parseArgs(argv) {
	const opts = { repo: REPO_ROOT, cases: path.join(REPO_ROOT, "tests", "guard-corpus", "cases.jsonl"), refs: [], jobs: undefined, entries: undefined, baseJson: undefined, headJson: undefined, json: undefined, merged: false };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		const value = () => {
			const v = argv[++i];
			if (v === undefined) throw new Error(`${a} needs a value`);
			return v;
		};
		if (a === "--repo") opts.repo = path.resolve(value());
		else if (a === "--cases") opts.cases = path.resolve(value());
		else if (a === "--jobs") opts.jobs = value();
		else if (a === "--entries") opts.entries = value();
		else if (a === "--base-json") opts.baseJson = path.resolve(value());
		else if (a === "--head-json") opts.headJson = path.resolve(value());
		else if (a === "--json") opts.json = path.resolve(value());
		else if (a === "--merged") opts.merged = true;
		else if (a.startsWith("-")) throw new Error(`unknown argument ${a}`);
		else opts.refs.push(a);
	}
	if (opts.refs.length > 2) throw new Error("at most two refs: baseRef headRef");
	opts.base = opts.refs[0] ?? "origin/main";
	opts.head = opts.refs[1] ?? "HEAD";
	if (opts.merged && (opts.head === "WORKTREE" || opts.headJson)) throw new Error("--merged needs a head ref (not WORKTREE or --head-json)");
	return opts;
}

function readResultsJson(file) {
	const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
	if (!parsed || typeof parsed !== "object" || !parsed.results || typeof parsed.results !== "object" || Array.isArray(parsed.results)) {
		throw new Error(`${file} has no results object`);
	}
	return parsed.results;
}

function runRunner(root, opts, out) {
	if (shuttingDown) return Promise.reject(new Error("interrupted"));
	const args = [RUNNER, "--root", root, "--cases", opts.cases, "--json", out, "--quiet"];
	if (opts.jobs) args.push("--jobs", opts.jobs);
	if (opts.entries) args.push("--entries", opts.entries);
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		activeChildren.add(child);
		let log = "";
		child.stdout.on("data", (d) => (log += d));
		child.stderr.on("data", (d) => (log += d));
		child.on("error", (err) => {
			activeChildren.delete(child);
			reject(err);
		});
		child.on("close", (status) => {
			activeChildren.delete(child);
			if (status === 0) resolve(log);
			else reject(new Error(`guard-corpus exited ${status}: ${log.trim().split("\n").slice(-5).join(" / ")}`));
		});
	});
}

async function main() {
	let opts;
	try {
		opts = parseArgs(process.argv.slice(2));
	} catch (err) {
		console.error(`guard-diff: ${err.message}`);
		return 2;
	}
	const { cases, errors } = parseCorpus(fs.readFileSync(opts.cases, "utf8"));
	if (errors.length > 0) {
		console.error(`guard-diff: ${opts.cases} has invalid lines:\n  ${errors.join("\n  ")}`);
		return 2;
	}
	const { PLATFORM, ENTRY_JUDGES } = await import("./guard-corpus.mjs");
	const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "xg-guard-diff-")));
	const onSignal = (sig) => {
		if (shuttingDown) return;
		shuttingDown = true;
		const code = sig === "SIGINT" ? 130 : 143;
		const exits = [];
		for (const child of activeChildren) {
			exits.push(new Promise((r) => { child.once("close", r); child.once("error", r); }));
			try {
				child.kill(sig);
			} catch {}
		}
		const done = () => {
			try {
				fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
			} catch {}
			process.exit(code);
		};
		if (exits.length === 0) return done();
		const timer = setTimeout(() => {
			for (const child of activeChildren) {
				try {
					child.kill("SIGKILL");
				} catch {}
			}
			done();
		}, 3000);
		timer.unref();
		Promise.all(exits).then(() => {
			clearTimeout(timer);
			done();
		});
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	try {
		// Both sides are unpacked before either is judged: a ref that fails stops the diff before any runner starts.
		// Precomputed JSON sides are read first so a missing or invalid --base-json / --head-json fails immediately.
		const prepare = (ref, json, mergeInto) => {
			if (json) return { label: ref, results: readResultsJson(json) };
			if (ref === "WORKTREE") return { label: "WORKTREE (this checkout's files)", root: opts.repo, ref };
			let sha = resolveCommit(opts.repo, ref);
			let label = `${ref} (${sha.slice(0, 7)})`;
			if (mergeInto !== undefined) {
				const base = resolveCommit(opts.repo, mergeInto);
				sha = mergedTree(opts.repo, base, sha);
				label = `${label} merged into ${mergeInto} (${base.slice(0, 7)})`;
			}
			const root = path.join(scratch, sha.slice(0, 12));
			if (!fs.existsSync(root)) extractCommit(opts.repo, sha, root, scratch);
			return { label, root, ref };
		};
		const judge = async (s, n) => {
			if (s.results) return { label: s.label, results: s.results };
			const out = path.join(scratch, `side${n}.json`);
			await runRunner(s.root, opts, out);
			return { label: s.label, results: readResultsJson(out) };
		};
		const baseSide = opts.baseJson ? prepare(opts.base, opts.baseJson) : undefined;
		const headSide = opts.headJson ? prepare(opts.head, opts.headJson) : undefined;
		const sides = [baseSide ?? prepare(opts.base, undefined), headSide ?? prepare(opts.head, undefined, opts.merged ? opts.base : undefined)];
		const settled = await Promise.allSettled(sides.map((s, n) => judge(s, n)));
		const failed = settled.find((r) => r.status === "rejected");
		if (failed) throw failed.reason;
		const [base, head] = settled.map((r) => r.value);
		const scoped = opts.entries ? Object.fromEntries(Object.entries(ENTRY_JUDGES).map(([k, v]) => [k, v.filter((j) => opts.entries.split(",").includes(j))])) : ENTRY_JUDGES;
		const rows = diffResults(cases, base.results, head.results, PLATFORM, scoped);
		const judgmentCount = cases.reduce((n, c) => n + judgesFor(c, PLATFORM, scoped).length, 0);
		process.stdout.write(markdownDiff(rows, { baseLabel: base.label, headLabel: head.label, platform: PLATFORM, caseCount: cases.length, judgmentCount }));
		if (opts.json) {
			const plain = rows.map((r) => ({ id: r.c.id, judge: r.judge, base: r.base.verdict, head: r.head.verdict, expect: r.c.expect, source: r.c.source, baseReason: r.base.reason ?? "", headReason: r.head.reason ?? "" }));
			fs.mkdirSync(path.dirname(opts.json), { recursive: true });
			fs.writeFileSync(opts.json, `${JSON.stringify({ base: base.label, head: head.label, rows: plain }, null, "\t")}\n`);
		}
		return 0;
	} catch (err) {
		console.error(`guard-diff: ${err.message}`);
		return 2;
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		try {
			fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
		} catch (err) {
			console.error(`guard-diff: could not remove ${scratch}: ${err.message}`);
		}
	}
}

process.exitCode = await main();
