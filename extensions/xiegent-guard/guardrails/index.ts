/**
 * Xiegent guardrails, most of them backed by a real incident.
 *
 * 1. Live package edit guard: editing the running xiegent checkout (its
 *    main worktree) once broke every new child agent when a file had a
 *    syntax error. edit/write and mutating bash targeting that root are
 *    blocked; work in a separate `git worktree add` worktree instead.
 *    Bash that may only read runs with the root write-protected where
 *    macOS can do that (live-shield.ts).
 *    `/allow-live-edit on|off` is the deliberate exception.
 * 2. Read-only mode: the user said "read모드로 해" and the agent still
 *    tried to install/modify. `/readonly on|off|status`, or the prompt
 *    phrases, toggle a mode that blocks edit/write, mutating bash and
 *    implementer task calls.
 * 3. Pre-push verification: a Flutter project failed CI because
 *    `dart format` had not run before push. `git push` is blocked until
 *    the repo's verify commands have a successful (exit 0) bash record
 *    for the current HEAD, kept in <git-dir>/xiegent-verify.json so a
 *    child process's run counts too. `/skip-verify-once` bypasses once.
 * 4. Linked node_modules (linked-deps.ts), and 5. the home folder, the
 *    disk and system folders, which no command may remove or move.
 *
 * Runs in lead and child sessions alike (guards 1 and 3 only work if
 * children enforce/record too). `XIEGENT_GUARDRAILS=off` disables all.
 * Handlers never throw.
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isOff } from "../../shared/flags.ts";
import { publishReadOnly } from "../../shared/readonly-state.ts";
import { asShellToolCall, plainPowerShell, POWERSHELL_TOOL, readsSameInPowerShell } from "../../shared/shell-call.ts";
import { isChild } from "../../shared/task-env.ts";
import {
	applyPromptToReadOnly,
	bashToolResultSucceeded,
	buildGitDirWriteReason,
	buildLiveReason,
	buildPrePushReason,
	buildUnknownPushTargetReason,
	buildWipeReason,
	collectGitPushes,
	emptyGuardrailsState,
	findGhPrMergeAutoBlock,
	findGhPrMergeBucketBlock,
	findGitDirBashTarget,
	findLiveBashTarget,
	findWipeTarget,
	liveScanMergeCommand,
	gateReadOnlyToolCall,
	GUARDRAILS_TAG,
	isGitDirOrVerifyPath,
	isInsideOrEqual,
	matchVerifyExecution,
	parseVerifyExecution,
	windowsShellCommands,
	READONLY_OFF_NOTICE,
	READONLY_ON_NOTICE,
	resolveCandidatePath,
	userToggleText,
	type BucketHelperOpts,
	type GuardBlock,
	type GuardrailsState,
} from "./gate.ts";
import { buildLinkedDepsErrorReason, findLinkedDepsBlock, type LinkedDepsOptions } from "./linked-deps.ts";
import { liveShieldAvailable, mayRunShielded, type Protection, shieldedCommand, shieldHint, shieldNote } from "./live-shield.ts";
import {
	canonicalPathForCompare,
	findPackageRoot,
	gitAliasResolvesToPush,
	gitFolderHasOtherName,
	hasGitRepoOverrideEnv,
	mainWorktreeVerdict,
	normalizeRealPath,
	type GitProbeFn,
	readGitAliasValue,
	resolveRepo,
	resolveToolPath,
} from "./repo.ts";
import { loadRequiredCommands, missingVerifyCommands, pushEndsVerifyRun, recordVerify, requiredCommandsAbove } from "./verify.ts";

export interface GuardrailsOptions {
	/** Live package root override (tests point this at a temp repo). */
	liveRoot?: string;
	/** Child session: delegated text and the slash commands must not change this guard state. Defaults to isChild(). */
	child?: boolean;
	/**
	 * The git runner for the live root's main-worktree probe when the filesystem cannot classify the root (tests pass a
	 * slow or failing one). Defaults to repo.ts's single `git rev-parse` run.
	 */
	gitProbe?: GitProbeFn;
	/** Merge readiness helper override (tests inject a custom helperPath or platform). */
	bucketHelper?: BucketHelperOpts;
	/** Linked node_modules guard override (tests inject fs/platform/env seams). */
	linkedDeps?: LinkedDepsOptions;
	/** Run bash that may only read the live root write-protected instead of refusing it. Defaults to what the system can do; off with a liveRoot override. */
	shield?: boolean;
}

