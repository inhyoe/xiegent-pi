/**
 * Jev verdict to display-mark mapping (pure function, no I/O).
 *
 * Known quirk (accepted 2026-10-11, re-review t11 PASS / t12 FAIL): the grounded range check
 * runs after the confidence<0.8 and pass_no_evidence checks, so e.g.
 * {pass_with_evidence, 0.5, missing grounded} yields "check" rather than "skip".
 * Direction is conservative (marks "check", never a false "ok"); display-only advisory.
 */
export type VerifyMark = "ok" | "check" | "skip";
/** The targets whose completed output gets the Jev verdict mark: the two review roles, exactly. */
export function isJevReviewTarget(target: string | undefined): boolean {
	return target === "agent:reviewer" || target === "agent:security-reviewer";
}
export interface VerifyAnswers { verdict?: unknown; grounded?: unknown; confidence?: unknown; }
export function markVerify(a: VerifyAnswers): VerifyMark {
	if (a.verdict !== "pass_with_evidence" && a.verdict !== "pass_no_evidence" && a.verdict !== "fail") return "skip";
	if (typeof a.confidence !== "number" || !Number.isFinite(a.confidence) || a.confidence < 0 || a.confidence > 1) return "skip";
	if (a.confidence < 0.8) return "check";
	if (a.verdict === "pass_no_evidence") return "check";
	if (typeof a.grounded !== "number" || !Number.isFinite(a.grounded) || a.grounded < 0 || a.grounded > 1) return "skip";
	if (a.grounded < 0.5) return "check";
	return "ok";
}
