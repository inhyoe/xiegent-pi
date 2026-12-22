import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
	ENV_STATE_FILE,
	PORTABLE_ENV_STATE_KEY,
	readEnvLocalState,
} from "../extensions/shared/portable-env.ts";
import { tmpDir } from "./tmp.mjs";

const LOCK_MOD_URL = new URL("../extensions/xiegent-ux/portable-env/lock.ts", import.meta.url).href;

function clearPortableState() {
	delete globalThis[PORTABLE_ENV_STATE_KEY];
}
beforeEach(clearPortableState);
afterEach(clearPortableState);

test("parsePiBoltTxt parses standard, prerelease, no-pi-core, and rejects invalid lines", async () => {
	const { parsePiBoltTxt } = await import(LOCK_MOD_URL);

	assert.deepEqual(
		parsePiBoltTxt("Pi-Bolt 1.2.1 (Pi 1.5.2), win32-x64, JIT off, built 2026-11-11"),
		{ version: "1.2.1", piCoreVersion: "1.5.2" },
	);
	assert.deepEqual(
		parsePiBoltTxt("Pi-Bolt 1.4.0-rc.1 (Pi 1.6.0-beta.2), linux-x64"),
		{ version: "1.4.0-rc.1", piCoreVersion: "1.6.0-beta.2" },
	);
	assert.deepEqual(
		parsePiBoltTxt("Pi-Bolt 1.3.0, darwin-arm64"),
		{ version: "1.3.0", piCoreVersion: undefined },
	);
	assert.equal(parsePiBoltTxt("Pi 1.5.2"), null);
	assert.equal(parsePiBoltTxt(""), null);
	assert.equal(parsePiBoltTxt(undefined), null);
});

test("resolvePiBoltTxtPaths orders PI_BOLT_DIR, bunfs execPath dir, and default ~/.pi-bolt path", async () => {
	const { resolvePiBoltTxtPaths } = await import(LOCK_MOD_URL);

	const paths = resolvePiBoltTxtPaths({
		env: { PI_BOLT_DIR: "/opt/pi-bolt" },
		argv1: "/$bunfs/root/pi-bolt",
		execPath: "/app/bin/pi-bolt",
		homedir: "/home/u",
		platform: "linux",
		arch: "x64",
	});
	assert.deepEqual(paths, [
		path.join("/opt/pi-bolt", "pi-bolt.txt"),
		path.join("/app/bin", "pi-bolt.txt"),
		path.join("/home/u", ".pi-bolt", "pi-bolt-linux-x64", "pi-bolt.txt"),
	]);

	const plainPaths = resolvePiBoltTxtPaths({
		env: {},
		argv1: "/usr/local/bin/pi",
		execPath: "/usr/local/bin/node",
		homedir: "/home/u",
		platform: "darwin",
		arch: "arm64",
	});
	assert.deepEqual(plainPaths, [
		path.join("/home/u", ".pi-bolt", "pi-bolt-darwin-arm64", "pi-bolt.txt"),
	]);
});

test("readLocalVersions reads pi-bolt.txt, pinned/unpinned npm and git packages, and piBolt.packages", async () => {
	const { readLocalVersions } = await import(LOCK_MOD_URL);

	const agentDir = tmpDir("lock-agent-");
	const files = new Map([
		[
			path.join("/pi-bolt", "pi-bolt.txt"),
			"Pi-Bolt 1.2.1 (Pi 1.5.2), win32-x64, JIT off, built 2026-11-11\nsecond line\n",
		],
		[
			path.join(agentDir, "npm", "node_modules", "@example", "pi-example-a", "package.json"),
			JSON.stringify({ name: "@example/pi-example-a", version: "1.0.5" }),
		],
		[
			path.join(agentDir, "npm", "node_modules", "pi-ask-user", "package.json"),
			JSON.stringify({ name: "pi-ask-user", version: "9.9.9" }),
		],
		[
			path.join(agentDir, "npm", "node_modules", "pkg-b", "package.json"),
			JSON.stringify({ name: "pkg-b", version: "2.1.0" }),
		],
		[
			path.join(agentDir, "npm", "node_modules", "broken-meta", "package.json"),
			"{broken",
		],
	]);
	const gitDirs = new Map([
		[path.join(agentDir, "git", "github.com", "code-yeongyu", "pi-webfetch"), "abc1234\n"],
	]);

	const res = await readLocalVersions({
		agentDir,
		piBoltTxtPaths: [
			path.join("/missing", "pi-bolt.txt"),
			path.join("/pi-bolt", "pi-bolt.txt"),
		],
		settings: {
			packages: [
				"npm:@example/pi-example-a",
				{ source: "npm:pi-ask-user@0.4.2", extensions: [] },
				"git:github.com/inhyoe/pi-stereo-view@2aae6fe",
				"git:github.com/code-yeongyu/pi-webfetch",
				"npm:missing-meta",
				"npm:broken-meta",
				"git:github.com/missing/repo",
				"/local/path/to/xiegent",
			],
			piBolt: {
				packagesOverlay: true,
				packages: [
					"-npm:pi-web-access",
					"npm:opensec-pi-todo@2.13.1",
					"npm:opensec-pi-subagents@0.20.9",
					"npm:opensec-pi-fff@0.11.2",
					"npm:pkg-b",
					"npm:unpinned-bolt-pkg",
				],
			},
		},
		readFile: (p) => files.get(p),
		gitShortHead: (d) => gitDirs.get(d),
	});

	assert.equal(res.piBolt, "1.2.1");
	assert.equal(res.piCoreVersion, "1.5.2");
	assert.deepEqual(res.packages, {
		"npm:@example/pi-example-a": "1.0.5",
		"npm:pi-ask-user": "0.4.2",
		"git:github.com/inhyoe/pi-stereo-view": "2aae6fe",
		"git:github.com/code-yeongyu/pi-webfetch": "abc1234",
		"npm:missing-meta": "unpinned",
		"npm:broken-meta": "unpinned",
		"git:github.com/missing/repo": "unpinned",
	});
	assert.deepEqual(res.piBoltPackages, {
		"npm:pi-web-access": null,
		"npm:opensec-pi-todo": "2.13.1",
		"npm:opensec-pi-subagents": "0.20.9",
		"npm:opensec-pi-fff": "0.11.2",
		"npm:pkg-b": "2.1.0",
		"npm:unpinned-bolt-pkg": "unpinned",
	});
});

test("readLocalVersions returns piBolt: null when no pi-bolt.txt exists and unpinned when existing file is corrupt", async () => {
	const { readLocalVersions } = await import(LOCK_MOD_URL);
	const agentDir = tmpDir("lock-plain-");

	const missingRes = await readLocalVersions({
		agentDir,
		piBoltTxtPaths: [path.join(agentDir, "nope", "pi-bolt.txt")],
		settings: {},
	});
	assert.equal(missingRes.piBolt, null);

	const badTxt = path.join(agentDir, "pi-bolt.txt");
	fs.writeFileSync(badTxt, "corrupt header\n", "utf8");
	const badRes = await readLocalVersions({
		agentDir,
		piBoltTxtPaths: [badTxt],
		settings: {},
	});
	assert.equal(badRes.piBolt, "unpinned");
});

