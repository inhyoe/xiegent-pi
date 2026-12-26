/**
 * Xiegent checkpoint (the Claude Code `/rewind` approach): instead of snapshotting the whole work
 * tree, it keeps the original bytes of the files `edit`/`write` are about to change, per user turn,
 * and `/rewind <n>` puts them back. Bash changes and the conversation are not rewound; nothing here
 * reads git.
 *
 * The lead (`PI_TASK_DEPTH` 0) owns the store `~/.pi/agent/xiegent-checkpoints/<session>/`, passes
 * it to children as `XIEGENT_CHECKPOINT_STORE`, and numbers user turns in `XIEGENT_CHECKPOINT_TURN`
 * (xiegent-task hands the child `process.env`, so a child's edit lands in the lead's store under the
 * lead's turn). `XIEGENT_CHECKPOINT=off` disables it; every failure fails open with one warning per
 * session.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isOff } from "../shared/flags.ts";
import { isUnreachableNetworkPath } from "../shared/network.ts";
import { MalformedFileUrlError, piToolTarget, resolvePiToolPath } from "../shared/pi-path.ts";
import { taskDepth } from "../shared/task-env.ts";
import { registerAgySpec } from "../xiegent-ux/agy-spec/index.ts";
import {
	STORE_ENV,
	TURN_ENV,
	applyRestore,
	backupFile,
	checkpointRoot,
	cleanupStores,
	listTurns,
	newStoreName,
	planRestore,
	recordAfter,
	recordTurn,
	type RestorePlan,
	type RestoreResult,
	type TurnRecord,
} from "./checkpoint.ts";

/** Turns a bare `/rewind` lists, and how many paths a report names. */
export const LIST_LIMIT = 10;
export const PATHS_IN_REPORT = 8;
/** Said after every restore: this feature only knows about the tools. */
export const BASH_NOTICE = "bash로 바뀐 파일은 되돌리지 않습니다.";
const reason = (e: unknown): string => String((e as Error)?.message ?? e);

/** The list a bare `/rewind` prints. */
export function renderList(turns: (TurnRecord & { changed: number })[]): string {
	const rows = turns.slice(-LIST_LIMIT).map((t) => {
		const when = t.time.slice(0, 16).replace("T", " ");
		return `  ${String(t.turn).padStart(3)}. ${when} — ${t.changed} file${t.changed === 1 ? "" : "s"} — ${t.prompt || "(no prompt)"}`;
	});
	return ["xiegent checkpoint turns (newest last). /rewind <n> puts back what edit/write changed from turn n on.", ...rows, BASH_NOTICE].join("\n");
}

/** The report of one restore: what went back, what was deleted, what was left alone and why. */
export function renderRestore(plan: RestorePlan, result: RestoreResult): string {
	const count = (n: number, what: string): string => (n ? `${n} ${what}` : "");
	const allSkipped = [...result.skipped, ...plan.skipped];
	const skippedNow = new Set(result.skipped.map((s) => s.path));
	const summary = [count(result.restored.length, "restored"), count(result.deleted.length, "deleted"), count(allSkipped.length, "skipped"), count(result.failed.length, "failed")];
	const rows = plan.restore.filter((r) => !skippedNow.has(r.path)).slice(0, PATHS_IN_REPORT).map((r) => {
		const failed = result.failed.find((f) => f.path === r.path);
		if (failed) return `  ! ${r.path} failed — ${failed.error}`;
		if (result.deleted.includes(r.path)) return `  - ${r.path} deleted (it did not exist at turn ${r.turn})`;
		return `  ~ ${r.path} restored (turn ${r.turn})`;
	});
	const skipped = allSkipped.slice(0, PATHS_IN_REPORT).map((s) => `  ? ${s.path} skipped — ${s.reason}`);
	return [`rewind: ${summary.filter(Boolean).join(", ") || "nothing to do"}`, ...rows, ...skipped, BASH_NOTICE].join("\n");
}

/** A session id made safe as one directory name, or undefined when there is none. */
export function storeNameFor(id: unknown): string | undefined {
	const text = typeof id === "string" ? id.trim().replace(/[^A-Za-z0-9._-]/g, "_") : "";
	return text === "" || text === "." || text === ".." ? undefined : text;
}

