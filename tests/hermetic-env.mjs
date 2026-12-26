// Hermetic environment for every test file, preloaded via `node --test --import`.
// Runs once per test-file process, before the test code: HOME, the pi agent dir, the
// memory home and the global git config all point at a fresh temp root so no test can
// touch the real home or the real git config. A test may still point HOME elsewhere
// (tmpHome()); that later value wins for os.homedir().
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xg-hermetic-")));
// A child node a test spawns re-runs this preload with the test's environment (XIEGENT_TEST_HERMETIC_ROOT set).
const nested = process.env.XIEGENT_TEST_HERMETIC_ROOT !== undefined;

// Keep the real home reachable for assertions (e.g. "the real retro log did not grow").
// A test that spawns a child node re-runs this preload there; the inherited value must
// survive, so only set it when it is not already set.
if (process.env.XIEGENT_BRIEF_GUARD === undefined) process.env.XIEGENT_BRIEF_GUARD = "off";
// The end-review marks and gate (shared/end-review-state.ts) take extra fingerprints and git calls; a test that
// pins either sequence would break. Tests of the end review itself set XIEGENT_END_REVIEW=on and restore it.
if (process.env.XIEGENT_END_REVIEW === undefined) process.env.XIEGENT_END_REVIEW = "off";
if (!process.env.XIEGENT_TEST_REAL_HOME) process.env.XIEGENT_TEST_REAL_HOME = os.homedir();
process.env.XIEGENT_TEST_HERMETIC_ROOT = root;

const home = path.join(root, "home");
fs.mkdirSync(home, { recursive: true });
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.PI_CODING_AGENT_DIR = path.join(home, ".pi", "agent");
process.env.XDG_CONFIG_HOME = path.join(home, ".config");
process.env.XIEGENT_MEMORY_HOME = path.join(home, ".xiegent", "memory");
// csearch's Colab session file (`$CSEARCH_HOME/colab_session.json`) holds the tunnel api_key: point it at
// the temp root so no test reads or writes the real ~/.csearch.
process.env.CSEARCH_HOME = path.join(home, ".csearch");

const gitconfig = path.join(home, ".gitconfig");
fs.writeFileSync(
	gitconfig,
	[
		"[user]",
		"\tname = xiegent-test",
		"\temail = xiegent-test@example.invalid",
		"[commit]",
		"\tgpgsign = false",
		"[init]",
		"\tdefaultBranch = main",
		"[maintenance]",
		"\tauto = false",
		"\tautoDetach = false",
		"[gc]",
		"\tautoDetach = false",
		"",
	].join("\n"),
);
process.env.GIT_CONFIG_GLOBAL = gitconfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";

// A test run inside an Orca structured worker inherits its `ORCA_TERMINAL_HANDLE=structworker_<id>`, which makes every
// lead test an Orca worker (extensions/shared/orca-worker.ts `isOrcaWorkerEnvOn`); a test that wants it sets it.
delete process.env.ORCA_TERMINAL_HANDLE;

// An inherited absolute route-log path would make xiegent-task append to the real home's file (#184 review); without it
// the log goes under the temp home above.
delete process.env.XIEGENT_ROUTE_LOG_FILE;

// The run context must not leak in either, so a local run gives the CI result (2026-12-20: orca-worker.test.mjs failed
// 1 of 13 tests in a lead shell with XIEGENT_RETRO=off and 4 of 13 inside a child agent, and passed 13 of 13 with both
// unset). A test run from a child agent inherits its PI_TASK_* contract (PI_TASK_DEPTH makes every extension skip its
// lead handlers); a user's shell can carry feature switches and the lead's checkpoint store. Only the top-level test
// process drops them: a child node a test spawns keeps the values the test gave it.
if (!nested) {
	for (const key of Object.keys(process.env)) {
		if (
			key.startsWith("PI_TASK_") ||
			key === "XIEGENT_RETRO" ||
			key === "XIEGENT_GIT_LIFECYCLE" ||
			key === "XIEGENT_COLAB_JUDGE_MODE" ||
			key === "XIEGENT_CHECKPOINT_STORE" ||
			key === "XIEGENT_CHECKPOINT_TURN"
		) {
			delete process.env[key];
		}
	}
}

// No test may start the real agy. Without XIEGENT_AGY_BIN, xiegent-task finds agy.exe on PATH or under %LOCALAPPDATA%
// (agy-child.ts resolveAgyBin); started with the temp HOME it leaves a `--bg-updater` and a hung `--version` running
// (about 220 MB each, 2026-12-07: 45 pairs since 12-04) that hold the temp home, so its removal fails with EPERM. A
// missing file here is "agy not found" and PATH is not searched, as on Linux CI where agy is not installed. A test that
// wants agy sets its fake and puts this value back; a child node it spawns keeps the test's fake.
const NO_AGY = path.join(root, "no-agy", process.platform === "win32" ? "agy.exe" : "agy");
if (!nested || !process.env.XIEGENT_AGY_BIN) process.env.XIEGENT_AGY_BIN = NO_AGY;

// Inherited git state must not leak in: a stray GIT_DIR or GIT_CONFIG_KEY_* alias from
// the parent shell would redirect every git call a test makes.
for (const key of Object.keys(process.env)) {
	if (
		key === "GIT_DIR" ||
		key === "GIT_WORK_TREE" ||
		key === "GIT_INDEX_FILE" ||
		key === "GIT_CONFIG_PARAMETERS" ||
		key === "GIT_CONFIG_COUNT" ||
		key.startsWith("GIT_CONFIG_KEY_") ||
		key.startsWith("GIT_CONFIG_VALUE_")
	) {
		delete process.env[key];
	}
}

process.on("exit", () => {
	try {
		fs.rmSync(root, { recursive: true, force: true });
	} catch {
		/* EBUSY/EPERM from still-open files on Windows: leaving the temp root is fine */
	}
});
