/**
 * Minimal child-session entry for xiegent-task (`PI_TASK_DEPTH >= 1`).
 *
 * Imports only the modules active in child processes so child startup skips lead-only modules
 * (TUI, child-run, worktree, schedule, checks, auto-review, agent-navigator, csearch-mcp).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { registerChildComm } from "./child-comm.ts";
import { registerChildGuards } from "./child-guards.ts";
import { registerCodegraphMcp, type RegisterCodegraphMcpOpts } from "./codegraph-mcp.ts";
import { docsMcpForRole, registerDocsMcp, type RegisterDocsMcpOpts } from "./docs-mcp.ts";
import { registerSearchNudge } from "../shared/search-nudge.ts";
import { registerNarration } from "./narration.ts";
import { registerWebSearch } from "./web-search.ts";

export interface TaskChildOpts {
	baseEnv?: NodeJS.ProcessEnv;
	docsOpts?: RegisterDocsMcpOpts;
	codegraphOpts?: RegisterCodegraphMcpOpts;
}

export function registerTaskChild(pi: ExtensionAPI, opts?: TaskChildOpts): void {
	const baseEnv = opts?.baseEnv ?? process.env;
	const docsOpts = opts?.docsOpts ?? (opts?.baseEnv && opts.baseEnv !== process.env ? { env: baseEnv } : undefined);
	if (docsMcpForRole(baseEnv.PI_TASK_ROLE)) registerDocsMcp(pi, docsOpts); // child-run leaves its tools out of --tools for the same roles
	void registerCodegraphMcp(pi, opts?.codegraphOpts ?? { baseEnv }).catch(() => {});
	registerNarration(pi, baseEnv); // runs in lead and child sessions before later groups (replycheck, clarify, notify)
	registerChildGuards(pi, baseEnv); // bash/git first, format second, scope last: a call blocked by an earlier guard never takes a file lock
	registerChildComm(pi, baseEnv, { Type }); // ask_lead/report_lead via the lead mailbox
	registerWebSearch(pi, baseEnv, { Type }); // keenable_search; only roles whose tools: line lists it can call it
	registerSearchNudge(pi, baseEnv); // second empty keyword search in a request points at csearch
}