export default function xiegentCheckpoint(pi: ExtensionAPI): void {
	// The agy worker spec rewrite (issue #105) writes on tool_call, so it runs here, after xiegent-guard: a call the
	// guard blocks never reaches it. It has its own switch (XIEGENT_AGY_SPEC), so it does not follow XIEGENT_CHECKPOINT.
	registerAgySpec(pi);
	if (isOff("XIEGENT_CHECKPOINT")) return;
	const lead = taskDepth() === 0;

	const say = (ctx: any, text: string, level: "info" | "warning" | "error" = "info"): void => {
		try {
			ctx?.ui?.notify?.(text, level);
		} catch {
			/* reporting is best effort */
		}
	};
	// The first problem of a session is reported; later ones are not repeated.
	let warned = false;
	const warn = (ctx: any, text: string): void => {
		if (warned) return;
		warned = true;
		say(ctx, text, "warning");
	};

	pi.on("session_start", (_event, ctx: any) => {
		if (!lead) return;
		const root = checkpointRoot();
		let store: string | undefined;
		try {
			store = path.join(root, storeNameFor(ctx?.sessionManager?.getSessionId?.()) ?? newStoreName());
			fs.mkdirSync(store, { recursive: true });
			process.env[STORE_ENV] = store;
		} catch (e) {
			store = undefined;
			warn(ctx, `checkpoint: could not create the store (${reason(e)}); /rewind will not work this session.`);
		}
		// Removing old stores can take long, so it runs after session start instead of delaying it.
		setImmediate(() => {
			try {
				cleanupStores(root);
				// A resumed session's own store may have been old enough to go: it starts again empty.
				if (store !== undefined) fs.mkdirSync(store, { recursive: true });
			} catch {
				warn(ctx, "checkpoint: could not clean up old stores; continuing.");
			}
		});
	});

	pi.on("before_agent_start", (event: any, ctx: any) => {
		if (!lead) return undefined;
		try {
			const prompt = typeof event?.prompt === "string" ? event.prompt.trimStart() : "";
			// A system-injected prompt (`<xiegent-continue>`, ...) or a harness follow-up (`[xiegent-replycheck] ...`)
			// is not a user turn.
			const store = process.env[STORE_ENV];
			if (store && prompt !== "" && !prompt.startsWith("<") && !prompt.startsWith("[xiegent-")) {
				process.env[TURN_ENV] = String(recordTurn(store, prompt));
			}
		} catch (e) {
			delete process.env[TURN_ENV]; // never attach new edits to the previous turn on a read/append failure
			warn(ctx, `checkpoint: could not record this turn (${reason(e)}); /rewind may be behind.`);
		}
		return undefined;
	});

	// Back up before an edit/write runs, and remember its result after it succeeds.
	const onTool = (after: boolean) => (event: any, ctx: any) => {
		try {
			if (event?.toolName !== "edit" && event?.toolName !== "write") return undefined;
			if (after && event?.isError) return undefined;
			const store = process.env[STORE_ENV];
			const turn = Number(process.env[TURN_ENV] ?? "");
			if (!store || !Number.isInteger(turn) || turn < 1) return undefined;
			const raw = event?.input?.path;
			if (typeof raw !== "string" || raw === "") return undefined;
			const cwd = ctx?.cwd ?? process.cwd();
			// Reading the file of a host that does not answer would hold the call for many seconds; the tool reports it.
			if (isUnreachableNetworkPath(resolvePiToolPath(raw, cwd))) return undefined;
			const abs = piToolTarget(event.toolName, raw, cwd);
			if (after) recordAfter(store, abs);
			else {
				const backup = backupFile(store, turn, abs);
				if (backup?.backupFailed) warn(ctx, `checkpoint: backup failed for ${abs}; /rewind cannot restore this version.`);
				else if (backup?.skipped) warn(ctx, `checkpoint: ${abs} is larger than 5MB, so /rewind will not restore it.`);
			}
		} catch (e) {
			if (e instanceof MalformedFileUrlError) return undefined; // the tool fails on it too, so nothing changes
			warn(ctx, `checkpoint: could not record this ${after ? "edit" : "backup"} (${reason(e)}); /rewind may be incomplete.`);
		}
		return undefined;
	};
	pi.on("tool_call", onTool(false));
	pi.on("tool_result", onTool(true));

	if (!lead) return;
	pi.registerCommand("rewind", {
		description: "List checkpoint turns / put back files the tools changed: /rewind (list last 10) or /rewind <n> (asks first)",
		handler: async (args: string, ctx: any) => {
			const store = process.env[STORE_ENV];
			const turns = store ? listTurns(store) : [];
			if (!store || turns.length === 0) {
				say(ctx, `rewind: no user turns recorded yet${store ? ` in ${store}` : " (no store in this session)"}.`);
				return;
			}
			const text = String(args ?? "").trim();
			if (text === "") {
				say(ctx, renderList(turns));
				return;
			}
			if (!/^\d+$/.test(text) || Number(text) < 1) {
				say(ctx, `rewind: "${text}" is not a turn number. Run /rewind to see the list.`);
				return;
			}
			const plan = planRestore(store, Number(text));
			if (plan.restore.length === 0) {
				const skipped = plan.skipped.map((s) => `  ? ${s.path} skipped — ${s.reason}`);
				say(ctx, ["rewind: no file the tools changed at or after that turn can be restored.", ...skipped, BASH_NOTICE].join("\n"));
				return;
			}
			const ui = ctx?.ui;
			if (!ui || typeof ui.confirm !== "function" || ctx?.hasUI === false) {
				say(ctx, "rewind: needs an interactive confirmation; refusing to write files without one.", "warning");
				return;
			}
			const paths = plan.restore.map((r) => `  ${r.existed ? "~" : "-"} ${r.path} (turn ${r.turn})`);
			const body = [`Puts back what edit/write changed from turn ${text} on:`, ...paths.slice(0, PATHS_IN_REPORT), paths.length > PATHS_IN_REPORT ? `  … ${paths.length - PATHS_IN_REPORT} more` : "", `${BASH_NOTICE} The conversation is not rewound.`];
			if (!(await ui.confirm(`Rewind to turn ${text}?`, body.filter(Boolean).join("\n")))) {
				say(ctx, "rewind: cancelled; nothing was restored.");
				return;
			}
			try {
				say(ctx, renderRestore(plan, applyRestore(store, plan)));
			} catch (e) {
				say(ctx, `rewind: restore failed (${reason(e)}).`, "error");
			}
		},
	});
}
