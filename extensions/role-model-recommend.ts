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
import { getUiLanguage } from "./shared/ui-language.ts";
import { formatSetupMessage, setupMessages } from "./setup-flow/ui-copy.ts";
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
	resolveSetupAgentDir,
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
		event: "session_start" | "session_shutdown",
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
	const language = getUiLanguage(resolveSetupAgentDir(opts));
	const copy = setupMessages[language];
	const shippedTable = loadShippedTable(opts);
	const checkLogin = opts.checkLogin ?? createLoginCheck(ctx?.modelRegistry);
	const recommendation = recommendRoleModels(shippedTable, checkLogin);
	const tableText = renderRecommendationTable(recommendation, language);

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
		ctx.ui.notify?.(copy.ROLE_MSG_CANNOT_SAVE, "error");
		// portable-env links this table into the private overlay: a link is never written through, so name the file to edit.
		if (inspected.reason === "symlink") {
			let target = userTablePath;
			try { target = fs.realpathSync(userTablePath); } catch { /* a dangling link: name the link itself */ }
			ctx.ui.notify?.(formatSetupMessage(copy.ROLE_MSG_LINKED, { path: target }), "info");
		}
		return {
			ok: true,
			saved: false,
			status: "invalid-user-table",
			tableText,
			recommendation,
		};
	}

	if (!recommendation.canSave) {
		ctx.ui.notify?.(copy.ROLE_MSG_NO_CHANGES, "info");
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
		ctx.ui.notify?.(copy.ROLE_MSG_NO_CHANGES, "info");
		return {
			ok: true,
			saved: false,
			status: "no-changes",
			tableText,
			recommendation,
			delta: plan.nextDelta,
		};
	}

	const previewText = renderRoleDeltaPreview(plan, inspected.existed, language);
	let approved = false;
	try {
		approved = (await ctx.ui.confirm(copy.ROLE_MSG_CONFIRM_TITLE, previewText)) === true;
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
			ctx.ui.notify?.(copy.ROLE_MSG_CHANGED_DURING_CONFIRM, "warning");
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
		ctx.ui.notify?.(copy.ROLE_MSG_CANNOT_SAVE, "error");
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

	ctx.ui.notify?.(copy.ROLE_MSG_SAVED, "info");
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

	const messages = () => setupMessages[getUiLanguage(resolveSetupAgentDir(opts))];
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

	const recommend = {
		handler: async (args: string, ctx: RecommendCommandContext) => {
			try {
				if (ctx?.hasUI !== true) return;
				if (typeof args === "string" && args.trim().length > 0) {
					ctx?.ui?.notify?.(messages().ROLE_MSG_NO_ARGS, "warning");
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
				ctx?.ui?.notify?.(messages().ROLE_MSG_CANNOT_SAVE, "error");
			}
		},
	};

	const setup = {
		handler: async (args: string, ctx: RecommendCommandContext) => {
			try {
				if (ctx?.hasUI !== true) return;
				await runSetupCommand(args, ctx, setupFlowOpts);
			} catch {
				ctx?.ui?.notify?.(messages().SETUP_ERROR, "error");
			}
		},
	};

	// Pi copies command descriptions when registering. Replace only the two map entries,
	// not the handlers or the pending setup state, when a new session changes language.
	let registered: ReturnType<typeof messages> | undefined;
	const refreshCommands = () => {
		const copy = messages();
		if (copy === registered) return;
		pi.registerCommand(RECOMMEND_MODELS_COMMAND, { ...recommend, description: copy.RECOMMEND_DESC });
		pi.registerCommand(SETUP_COMMAND, { ...setup, description: copy.SETUP_DESC });
		registered = copy;
	};
	refreshCommands();
	if (typeof pi.on === "function") {
		pi.on("session_start", refreshCommands);
		pi.on("input", async (event, ctx) => {
			try {
				return await handleSetupInputEvent(event, ctx, setupFlowOpts);
			} catch {
				ctx?.ui?.notify?.(messages().SETUP_ERROR, "error");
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
