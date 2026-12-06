/**
 * Path deny list for the private memory repo (docs/specs/2026-11-23-portable-env-design.md, R8.2).
 *
 * Pure guard over repo-relative paths: blocks auth/local-state fixed patterns and credential
 * configuration filenames, while exempting markdown memory notes (`*.md`) under `global/` and
 * `projects/` so plain notes like `notes/token-budget.md` or `notes/oauth-flow.md` commit normally.
 */
import * as path from "node:path";

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

const CREDENTIAL_EXTENSIONS = new Set([".json", ".yaml", ".yml", ".toml", ".ini", ".env", ".txt", ""]);

const CREDENTIAL_NAME_RULES: ReadonlyArray<{ needle: string; rule: string }> = [
	{ needle: "oauth", rule: "credential-filename:*oauth*" },
	{ needle: "token", rule: "credential-filename:*token*" },
	{ needle: "credential", rule: "credential-filename:*credential*" },
	{ needle: "secret", rule: "credential-filename:*secret*" },
];

function matchFixedRule(baseLower: string): string | undefined {
	if (/^.*auth.*\.json$/.test(baseLower)) return "*auth*.json";
	if (baseLower === ".xiegent-env-state.json") return ".xiegent-env-state.json";
	if (baseLower === "mcp.local.json") return "mcp.local.json";
	if (baseLower === ".env") return ".env";
	if (baseLower.startsWith(".env.")) return ".env.*";
	if (baseLower.endsWith(".pem")) return "*.pem";
	if (baseLower.endsWith(".key")) return "*.key";
	if (baseLower.endsWith(".p12")) return "*.p12";
	if (baseLower.endsWith(".pfx")) return "*.pfx";
	if (baseLower.startsWith("id_rsa")) return "id_rsa*";
	if (baseLower.startsWith("id_ed25519")) return "id_ed25519*";
	if (baseLower.endsWith(".kdbx")) return "*.kdbx";
	return undefined;
}

/**
 * Returns the violated rule name when `relPath` must never be staged or committed to the
 * memory repo, or `undefined` when the path is allowed.
 */
export function isSecretPath(relPath: string): string | undefined {
	if (typeof relPath !== "string") return "invalid-path";
	if (CONTROL_CHAR_RE.test(relPath)) return "control-char";
	const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
	if (!norm) return undefined;

	const segments = norm.split("/").filter(Boolean);
	const baseLower = segments[segments.length - 1].toLowerCase();

	const fixed = matchFixedRule(baseLower);
	if (fixed) return fixed;

	// Catch secrets placed inside a `.env` or `.env.*` subdirectory as well.
	for (let i = 0; i < segments.length - 1; i++) {
		const seg = segments[i].toLowerCase();
		if (seg === ".env") return ".env";
		if (seg.startsWith(".env.")) return ".env.*";
	}

	const topScope = segments[0]?.toLowerCase();
	if ((topScope === "global" || topScope === "projects") && baseLower.endsWith(".md")) {
		return undefined;
	}

	const ext = path.posix.extname(baseLower);
	if (!CREDENTIAL_EXTENSIONS.has(ext)) return undefined;

	for (const { needle, rule } of CREDENTIAL_NAME_RULES) {
		if (baseLower.includes(needle)) return rule;
	}
	return undefined;
}
