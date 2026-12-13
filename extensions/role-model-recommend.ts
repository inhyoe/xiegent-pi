/**
 * Lead-only extension entrypoint for `/xiegent-recommend-models` (R6).
 *
 * Shows the R5 login-based recommendation table without any model calls and,
 * only after explicit interactive confirmation, saves the minimal role delta
 * into the user's `role-model-table.json` under the pi agent directory.
 *
 * Task children (`PI_TASK_DEPTH >= 1`) never register this command and never
 * open confirmation prompts or write files.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createLoginCheck,
	recommendRoleModels,
	renderRecommendationTable,
	type LoginCheck,
	type ModelRegistryLike,
	type RecommendResult,
} from "./setup-flow/recommend.ts";
import {
	inspectUserRoleTable,
	planRoleModelDelta,
	renderRoleDeltaPreview,
	resolveUserRoleTablePath,
	saveRoleModelDelta,
	type SaveRoleDeltaFsOps,
} from "./setup-flow/role-delta.ts";
import {
	runOptionalChecklist,
	type OptionalChecklistContext,
	type RunOptionalChecklistOptions,
	type RunOptionalChecklistOutcome,
} from "./setup-flow/optional.ts";
import {
	createSetupResumeState,
	handleSetupInputEvent,
	runSetupCommand,
	SETUP_COMMAND,
	type SetupCommandContext,
	type SetupCommandRunner,
	type SetupFsOps,
	type SetupInputEvent,
	type SetupInputResult,
	type SetupUiLike,
} from "./setup-flow/setup.ts";
import { resolveExecutionMode } from "./shared/orca-worker.ts";
import { taskDepth } from "./shared/task-env.ts";

export const RECOMMEND_MODELS_COMMAND = "xiegent-recommend-models" as const;

const MSG_CANNOT_SAVE = "역할 표를 저장할 수 없습니다" as const;
const MSG_NO_CHANGES = "저장할 역할 표 차이가 없습니다" as const;
const MSG_CONFIRM_TITLE = "이 추천을 사용자 역할 표에 저장할까요?" as const;
const MSG_CHANGED_DURING_CONFIRM =
	"확인 중 사용자 역할 표가 변경되어 저장하지 않았습니다. /xiegent-recommend-models를 다시 실행하세요." as const;
const MSG_SAVED =
	"사용자 역할 표를 저장했습니다. 새 세션에서 적용 상태를 확인할 수 있습니다." as const;
const MSG_NO_ARGS = "/xiegent-recommend-models는 인자를 받지 않습니다." as const;

const DEFAULT_SHIPPED_TABLE_PATH = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"config",
	"role-model-table.json",
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export interface RecommendUiLike extends SetupUiLike {
	notify?: (message: string, level?: "info" | "warning" | "error") => void;
	confirm?: (title: string, message: string) => Promise<boolean> | boolean;
}

export interface RecommendCommandContext extends SetupCommandContext {
	hasUI?: boolean;
	modelRegistry?: ModelRegistryLike | null;
	ui?: RecommendUiLike;
}

export interface RecommendCommandOptions {
	agentDir?: string;
	settingsPath?: string;
	installRoot?: string;
	env?: NodeJS.ProcessEnv;
	homedir?: string;
	nodeBin?: string;
	shippedTable?: Record<string, unknown>;
	shippedTablePath?: string;
	checkLogin?: LoginCheck;
	fsOps?: SaveRoleDeltaFsOps;
	setupFsOps?: SetupFsOps;
	commandRunner?: SetupCommandRunner;
	runOptional?: (
		ctx: OptionalChecklistContext,
		opts: RunOptionalChecklistOptions,
	) => Promise<RunOptionalChecklistOutcome>;
	optionalOptions?: RunOptionalChecklistOptions;
}

export type RecommendCommandStatus =
	| "saved"
	| "no-changes"
	| "declined"
	| "invalid-user-table"
	| "changed-during-confirm"
	| "write-error"
	| "unavailable"
	| "non-interactive"
	| "child-session"
	| "invalid-args";

export interface RecommendCommandOutcome {
	ok: boolean;
	saved: boolean;
	status: RecommendCommandStatus;
	action?: "created" | "updated" | "removed" | "unchanged";
	tableText: string;
	previewText?: string;
	recommendation?: RecommendResult;
	delta?: Record<string, unknown>;
}

export interface RecommendExtensionPi {
	registerCommand(
		name: string,
		command: {
			description?: string;
			handler: (args: string, ctx: RecommendCommandContext) => Promise<void> | void;
		},
	): unknown;
	on?(
		event: "input",
		handler: (
			event: SetupInputEvent,
			ctx: RecommendCommandContext,
		) => Promise<SetupInputResult | undefined> | SetupInputResult | undefined,
	): unknown;
	on?(
		event: "session_shutdown",
		handler: (event: unknown, ctx: RecommendCommandContext) => Promise<void> | void,
	): unknown;
}

function loadShippedTable(opts: RecommendCommandOptions): Record<string, unknown> | null {
	if (opts.shippedTable !== undefined) {
		return isRecord(opts.shippedTable) ? opts.shippedTable : null;
	}
	const filePath = opts.shippedTablePath ?? DEFAULT_SHIPPED_TABLE_PATH;
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/**
 * Core R5/R6 recommendation and confirmed delta-save flow.
 * Invoked directly by `/xiegent-recommend-models` and reused by `/xiegent-setup` (R7).
 */
