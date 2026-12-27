/**
 * xiegent-ux group: what the user sees and answers: HTML pages, the clarify step, notifications,
 * background jobs (bg_run / bg_stop) with their completion notice, and the `/<skill>` commands;
 * also the lead's prompt sections (model notes, the three-tier rule, shorter tool rules) and the agy worker spec length check.
 *
 * See shared/group.ts for how a failing sub is isolated.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runGroup } from "../shared/group.ts";
import language from "./language/index.ts";
import visual from "./visual/index.ts";
import clarify from "./clarify/index.ts";
import questionHub from "./question-hub/index.ts";
import notify from "./notify/index.ts";
import bg from "./bg/index.ts";
import handoff from "./handoff/index.ts";
import evict from "./evict/index.ts";
import gitLifecycle from "./git-lifecycle/index.ts";
import thinkingPin from "./thinking-pin/index.ts";
import colabStatus from "./colab-status/index.ts";
import modelNotes from "./model-notes/index.ts";
import threeTier from "./three-tier/index.ts";
import agySpec from "./agy-spec/index.ts";
import portableEnv from "./portable-env/index.ts";
import envSync from "./env-sync/index.ts";
import autoReload from "./auto-reload/index.ts";
import skillCommands from "./skill-commands/index.ts";
import cacheWarmIdentity from "./cache-warm-identity/index.ts";
import skillDedupe from "./skill-dedupe/index.ts";
import toolGuidelines from "./tool-guidelines/index.ts";

export default (pi: ExtensionAPI) =>
	runGroup(pi, "xiegent-ux", [
		["language", language],
		["visual", visual],
		["clarify", clarify],
		["question-hub", questionHub],
		["notify", notify],
		["bg", bg],
		["handoff", handoff],
		["evict", evict],
		["git-lifecycle", gitLifecycle],
		["thinking-pin", thinkingPin],
		["colab-status", colabStatus],
		["model-notes", modelNotes],
		["three-tier", threeTier],
		["agy-spec", agySpec],
		["portable-env", portableEnv],
		["env-sync", envSync],
		["auto-reload", autoReload],
		["skill-commands", skillCommands],
		["cache-warm-identity", cacheWarmIdentity],
		["skill-dedupe", skillDedupe],
		["tool-guidelines", toolGuidelines],
	]);
