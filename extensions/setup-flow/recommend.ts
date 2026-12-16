/**
 * Pure role-model recommendation and table renderer (R5).
 * No pi runtime imports, no file/network/model calls, no private account hooks.
 */

export type SkipReason =
	| "not-in-table"
	| "cannot-edit"
	| "unknown-model"
	| "no-login"
	| "no-subscription";

export type LoginCheckFailure =
	| "unknown-model"
	| "no-login"
	| "no-subscription"
	| "no-registry"
	| "registry-error";

export type LoginCheck = ((ref: string) => LoginCheckFailure | string | undefined) & {
	readonly unavailable?: boolean;
};

export interface ModelRegistryLike {
	find?: (provider: string, modelId: string) => unknown;
	hasConfiguredAuth?: (model: unknown) => boolean;
	isUsingOAuth?: (model: unknown) => boolean;
}

export interface SelectedModel {
	id: string;
	ref: string;
}

export interface SkippedCandidate {
	id: string;
	reason: SkipReason;
}

export interface LevelRecommendation {
	selected: SelectedModel | null;
	skipped: SkippedCandidate[];
}

export interface RoleRecommendation {
	role: string;
	other: LevelRecommendation;
	hard: LevelRecommendation;
}

export interface LeadRecommendation {
	ref: string | null;
	status: "로그인 있음" | "후보 없음";
}

export interface MissingRequiredRole {
	role: string;
	level: "other" | "hard";
}

export type RecommendResult =
	| {
			ok: true;
			canSave: boolean;
			rows: RoleRecommendation[];
			lead: LeadRecommendation;
			missingRequired: MissingRequiredRole[];
			requiredWarning: string | null;
	  }
	| {
			ok: false;
			canSave: false;
			error: "모델 추천을 확인할 수 없습니다";
			rows: [];
			lead: null;
			missingRequired: [];
			requiredWarning: null;
	  };

const UNAVAILABLE_MESSAGE = "모델 추천을 확인할 수 없습니다" as const;
const REQUIRED_ROLES = new Set(["planner", "backend", "reviewer"]);
/**
 * Providers whose model candidates require an OAuth/subscription login
 * (never an API key). Shared with task execution routing (`xiegent-task/index.ts`).
 */
export const OAUTH_REQUIRED_PROVIDERS: ReadonlySet<string> = new Set(["openai", "openai-codex"]);
const LEVELS = ["other", "hard"] as const;

const own = (obj: unknown, key: string): boolean =>
	typeof obj === "object" && obj !== null && Object.prototype.hasOwnProperty.call(obj, key);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function unavailableResult(): Extract<RecommendResult, { ok: false }> {
	return {
		ok: false,
		canSave: false,
		error: UNAVAILABLE_MESSAGE,
		rows: [],
		lead: null,
		missingRequired: [],
		requiredWarning: null,
	};
}

/**
 * Builds a `checkLogin(ref)` function from a pi model registry, following `makeLoginCheck` semantics
 * without private account hooks or alias transforms.
 */
export function createLoginCheck(registry: ModelRegistryLike | null | undefined): LoginCheck {
	const hasApi =
		isRecord(registry) &&
		typeof registry.find === "function" &&
		typeof registry.hasConfiguredAuth === "function";

	if (!hasApi) {
		const unavailable: LoginCheck = () => "no-registry";
		Object.defineProperty(unavailable, "unavailable", {
			value: true,
			enumerable: false,
		});
		return unavailable;
	}

	const find = registry.find as (provider: string, modelId: string) => unknown;
	const hasConfiguredAuth = registry.hasConfiguredAuth as (model: unknown) => boolean;

	return (ref: string): LoginCheckFailure | undefined => {
		const slash = ref.indexOf("/");
		if (slash <= 0 || slash >= ref.length - 1) return "unknown-model";
		const provider = ref.slice(0, slash);
		const modelId = ref.slice(slash + 1);
		try {
			const model = find.call(registry, provider, modelId);
			if (!model) return "unknown-model";
			if (hasConfiguredAuth.call(registry, model) !== true) return "no-login";
			if (OAUTH_REQUIRED_PROVIDERS.has(provider)) {
				if (typeof registry.isUsingOAuth !== "function") return "no-subscription";
				if (registry.isUsingOAuth(model) !== true) return "no-subscription";
			}
			return undefined;
		} catch {
			return "registry-error";
		}
	};
}

interface ParsedTable {
	models: Record<string, unknown>;
	roles: Record<string, Record<string, unknown>>;
	roleOrder: string[];
}