test("decideItem classifies S1-S8 states per spec table", async () => {
	const { decideItem } = await import(LOCK_MOD_URL);

	// S1: local == remote
	assert.equal(decideItem("2.13.1", "2.13.1", "2.13.1").state, "S1");
	assert.equal(decideItem("2.14.0", "2.13.1", "2.14.0").state, "S1");
	assert.equal(decideItem("2.14.0", undefined, "2.14.0").state, "S1");

	// S2: base != null && local == base && remote != base
	const s2 = decideItem("2.13.1", "2.13.1", "2.14.0");
	assert.equal(s2.state, "S2");
	assert.equal(s2.applyValue, "2.14.0");
	assert.equal(s2.nextBase, "2.14.0");

	// S3: base != null && remote == base && local != base (semver upgrade or git ref change)
	const s3Semver = decideItem("2.14.0", "2.13.1", "2.13.1");
	assert.equal(s3Semver.state, "S3");
	assert.equal(s3Semver.publishValue, "2.14.0");
	assert.equal(s3Semver.nextBase, "2.14.0");

	const s3Git = decideItem("2aae6fe", "1111111", "1111111", { kind: "git" });
	assert.equal(s3Git.state, "S3");
	assert.equal(s3Git.publishValue, "2aae6fe");

	// S4: local downgrade or missing previously pinned package
	const s4Downgrade = decideItem("2.12.0", "2.14.0", "2.14.0");
	assert.equal(s4Downgrade.state, "S4");
	assert.equal(s4Downgrade.publishValue, undefined);
	assert.equal(s4Downgrade.updateBase, false);

	const s4Missing = decideItem(undefined, "2.14.0", "2.14.0");
	assert.equal(s4Missing.state, "S4");
	assert.equal(s4Missing.updateBase, false);

	// S5: both changed differently -> higher semver wins; git SHA keeps local + conflict
	const s5LocalWins = decideItem("1.3.0", "1.0.0", "1.2.0");
	assert.equal(s5LocalWins.state, "S5");
	assert.equal(s5LocalWins.winner, "local");
	assert.equal(s5LocalWins.publishValue, "1.3.0");
	assert.equal(s5LocalWins.conflict, false);

	const s5RemoteWins = decideItem("1.2.0", "1.0.0", "1.3.0");
	assert.equal(s5RemoteWins.state, "S5");
	assert.equal(s5RemoteWins.winner, "remote");
	assert.equal(s5RemoteWins.applyValue, "1.3.0");
	assert.equal(s5RemoteWins.conflict, false);

	const s5GitConflict = decideItem("bbb2222", "0001111", "aaa1111", { kind: "git" });
	assert.equal(s5GitConflict.state, "S5");
	assert.equal(s5GitConflict.winner, "local");
	assert.equal(s5GitConflict.conflict, true);
	assert.equal(s5GitConflict.publishValue, undefined);
	assert.equal(s5GitConflict.applyValue, undefined);
	assert.equal(s5GitConflict.updateBase, false);

	// S6: base == null && remote != null
	const s6 = decideItem("2.10.0", null, "2.14.0");
	assert.equal(s6.state, "S6");
	assert.equal(s6.applyValue, "2.14.0");
	assert.equal(s6.publishValue, undefined);

	// S7: base == null && remote == null
	const s7 = decideItem("1.2.1", null, null);
	assert.equal(s7.state, "S7");
	assert.equal(s7.publishValue, "1.2.1");

	// S8: unpinned or unparseable version strings
	assert.equal(decideItem("unpinned", "1.0.0", "1.0.0").state, "S8");
	assert.equal(decideItem("unpinned", undefined, "1.0.0").state, "S8");
	assert.equal(decideItem("1.0.0-bad!", "1.0.0", "1.0.0").state, "S8");
	assert.equal(decideItem("1.0.0", "1.0.0", "not-a-semver", { kind: "npm" }).state, "S8");
	assert.equal(decideItem("1.2.3 broken", "1.0.0", "1.0.0", { kind: "npm" }).state, "S8");
	assert.equal(decideItem("aaa1111", "0001111", "0001111", { kind: "npm" }).state, "S8");
});

function makeLock(overrides = {}) {
	return JSON.stringify(
		{
			schemaVersion: 1,
			updatedAt: "2026-11-23T00:00:00Z",
			updatedBy: "pc-a",
			piBolt: { version: "1.2.1", piCoreVersion: "1.5.2", releaseRepo: "opensec-git/Pi-Bolt" },
			packages: {
				"npm:@example/pi-example-a": { version: "1.0.0", source: "public" },
				"git:github.com/inhyoe/pi-stereo-view": { ref: "2aae6fe", source: "private" },
			},
			piBoltPackages: {
				"npm:opensec-pi-todo": "2.13.1",
				"npm:pi-web-access": null,
			},
			...overrides,
		},
		null,
		2,
	);
}

test("Scenario 3-1: planLockSync detects S3 local upgrade and builds lock publish payload", async () => {
	const { planLockSync } = await import(LOCK_MOD_URL);
	const plan = planLockSync({
		local: {
			piBolt: "1.2.1",
			piCoreVersion: "1.5.2",
			packages: {
				"npm:@example/pi-example-a": "1.0.0",
				"git:github.com/inhyoe/pi-stereo-view": "2aae6fe",
			},
			piBoltPackages: {
				"npm:opensec-pi-todo": "2.14.0",
				"npm:pi-web-access": null,
			},
		},
		baseState: {
			schemaVersion: 1,
			lastSeenVersions: {
				piBolt: "1.2.1",
				packages: {
					"npm:@example/pi-example-a": "1.0.0",
					"git:github.com/inhyoe/pi-stereo-view": "2aae6fe",
				},
				piBoltPackages: {
					"npm:opensec-pi-todo": "2.13.1",
					"npm:pi-web-access": null,
				},
			},
		},
		remoteLockText: makeLock(),
		runtime: "pi-bolt",
		updatedBy: "pc-win",
		now: () => "2026-11-23T01:00:00Z",
	});

	assert.equal(plan.decisions.piBoltPackages["npm:opensec-pi-todo"].state, "S3");
	assert.equal(plan.publish.needed, true);
	assert.deepEqual(plan.publish.updatedItems.piBoltPackages, { "npm:opensec-pi-todo": "2.14.0" });
	const published = JSON.parse(plan.publish.nextLockText);
	assert.equal(published.piBoltPackages["npm:opensec-pi-todo"], "2.14.0");
	assert.equal(published.piBoltPackages["npm:pi-web-access"], null);
	assert.equal(plan.nextLastSeenVersions.piBoltPackages["npm:opensec-pi-todo"], "2.14.0");
});

test("Scenario 3-2: planLockSync detects S2 behind for packages, piBoltPackages (including null), and Pi-Bolt notice without advancing base.piBolt", async () => {
	const { planLockSync } = await import(LOCK_MOD_URL);
	const remoteLockText = makeLock({
		piBolt: { version: "1.3.0", piCoreVersion: "1.6.0", releaseRepo: "opensec-git/Pi-Bolt" },
		piBoltPackages: {
			"npm:opensec-pi-todo": "2.14.0",
			"npm:pi-web-access": null,
		},
	});
	const plan = planLockSync({
		local: {
			piBolt: "1.2.1",
			packages: {
				"npm:@example/pi-example-a": "1.0.0",
				"git:github.com/inhyoe/pi-stereo-view": "2aae6fe",
			},
			piBoltPackages: {
				"npm:opensec-pi-todo": "2.13.1",
				"npm:pi-web-access": "1.0.0",
			},
		},
		baseState: {
			schemaVersion: 1,
			lastSeenVersions: {
				piBolt: "1.2.1",
				packages: {
					"npm:@example/pi-example-a": "1.0.0",
					"git:github.com/inhyoe/pi-stereo-view": "2aae6fe",
				},
				piBoltPackages: {
					"npm:opensec-pi-todo": "2.13.1",
					"npm:pi-web-access": "1.0.0",
				},
			},
		},
		remoteLockText,
		runtime: "pi-bolt",
	});

	assert.equal(plan.decisions.piBolt.state, "S2");
	assert.equal(plan.decisions.piBoltPackages["npm:opensec-pi-todo"].state, "S2");
	assert.equal(plan.decisions.piBoltPackages["npm:pi-web-access"].state, "S2");
	assert.deepEqual(plan.apply.piBoltPackages, {
		"npm:opensec-pi-todo": "2.14.0",
		"npm:pi-web-access": null,
	});
	assert.equal(plan.publish.needed, false);
	assert.deepEqual(plan.notices, [
		"xiegent: Pi-Bolt update available (1.2.1 -> 1.3.0) — download from github.com/opensec-git/Pi-Bolt",
	]);
	assert.equal(plan.nextLastSeenVersions.piBolt, "1.2.1");
	assert.equal(plan.nextLastSeenVersions.piBoltPackages["npm:opensec-pi-todo"], "2.14.0");
	assert.equal(plan.nextLastSeenVersions.piBoltPackages["npm:pi-web-access"], null);
});

