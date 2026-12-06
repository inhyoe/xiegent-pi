/**
 * xiegent-memory group entry: long-term memory plus the two features that feed it.
 *
 * pi.extensions points at this file, not at ./index.ts, because ./index.ts is
 * the memory extension itself (its files and tests stay as they are). See
 * shared/group.ts for how a failing sub is isolated.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runGroup } from "../shared/group.ts";
import memory from "./index.ts";
import recallCarry from "./recall-carry.ts";
import retro from "./retro/index.ts";
import skilldraft from "./skilldraft/index.ts";

export default (pi: ExtensionAPI) =>
	runGroup(pi, "xiegent-memory", [
		// Before memory: a run's start takes only lines recalled before it, and this
		// run's own prompt recall rides on its first tool result.
		["recall-carry", recallCarry],
		["memory", memory],
		["retro", retro],
		["skilldraft", skilldraft],
	]);
