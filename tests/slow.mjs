// Tests that took over 30 s locally run only in GitHub Actions CI (or on request) so local checks stay fast.
// Not CI: the sub-task check runner forces CI=1 for non-interactive runs (checks.ts buildCheckEnv).
export const SLOW =
	process.env.GITHUB_ACTIONS === "true" || process.env.XIEGENT_SLOW_TESTS === "1"
		? {}
		: { skip: "slow (over 30 s): runs in GitHub Actions CI; set XIEGENT_SLOW_TESTS=1 to run locally" };
