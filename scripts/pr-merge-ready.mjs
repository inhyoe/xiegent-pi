#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_INTERVAL_MS = 15_000;
const DEFAULT_TIMEOUT_MS = 40 * 60 * 1000;
const GH_CALL_TIMEOUT_MS = 30_000;
const GH_MAX_BUFFER = 10 * 1024 * 1024;

const PR_NUMBER_RE = /^[1-9][0-9]*$/;
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const ALLOWED_NON_FAIL_BUCKETS = new Set(["pass", "skipping", "pending"]);

function hasControlChar(value) {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function sanitizeLine(value) {
	const raw = String(value);
	let out = "";
	let prevSpace = false;
	for (let i = 0; i < raw.length; i++) {
		const code = raw.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) {
			if (!prevSpace) {
				out += " ";
				prevSpace = true;
			}
		} else {
			out += raw[i];
			prevSpace = false;
		}
	}
	return out.trim();
}

/**
 * Strictly parses CLI arguments: exactly `<PR> --repo <owner/name>`.
 * Rejects any other argument shape so callers cannot sneak flags into gh.
 */
export function parseArgs(argv) {
	if (!Array.isArray(argv) || argv.length !== 3) {
		return { ok: false, error: "usage: node pr-merge-ready.mjs <PR> --repo <owner/name>" };
	}
	const [pr, flag, repo] = argv;
	if (typeof pr !== "string" || typeof flag !== "string" || typeof repo !== "string") {
		return { ok: false, error: "usage: node pr-merge-ready.mjs <PR> --repo <owner/name>" };
	}
	if (flag !== "--repo") {
		return { ok: false, error: "expected exact flag: --repo <owner/name>" };
	}
	if (hasControlChar(pr) || !PR_NUMBER_RE.test(pr)) {
		return { ok: false, error: "invalid PR number: must be a positive integer" };
	}
	if (hasControlChar(repo) || !REPO_RE.test(repo)) {
		return { ok: false, error: "invalid repo: must match <owner>/<name>" };
	}
	const [owner, name] = repo.split("/");
	if (owner === "." || owner === ".." || name === "." || name === "..") {
		return { ok: false, error: "invalid repo segments" };
	}
	return { ok: true, pr, repo };
}

function getEnvCaseInsensitive(env, key) {
	if (env[key] !== undefined) return env[key];
	const lower = key.toLowerCase();
	for (const [k, v] of Object.entries(env)) {
		if (k.toLowerCase() === lower && v !== undefined) return v;
	}
	return undefined;
}

function unwrapWindowsCmdJs(binPath) {
	if (!/\.(cmd|bat)$/i.test(binPath)) return null;
	const dir = path.dirname(binPath);
	const scopeRoot = path.basename(dir).toLowerCase() === ".bin" ? path.dirname(dir) : dir;
	try {
		const body = fs.readFileSync(binPath, "utf8").slice(0, 2048);
		const match = /"%(?:~dp0|dp0%)[\\/]?([^"%\r\n]+\.m?js)"/i.exec(body);
		if (match) {
			const candidate = path.resolve(dir, match[1]);
			const rel = path.relative(scopeRoot, candidate);
			if (!rel.startsWith("..") && !path.isAbsolute(rel) && fs.statSync(candidate).isFile()) {
				return candidate;
			}
		}
	} catch {
		return null;
	}
	return null;
}

