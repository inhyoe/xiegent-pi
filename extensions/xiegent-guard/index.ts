/**
 * xiegent-guard group: the gates that stop or warn before a tool runs.
 *
 * One pi extension that loads its subs in this order (the order the six
 * stand-alone extensions had in package.json). Each sub keeps its own env
 * switch; see shared/group.ts for how a failing sub is isolated.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runGroup } from "../shared/group.ts";
import noninteractive from "./noninteractive/index.ts";
import longcall from "./longcall/index.ts";
import gate from "./gate/index.ts";
import reads from "./reads/index.ts";
import designGate from "./design-gate/index.ts";
import guardrails from "./guardrails/index.ts";
import writeGuard from "./write-guard/index.ts";

export default (pi: ExtensionAPI) =>
	runGroup(pi, "xiegent-guard", [
		["noninteractive", noninteractive],
		["longcall", longcall],
		["gate", gate],
		["reads", reads],
		["design-gate", designGate],
		["guardrails", guardrails],
		["write-guard", writeGuard],
	]);
