/**
 * What differs between Xiegent-Pi and Xiegent-Agy in the shared guard code (spec 2026-11-29-agy-pi-split,
 * F12, D22). The guards are one file in both repositories (`same` in parity/manifest.json); the names
 * they print and the names they match come from this module, which is the one `adapted` file of the pair.
 * The other repository's copy of this file has other values, never other exports.
 *
 * Pure module: constants only, frozen so no caller can change a guard's names at run time.
 */

export type Platform = "pi" | "agy";

export const PLATFORM: Platform = "pi";

/** `package.json` names that mark a checkout as the live Xiegent checkout (live checkout guard). */
export const LIVE_PACKAGE_NAMES: readonly string[] = Object.freeze(["xiegent"]);

/** Lower-case, `/`-separated path pieces of the folders that hold the design-gate code, which an edit must not touch unapproved. */
export const DESIGN_GATE_DIRS: readonly string[] = Object.freeze(["xiegent-guard/design-gate/"]);

/** Wording of the guard messages that name the platform's tools or its way of loading Xiegent. */
export const GUARD_TEXT = Object.freeze({
	/** The bash write guard: what to use instead of writing a guarded source file through bash. */
	editTool: "Use the edit tool (or write for new files) so the read guard and the Jev review see the change.",
	/** The bash write guard: how to analyse data without a bash script. */
	readOnlyAnalysis: "For read-only data analysis, use read/grep/find, or ctx_execute (language javascript) when available, instead of a bash script.",
	/** The live checkout refusal: what the checkout is and what breaks when an edit there is wrong. */
	liveCheckout: "the package currently loaded by pi (a main worktree). A syntax error there breaks every new child agent.",
} as const);