function parseShippedTable(table: unknown): ParsedTable | null {
	if (!isRecord(table) || !own(table, "version") || table.version !== 1) return null;
	if (!own(table, "models") || !isRecord(table.models)) return null;
	if (!own(table, "roles") || !isRecord(table.roles)) return null;

	const roles = table.roles;
	const roleOrder = Object.keys(roles);
	if (roleOrder.length === 0) return null;

	for (const reqRole of REQUIRED_ROLES) {
		if (!own(roles, reqRole)) return null;
	}

	const validatedRoles: Record<string, Record<string, unknown>> = Object.create(null);
	for (const role of roleOrder) {
		if (!own(roles, role)) continue;
		const entry = roles[role];
		if (!isRecord(entry)) return null;
		for (const level of LEVELS) {
			if (!own(entry, level)) return null;
			const list = entry[level];
			if (!Array.isArray(list)) return null;
			for (const item of list) {
				if (typeof item !== "string") return null;
			}
		}
		validatedRoles[role] = entry;
	}

	return {
		models: table.models,
		roles: validatedRoles,
		roleOrder,
	};
}

type CandidateOutcome =
	| { ok: true; selected: SelectedModel }
	| { ok: false; reason: SkipReason }
	| { ok: false; fatal: true };

function evaluateCandidate(
	models: Record<string, unknown>,
	id: string,
	checkLogin: LoginCheck,
): CandidateOutcome {
	// 1. not-in-table: missing model entry or missing/empty pi.ref
	if (!own(models, id)) return { ok: false, reason: "not-in-table" };
	const modelEntry = models[id];
	if (!isRecord(modelEntry) || !own(modelEntry, "pi")) return { ok: false, reason: "not-in-table" };
	const piEntry = modelEntry.pi;
	if (!isRecord(piEntry) || !own(piEntry, "ref")) return { ok: false, reason: "not-in-table" };
	const ref = piEntry.ref;
	if (typeof ref !== "string" || ref.trim() === "") return { ok: false, reason: "not-in-table" };

	// 2. cannot-edit: pi.canEdit === false
	if (own(piEntry, "canEdit") && piEntry.canEdit === false) {
		return { ok: false, reason: "cannot-edit" };
	}

	// 3–5. unknown-model -> no-login -> no-subscription via checkLogin
	let checkResult: string | undefined;
	try {
		checkResult = checkLogin(ref);
	} catch {
		return { ok: false, fatal: true };
	}

	if (checkResult === undefined) {
		return { ok: true, selected: { id, ref } };
	}
	if (
		checkResult === "unknown-model" ||
		checkResult === "no-login" ||
		checkResult === "no-subscription"
	) {
		return { ok: false, reason: checkResult };
	}
	return { ok: false, fatal: true };
}

function evaluateLevel(
	models: Record<string, unknown>,
	candidates: readonly string[],
	checkLogin: LoginCheck,
): LevelRecommendation | null {
	let selected: SelectedModel | null = null;
	const skipped: SkippedCandidate[] = [];

	for (const id of candidates) {
		const outcome = evaluateCandidate(models, id, checkLogin);
		if (outcome.ok) {
			if (selected === null) {
				selected = outcome.selected;
			}
			continue;
		}
		if ("fatal" in outcome) {
			return null;
		}
		skipped.push({ id, reason: outcome.reason });
	}

	return { selected, skipped };
}

/**
 * Recommends role models from the shipped table and a login check callback.
 * Evaluates every role in table order (`other`, then `hard`) with strict decision precedence:
 * not-in-table -> cannot-edit -> unknown-model -> no-login -> no-subscription.
 */
export function recommendRoleModels(table: unknown, checkLogin: LoginCheck): RecommendResult {
	if (typeof checkLogin !== "function" || checkLogin.unavailable === true) {
		return unavailableResult();
	}

	const parsed = parseShippedTable(table);
	if (parsed === null) {
		return unavailableResult();
	}

	const rows: RoleRecommendation[] = [];
	const missingRequired: MissingRequiredRole[] = [];
	let hasAnySelected = false;

	for (const role of parsed.roleOrder) {
		const entry = parsed.roles[role];
		const other = evaluateLevel(parsed.models, entry.other as readonly string[], checkLogin);
		if (other === null) return unavailableResult();
		const hard = evaluateLevel(parsed.models, entry.hard as readonly string[], checkLogin);
		if (hard === null) return unavailableResult();

		if (other.selected !== null || hard.selected !== null) {
			hasAnySelected = true;
		}

		if (REQUIRED_ROLES.has(role)) {
			if (other.selected === null) missingRequired.push({ role, level: "other" });
			if (hard.selected === null) missingRequired.push({ role, level: "hard" });
		}

		rows.push({ role, other, hard });
	}

	const plannerRow = rows.find((row) => row.role === "planner");
	const leadRef = plannerRow?.other.selected?.ref ?? null;
	const lead: LeadRecommendation =
		leadRef !== null
			? { ref: leadRef, status: "로그인 있음" }
			: { ref: null, status: "후보 없음" };

	const requiredWarning =
		missingRequired.length > 0
			? `필수 역할 모델 없음: ${missingRequired.map((m) => `${m.role}/${m.level}`).join(", ")} — /login 후 다시 실행하세요.`
			: null;

	return {
		ok: true,
		canSave: hasAnySelected,
		rows,
		lead,
		missingRequired,
		requiredWarning,
	};
}

