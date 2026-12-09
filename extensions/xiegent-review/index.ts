/**
 * xiegent-review group: secret redaction and the checks on what the agent did or said.
 *
 * redact comes first so it stays the first tool_result transformer after
 * xiegent-task. See shared/group.ts for how a failing sub is isolated.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runGroup } from "../shared/group.ts";
import redact from "./redact/index.ts";
import jev from "./jev/index.ts";
import warden from "./warden/index.ts";
import lead429 from "./lead-429/index.ts";
import replycheck from "./replycheck/index.ts";
import continuation from "./continue/index.ts";
import completionGate from "./completion-gate/index.ts";

export default (pi: ExtensionAPI) =>
	runGroup(pi, "xiegent-review", [
		["redact", redact],
		["jev", jev],
		["warden", warden],
		["lead-429", lead429],
		["replycheck", replycheck],
		["continue", continuation],
		["completion-gate", completionGate],
	]);