test("Scenario 3-3 & 3-4 & clock skew: S6 new PC, S4 downgrade, S5 semver vs git SHA, updatedAt ignored", async () => {
	const { planLockSync } = await import(LOCK_MOD_URL);

	// S6: new PC with older local versions & remote updatedAt in 1970 (past)
	const s6Plan = planLockSync({
		local: {
			piBolt: "1.2.1",
			packages: { "npm:pkg-a": "2.10.0", "npm:extra-old": "0.1.0" },
			piBoltPackages: {},
		},
		baseState: { schemaVersion: 1 },
		remoteLockText: makeLock({
			updatedAt: "1970-01-01T00:00:00Z",
			piBolt: { version: "1.2.1" },
			packages: { "npm:pkg-a": { version: "2.14.0", source: "public" } },
			piBoltPackages: {},
		}),
		runtime: "pi-bolt",
	});
	assert.equal(s6Plan.decisions.packages["npm:pkg-a"].state, "S6");
	assert.deepEqual(s6Plan.apply.packages, { "npm:pkg-a": "2.14.0" });
	assert.equal(s6Plan.publish.needed, false);

	// S4: local downgrade with remote updatedAt in 2099 (future)
	const s4Plan = planLockSync({
		local: {
			piBolt: "1.2.1",
			packages: { "npm:pkg-a": "2.12.0" },
			piBoltPackages: {},
		},
		baseState: {
			schemaVersion: 1,
			lastSeenVersions: { piBolt: "1.2.1", packages: { "npm:pkg-a": "2.14.0" }, piBoltPackages: {} },
		},
		remoteLockText: makeLock({
			updatedAt: "2099-12-31T23:59:59Z",
			piBolt: { version: "1.2.1" },
			packages: { "npm:pkg-a": { version: "2.14.0", source: "public" } },
			piBoltPackages: {},
		}),
		runtime: "pi-bolt",
	});
	assert.equal(s4Plan.decisions.packages["npm:pkg-a"].state, "S4");
	assert.equal(s4Plan.publish.needed, false);
	assert.deepEqual(s4Plan.apply.packages, {});
	assert.equal(s4Plan.notices.length, 1);
	assert.ok(s4Plan.notices[0].includes("/xiegent-sync"));
	assert.equal(s4Plan.nextLastSeenVersions.packages["npm:pkg-a"], "2.14.0");

	// S5: concurrent semver (higher wins) vs git SHA (keep local + 1 notice) with past/future updatedAt
	const s5Plan = planLockSync({
		local: {
			piBolt: "1.2.1",
			packages: {
				"npm:pkg-a": "1.3.0",
				"npm:pkg-b": "1.1.0",
				"git:github.com/o/git-pkg": "bbb2222",
			},
			piBoltPackages: {},
		},
		baseState: {
			schemaVersion: 1,
			lastSeenVersions: {
				piBolt: "1.2.1",
				packages: {
					"npm:pkg-a": "1.0.0",
					"npm:pkg-b": "1.0.0",
					"git:github.com/o/git-pkg": "0001111",
				},
				piBoltPackages: {},
			},
		},
		remoteLockText: makeLock({
			updatedAt: "2099-01-01T00:00:00Z",
			piBolt: { version: "1.2.1" },
			packages: {
				"npm:pkg-a": { version: "1.2.0", source: "public" },
				"npm:pkg-b": { version: "1.4.0", source: "public" },
				"git:github.com/o/git-pkg": { ref: "aaa1111", source: "private" },
			},
			piBoltPackages: {},
		}),
		runtime: "pi-bolt",
	});
	assert.equal(s5Plan.decisions.packages["npm:pkg-a"].state, "S5");
	assert.equal(s5Plan.decisions.packages["npm:pkg-a"].winner, "local");
	assert.equal(s5Plan.decisions.packages["npm:pkg-b"].winner, "remote");
	assert.equal(s5Plan.decisions.packages["git:github.com/o/git-pkg"].conflict, true);
	assert.deepEqual(s5Plan.apply.packages, { "npm:pkg-b": "1.4.0" });
	assert.deepEqual(s5Plan.publish.updatedItems.packages, { "npm:pkg-a": "1.3.0" });
	const publishedS5 = JSON.parse(s5Plan.publish.nextLockText);
	assert.equal(publishedS5.packages["npm:pkg-a"].version, "1.3.0");
	assert.equal(publishedS5.packages["git:github.com/o/git-pkg"].ref, "aaa1111");
	assert.equal(s5Plan.notices.length, 1);
	assert.ok(s5Plan.notices[0].includes("git:github.com/o/git-pkg"));
});

test("planLockSync: an id the effective manifest excludes is never published, applied, kept in the base or noticed; other ids sync as before", async () => {
	const { planLockSync } = await import(LOCK_MOD_URL);
	const TG = "npm:@llblab/pi-telegram";
	const KEEP = "npm:keep-pkg";
	const excludedIds = new Set([TG]);
	const lock = (packages) => makeLock({ piBolt: null, packages, piBoltPackages: {} });
	const base = (packages) => ({ schemaVersion: 1, lastSeenVersions: { packages, piBoltPackages: {} } });
	const local = (packages) => ({ piBolt: null, packages, piBoltPackages: {} });
	const plan = (o) => planLockSync({ runtime: "pi", excludedIds, ...o });

	// PC B still lists the removed package locally: it is not published, a kept package is.
	const publish = plan({ remoteLockText: lock({}), baseState: base({}), local: local({ [TG]: "0.9.0", [KEEP]: "1.0.0" }) });
	assert.deepEqual(publish.publish.updatedItems.packages, { [KEEP]: "1.0.0" });
	assert.deepEqual(publish.nextLastSeenVersions.packages, { [KEEP]: "1.0.0" });

	// First lock on this PC (no remote lock yet): same.
	const boot = plan({ remoteLockText: undefined, baseState: { schemaVersion: 1 }, local: local({ [TG]: "0.9.0", [KEEP]: "1.0.0" }) });
	assert.deepEqual(boot.publish.updatedItems.packages, { [KEEP]: "1.0.0" });
	assert.deepEqual(boot.nextLastSeenVersions.packages, { [KEEP]: "1.0.0" });

	// PC A: the lock has both, this PC has neither: only the kept package is applied, and the remote entry stays.
	const apply = plan({ remoteLockText: lock({ [TG]: { version: "0.9.0" }, [KEEP]: { version: "1.0.0" } }), baseState: base({}), local: local({}) });
	assert.deepEqual(apply.apply.packages, { [KEEP]: "1.0.0" });
	assert.deepEqual(apply.nextLastSeenVersions.packages, { [KEEP]: "1.0.0" });

	// A base written before the exclusion (local missing, base = remote): the excluded id leaves the base without
	// the S4 notice, while a kept package in the same state still gets it.
	const held = plan({
		remoteLockText: lock({ [TG]: { version: "0.9.0" }, [KEEP]: { version: "1.0.0" } }),
		baseState: base({ [TG]: "0.9.0", [KEEP]: "1.0.0" }),
		local: local({}),
	});
	assert.equal(held.decisions.packages[TG], undefined);
	assert.equal(held.decisions.packages[KEEP].state, "S4");
	assert.deepEqual(held.nextLastSeenVersions.packages, { [KEEP]: "1.0.0" });
	assert.equal(held.notices.length, 1);
	assert.ok(held.notices[0].includes(KEEP) && !held.notices[0].includes(TG), held.notices[0]);

	// Publishing another id keeps the excluded id's remote entry for the PCs that still use it.
	const other = plan({ remoteLockText: lock({ [TG]: { version: "0.9.0" } }), baseState: base({}), local: local({ [KEEP]: "1.0.0" }) });
	assert.deepEqual(JSON.parse(other.publish.nextLockText).packages, { [KEEP]: { version: "1.0.0" }, [TG]: { version: "0.9.0" } });
});