const DEFAULT_BUCKET_HELPER_PATH = path
	.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "scripts", "pr-merge-ready.mjs")
	.replaceAll("\\", "/");

interface LiveInfo {
	root: string;
	/** The root as it was given (before realpath): raw bash text carries that spelling on macOS. */
	spellings: string[];
	isMain: boolean;
}

function notify(ctx: unknown, text: string): void {
	try {
		(ctx as { ui?: { notify?: (t: string, level?: string) => void } } | null)?.ui?.notify?.(text, "info");
	} catch {
		// Notification only.
	}
}

function stringField(input: unknown, key: string): string | undefined {
	if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
	const value = (input as Record<string, unknown>)[key];
	return typeof value === "string" ? value : undefined;
}

/**
 * Alias lookup for the git write-target scans and the push check: `alias.<name>` as git config reports it there, asked once per folder
 * and name in one tool call (the git-dir scan, the live scan and the push check ask the same ones; each answer is a git spawn).
 */
function aliasLookupForOneCall(): (name: string, dir: string) => ReturnType<typeof readGitAliasValue> {
	const answers = new Map<string, ReturnType<typeof readGitAliasValue>>();
	return (name, dir) => {
		const key = `${dir}\0${name}`;
		let answer = answers.get(key);
		if (answer === undefined) {
			answer = readGitAliasValue(dir, name);
			answers.set(key, answer);
		}
		return answer;
	};
}