function escapeTableCell(value: string): string {
	return value
		.replace(/\\/g, "\\\\")
		.replace(/\r\n/g, "\\n")
		.replace(/\n/g, "\\n")
		.replace(/\r/g, "\\r")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029")
		.replace(/\|/g, "\\|");
}

// Keep the evaluator import-free and locale-independent. Only the presentation layer selects copy.
export const tableCopy = {
	ko: {
		unavailable: UNAVAILABLE_MESSAGE, signedIn: "로그인 있음", noCandidate: "후보 없음",
		required: "필수 역할 모델 없음", retry: "/login 후 다시 실행하세요.",
		header: "역할 | 고른 모델 | 이유 | 경고", lead: "리드 모델 추천",
		"no-login": "로그인 없어서 건너뜀", "not-in-table": "표에 없음 (not-in-table)",
		"cannot-edit": "편집 불가 (cannot-edit)", "unknown-model": "카탈로그에 없음 (unknown-model)",
		"no-subscription": "구독 OAuth 필요 (no-subscription)",
	},
	en: {
		unavailable: "Model recommendations are unavailable.", signedIn: "signed in", noCandidate: "no candidate",
		required: "Required roles with no model", retry: "Run /login and try again.",
		header: "Role | Selected model | Reason | Warning", lead: "Recommended lead model",
		"no-login": "skipped: not signed in", "not-in-table": "not in table (not-in-table)",
		"cannot-edit": "cannot edit (cannot-edit)", "unknown-model": "not in catalog (unknown-model)",
		"no-subscription": "subscription OAuth required (no-subscription)",
	},
} as const;
type TableCopy = (typeof tableCopy)[keyof typeof tableCopy];

function formatSelectedCell(row: RoleRecommendation, copy: TableCopy): string {
	const formatLevel = (level: "other" | "hard", rec: LevelRecommendation): string => {
		if (rec.selected === null) {
			return `${level}: — (${copy.noCandidate})`;
		}
		return `${level}: ${escapeTableCell(rec.selected.ref)} (${copy.signedIn})`;
	};
	return `${formatLevel("other", row.other)}, ${formatLevel("hard", row.hard)}`;
}

function formatReasonCell(row: RoleRecommendation, copy: TableCopy): string {
	const parts: string[] = [];
	for (const level of LEVELS) {
		const skipped = row[level].skipped;
		if (skipped.length === 0) continue;
		const items = skipped
			.map((item) => `${escapeTableCell(item.id)} (${copy[item.reason]})`)
			.join(", ");
		parts.push(`${level}: ${items}`);
	}
	return parts.length > 0 ? parts.join("; ") : "—";
}

function formatWarningCell(row: RoleRecommendation, copy: TableCopy): string {
	if (!REQUIRED_ROLES.has(row.role)) return "—";
	const missing: string[] = [];
	if (row.other.selected === null) missing.push("other");
	if (row.hard.selected === null) missing.push("hard");
	if (missing.length === 0) return "—";
	return `${copy.required} (${missing.join(", ")})`;
}

/**
 * Renders the recommendation result into a markdown-safe table plus lead recommendation line.
 * When recommendation fails, returns only the error message without leaking exception details.
 */
export function renderRecommendationTable(result: RecommendResult, language: keyof typeof tableCopy = "ko"): string {
	const copy = tableCopy[language];
	if (!result.ok) {
		return copy.unavailable;
	}

	const lines: string[] = [];
	if (result.requiredWarning !== null) {
		const missing = result.missingRequired.map((m) => `${m.role}/${m.level}`).join(", ");
		lines.push(escapeTableCell(`${copy.required}: ${missing} — ${copy.retry}`));
	}

	lines.push(copy.header);
	lines.push("--- | --- | --- | ---");

	for (const row of result.rows) {
		const roleCell = escapeTableCell(row.role);
		const selectedCell = formatSelectedCell(row, copy);
		const reasonCell = formatReasonCell(row, copy);
		const warningCell = formatWarningCell(row, copy);
		lines.push(`${roleCell} | ${selectedCell} | ${reasonCell} | ${warningCell}`);
	}

	const leadRefCell = result.lead.ref !== null ? escapeTableCell(result.lead.ref) : "—";
	lines.push(`${copy.lead} | ${leadRefCell} | ${result.lead.ref !== null ? copy.signedIn : copy.noCandidate}`);

	return lines.join("\n");
}