test("readLocalVersions records the full 40-character SHA of an unpinned git package (an abbreviated SHA cannot be fetched by pi install)", async () => {
	const { readLocalVersions } = await import(LOCK_MOD_URL);
	const agentDir = tmpDir("lock-fullsha-");
	const repoDir = path.join(agentDir, "git", "github.com", "o", "git-pkg");
	fs.mkdirSync(repoDir, { recursive: true });
	const git = (...args) =>
		execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	git("init", "-q");
	git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "init");
	const head = git("rev-parse", "HEAD");

	const local = await readLocalVersions({
		agentDir,
		settings: { packages: ["git:github.com/o/git-pkg"] },
		piBoltTxtPaths: [],
	});
	assert.match(head, /^[0-9a-f]{40}$/);
	assert.equal(local.packages["git:github.com/o/git-pkg"], head);
});

test("planLockSync replaces an abbreviated git lock ref with the full SHA of the same commit and never applies the abbreviated ref", async () => {
	const { planLockSync, decideItem } = await import(LOCK_MOD_URL);
	const full = "c173846f8641310e30735fde586267ccd8b90895";
	const id = "git:github.com/code-yeongyu/pi-webfetch";
	const remoteLockText = makeLock({ packages: { [id]: { ref: "c173846" } } });

	// Bug input: this PC's base and the remote lock both hold the abbreviated ref; the checkout is that commit.
	const withBase = planLockSync({
		local: { piBolt: "1.2.1", packages: { [id]: full }, piBoltPackages: {} },
		baseState: { schemaVersion: 1, lastSeenVersions: { piBolt: "1.2.1", packages: { [id]: "c173846" }, piBoltPackages: {} } },
		remoteLockText,
		runtime: "pi-bolt",
	});
	assert.equal(withBase.decisions.packages[id].state, "S3");
	assert.deepEqual(withBase.apply.packages, {});
	assert.equal(JSON.parse(withBase.publish.nextLockText).packages[id].ref, full);
	assert.equal(withBase.nextLastSeenVersions.packages[id], full);

	// New PC (no base) already on that commit: without the fix this is S6 and applies the unfetchable "c173846".
	const noBase = planLockSync({
		local: { piBolt: "1.2.1", packages: { [id]: full }, piBoltPackages: {} },
		baseState: { schemaVersion: 1 },
		remoteLockText,
		runtime: "pi-bolt",
	});
	assert.equal(noBase.decisions.packages[id].state, "S3");
	assert.deepEqual(noBase.apply.packages, {});
	assert.equal(JSON.parse(noBase.publish.nextLockText).packages[id].ref, full);

	// Upper-case input names the same commit.
	assert.equal(decideItem(full, undefined, "C173846", { kind: "git" }).publishValue, full);

	// An abbreviated local value never overwrites the full remote SHA it abbreviates.
	const shortLocal = decideItem("c173846", "c173846", full, { kind: "git", baseExists: true });
	assert.equal(shortLocal.state, "S1");
	assert.equal(shortLocal.nextBase, full);
	assert.equal(shortLocal.publishValue, undefined);

	// A different commit is not treated as the same one: base short == remote short, local moved on (S3 publish).
	const other = "d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3";
	const moved = decideItem(other, "c173846", "c173846", { kind: "git", baseExists: true });
	assert.equal(moved.state, "S3");
	assert.equal(moved.publishValue, other);
	// ... and with no base the abbreviated remote ref is never applied: `git fetch origin c173846` would be
	// rejected, so the item is skipped as S8 instead of the former S6 remote apply (R-B).
	assert.equal(decideItem(other, undefined, "c173846", { kind: "git" }).state, "S8");
	// Prefix matching applies to git refs only, not npm versions.
	assert.equal(decideItem("1.2.30", undefined, "1.2.3", { kind: "npm" }).state, "S6");
});

test("decideItem resolves an abbreviated git base to its full SHA before judging (R-A)", async () => {
	const { decideItem } = await import(LOCK_MOD_URL);
	const full = "c173846f8641310e30735fde586267ccd8b90895";
	const other = "d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3";
	const unrelated = "1234567abcdef0123456789abcdef0123456789a";

	// A1: the old-format base names this PC's checkout and another PC published a new commit.
	const a1 = decideItem(full, "c173846", other, { kind: "git", baseExists: true });
	assert.equal(a1.state, "S2");
	assert.equal(a1.applyValue, other);
	assert.equal(a1.nextBase, other);
	assert.equal(a1.conflict, false);

	// A2: same as if the base had always been the full SHA (here the remote is that commit).
	const a2 = decideItem(unrelated, "c173846", full, { kind: "git", baseExists: true });
	const fullBase = decideItem(unrelated, full, full, { kind: "git", baseExists: true });
	assert.equal(a2.state, fullBase.state);
	assert.equal(a2.publishValue, fullBase.publishValue);
	assert.equal(a2.conflict, fullBase.conflict);
	assert.equal(a2.nextBase, fullBase.nextBase);

	// A3: neither side is that commit, so it stays the unorderable conflict.
	const a3 = decideItem(unrelated, "c173846", other, { kind: "git", baseExists: true });
	assert.equal(a3.state, "S5");
	assert.equal(a3.conflict, true);

	// Upper-case abbreviation names the same commit.
	assert.equal(decideItem(full, "C173846", other, { kind: "git", baseExists: true }).state, "S2");
	// Six hex characters are a ref of their own, not an abbreviation of the 40-character SHA.
	assert.equal(decideItem(full, "c17384", other, { kind: "git", baseExists: true }).state, "S5");
});

test("decideItem never applies an abbreviated remote git ref (R-B) and only for kind git (R-C)", async () => {
	const { decideItem } = await import(LOCK_MOD_URL);
	const full = "c173846f8641310e30735fde586267ccd8b90895";
	const other = "d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3";

	// B1: no base, another local commit, abbreviated remote that is not a prefix of it.
	const b1 = decideItem(other, undefined, "c173846", { kind: "git" });
	assert.equal(b1.state, "S8");
	assert.equal(b1.winner, "none");
	assert.equal(b1.updateBase, false);
	assert.equal(b1.conflict, false);
	assert.equal(b1.reason, "abbreviated remote git ref");

	// B2: same with a present base that equals the local full SHA.
	const b2 = decideItem(full, full, "abc1234", { kind: "git", baseExists: true });
	assert.equal(b2.state, "S8");
	assert.equal(b2.reason, "abbreviated remote git ref");

	// B3: an abbreviated remote that is a prefix of the local full SHA still republishes the full SHA.
	const b3 = decideItem(full, undefined, "c173846", { kind: "git" });
	assert.equal(b3.state, "S3");
	assert.equal(b3.publishValue, full);

	// R-C: non-git kinds keep their former decision even when a value looks like a 7-character hex ref.
	assert.equal(decideItem("1111111", "1111111", "2222222").state, "S2");
	assert.equal(decideItem(other, undefined, "c173846").state, "S6");
});

test("planLockSync skips an abbreviated remote git ref without applying or publishing it and reports it under the S8 notice (B4)", async () => {
	const { planLockSync } = await import(LOCK_MOD_URL);
	const id = "git:github.com/o/git-pkg";
	const other = "d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3";

	const plan = planLockSync({
		local: { piBolt: "1.2.1", packages: { [id]: other }, piBoltPackages: {} },
		baseState: { schemaVersion: 1 },
		remoteLockText: makeLock({ packages: { [id]: { ref: "c173846" } } }),
		runtime: "pi-bolt",
	});
	assert.equal(plan.decisions.packages[id].state, "S8");
	assert.deepEqual(plan.apply.packages, {});
	assert.deepEqual(plan.publish.updatedItems.packages, {});
	assert.equal(plan.publish.needed, false);
	assert.equal(plan.notices.length, 1);
	assert.ok(plan.notices[0].startsWith("xiegent: env-lock skipped unreadable/unpinned items ("), plan.notices[0]);
	assert.ok(plan.notices[0].includes(id), plan.notices[0]);
});