export function wireGuardrails(pi: ExtensionAPI, state: GuardrailsState, opts: GuardrailsOptions = {}): void {
	const child = opts.child ?? isChild();
	const bucketHelperOpts: BucketHelperOpts = opts.bucketHelper ?? { helperPath: DEFAULT_BUCKET_HELPER_PATH };
	// RO mode is shared beyond this extension (a reviewer child must not get edit), so the
	// current value goes out as soon as the state exists and again on every change below.
	publishReadOnly(state.readOnly);
	const shield = opts.shield ?? (opts.liveRoot === undefined && liveShieldAvailable());
	/** What each bash call that runs write-protected must not write, until its result arrives. */
	const shielded = new Map<string, Protection>();
	let liveInfo: LiveInfo | undefined;
	let liveComputed = false;
	const live = (): LiveInfo | undefined => {
		if (liveComputed) return liveInfo;
		liveComputed = true;
		try {
			const rootRaw =
				opts.liveRoot !== undefined
					? path.resolve(opts.liveRoot)
					: findPackageRoot(path.dirname(fileURLToPath(import.meta.url)));
			if (rootRaw === undefined || rootRaw === "") return undefined;
			const root = normalizeRealPath(rootRaw);
			const verdict = mainWorktreeVerdict(root, opts.gitProbe !== undefined ? { gitProbeFn: opts.gitProbe } : {});
			// Fail closed: a root git could not classify (timeout, no git, an answer this cannot read) stays protected. That
			// is no answer either, so it is asked again on the next tool call; a real answer (main or not) is kept.
			liveInfo = { root, spellings: [root, rootRaw], isMain: verdict !== "not-main" };
			if (verdict === "unknown") liveComputed = false;
		} catch {
			liveInfo = undefined;
		}
		return liveInfo;
	};

	// A child's mode comes from the lead's design (a read-only delegation carries
	// no edit tools), never from delegated text or a command inside the child, so
	// these three toggles are not registered there at all.
	if (!child) {
		pi.registerCommand("allow-live-edit", {
			description: "Allow edits to the live xiegent checkout in this session: /allow-live-edit on|off",
			handler: async (args, ctx) => {
				const arg = args.trim().toLowerCase();
				if (arg === "on") {
					state.allowLiveEdit = true;
					notify(ctx, `${GUARDRAILS_TAG} live edits allowed for this session.`);
				} else if (arg === "off") {
					state.allowLiveEdit = false;
					notify(ctx, `${GUARDRAILS_TAG} live edits blocked again.`);
				} else {
					notify(ctx, `${GUARDRAILS_TAG} live edits are currently ${state.allowLiveEdit ? "allowed" : "blocked"}. Use /allow-live-edit on|off.`);
				}
			},
		});

		pi.registerCommand("readonly", {
			description: "Read-only mode: /readonly on|off|status blocks edits, mutating bash and implementer tasks",
			handler: async (args, ctx) => {
				const arg = args.trim().toLowerCase();
				if (arg === "on") {
					if (!state.readOnly) {
						state.readOnly = true;
						state.pendingNotice = READONLY_ON_NOTICE;
						publishReadOnly(state.readOnly);
					}
					notify(ctx, `${GUARDRAILS_TAG} read-only mode on.`);
				} else if (arg === "off") {
					if (state.readOnly) {
						state.readOnly = false;
						state.pendingNotice = READONLY_OFF_NOTICE;
						publishReadOnly(state.readOnly);
					}
					notify(ctx, `${GUARDRAILS_TAG} read-only mode off.`);
				} else {
					notify(ctx, `${GUARDRAILS_TAG} read-only mode is ${state.readOnly ? "on" : "off"}.`);
				}
			},
		});

		pi.registerCommand("skip-verify-once", {
			description: "Bypass pre-push verification for the next git push only",
			handler: async (_args, ctx) => {
				state.skipVerifyOnce = true;
				notify(ctx, `${GUARDRAILS_TAG} the next git push will skip pre-push verification.`);
			},
		});
	}

	pi.on("input", (event) => {
		// Delegated text (the task prompt, a follow-up message) is not the user
		// speaking: in a child it is not read at all, so it cannot carry the
		// mode phrases in or out of a fenced block.
		if (child) return { action: "continue" };
		try {
			// Only the user speaking may toggle read-only mode (extension
			// input counts only as a Telegram bridge user message).
			const toggleText = userToggleText(event?.source, event?.text);
			if (toggleText !== undefined && applyPromptToReadOnly(state, toggleText)) publishReadOnly(state.readOnly);
		} catch {
			// Fail open.
		}
		return { action: "continue" };
	});

	pi.on("before_agent_start", () => {
		try {
			// The prompt here can carry injected task/system text, so it
			// never toggles read-only mode; it only delivers the notice.
			if (state.pendingNotice !== undefined && state.pendingNotice !== "") {
				const content = state.pendingNotice;
				state.pendingNotice = undefined;
				return { message: { customType: "xiegent-guardrails", content, display: false } };
			}
		} catch {
			// Fail open.
		}
		return undefined;
	});

	pi.on("tool_call", (event, ctx) => {
		let protect: (Protection & { command: string }) | undefined;
		// Every way out that lets the call run goes through here, an error included: a command judged to need the protection never runs without it.
		const pass = (): undefined => {
			if (protect === undefined) return undefined;
			(event as { input: Record<string, unknown> }).input.command = shieldedCommand(protect.command, protect);
			shielded.set(event.toolCallId, protect);
			return undefined;
		};
		try {
			// An aborted or blocked call can miss tool_result, and a later call can reuse its id.
			if (event.toolName === "bash" || event.toolName === POWERSHELL_TOOL) shielded.delete(event.toolCallId);
			const ctxCwd = typeof ctx?.cwd === "string" && ctx.cwd !== "" ? ctx.cwd : process.cwd();
			// bg_run runs its command with bash in its own cwd, and powershell its script with
			// pwsh, so every guard below judges it as that bash call (design: 2026-11-08 bg parity).
			const call = asShellToolCall(event.toolName, (event as { input?: unknown }).input ?? {}, ctxCwd);
			const toolName = call.toolName;
			const input: unknown = call.input;
			const cwd = call.cwd ?? ctxCwd;
			const aliasValueIn = aliasLookupForOneCall();
			// The text for the two exceptions below (the documented merge line, a push that ends its checks), which are read as bash.
			const given = stringField(input, "command") ?? "";
			const script = plainPowerShell(given) ?? given;
			const merge = liveScanMergeCommand(script, bucketHelperOpts.helperPath);

			if (toolName === "bash") {
				const command = stringField(input, "command");
				if (command !== undefined && command !== "") {
					// A script that bash reads alike is judged as written: its merge alone, read out of `pwsh -Command`, would look unchecked.
					let inScript: string[] = [];
					try {
						inScript = windowsShellCommands(script, cwd);
					} catch {
						// The guards below still judge the command.
					}
					for (const one of [script, ...inScript]) {
						const block = findGhPrMergeAutoBlock(one) ?? findGhPrMergeBucketBlock(one, bucketHelperOpts);
						if (block !== undefined) return { block: true, reason: block.reason };
					}
				}
			}

			const readOnlyBlock = gateReadOnlyToolCall(toolName, input, state);
			if (readOnlyBlock) return { block: true, reason: readOnlyBlock.reason };

			// Guard 5: the home folder, the disk and system folders are never removed, wherever xiegent is installed.
			if (toolName === "bash") {
				let target: string | undefined;
				try {
					target = findWipeTarget(stringField(input, "command") ?? "", cwd, undefined, undefined, aliasValueIn);
				} catch {
					// The guards below still judge the command.
				}
				if (target !== undefined) return { block: true, reason: buildWipeReason(target) };
			}

			// Guard 4: linked node_modules protection (R2 / #140). Runs in both lead and
			// child sessions on bash and bg_run, independent of /allow-live-edit. Fails
			// closed so an internal error never falls through to the outer catch.
			if (toolName === "bash") {
				const command = stringField(input, "command");
				if (command !== undefined && command !== "") {
					let linkedBlock: GuardBlock | undefined;
					try {
						linkedBlock = findLinkedDepsBlock(command, cwd, opts.linkedDeps, windowsShellCommands(command, cwd));
					} catch {
						linkedBlock = { reason: buildLinkedDepsErrorReason() };
					}
					if (linkedBlock !== undefined) return { block: true, reason: linkedBlock.reason };
				}
			}

			// Guard 3a: direct writes into a git dir / the verify records
			// would forge pre-push verification; git itself is exempt (the
			// bash probe skips git invocations).
			if (toolName === "edit" || toolName === "write") {
				const rawPath = stringField(input, "path");
				if (rawPath !== undefined && rawPath !== "") {
					const target = resolveToolPath(rawPath, cwd, toolName);
					if (isGitDirOrVerifyPath(target)) {
						return { block: true, reason: buildGitDirWriteReason(target) };
					}
				}
			} else if (toolName === "bash") {
				const command = stringField(input, "command");
				if (command !== undefined && command !== "") {
					const judge = (ignoreMentions: boolean): string | undefined =>
						findGitDirBashTarget(
							command,
							cwd,
							(raw, dir) => {
								const abs = resolveCandidatePath(raw, dir);
								return abs === "" ? "" : normalizeRealPath(abs);
							},
							aliasValueIn,
							ignoreMentions,
						);
					const target = judge(false);
					if (target !== undefined) {
						if (!shield || event.toolName !== "bash" || !mayRunShielded(command, () => judge(true)) || gitFolderHasOtherName(cwd)) {
							return { block: true, reason: buildGitDirWriteReason(target) };
						}
						protect = { command, gitDirs: true };
					}
				}
			}

			// Guard 1: live package edits. Only a writing tool with the guard on asks where live is: a read, or any call
			// after /allow-live-edit on, never starts the live git probe (an "unknown" verdict is re-asked per call).
			const liveInfo =
				!state.allowLiveEdit && (toolName === "edit" || toolName === "write" || toolName === "bash") ? live() : undefined;
			if (liveInfo !== undefined && liveInfo.isMain && !state.allowLiveEdit) {
				if (toolName === "edit" || toolName === "write") {
					const rawPath = stringField(input, "path");
					if (rawPath !== undefined && rawPath !== "") {
						const target = resolveToolPath(rawPath, cwd, toolName);
						if (isInsideOrEqual(target, liveInfo.root)) {
							return { block: true, reason: buildLiveReason(target, liveInfo.root) };
						}
					}
				} else if (toolName === "bash") {
					const command = stringField(input, "command");
					if (command !== undefined && command !== "") {
						const { root, spellings } = liveInfo;
						const judged = merge === script ? command : (asShellToolCall(script === given ? event.toolName : POWERSHELL_TOOL, { command: merge }, cwd).input as { command: string }).command;
						const judge = (ignoreMentions: boolean): string | undefined =>
							findLiveBashTarget(
								judged,
								cwd,
								root,
								(raw, dir) => {
									const abs = resolveCandidatePath(raw, dir);
									return abs === "" ? "" : normalizeRealPath(abs);
								},
								aliasValueIn,
								spellings,
								canonicalPathForCompare,
								{ ignoreMentions },
							);
						const target = judge(false);
						if (target !== undefined) {
							// bg_run shows and logs its command, and starts it itself: it keeps the refusal.
							if (!shield || event.toolName !== "bash" || !mayRunShielded(command, () => judge(true))) {
								return { block: true, reason: buildLiveReason(target, root) };
							}
							protect = { ...protect, command, root };
						}
					}
				}
			}

			// Guard 3: pre-push verification.
			if (toolName === "bash") {
				const command = stringField(input, "command");
				if (command !== undefined && command !== "") {
					const pushes = [command, ...windowsShellCommands(command, cwd)].flatMap((one) => collectGitPushes(one, cwd)).filter(
						(push) =>
							push.alias === undefined ||
							gitAliasResolvesToPush(push.dir, push.alias, { gitDir: push.gitDir, workTree: push.workTree }, undefined, aliasValueIn),
					);
					if (pushes.length > 0) {
						if (state.skipVerifyOnce) {
							state.skipVerifyOnce = false;
							return pass();
						}
						for (const push of pushes) {
							// A push whose directory an earlier cd made unreadable has no
							// repo to verify: fail closed instead of trusting the cwd's.
							if (push.dir === "") return { block: true, reason: buildUnknownPushTargetReason() };
							const target = { gitDir: push.gitDir, workTree: push.workTree };
							const repo = resolveRepo(push.dir, target);
							if (repo === undefined) continue;
							const required = loadRequiredCommands(repo.root);
							if (required.length === 0) continue;
							const missing = missingVerifyCommands(repo, required);
							if (missing.length > 0 && !pushEndsVerifyRun(script, cwd, repo, required, missing)) {
								return { block: true, reason: buildPrePushReason(repo.head, missing, repo.root) };
							}
						}
					}
				}
			}
			return pass();
		} catch {
			return pass();
		}
	});

	pi.on("tool_result", (event, ctx) => {
		try {
			if (event?.toolName !== "bash" && event?.toolName !== POWERSHELL_TOOL) return undefined;
			const protection = shielded.get(event.toolCallId);
			if (protection !== undefined) {
				shielded.delete(event.toolCallId);
				const refused = event.content.some((part) => part.type === "text" && /operation not permitted/i.test(part.text));
				// Pi drops the typed bash result on a content replacement unless we return it too.
				return {
					content: [...event.content, { type: "text", text: refused ? shieldNote(protection) : shieldHint(protection) }],
					...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
				};
			}
			if (!bashToolResultSucceeded(event)) return undefined;
			const input: unknown = (event as { input?: unknown }).input ?? {};
			const command = stringField(input, "command");
			if (command === undefined || command === "") return undefined;
			if (event.toolName === POWERSHELL_TOOL && !readsSameInPowerShell(command)) return undefined;
			const cwd = typeof ctx?.cwd === "string" && ctx.cwd !== "" ? ctx.cwd : process.cwd();
			// Only a real verify run records: the whole command is exactly a
			// required command (or an &&-chain of them, after a leading cd),
			// judged from the parsed command words, and it exited 0.
			const execution = parseVerifyExecution(command, cwd);
			if (execution === undefined) return undefined;
			// Asking git for the repository is a spawn: only a run that matches the required commands of a folder above it may record.
			if (!hasGitRepoOverrideEnv() && matchVerifyExecution(execution, requiredCommandsAbove(execution.dir)) === undefined) return undefined;
			const repo = resolveRepo(execution.dir);
			if (repo === undefined) return undefined;
			const matched = matchVerifyExecution(execution, loadRequiredCommands(repo.root));
			if (matched === undefined) return undefined;
			for (const req of matched) recordVerify(repo, req, execution.dir);
			return undefined;
		} catch {
			return undefined;
		}
	});
}

/** Factory maker (the clarify pattern): tests inject options like liveRoot. */
export function guardrailsExtension(opts: GuardrailsOptions = {}) {
	return (pi: ExtensionAPI): void => {
		wireGuardrails(pi, emptyGuardrailsState(), opts);
	};
}

export default function xiegentGuardrails(pi: ExtensionAPI): void {
	if (isOff("XIEGENT_GUARDRAILS")) return;
	guardrailsExtension()(pi);
}