function resolveGhInvocation(env = process.env, platform = process.platform) {
	const rawPath = String(getEnvCaseInsensitive(env, "PATH") ?? "");
	const dirs = rawPath.split(path.delimiter);
	const rawPathext = String(getEnvCaseInsensitive(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD");
	const exts = platform === "win32" ? rawPathext.split(";").filter(Boolean) : [""];

	for (const dir of dirs) {
		if (!dir || !path.isAbsolute(dir)) continue;
		for (const ext of exts) {
			const candidate = path.join(dir, `gh${platform === "win32" ? ext.toLowerCase() : ""}`);
			try {
				fs.accessSync(candidate, fs.constants.X_OK);
				if (!fs.statSync(candidate).isFile()) continue;
			} catch {
				continue;
			}
			if (platform === "win32" && /\.(cmd|bat)$/i.test(candidate)) {
				const unwrapped = unwrapWindowsCmdJs(candidate);
				if (unwrapped !== null) {
					return { ok: true, command: process.execPath, prefixArgs: [unwrapped] };
				}
				return { ok: false, errorCode: "UNSUPPORTED_CMD_WRAPPER" };
			}
			return { ok: true, command: candidate, prefixArgs: [] };
		}
	}
	return { ok: true, command: "gh", prefixArgs: [] };
}

function defaultRunGh(args, timeout) {
	const inv = resolveGhInvocation(process.env, process.platform);
	if (!inv.ok) {
		return { status: null, stdout: "", stderr: "", errorCode: inv.errorCode };
	}
	const res = spawnSync(inv.command, [...inv.prefixArgs, ...args], {
		encoding: "utf8",
		shell: false,
		windowsHide: true,
		timeout,
		maxBuffer: GH_MAX_BUFFER,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const errorCode = res.error ? String(res.error.code ?? "SPAWN_ERROR") : undefined;
	return {
		status: res.status,
		stdout: typeof res.stdout === "string" ? res.stdout : "",
		stderr: typeof res.stderr === "string" ? res.stderr : "",
		errorCode,
	};
}

function isUnconfiguredProtection(res) {
	if (res.errorCode || res.status !== 1) return false;
	try {
		const body = JSON.parse(res.stdout);
		return String(body?.status) === "404" && typeof body.message === "string" &&
			/^(?:branch not protected|required status checks not enabled)\.?$/i.test(body.message);
	} catch {
		return false;
	}
}

/** Extracts required status check context names from `gh api repos/<R>/rules/branches/<base>` payload. */
export function extractRulesetContexts(payload) {
	if (!Array.isArray(payload)) return null;
	const contexts = [];
	for (const rule of payload) {
		if (typeof rule?.type !== "string" || rule.type === "") return null;
		if (rule.type !== "required_status_checks") continue;
		const list = rule.parameters?.required_status_checks;
		if (!Array.isArray(list)) return null;
		for (const item of list) {
			if (typeof item?.context !== "string" || item.context === "") return null;
			contexts.push(item.context);
		}
	}
	return contexts;
}

/** Extracts required status check context names from classic branch protection payload. */
export function extractProtectionContexts(payload) {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
	const contexts = [];
	if (payload.contexts === undefined && payload.checks === undefined) return null;
	if (payload.contexts !== undefined) {
		if (!Array.isArray(payload.contexts)) return null;
		for (const ctx of payload.contexts) {
			if (typeof ctx !== "string" || ctx === "") return null;
			contexts.push(ctx);
		}
	}
	if (payload.checks !== undefined) {
		if (!Array.isArray(payload.checks)) return null;
		for (const item of payload.checks) {
			if (typeof item?.context !== "string" || item.context === "") return null;
			contexts.push(item.context);
		}
	}
	return contexts;
}

/**
 * Decides whether a PR is ready to merge given check buckets and required check names.
 * - Any check with bucket `fail` or `cancel` (or unknown bucket) fails immediately, even if non-required.
 * - When required names exist: every required name must appear in checks and all entries for it must be `pass`
 *   (required `skipping` does not pass); non-required `pending` is allowed.
 * - When no required names exist: falls back to the legacy jq rule (length > 0 and all `pass` or `skipping`).
 */
export function decide(checks, required = []) {
	if (!Array.isArray(checks)) {
		return { status: "fail", reason: "invalid checks payload", failed: [], missing: [], pending: [] };
	}
	const failed = [];
	const byName = new Map();
	for (const check of checks) {
		if (!check || typeof check !== "object" || typeof check.name !== "string" || typeof check.bucket !== "string") {
			return { status: "fail", reason: "invalid check entry", failed: [], missing: [], pending: [] };
		}
		const bucket = check.bucket;
		if (bucket === "fail" || bucket === "cancel" || !ALLOWED_NON_FAIL_BUCKETS.has(bucket)) {
			failed.push(`${sanitizeLine(check.name)}(${sanitizeLine(bucket)})`);
		}
		let list = byName.get(check.name);
		if (list === undefined) {
			list = [];
			byName.set(check.name, list);
		}
		list.push(bucket);
	}

	if (failed.length > 0) {
		return {
			status: "fail",
			reason: `failed or cancelled checks: ${failed.join(", ")}`,
			failed,
			missing: [],
			pending: [],
		};
	}

	const reqList = [...new Set((required ?? []).filter((n) => typeof n === "string" && n !== ""))];
	if (reqList.length > 0) {
		const missing = [];
		const pending = [];
		for (const name of reqList) {
			const buckets = byName.get(name);
			if (buckets === undefined || buckets.length === 0) {
				missing.push(sanitizeLine(name));
				continue;
			}
			const nonPass = buckets.filter((b) => b !== "pass");
			if (nonPass.length > 0) {
				pending.push(`${sanitizeLine(name)}(${nonPass.map(sanitizeLine).join(",")})`);
			}
		}
		if (missing.length === 0 && pending.length === 0) {
			return {
				status: "pass",
				reason: `all ${reqList.length} required checks passed`,
				failed: [],
				missing: [],
				pending: [],
			};
		}
		const parts = [];
		if (missing.length > 0) parts.push(`missing=[${missing.join(", ")}]`);
		if (pending.length > 0) parts.push(`not-pass=[${pending.join(", ")}]`);
		return {
			status: "wait",
			reason: parts.join(" "),
			failed: [],
			missing,
			pending,
		};
	}

	if (checks.length === 0) {
		return { status: "wait", reason: "no checks reported yet", failed: [], missing: [], pending: [] };
	}
	const waiting = checks
		.filter((c) => c.bucket !== "pass" && c.bucket !== "skipping")
		.map((c) => `${sanitizeLine(c.name)}(${sanitizeLine(c.bucket)})`);
	if (waiting.length === 0) {
		return {
			status: "pass",
			reason: `all ${checks.length} checks pass or skipping`,
			failed: [],
			missing: [],
			pending: [],
		};
	}
	return {
		status: "wait",
		reason: `waiting=[${waiting.join(", ")}]`,
		failed: [],
		missing: [],
		pending: waiting,
	};
}

function parseChecksJson(raw) {
	const trimmed = raw.trim();
	if (trimmed === "") return null;
	let parsed;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return null;
	}
	if (!Array.isArray(parsed)) return null;
	for (const item of parsed) {
		if (!item || typeof item !== "object" || typeof item.name !== "string" || typeof item.bucket !== "string") {
			return null;
		}
	}
	return parsed;
}

function formatStepFailure(step, res) {
	if (res.errorCode) return `${step} failed (${res.errorCode})`;
	return `${step} failed (exit ${res.status ?? "unknown"})`;
}

function defaultSleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultLog(line) {
	process.stdout.write(`${line}\n`);
}

export async function runMergeReady(argv, deps = {}) {
	const invokeGh = deps.runGh ?? defaultRunGh;
	const sleep = deps.sleep ?? defaultSleep;
	const now = deps.now ?? (() => performance.now());
	const log = deps.log ?? defaultLog;
	const intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
	const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;

	const parsedArgs = parseArgs(argv);
	if (!parsedArgs.ok) {
		log(`[pr-merge-ready] ERROR: ${parsedArgs.error}`);
		return 2;
	}
	const { pr, repo } = parsedArgs;
	const startedAt = now();
	const runGh = (args) => {
		const remaining = timeoutMs - (now() - startedAt);
		if (remaining <= 0) return { errorCode: "TIMEOUT", status: null, stdout: "", stderr: "" };
		return invokeGh(args, Math.min(GH_CALL_TIMEOUT_MS, Math.ceil(remaining)));
	};

	// 1. Resolve base branch of the PR.
	const viewRes = runGh(["pr", "view", pr, "--repo", repo, "--json", "baseRefName"]);
	if (viewRes.errorCode || viewRes.status !== 0) {
		log(`[pr-merge-ready] ERROR: ${formatStepFailure("gh pr view", viewRes)}`);
		return 1;
	}
	let baseRef;
	try {
		const viewJson = JSON.parse(viewRes.stdout);
		baseRef = typeof viewJson?.baseRefName === "string" ? viewJson.baseRefName.trim() : "";
	} catch {
		baseRef = "";
	}
	if (baseRef === "" || baseRef === "." || baseRef === ".." || hasControlChar(baseRef)) {
		log("[pr-merge-ready] ERROR: gh pr view returned invalid baseRefName");
		return 1;
	}

	// 2. Collect required status checks from branch rulesets union classic branch protection.
	const encodedBase = encodeURIComponent(baseRef);
	const rulesRes = runGh(["api", `repos/${repo}/rules/branches/${encodedBase}`]);
	if (rulesRes.errorCode || rulesRes.status !== 0) {
		log(`[pr-merge-ready] ERROR: ${formatStepFailure("gh api rules", rulesRes)}`);
		return 1;
	}
	let rulesContexts;
	try {
		rulesContexts = extractRulesetContexts(JSON.parse(rulesRes.stdout));
	} catch {
		rulesContexts = null;
	}
	if (rulesContexts === null) {
		log("[pr-merge-ready] ERROR: invalid JSON from branch rules API");
		return 1;
	}

	const protRes = runGh(["api", `repos/${repo}/branches/${encodedBase}/protection/required_status_checks`]);
	let protContexts = [];
	if (protRes.errorCode || protRes.status !== 0) {
		if (!isUnconfiguredProtection(protRes)) {
			log(`[pr-merge-ready] ERROR: ${formatStepFailure("gh api protection", protRes)}`);
			return 1;
		}
	} else {
		let parsedProt = null;
		try {
			parsedProt = extractProtectionContexts(JSON.parse(protRes.stdout));
		} catch {
			parsedProt = null;
		}
		if (parsedProt === null) {
			log("[pr-merge-ready] ERROR: invalid JSON from branch protection API");
			return 1;
		}
		protContexts = parsedProt;
	}

	const required = [...new Set([...rulesContexts, ...protContexts])];
	log(
		`[pr-merge-ready] PR #${pr} (${repo}, base=${sanitizeLine(baseRef)}) required=${
			required.length > 0 ? `[${required.map(sanitizeLine).join(", ")}]` : "none (fallback: all pass/skipping)"
		}`,
	);

	// 3. Poll checks until ready, failed/cancelled, or timed out.
	for (;;) {
		const checksRes = runGh(["pr", "checks", pr, "--repo", repo, "--json", "name,bucket"]);
		if (checksRes.errorCode) {
			log(`[pr-merge-ready] ERROR: ${formatStepFailure("gh pr checks", checksRes)}`);
			return 1;
		}
		if (checksRes.status !== 0 && checksRes.status !== 8 && checksRes.status !== 1) {
			log(`[pr-merge-ready] ERROR: ${formatStepFailure("gh pr checks", checksRes)}`);
			return 1;
		}
		const noChecksReported =
			checksRes.status === 1 && checksRes.stdout.trim() === "" && /no checks reported/i.test(checksRes.stderr);
		const checks = noChecksReported ? [] : parseChecksJson(checksRes.stdout);
		if (checks === null) {
			log(`[pr-merge-ready] ERROR: ${formatStepFailure("gh pr checks", checksRes)}`);
			return 1;
		}

		const verdict = decide(checks, required);
		if (verdict.status === "fail") {
			log(`[pr-merge-ready] FAILED: ${verdict.reason}`);
			return 1;
		}
		// Exit 1 from gh pr checks without any failed/cancelled check (and not "no checks reported") is an error: fail closed.
		if (checksRes.status === 1 && !noChecksReported) {
			log(`[pr-merge-ready] ERROR: ${formatStepFailure("gh pr checks", checksRes)}`);
			return 1;
		}
		const elapsed = Math.max(0, now() - startedAt);
		const remaining = timeoutMs - elapsed;
		if (remaining <= 0) {
			log(`[pr-merge-ready] TIMEOUT after ${Math.round(elapsed / 1000)}s: ${verdict.reason}`);
			return 1;
		}
		if (verdict.status === "pass") {
			log(`[pr-merge-ready] READY: ${verdict.reason}`);
			return 0;
		}
		log(`[pr-merge-ready] waiting (${Math.round(elapsed / 1000)}s): ${verdict.reason}`);
		await sleep(Math.min(intervalMs, remaining));
	}
}

function isMainModule() {
	if (!process.argv[1]) return false;
	const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
	try {
		return norm(fs.realpathSync(fileURLToPath(import.meta.url))) === norm(fs.realpathSync(path.resolve(process.argv[1])));
	} catch {
		return norm(path.resolve(fileURLToPath(import.meta.url))) === norm(path.resolve(process.argv[1]));
	}
}

if (isMainModule()) {
	const code = await runMergeReady(process.argv.slice(2));
	process.exitCode = code;
}
