/**
 * R6: missing local login notice (docs/specs/2026-11-23-portable-env-design.md).
 *
 * Tokens are never synced between PCs: every PC runs `/login`. This module only answers "which
 * providers does the active configuration need, and which of them has no local credential?" by
 * checking key presence, so no token value is ever read into a result, a log line or a notice.
 *
 * No pi imports: tests import this module directly.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadTaskConfigRaw, mergeOverlay, readShippedJson } from "../../shared/config-overlay.ts";
import { getUiLanguage, type UiLanguage } from "../../shared/ui-language.ts";
import { startupMessages } from "./notices.ts";
import { noteOnce } from "../../shared/portable-env.ts";

/** R6.4: one-line fallback when the local auth store is missing, unreadable or corrupt. */
export const MISSING_LOGIN_FALLBACK_NOTICE = startupMessages.en.loginFallback;

/** Pi stores saved credentials in `<agent-dir>/auth.json` (pi docs configuration.md#agent-directory). */
const AUTH_FILE_NAME = "auth.json";
/** R6.3 / §5.2: list at most 10 providers, then `외 N개`. */
const MAX_LISTED_PROVIDERS = 10;
/**
 * Providers whose documented API key variable is not `<PROVIDER>_API_KEY`
 * (pi docs providers.md "Use an API key from the environment").
 */
const PROVIDER_ENV_ALIASES: Record<string, string> = {
	anthropic: "ANTHROPIC_API_KEY",
	google: "GEMINI_API_KEY",
	"github-copilot": "COPILOT_GITHUB_TOKEN",
	huggingface: "HF_TOKEN",
	"vercel-ai-gateway": "AI_GATEWAY_API_KEY",
};

function isRecord(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** `<provider>/<model>` -> `<provider>`; strings without a well-formed prefix give undefined. */
function providerOf(modelId: unknown): string | undefined {
	if (typeof modelId !== "string") return undefined;
	const slash = modelId.indexOf("/");
	if (slash <= 0) return undefined;
	const provider = modelId.slice(0, slash);
	return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(provider) ? provider : undefined;
}

/** Adds the provider of a model id, or of every model id in an array (fallback/panel lists). */
function addProviders(value: unknown, into: Set<string>): void {
	if (Array.isArray(value)) {
		for (const item of value) addProviders(item, into);
		return;
	}
	const provider = providerOf(value);
	if (provider !== undefined) into.add(provider);
}

/**
 * R6.1: providers required by the active settings (`defaultProvider`, `enabledModels` prefixes) and
 * by the active task config (each role's model, fallback, panel and route models). Alphabetical.
 */
export function requiredProviders(settings: unknown, taskConfig: unknown): string[] {
	const found = new Set<string>();
	if (isRecord(settings)) {
		const defaultProvider = settings.defaultProvider;
		if (typeof defaultProvider === "string" && defaultProvider !== "") found.add(defaultProvider);
		addProviders(settings.enabledModels, found);
	}
	if (isRecord(taskConfig) && isRecord(taskConfig.agents)) {
		for (const role of Object.values(taskConfig.agents)) {
			if (!isRecord(role)) continue;
			addProviders(role.model, found);
			addProviders(role.fallback, found);
			addProviders(role.panel, found);
			if (isRecord(role.route)) addProviders(role.route.simple, found);
		}
	}
	return [...found].sort();
}

/** API key variable names that would satisfy `provider` without a stored credential. */
function providerEnvVars(provider: string): string[] {
	const key = provider.toLowerCase();
	const derived = `${key.replace(/[^a-z0-9]+/g, "_").toUpperCase()}_API_KEY`;
	const alias = PROVIDER_ENV_ALIASES[key];
	return alias === undefined ? [derived] : [alias, derived];
}

export interface MissingLoginsOptions {
	agentDir: string;
	env: Record<string, string | undefined>;
	providers: readonly string[];
}

/**
 * R6.2: checks whether each provider has a stored credential (top-level `auth.json` key) or its
 * standard API key variable set, and returns the missing providers (alphabetical) or
 * `{ unverifiable: true }` when the auth store is missing, unreadable or not a JSON object.
 * Only key presence is inspected; values are never copied anywhere. Never throws.
 */
export function missingLogins(opts: MissingLoginsOptions): { missing: string[] } | { unverifiable: true } {
	let raw: string;
	try {
		raw = fs.readFileSync(path.join(opts.agentDir, AUTH_FILE_NAME), "utf8");
	} catch {
		return { unverifiable: true };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { unverifiable: true };
	}
	if (!isRecord(parsed)) return { unverifiable: true };
	const stored = new Set(Object.keys(parsed));
	const missing = opts.providers.filter(
		(provider) => !stored.has(provider) && !providerEnvVars(provider).some((name) => (opts.env[name] ?? "") !== ""),
	);
	return { missing: missing.sort() };
}

function readJsonIfPresent(file: string): unknown {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

/** The package's shipped task config: three levels above this folder (extensions/xiegent-ux/portable-env). */
const SHIPPED_TASK_CONFIG = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "config", "xiegent-task.json");

/**
 * The task config the lead runs on: `<agentDir>/xiegent-task.json` holds only its differences over the shipped file, so the roles
 * come from the two merged (the same merge as the task extension's loadConfig). Undefined when the owner's file is missing or
 * broken, as before; a missing or unusable shipped file leaves the owner's file alone.
 */
export function readTaskConfig(agentDir: string, shippedFile: string = SHIPPED_TASK_CONFIG): unknown {
	try {
		return loadTaskConfigRaw(path.join(agentDir, "xiegent-task.json"), shippedFile).raw;
	} catch {
		return undefined;
	}
}

const SHIPPED_ROLE_TABLE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "config", "role-model-table.json");