test("breaking inputs: corrupt lock, >512KB, >200 items, unparseable version, and unpinned local item yield S8 with no publish/overwrite and 1 notice", async () => {
	const { planLockSync } = await import(LOCK_MOD_URL);

	const baseState = {
		schemaVersion: 1,
		lastSeenVersions: { piBolt: "1.2.1", packages: { "npm:pkg-a": "1.0.0" }, piBoltPackages: {} },
	};
	const localOk = { piBolt: "1.2.1", packages: { "npm:pkg-a": "2.0.0" }, piBoltPackages: {} };

	// 1. Corrupt JSON
	const corruptPlan = planLockSync({ local: localOk, baseState, remoteLockText: "{broken", runtime: "pi-bolt" });
	assert.equal(corruptPlan.wholeLockState, "S8");
	assert.equal(corruptPlan.publish.needed, false);
	assert.deepEqual(corruptPlan.apply.packages, {});
	assert.equal(corruptPlan.notices.length, 1);
	assert.deepEqual(corruptPlan.nextLastSeenVersions, baseState.lastSeenVersions);

	// 2. > 512 KB lock
	const padded = "x".repeat(513 * 1024);
	const hugeLock = makeLock({ updatedBy: padded });
	const hugePlan = planLockSync({ local: localOk, baseState, remoteLockText: hugeLock, runtime: "pi-bolt" });
	assert.equal(hugePlan.wholeLockState, "S8");
	assert.equal(hugePlan.publish.needed, false);
	assert.equal(hugePlan.notices.length, 1);

	// 3. > 200 items
	const manyPackages = {};
	for (let i = 0; i < 201; i++) {
		manyPackages[`npm:pkg-${i}`] = { version: "1.0.0", source: "public" };
	}
	const manyLock = makeLock({ packages: manyPackages, piBoltPackages: {} });
	const manyPlan = planLockSync({ local: localOk, baseState, remoteLockText: manyLock, runtime: "pi-bolt" });
	assert.equal(manyPlan.wholeLockState, "S8");
	assert.equal(manyPlan.publish.needed, false);
	assert.equal(manyPlan.notices.length, 1);

	// 4. Unparseable version string & 5. "unpinned" local item
	const itemS8Plan = planLockSync({
		local: {
			piBolt: "1.2.1",
			packages: { "npm:pkg-a": "unpinned", "npm:pkg-bad": "not-semver!" },
			piBoltPackages: {},
		},
		baseState: {
			schemaVersion: 1,
			lastSeenVersions: {
				piBolt: "1.2.1",
				packages: { "npm:pkg-a": "1.0.0", "npm:pkg-bad": "1.0.0" },
				piBoltPackages: {},
			},
		},
		remoteLockText: makeLock({
			piBolt: { version: "1.2.1" },
			packages: {
				"npm:pkg-a": { version: "1.0.0", source: "public" },
				"npm:pkg-bad": { version: "1.0.0", source: "public" },
			},
			piBoltPackages: {},
		}),
		runtime: "pi-bolt",
	});
	assert.equal(itemS8Plan.decisions.packages["npm:pkg-a"].state, "S8");
	assert.equal(itemS8Plan.decisions.packages["npm:pkg-bad"].state, "S8");
	assert.equal(itemS8Plan.publish.needed, false);
	assert.deepEqual(itemS8Plan.apply.packages, {});
	assert.equal(itemS8Plan.notices.length, 1);
});

test("syncPiBoltPackages updates piBolt.packages atomically on pi-bolt and writes nothing on pi", async () => {
	const { syncPiBoltPackages } = await import(LOCK_MOD_URL);

	const agentDir = tmpDir("lock-syncbolt-");
	const settingsPath = path.join(agentDir, "settings.json");
	const initial = {
		defaultProvider: "anthropic",
		packages: ["npm:pi-ask-user"],
		piBolt: {
			packagesOverlay: true,
			packages: [
				"npm:pi-web-access@1.0.0",
				"npm:opensec-pi-todo@2.13.1",
				"npm:opensec-pi-subagents@0.20.9",
			],
		},
	};
	fs.writeFileSync(settingsPath, `${JSON.stringify(initial, null, 2)}\n`, "utf8");

	// runtime "pi" must write nothing
	const piRes = syncPiBoltPackages(
		settingsPath,
		{ "npm:opensec-pi-todo": "2.14.0", "npm:pi-web-access": null },
		"pi",
	);
	assert.equal(piRes.changed, false);
	assert.equal(fs.readFileSync(settingsPath, "utf8"), `${JSON.stringify(initial, null, 2)}\n`);

	// runtime "pi" when settings.json does not exist must not create it
	const missingSettingsPath = path.join(agentDir, "missing-settings.json");
	syncPiBoltPackages(missingSettingsPath, { "npm:opensec-pi-todo": "2.14.0" }, "pi");
	assert.equal(fs.existsSync(missingSettingsPath), false);

	// runtime "pi-bolt" updates matching entries, adds new ones, preserves unrelated keys & items
	const boltRes = syncPiBoltPackages(
		settingsPath,
		{
			"npm:opensec-pi-todo": "2.14.0",
			"npm:pi-web-access": null,
			"npm:opensec-pi-fff": "0.11.2",
		},
		"pi-bolt",
	);
	assert.equal(boltRes.changed, true);
	const updated = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
	assert.equal(updated.defaultProvider, "anthropic");
	assert.deepEqual(updated.packages, ["npm:pi-ask-user"]);
	assert.equal(updated.piBolt.packagesOverlay, true);
	assert.deepEqual(updated.piBolt.packages, [
		"-npm:pi-web-access",
		"npm:opensec-pi-todo@2.14.0",
		"npm:opensec-pi-subagents@0.20.9",
		"npm:opensec-pi-fff@0.11.2",
	]);
	assert.deepEqual(
		fs.readdirSync(agentDir).filter((f) => f.includes(".tmp")),
		[],
		"no tmp file left behind",
	);
});

test("Scenario 3-5 & R2.4: mergeLockThreeWay merges per S1-S5, ignores updatedAt, and signals fallback on unparseable/oversize input", async () => {
	const { mergeLockThreeWay } = await import(LOCK_MOD_URL);

	const baseText = makeLock({
		updatedAt: "2026-11-23T00:00:00Z",
		piBolt: { version: "1.2.1", piCoreVersion: "1.5.2", releaseRepo: "opensec-git/Pi-Bolt" },
		packages: {
			"npm:pkg-a": { version: "1.0.0", source: "public" },
			"npm:pkg-c": { version: "1.0.0", source: "public" },
			"npm:pkg-downgrade-guard": { version: "2.14.0", source: "public" },
		},
		piBoltPackages: {
			"npm:opensec-pi-todo": "2.13.1",
			"npm:pi-web-access": null,
		},
	});
	// theirs (PC-A) has an older updatedAt than ours, yet theirs upgrades pkg-a to 1.2.0 and pkg-c to 1.2.0
	const theirsText = makeLock({
		updatedAt: "1999-01-01T00:00:00Z",
		updatedBy: "pc-a",
		piBolt: { version: "1.2.1", piCoreVersion: "1.5.2", releaseRepo: "opensec-git/Pi-Bolt" },
		packages: {
			"npm:pkg-a": { version: "1.2.0", source: "public" },
			"npm:pkg-c": { version: "1.2.0", source: "public" },
			"npm:pkg-downgrade-guard": { version: "2.14.0", source: "public" },
		},
		piBoltPackages: {
			"npm:opensec-pi-todo": "2.13.1",
			"npm:pi-web-access": null,
		},
	});
	// ours (PC-B) has future updatedAt, adds pkg-b 2.1.0 (S3), upgrades pkg-c to 1.3.0 (S5 > 1.2.0),
	// downgrades pkg-downgrade-guard to 2.12.0 (S4 -> keeps 2.14.0), updates pi-todo to 2.14.0 (S3)
	const oursText = makeLock({
		updatedAt: "2099-01-01T00:00:00Z",
		updatedBy: "pc-b",
		piBolt: { version: "1.2.1", piCoreVersion: "1.5.2", releaseRepo: "opensec-git/Pi-Bolt" },
		packages: {
			"npm:pkg-a": { version: "1.0.0", source: "public" },
			"npm:pkg-b": { version: "2.1.0", source: "private" },
			"npm:pkg-c": { version: "1.3.0", source: "public" },
			"npm:pkg-downgrade-guard": { version: "2.12.0", source: "public" },
		},
		piBoltPackages: {
			"npm:opensec-pi-todo": "2.14.0",
			"npm:pi-web-access": null,
		},
	});

	const mergedRes = mergeLockThreeWay(baseText, oursText, theirsText);
	assert.equal(mergedRes.ok, true);
	const merged = JSON.parse(mergedRes.text);
	assert.equal(merged.packages["npm:pkg-a"].version, "1.2.0");
	assert.equal(merged.packages["npm:pkg-b"].version, "2.1.0");
	assert.equal(merged.packages["npm:pkg-b"].source, "private");
	assert.equal(merged.packages["npm:pkg-c"].version, "1.3.0");
	assert.equal(merged.packages["npm:pkg-downgrade-guard"].version, "2.14.0");
	assert.equal(merged.piBoltPackages["npm:opensec-pi-todo"], "2.14.0");
	assert.equal(merged.piBoltPackages["npm:pi-web-access"], null);

	// Unparseable JSON / unparseable version / >512KB -> ok: false (fallback)
	assert.deepEqual(mergeLockThreeWay(baseText, "{broken", theirsText), { ok: false });
	assert.deepEqual(mergeLockThreeWay(baseText, oursText, "{broken"), { ok: false });
	assert.deepEqual(mergeLockThreeWay("{broken", oursText, theirsText), { ok: false });

	const badVerOurs = makeLock({
		packages: { "npm:pkg-a": { version: "invalid!", source: "public" } },
	});
	assert.deepEqual(mergeLockThreeWay(baseText, badVerOurs, theirsText), { ok: false });
});

