/**
 * Secret gate for the portable env feature (R8.3-R8.6, spec 2026-11-23-portable-env-design.md).
 *
 * Results carry rule names only, never matched text: callers put them in a block message that
 * may reach a log. The scan runs over the whole original text in one pass (no chunking): a
 * secret straddling a 4 KB/8 KB boundary or a markdown fence must still be found (R8.5).
 *
 * Detection reuses redact() so the patterns live in one place (extensions/shared/redact.ts) and
 * adds the R8.5 shapes it does not cover. Every check fails closed: an unreadable or oversized
 * file is reported as found, never as clean.
 *
 * No pi imports: tests import this module directly.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { findJwt, redact } from "./redact.ts";

/** R8 §5.2: a single file over this size is refused as too large to scan. */
const MAX_SCAN_BYTES = 10 * 1024 * 1024;

/** Result shape shared by the text and file scans. */
interface ScanResult {
	found: boolean;
	rules: string[];
}

/** One `overlay/mcp.json` env entry holding a literal instead of a `${ENV_VAR}` reference (R8.3). */
interface McpEnvViolation {
	server: string;
	key: string;
}

/** R8.3: env keys that must reference an environment variable instead of holding a literal. */
const MCP_SECRET_KEY = /(KEY|TOKEN|SECRET|PASSWORD|PASS|AUTH|CREDENTIAL|COOKIE)/i;

/** R8.3: the only accepted value shape for a secret env key. */
const ENV_REFERENCE = /^\$\{[A-Z_][A-Z0-9_]*\}$/;

/**
 * R8.5 token shapes, each with the rule name reported on a hit. The patterns are not global:
 * `test()` must not depend on lastIndex. redact() covers the same shapes (plus JWT, URL
 * passwords and UPPER_CASE env assignments), so its count is the fallback detector.
 */