/**
 * Providers of each role's candidate models in the owner's `<agentDir>/role-model-table.json` merged over the shipped table
 * (hard and other orders). Empty when the owner's file is missing, broken or not an object, or the table has the wrong shape. Never throws.
 */
function userTableProviders(agentDir: string, shippedFile: string): Map<string, Set<string>> {
	const byRole = new Map<string, Set<string>>();
	const user = readJsonIfPresent(path.join(agentDir, "role-model-table.json"));
	if (!isRecord(user)) return byRole;
	const table = mergeOverlay(readShippedJson(shippedFile).value ?? {}, user).value;
	if (!isRecord(table) || !isRecord(table.models) || !isRecord(table.roles)) return byRole;
	const models = table.models;
	for (const [role, entry] of Object.entries(table.roles)) {
		if (!isRecord(entry)) continue;
		const found = new Set<string>();
		for (const order of [entry.hard, entry.other]) {
			if (!Array.isArray(order)) continue;
			for (const id of order) {
				const model = typeof id === "string" && Object.hasOwn(models, id) ? models[id] : undefined;
				const ref = isRecord(model) && isRecord(model.pi) ? model.pi.ref : undefined;
				const provider = providerOf(ref);
				if (provider !== undefined) found.add(provider);
			}
		}
		byRole.set(role, found);
	}
	return byRole;
}

export interface MissingLoginNoticeOptions {
	agentDir: string;
	env: Record<string, string | undefined>;
	sessionKey: string;
	settings?: unknown;
	taskConfig?: unknown;
	/** The shipped config/xiegent-task.json the owner's file is merged over (default: the package's own). */
	shippedTaskConfigPath?: string;
	/** The shipped config/role-model-table.json the owner's role-model-table.json is merged over (default: the package's own). */
	shippedRoleTablePath?: string;
}

/** R6 notice text, if needed, without consuming the once-per-session slot. */
export function missingLoginNoticeText(opts: Omit<MissingLoginNoticeOptions, "sessionKey">): string | undefined {
	const settings = opts.settings ?? readJsonIfPresent(path.join(opts.agentDir, "settings.json"));
	const taskConfig = opts.taskConfig ?? readTaskConfig(opts.agentDir, opts.shippedTaskConfigPath);
	const providers = requiredProviders(settings, undefined);
	// Per role: every provider it asks for, and its candidates (model, fallback, the owner's table); one logged-in candidate covers the role.
	const roles: { all: string[]; candidates: string[] }[] = [];
	if (isRecord(taskConfig) && isRecord(taskConfig.agents)) {
		const tableProviders = userTableProviders(opts.agentDir, opts.shippedRoleTablePath ?? SHIPPED_ROLE_TABLE);
		for (const [name, role] of Object.entries(taskConfig.agents)) {
			if (!isRecord(role)) continue;
			const all = requiredProviders(undefined, { agents: { [name]: role } });
			if (all.length === 0) continue;
			const own = new Set<string>(tableProviders.get(name));
			addProviders(role.model, own);
			addProviders(role.fallback, own);
			roles.push({ all, candidates: [...own] });
		}
	}
	const everything = [...new Set([...providers, ...roles.flatMap((r) => [...r.all, ...r.candidates])])];
	if (everything.length === 0) return undefined;
	const result = missingLogins({ agentDir: opts.agentDir, env: opts.env, providers: everything });
	if ("missing" in result) {
		const missing = new Set(result.missing);
		const needed = new Set(providers.filter((p) => missing.has(p)));
		for (const r of roles) {
			if (r.candidates.some((p) => !missing.has(p))) continue;
			for (const p of r.all) if (missing.has(p)) needed.add(p);
		}
		result.missing = [...needed];
	}
	const language = getUiLanguage(opts.agentDir);
	if ("unverifiable" in result) return startupMessages[language].loginFallback;
	return formatMissingLoginNotice(result.missing, language) || undefined;
}

/**
 * R6 runner for session_start: show the notice at most once per session.
 * Only an actual notice consumes the once-per-session slot.
 */
export function checkMissingLoginNotice(opts: MissingLoginNoticeOptions): string | undefined {
	const notice = missingLoginNoticeText(opts);
	if (notice === undefined || !noteOnce(opts.sessionKey, "missingLogin")) return undefined;
	return notice;
}

/** R6.3: `xiegent: missing login for <p1>, <p2> — run /login` (alphabetical, 10 names then `외 N개`). */
export function formatMissingLoginNotice(missing: readonly string[], language: UiLanguage = "en"): string {
	const names = [...new Set(missing)].sort();
	if (names.length === 0) return "";
	const shown = names.slice(0, MAX_LISTED_PROVIDERS);
	const rest = names.length - shown.length;
	const copy = startupMessages[language];
	const suffix = rest > 0 ? copy.remaining({ count: rest }) : "";
	return copy.missingLogin({ providers: shown.join(", ") + suffix });
}