export async function runRoleModelRecommendation(
	ctx: RecommendCommandContext,
	opts: RecommendCommandOptions = {},
): Promise<RecommendCommandOutcome> {
	const env = opts.env ?? process.env;
	const isChildSession = taskDepth(env) >= 1 || resolveExecutionMode({ env }) === "C";
	const shippedTable = loadShippedTable(opts);
	const checkLogin = opts.checkLogin ?? createLoginCheck(ctx?.modelRegistry);
	const recommendation = recommendRoleModels(shippedTable, checkLogin);
	const tableText = renderRecommendationTable(recommendation);

	if (!recommendation.ok || shippedTable === null) {
		ctx?.ui?.notify?.(tableText, "error");
		return {
			ok: false,
			saved: false,
			status: "unavailable",
			tableText,
			recommendation,
		};
	}

	ctx?.ui?.notify?.(tableText, recommendation.requiredWarning ? "warning" : "info");

	if (isChildSession) {
		return {
			ok: true,
			saved: false,
			status: "child-session",
			tableText,
			recommendation,
		};
	}

	if (ctx?.hasUI !== true || typeof ctx?.ui?.confirm !== "function") {
		return {
			ok: true,
			saved: false,
			status: "non-interactive",
			tableText,
			recommendation,
		};
	}

	const userTablePath = resolveUserRoleTablePath({
		agentDir: opts.agentDir,
		env,
		homedir: opts.homedir,
	});
	const inspected = inspectUserRoleTable(userTablePath, shippedTable);
	if (!inspected.ok) {
		ctx.ui.notify?.(MSG_CANNOT_SAVE, "error");
		return {
			ok: true,
			saved: false,
			status: "invalid-user-table",
			tableText,
			recommendation,
		};
	}

	if (!recommendation.canSave) {
		ctx.ui.notify?.(MSG_NO_CHANGES, "info");
		return {
			ok: true,
			saved: false,
			status: "no-changes",
			tableText,
			recommendation,
		};
	}

	const plan = planRoleModelDelta(shippedTable, inspected.delta, recommendation);
	if (!plan.hasChanges) {
		ctx.ui.notify?.(MSG_NO_CHANGES, "info");
		return {
			ok: true,
			saved: false,
			status: "no-changes",
			tableText,
			recommendation,
			delta: plan.nextDelta,
		};
	}

	const previewText = renderRoleDeltaPreview(plan, inspected.existed);
	let approved = false;
	try {
		approved = (await ctx.ui.confirm(MSG_CONFIRM_TITLE, previewText)) === true;
	} catch {
		approved = false;
	}

	if (!approved) {
		return {
			ok: true,
			saved: false,
			status: "declined",
			tableText,
			previewText,
			recommendation,
			delta: plan.nextDelta,
		};
	}

	const saveResult = saveRoleModelDelta(userTablePath, plan.nextDelta, inspected.snapshot, opts.fsOps);
	if (!saveResult.ok) {
		if (saveResult.reason === "changed") {
			ctx.ui.notify?.(MSG_CHANGED_DURING_CONFIRM, "warning");
			return {
				ok: true,
				saved: false,
				status: "changed-during-confirm",
				tableText,
				previewText,
				recommendation,
				delta: plan.nextDelta,
			};
		}
		ctx.ui.notify?.(MSG_CANNOT_SAVE, "error");
		return {
			ok: true,
			saved: false,
			status: "write-error",
			tableText,
			previewText,
			recommendation,
			delta: plan.nextDelta,
		};
	}

	ctx.ui.notify?.(MSG_SAVED, "info");
	return {
		ok: true,
		saved: true,
		status: "saved",
		action: saveResult.action,
		tableText,
		previewText,
		recommendation,
		delta: plan.nextDelta,
	};
}