test("runLockSync executes S2, S3, S4, S6, S7, S8 with injected commitOverlayPath/applyPackages and updates local state", async () => {
	const { runLockSync } = await import(LOCK_MOD_URL);

	// 1. S3: local upgrade in settings.json -> writes overlay/env-lock.json, calls commitOverlayPath once, updates base
	{
		const root = tmpDir("run-s3-");
		const agentDir = path.join(root, "agent");
		const privateDir = path.join(root, "private");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(path.join(privateDir, "overlay"), { recursive: true });

		fs.writeFileSync(
			path.join(agentDir, "settings.json"),
			JSON.stringify({
				packages: ["npm:pkg-a@1.0.0"],
				piBolt: { packagesOverlay: true, packages: ["npm:opensec-pi-todo@2.14.0", "-npm:pi-web-access"] },
			}),
		);
		fs.writeFileSync(
			path.join(agentDir, ENV_STATE_FILE),
			JSON.stringify({
				schemaVersion: 1,
				lastSeenVersions: {
					piBolt: "1.2.1",
					packages: { "npm:pkg-a": "1.0.0" },
					piBoltPackages: { "npm:opensec-pi-todo": "2.13.1", "npm:pi-web-access": null },
				},
			}),
		);
		fs.writeFileSync(
			path.join(privateDir, "overlay", "env-lock.json"),
			makeLock({
				piBolt: { version: "1.2.1", releaseRepo: "opensec-git/Pi-Bolt" },
				packages: { "npm:pkg-a": { version: "1.0.0", source: "public" } },
				piBoltPackages: { "npm:opensec-pi-todo": "2.13.1", "npm:pi-web-access": null },
			}),
		);
		const piBoltTxt = path.join(root, "pi-bolt.txt");
		fs.writeFileSync(piBoltTxt, "Pi-Bolt 1.2.1 (Pi 1.5.2), win32-x64\n");

		const commits = [];
		const applied = [];
		const res = await runLockSync({
			agentDir,
			privateDir,
			piBoltTxtPaths: [piBoltTxt],
			runtime: "pi-bolt",
			sessionKey: "s3-session",
			commitOverlayPath: async (relPath, message) => {
				commits.push({ relPath, message });
				return { committed: true, pushed: true };
			},
			applyPackages: async (versions) => {
				applied.push(versions);
			},
		});

		assert.equal(commits.length, 1);
		assert.equal(commits[0].relPath, "overlay/env-lock.json");
		assert.equal(applied.length, 0);
		assert.equal(res.published, true);
		const lockOnDisk = JSON.parse(fs.readFileSync(path.join(privateDir, "overlay", "env-lock.json"), "utf8"));
		assert.equal(lockOnDisk.piBoltPackages["npm:opensec-pi-todo"], "2.14.0");
		const stateOnDisk = readEnvLocalState(agentDir).state;
		assert.equal(stateOnDisk.lastSeenVersions.piBoltPackages["npm:opensec-pi-todo"], "2.14.0");
		assert.ok(typeof stateOnDisk.lastSyncedLockHash === "string" && stateOnDisk.lastSyncedLockHash.length === 64);
	}

	// 2. S6 (new PC, no local state) + S2 (piBoltPackages + packages + Pi-Bolt notice)
	{
		const root = tmpDir("run-s6-");
		const agentDir = path.join(root, "agent");
		const privateDir = path.join(root, "private");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(path.join(privateDir, "overlay"), { recursive: true });

		fs.writeFileSync(
			path.join(agentDir, "settings.json"),
			JSON.stringify({
				packages: ["npm:pkg-a@2.10.0"],
				piBolt: { packagesOverlay: true, packages: ["npm:opensec-pi-todo@2.13.1", "npm:pi-web-access@1.0.0"] },
			}),
		);
		fs.writeFileSync(
			path.join(privateDir, "overlay", "env-lock.json"),
			makeLock({
				piBolt: { version: "1.3.0", releaseRepo: "opensec-git/Pi-Bolt" },
				packages: { "npm:pkg-a": { version: "2.14.0", source: "public" } },
				piBoltPackages: { "npm:opensec-pi-todo": "2.14.0", "npm:pi-web-access": null },
			}),
		);
		const piBoltTxt = path.join(root, "pi-bolt.txt");
		fs.writeFileSync(piBoltTxt, "Pi-Bolt 1.2.1 (Pi 1.5.2), win32-x64\n");

		const commits = [];
		const applied = [];
		const res = await runLockSync({
			agentDir,
			privateDir,
			piBoltTxtPaths: [piBoltTxt],
			runtime: "pi-bolt",
			sessionKey: "s6-session",
			commitOverlayPath: async (relPath, message) => {
				commits.push({ relPath, message });
				return { committed: true, pushed: true };
			},
			applyPackages: async (versions) => {
				applied.push(versions);
			},
		});

		assert.equal(commits.length, 0, "S6 must never publish");
		assert.deepEqual(applied, [{ "npm:pkg-a": "2.14.0" }]);
		const settingsOnDisk = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
		assert.deepEqual(settingsOnDisk.piBolt.packages, ["npm:opensec-pi-todo@2.14.0", "-npm:pi-web-access"]);
		assert.deepEqual(res.notices, [
			"xiegent: Pi-Bolt update available (1.2.1 -> 1.3.0) — download from github.com/opensec-git/Pi-Bolt",
		]);
		const stateOnDisk = readEnvLocalState(agentDir).state;
		assert.equal(stateOnDisk.lastSeenVersions.piBolt, "1.2.1");
		assert.equal(stateOnDisk.lastSeenVersions.packages["npm:pkg-a"], "2.14.0");
		assert.equal(stateOnDisk.lastSeenVersions.piBoltPackages["npm:opensec-pi-todo"], "2.14.0");
	}

	// 3. S7 bootstrap (no env-lock.json yet) excludes "unpinned" items
	{
		const root = tmpDir("run-s7-");
		const agentDir = path.join(root, "agent");
		const privateDir = path.join(root, "private");
		fs.mkdirSync(path.join(agentDir, "npm", "node_modules", "pkg-b"), { recursive: true });
		fs.mkdirSync(path.join(privateDir, "overlay"), { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "npm", "node_modules", "pkg-b", "package.json"),
			JSON.stringify({ name: "pkg-b", version: "2.1.0" }),
		);
		fs.writeFileSync(
			path.join(agentDir, "settings.json"),
			JSON.stringify({ packages: ["npm:pkg-b", "npm:unknown-unpinned"] }),
		);

		const commits = [];
		const res = await runLockSync({
			agentDir,
			privateDir,
			piBoltTxtPaths: [],
			runtime: "pi",
			sessionKey: "s7-session",
			commitOverlayPath: async (relPath, message) => {
				commits.push({ relPath, message });
				return { committed: true, pushed: false };
			},
			applyPackages: async () => {},
		});

		assert.equal(commits.length, 1);
		assert.equal(res.published, true);
		assert.equal(res.pushed, false);
		const lockOnDisk = JSON.parse(fs.readFileSync(path.join(privateDir, "overlay", "env-lock.json"), "utf8"));
		assert.deepEqual(lockOnDisk.packages, { "npm:pkg-b": { version: "2.1.0" } });
		assert.equal(lockOnDisk.packages["npm:unknown-unpinned"], undefined);
		assert.equal(res.notices.length, 1, "one notice for unpinned exclusion");
		const stateOnDisk = readEnvLocalState(agentDir).state;
		assert.equal(stateOnDisk.lastSeenVersions.packages["npm:pkg-b"], "2.1.0");
	}

	// 4. S4 downgrade & S8 corrupt lock never call commitOverlayPath and deduplicate notices per session
	{
		const root = tmpDir("run-s4-s8-");
		const agentDir = path.join(root, "agent");
		const privateDir = path.join(root, "private");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(path.join(privateDir, "overlay"), { recursive: true });

		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pkg-a@2.12.0"] }));
		fs.writeFileSync(
			path.join(agentDir, ENV_STATE_FILE),
			JSON.stringify({
				schemaVersion: 1,
				lastSeenVersions: { piBolt: null, packages: { "npm:pkg-a": "2.14.0" }, piBoltPackages: {} },
			}),
		);
		fs.writeFileSync(
			path.join(privateDir, "overlay", "env-lock.json"),
			makeLock({ piBolt: null, packages: { "npm:pkg-a": { version: "2.14.0" } }, piBoltPackages: {} }),
		);

		let commitCalls = 0;
		const r1 = await runLockSync({
			agentDir,
			privateDir,
			piBoltTxtPaths: [],
			runtime: "pi",
			sessionKey: "s4-dup",
			commitOverlayPath: async () => {
				commitCalls += 1;
				return { committed: true, pushed: true };
			},
			applyPackages: async () => {},
		});
		const r2 = await runLockSync({
			agentDir,
			privateDir,
			piBoltTxtPaths: [],
			runtime: "pi",
			sessionKey: "s4-dup",
			commitOverlayPath: async () => {
				commitCalls += 1;
				return { committed: true, pushed: true };
			},
			applyPackages: async () => {},
		});
		assert.equal(commitCalls, 0);
		assert.equal(r1.notices.length, 1);
		assert.equal(r2.notices.length, 0, "second run in same session suppresses duplicate notice");

		// Corrupt lock -> S8, no overwrite, no publish
		fs.writeFileSync(path.join(privateDir, "overlay", "env-lock.json"), "{broken");
		const rBad = await runLockSync({
			agentDir,
			privateDir,
			piBoltTxtPaths: [],
			runtime: "pi",
			sessionKey: "s8-session",
			commitOverlayPath: async () => {
				commitCalls += 1;
				return { committed: true, pushed: true };
			},
			applyPackages: async () => {
				throw new Error("must not apply on S8");
			},
		});
		assert.equal(commitCalls, 0);
		assert.equal(rBad.notices.length, 1);
		assert.equal(readEnvLocalState(agentDir).state.lastSeenVersions.packages["npm:pkg-a"], "2.14.0");
	}
});