const RULES: Array<[{ test(text: string): boolean }, string]> = [
	[/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/, "api-key"],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}/, "github-token"],
	[/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/, "github-token"],
	[/\bctx7sk-[A-Za-z0-9_-]{16,}/, "api-key"],
	[{ test: (text) => findJwt(text) !== undefined }, "jwt"],
	[/\bAIza[0-9A-Za-z_-]{35}\b/, "google-key"],
	[/\bxox[abprs]-[A-Za-z0-9-]{10,}/, "slack-token"],
	[/\bAKIA[0-9A-Z]{16}\b/, "aws-key"],
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private-key"],
	[/\bbearer\s+[A-Za-z0-9._~+/=-]{20,}/i, "bearer-token"],
	// JSON/TOML/ENV key with a non-empty literal value; a whole `${ENV_VAR}` reference is allowed
	// (R8.5). Separators stay on one line so an empty `key=` never matches the next line's token.
	[
		/\b(?:access_token|refresh_token|apiKey|api_key|client_secret|bot_token)\b["']?[ \t]*[:=][ \t]*"(?!\$\{[A-Z_][A-Z0-9_]*\}")[^"\r\n]+"/,
		"literal-secret",
	],
	[
		/\b(?:access_token|refresh_token|apiKey|api_key|client_secret|bot_token)\b["']?[ \t]*[:=][ \t]*'(?!\$\{[A-Z_][A-Z0-9_]*\}')[^'\r\n]+'/,
		"literal-secret",
	],
	[
		/\b(?:access_token|refresh_token|apiKey|api_key|client_secret|bot_token)\b["']?[ \t]*=[ \t]*(?![\"'])(?!\$\{[A-Z_][A-Z0-9_]*\}(?:[ \t#\r\n]|$))[^\s#;,}\]]+/,
		"literal-secret",
	],
];

/** Rule name reported when only redact() detects the secret. */
const REDACT_RULE = "redact";

/**
 * An UPPER_CASE env-style assignment (redact.ts env rule names) whose whole value reads a runtime object,
 * e.g. `const TOKEN = window.__APP_TOKEN__;` or `API_KEY: process.env.API_KEY,`. Only an unquoted
 * member chain on window / globalThis / self / process.env / import.meta.env counts, and only as a whole
 * line: a `const`/`let`/`var` declaration (optional `;`) or an object property ending in `,`. Spaces are
 * space or tab only, so CR, U+2028 and U+2029 inside the line fail. The next non-blank line must not be
 * indented deeper and must start with a letter, `_`, `$`, `}`, `]` or `)`, so no value can continue there.
 * Such a line holds no literal at all, so blanking it whole hides nothing; token shapes in the chain are
 * still caught by RULES, which run on the original text.
 */
const RUNTIME_OBJECT_CHAIN = String.raw`(?:window|globalThis|self|process\.env|import\.meta\.env)(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+`;
// The whole name run with a hint somewhere in it, checked once by the lookahead: a hint between two stars was
// retried at every split of a long name (quadratic, 100,000 characters of "TOKEN" took 3.3 s).
const ENV_STYLE_NAME = String.raw`(?=[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY))[A-Z0-9_]+`;
const RUNTIME_READ_LINES = [
	new RegExp(String.raw`^([ \t]*)(?:export[ \t]+)?(?:const|let|var)[ \t]+${ENV_STYLE_NAME}[ \t]*=[ \t]*${RUNTIME_OBJECT_CHAIN}[ \t]*;?[ \t]*$`),
	new RegExp(String.raw`^([ \t]*)${ENV_STYLE_NAME}[ \t]*:[ \t]*${RUNTIME_OBJECT_CHAIN}[ \t]*,[ \t]*$`),
];

/** One line without its trailing CR (a CRLF break); any other CR stays and fails the line patterns. */
function lineBody(line: string): string {
	return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/** The leading indentation when `line` is an exempt runtime read, else undefined. */
function runtimeReadIndent(line: string): string | undefined {
	for (const re of RUNTIME_READ_LINES) {
		const m = re.exec(line);
		if (m) return m[1];
	}
	return undefined;
}

/** True when the next non-blank line cannot continue the value of line `i` (see RUNTIME_READ_LINES). */
function nextLineEndsValue(lines: string[], i: number, indent: string): boolean {
	for (let j = i + 1; j < lines.length; j++) {
		const line = lineBody(lines[j]);
		if (/^[ \t]*$/.test(line)) continue;
		const m = /^([ \t]*)([\s\S])/.exec(line);
		if (m === null || m[1].length > indent.length) return false;
		return /[A-Za-z_$}\])]/.test(m[2]);
	}
	return true;
}

/** The redact() fallback input: each exempt runtime-read line is blanked whole; every other line is unchanged. */
function withoutRuntimeReads(text: string): string {
	const lines = text.split("\n");
	const out = lines.slice();
	for (let i = 0; i < lines.length; i++) {
		const indent = runtimeReadIndent(lineBody(lines[i]));
		if (indent !== undefined && nextLineEndsValue(lines, i, indent)) out[i] = "";
	}
	return out.join("\n");
}

/** One pass over the full, unsplit text; returns rule names only, never the matched text. */
export function scanSecrets(text: string): ScanResult {
	const rules: string[] = [];
	for (const [pattern, name] of RULES) {
		if (!rules.includes(name) && pattern.test(text)) rules.push(name);
	}
	// RULES above ran on the original text; only redact's fallback skips exempt runtime reads.
	if (rules.length === 0 && redact(withoutRuntimeReads(text)).count > 0) rules.push(REDACT_RULE);
	return { found: rules.length > 0, rules };
}

/** Reads the whole file and scans it; over MAX_SCAN_BYTES or unreadable fails closed. */
export function scanFile(absPath: string): ScanResult {
	try {
		if (fs.statSync(absPath).size > MAX_SCAN_BYTES) return { found: true, rules: ["too-large"] };
		return scanSecrets(fs.readFileSync(absPath, "utf8"));
	} catch {
		return { found: true, rules: ["scan-error"] };
	}
}