/**
 * Registers `/xiegent-recommend-models` (R6) and `/xiegent-setup` plus interactive
 * `/skill:xiegent-setup` delegation (R7) on non-worker lead sessions only
 * (`PI_TASK_DEPTH < 1` and Orca execution mode !== `"C"`).
 */
export function registerRoleModelRecommend(
	pi: RecommendExtensionPi,
	opts: RecommendCommandOptions = {},
): boolean {
	const env = opts.env ?? process.env;
	if (taskDepth(env) >= 1 || resolveExecutionMode({ env }) === "C") return false;

	const resumeState = createSetupResumeState();
	const runOptional = opts.runOptional ?? runOptionalChecklist;
	const setupFlowOpts = {
		installRoot: opts.installRoot,
		agentDir: opts.agentDir,
		settingsPath: opts.settingsPath,
		homedir: opts.homedir,
		env,
		nodeBin: opts.nodeBin,
		commandRunner: opts.commandRunner,
		fsOps: opts.setupFsOps,
		resumeState,
		runRecommendation: (ctx: SetupCommandContext) =>
			runRoleModelRecommendation(ctx as RecommendCommandContext, opts),
		runOptional,
		optionalOptions: opts.optionalOptions,
	};

	pi.registerCommand(RECOMMEND_MODELS_COMMAND, {
		description: "현재 로그인으로 역할별 모델을 추천하고 승인한 차이만 사용자 역할 표에 저장합니다.",
		handler: async (args: string, ctx: RecommendCommandContext) => {
			try {
				if (ctx?.hasUI !== true) return;
				if (typeof args === "string" && args.trim().length > 0) {
					ctx?.ui?.notify?.(MSG_NO_ARGS, "warning");
					return;
				}
				const shouldResumeOptional = resumeState.pendingOptional;
				resumeState.pendingOptional = false;

				const outcome = await runRoleModelRecommendation(ctx, opts);
				if (
					shouldResumeOptional &&
					outcome.status !== "non-interactive" &&
					outcome.status !== "child-session" &&
					outcome.status !== "invalid-args"
				) {
					await runOptional(ctx, {
						installRoot: opts.installRoot,
						agentDir: opts.agentDir,
						settingsPath: opts.settingsPath,
						homedir: opts.homedir,
						env,
						...opts.optionalOptions,
					});
				}
			} catch {
				ctx?.ui?.notify?.(MSG_CANNOT_SAVE, "error");
			}
		},
	});

	pi.registerCommand(SETUP_COMMAND, {
		description: "진단, 비공개 저장소, 로그인·모델 추천, 부가 항목 선택 순서로 xiegent를 설정합니다.",
		handler: async (args: string, ctx: RecommendCommandContext) => {
			try {
				if (ctx?.hasUI !== true) return;
				await runSetupCommand(args, ctx, setupFlowOpts);
			} catch {
				ctx?.ui?.notify?.("xiegent 설정 중 오류가 발생했습니다. 다시 시도하세요.", "error");
			}
		},
	});

	if (typeof pi.on === "function") {
		pi.on("input", async (event, ctx) => {
			try {
				return await handleSetupInputEvent(event, ctx, setupFlowOpts);
			} catch {
				ctx?.ui?.notify?.("xiegent 설정 중 오류가 발생했습니다. 다시 시도하세요.", "error");
				return { action: "handled" };
			}
		});
		pi.on("session_shutdown", () => {
			resumeState.pendingOptional = false;
		});
	}

	return true;
}

export default function roleModelRecommendExtension(pi: ExtensionAPI): void {
	registerRoleModelRecommend(pi);
}