test("edge cases: S1 no-op, pullFailed S8, commitOverlayPath rollback, syncPiBoltPackages corrupt/object entry, mergeLockThreeWay limits", async () => {
	const { mergeLockThreeWay, planLockSync, runLockSync, syncPiBoltPackages } = await import(LOCK_MOD_URL);

	// S1 in planLockSync: matching local & remote produces 0 apply, 0 publish, 0 notices
	const s1Lock = makeLock({
		piBolt: { version: "1.2.1" },
		packages: { "npm:pkg-a": { version: "1.0.0", source: "public" } },
		piBoltPackages: { "npm:opensec-pi-todo": "2.13.1" },
	});
	const s1Plan = planLockSync({
		local: {
			piBolt: "1.2.1",
			packages: { "npm:pkg-a": "1.0.0" },
			piBoltPackages: { "npm:opensec-pi-todo": "2.13.1" },
		},
		baseState: { schemaVersion: 1 },
		remoteLockText: s1Lock,
		runtime: "pi-bolt",
	});
	assert.equal(s1Plan.decisions.piBolt.state, "S1");
	assert.equal(s1Plan.decisions.packages["npm:pkg-a"].state, "S1");
	assert.equal(s1Plan.decisions.piBoltPackages["npm:opensec-pi-todo"].state, "S1");
	assert.equal(s1Plan.publish.needed, false);
	assert.deepEqual(s1Plan.apply.packages, {});
	assert.deepEqual(s1Plan.apply.piBoltPackages, {});
	assert.deepEqual(s1Plan.notices, []);

	// pullFailed -> S8 even when remoteLockText is undefined (must NOT bootstrap S7!)
	const pullFailPlan = planLockSync({
		local: { piBolt: "1.2.1", packages: { "npm:pkg-a": "1.0.0" }, piBoltPackages: {} },
		baseState: { schemaVersion: 1 },
		remoteLockText: undefined,
		runtime: "pi-bolt",
		pullFailed: true,
	});
	assert.equal(pullFailPlan.wholeLockState, "S8");
	assert.equal(pullFailPlan.publish.needed, false);
	assert.equal(pullFailPlan.notices.length, 1);

	// commitOverlayPath returning committed:false restores lock file and does not advance base
	{
		const root = tmpDir("run-rollback-");
		const agentDir = path.join(root, "agent");
		const privateDir = path.join(root, "private");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(path.join(privateDir, "overlay"), { recursive: true });

		fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pkg-a@2.0.0"] }));
		fs.writeFileSync(
			path.join(agentDir, ENV_STATE_FILE),
			JSON.stringify({
				schemaVersion: 1,
				lastSeenVersions: { piBolt: null, packages: { "npm:pkg-a": "1.0.0" }, piBoltPackages: {} },
			}),
		);
		const prevLock = makeLock({ piBolt: null, packages: { "npm:pkg-a": { version: "1.0.0" } }, piBoltPackages: {} });
		fs.writeFileSync(path.join(privateDir, "overlay", "env-lock.json"), prevLock);

		const res = await runLockSync({
			agentDir,
			privateDir,
			piBoltTxtPaths: [],
			runtime: "pi",
			sessionKey: "rollback-session",
			commitOverlayPath: async () => ({ committed: false, pushed: false, reason: "secret guard blocked" }),
			applyPackages: async () => {},
		});
		assert.equal(res.published, false);
		assert.equal(fs.readFileSync(path.join(privateDir, "overlay", "env-lock.json"), "utf8"), prevLock);
		assert.equal(readEnvLocalState(agentDir).state.lastSeenVersions.packages["npm:pkg-a"], "1.0.0");
	}

	// syncPiBoltPackages preserves object entry filters and refuses corrupt settings.json
	{
		const dir = tmpDir("bolt-obj-");
		const settingsPath = path.join(dir, "settings.json");
		fs.writeFileSync(
			settingsPath,
			JSON.stringify({ piBolt: { packages: [{ source: "npm:opensec-pi-todo@2.13.1", extensions: ["a.ts"] }] } }),
		);
		const r = syncPiBoltPackages(settingsPath, { "npm:opensec-pi-todo": "2.14.0" }, "pi-bolt");
		assert.equal(r.changed, true);
		const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
		assert.deepEqual(parsed.piBolt.packages, [{ source: "npm:opensec-pi-todo@2.14.0", extensions: ["a.ts"] }]);

		const corruptPath = path.join(dir, "corrupt.json");
		fs.writeFileSync(corruptPath, "{broken");
		const bad = syncPiBoltPackages(corruptPath, { "npm:opensec-pi-todo": "2.14.0" }, "pi-bolt");
		assert.equal(bad.changed, false);
		assert.ok(bad.error);
		assert.equal(fs.readFileSync(corruptPath, "utf8"), "{broken");
	}

	// mergeLockThreeWay > 200 items combined or add/add with undefined base
	{
		const oursMany = {};
		const theirsMany = {};
		for (let i = 0; i < 120; i++) {
			oursMany[`npm:a-${i}`] = { version: "1.0.0" };
			theirsMany[`npm:b-${i}`] = { version: "1.0.0" };
		}
		assert.deepEqual(
			mergeLockThreeWay(
				undefined,
				makeLock({ packages: oursMany, piBoltPackages: {} }),
				makeLock({ packages: theirsMany, piBoltPackages: {} }),
			),
			{ ok: false },
		);

		const addMerge = mergeLockThreeWay(
			undefined,
			makeLock({ packages: { "npm:a": { version: "1.2.0" } }, piBoltPackages: {} }),
			makeLock({ packages: { "npm:a": { version: "1.3.0" }, "npm:b": { version: "2.0.0" } }, piBoltPackages: {} }),
		);
		assert.equal(addMerge.ok, true);
		const merged = JSON.parse(addMerge.text);
		assert.equal(merged.packages["npm:a"].version, "1.3.0");
		assert.equal(merged.packages["npm:b"].version, "2.0.0");

		// Finding 1: add/add conflict (baseText === undefined) must pick higher semver on ours and keep ours git SHA
		const addMergeOursWins = mergeLockThreeWay(
			undefined,
			makeLock({
				piBolt: { version: "1.3.0", releaseRepo: "opensec-git/Pi-Bolt" },
				packages: {
					"npm:a": { version: "1.5.0", source: "public" },
					"git:github.com/o/g": { ref: "bbb2222", source: "private" },
				},
				piBoltPackages: { "npm:opensec-pi-todo": "2.14.0" },
			}),
			makeLock({
				piBolt: { version: "1.2.1", releaseRepo: "opensec-git/Pi-Bolt" },
				packages: {
					"npm:a": { version: "1.2.0", source: "public" },
					"git:github.com/o/g": { ref: "aaa1111", source: "private" },
				},
				piBoltPackages: { "npm:opensec-pi-todo": "2.13.1" },
			}),
		);
		assert.equal(addMergeOursWins.ok, true);
		const mergedOurs = JSON.parse(addMergeOursWins.text);
		assert.equal(mergedOurs.piBolt.version, "1.3.0");
		assert.equal(mergedOurs.packages["npm:a"].version, "1.5.0");
		assert.equal(mergedOurs.packages["git:github.com/o/g"].ref, "bbb2222");
		assert.equal(mergedOurs.piBoltPackages["npm:opensec-pi-todo"], "2.14.0");
	}

	// Finding 2: corrupt .xiegent-env-state.json yields S8 without applying, publishing, or overwriting state
	{
		const root = tmpDir("run-corrupt-state-");
		const agentDir = path.join(root, "agent");
		const privateDir = path.join(root, "private");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(path.join(privateDir, "overlay"), { recursive: true });

		const statePath = path.join(agentDir, ENV_STATE_FILE);
		fs.writeFileSync(statePath, "{broken");
		fs.writeFileSync(
			path.join(agentDir, "settings.json"),
			JSON.stringify({ packages: ["npm:pkg-a@1.0.0"], piBolt: { packages: ["npm:opensec-pi-todo@2.13.1"] } }),
		);
		fs.writeFileSync(
			path.join(privateDir, "overlay", "env-lock.json"),
			makeLock({
				piBolt: null,
				packages: { "npm:pkg-a": { version: "2.0.0" } },
				piBoltPackages: { "npm:opensec-pi-todo": "2.14.0" },
			}),
		);

		let commits = 0;
		let applies = 0;
		const res = await runLockSync({
			agentDir,
			privateDir,
			piBoltTxtPaths: [],
			runtime: "pi-bolt",
			sessionKey: "corrupt-state-session",
			commitOverlayPath: async () => {
				commits += 1;
				return { committed: true, pushed: true };
			},
			applyPackages: async () => {
				applies += 1;
			},
		});
		assert.equal(res.plan.wholeLockState, "S8");
		assert.equal(res.stateUpdated, false);
		assert.equal(res.published, false);
		assert.equal(commits, 0);
		assert.equal(applies, 0);
		assert.equal(res.notices.length, 1);
		assert.equal(fs.readFileSync(statePath, "utf8"), "{broken");
		const settingsAfter = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
		assert.deepEqual(settingsAfter.piBolt.packages, ["npm:opensec-pi-todo@2.13.1"]);

		// Also when overlay/env-lock.json does not exist, corrupt state must NOT trigger S7 publish
		fs.unlinkSync(path.join(privateDir, "overlay", "env-lock.json"));
		const resNoLock = await runLockSync({
			agentDir,
			privateDir,
			piBoltTxtPaths: [],
			runtime: "pi-bolt",
			sessionKey: "corrupt-state-no-lock",
			commitOverlayPath: async () => {
				commits += 1;
				return { committed: true, pushed: true };
			},
			applyPackages: async () => {
				applies += 1;
			},
		});
		assert.equal(resNoLock.plan.wholeLockState, "S8");
		assert.equal(commits, 0);
		assert.equal(applies, 0);
		assert.equal(fs.existsSync(path.join(privateDir, "overlay", "env-lock.json")), false);
	}

	// Finding 3: 200-item remote lock + 1 local addition (>200 limit) skips publish and does not advance nextLastSeenVersions
	{
		const basePkgs = {};
		const remotePkgs = {};
		for (let i = 0; i < 200; i++) {
			basePkgs[`npm:pkg-${i}`] = "1.0.0";
			remotePkgs[`npm:pkg-${i}`] = { version: "1.0.0", source: "public" };
		}
		const localPkgs = { ...basePkgs, "npm:pkg-200": "1.0.0" };
		const plan201 = planLockSync({
			local: { piBolt: null, packages: localPkgs, piBoltPackages: {} },
			baseState: {
				schemaVersion: 1,
				lastSeenVersions: { piBolt: null, packages: basePkgs, piBoltPackages: {} },
			},
			remoteLockText: makeLock({ piBolt: null, packages: remotePkgs, piBoltPackages: {} }),
			runtime: "pi",
		});
		assert.equal(plan201.publish.needed, false);
		assert.equal(plan201.notices.length, 1);
		assert.equal(plan201.nextLastSeenVersions.packages["npm:pkg-200"], undefined);
	}

	// Note 1: S6 new-PC run when applyPackages fails must not create lastSeenVersions
	{
		const root = tmpDir("run-s6-apply-fail-");
		const agentDir = path.join(root, "agent");
		const privateDir = path.join(root, "private");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(path.join(privateDir, "overlay"), { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "settings.json"),
			JSON.stringify({ packages: ["git:github.com/o/r@0001111"] }),
		);
		fs.writeFileSync(
			path.join(privateDir, "overlay", "env-lock.json"),
			makeLock({
				piBolt: null,
				packages: { "git:github.com/o/r": { ref: "d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3", source: "private" } },
				piBoltPackages: {},
			}),
		);
		const res = await runLockSync({
			agentDir,
			privateDir,
			piBoltTxtPaths: [],
			runtime: "pi",
			sessionKey: "s6-apply-fail",
			commitOverlayPath: async () => ({ committed: true, pushed: true }),
			applyPackages: async () => {
				throw new Error("install failed");
			},
		});
		assert.equal(res.stateUpdated, false);
		assert.equal(readEnvLocalState(agentDir).exists, false);
	}

	// Note 2: syncPiBoltPackages returns { changed: false, error } instead of throwing on read/write failure
	{
		const dir = tmpDir("bolt-write-err-");
		const badTarget = path.join(dir, "dir-as-file");
		fs.mkdirSync(badTarget);
		const res = syncPiBoltPackages(badTarget, { "npm:opensec-pi-todo": "2.14.0" }, "pi-bolt");
		assert.equal(res.changed, false);
		assert.ok(res.error);

		const parentFile = path.join(dir, "file-parent");
		fs.writeFileSync(parentFile, "not a dir");
		const writeErrRes = syncPiBoltPackages(
			path.join(parentFile, "settings.json"),
			{ "npm:opensec-pi-todo": "2.14.0" },
			"pi-bolt",
		);
		assert.equal(writeErrRes.changed, false);
		assert.ok(writeErrRes.error);
	}
});