/** R8.3: every secret-looking `env` value in an `overlay/mcp.json` must be a `${ENV_VAR}` reference. */
export function checkMcpEnvLiterals(jsonText: string): { ok: boolean; violations: McpEnvViolation[] } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(jsonText);
	} catch {
		return { ok: false, violations: [{ server: "<invalid-json>", key: "<invalid-json>" }] };
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { ok: false, violations: [{ server: "<invalid-json>", key: "<invalid-json>" }] };
	}
	const root = parsed as Record<string, unknown>;
	const wrap = root.mcpServers;
	const servers = wrap !== null && typeof wrap === "object" && !Array.isArray(wrap) ? (wrap as Record<string, unknown>) : root;
	const violations: McpEnvViolation[] = [];
	for (const [server, entry] of Object.entries(servers)) {
		if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
		const env = (entry as Record<string, unknown>).env;
		if (env === null || typeof env !== "object" || Array.isArray(env)) continue;
		for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
			if (!MCP_SECRET_KEY.test(key)) continue;
			if (typeof value === "string" && ENV_REFERENCE.test(value)) continue;
			violations.push({ server, key });
		}
	}
	return { ok: violations.length === 0, violations };
}

/** realpath of `p`, or null when it cannot be resolved (dangling link, EACCES, ELOOP). */
function realOrNull(p: string): string | null {
	try {
		return fs.realpathSync(p);
	} catch {
		return null;
	}
}

/** Realpath of `p`; a path that does not exist yet resolves through its deepest existing ancestor. */
function realOfMissing(p: string): string | null {
	let dir = path.dirname(p);
	const rest = [path.basename(p)];
	for (;;) {
		const real = realOrNull(dir);
		if (real !== null) return path.join(real, ...rest.reverse());
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		rest.push(path.basename(dir));
		dir = parent;
	}
}

/** true/false for a symlink/not a symlink; null when the path cannot be inspected. */
function isSymlink(p: string): boolean | null {
	try {
		return fs.lstatSync(p).isSymbolicLink();
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "ENOENT" ? false : null;
	}
}

/** True when `target` is `root` itself or below it (both realpaths). */
function inside(root: string, target: string): boolean {
	const rel = path.relative(root, target);
	return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

/** R8.4: returns the relPaths whose realpath resolves outside realpath(rootDir). */
export function checkSymlinkEscape(rootDir: string, relPaths: string[]): string[] {
	const root = realOrNull(rootDir);
	if (root === null) return [...relPaths]; // fail closed: no trustworthy root
	const escaping: string[] = [];
	for (const rel of relPaths) {
		const abs = path.resolve(rootDir, rel);
		const link = isSymlink(abs);
		// A symlink must resolve: a dangling or unreadable link already leaves the root, so it fails
		// closed. A path that does not exist yet resolves through its deepest existing ancestor.
		const target = link === true ? realOrNull(abs) : link === null ? null : (realOrNull(abs) ?? realOfMissing(abs));
		if (target === null || !inside(root, target)) escaping.push(rel);
	}
	return escaping;
}

/** Names and URLs: no control characters (tab/newline included), not too long, no leading "-". */
export function validateSafeText(s: string, maxLen = 32767): boolean {
	if (typeof s !== "string") return false;
	// eslint-disable-next-line no-control-regex
	if (/[\u0000-\u001f\u007f]/.test(s)) return false;
	if (s.length > maxLen) return false;
	return !s.startsWith("-");
}

/** Block message: path and rule name only, never file text (R8.6). */
export function formatBlockReason(relPath: string, rule: string): string {
	const shownPath = validateSafeText(relPath) ? relPath : "<unsafe-path>";
	const shownRule = validateSafeText(rule, 64) ? rule : "<unsafe-rule>";
	return `blocked ${shownPath}: ${shownRule}`;
}
