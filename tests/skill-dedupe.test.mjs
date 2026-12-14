// xiegent-ux/skill-dedupe: a package skill whose user copy is identical (CRLF/LF aside) is force-excluded in
// <agentDir>/settings.json at session_start; a differing copy only produces one notice if the package copy is
// enabled. Everything runs through the real extension factory with a fake pi and injected temporary directories.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { skillDedupeExtension } from "../extensions/xiegent-ux/skill-dedupe/index.ts";
import { tmpDir } from "./tmp.mjs";

const skillText = (name, body = "body") => `---\nname: ${name}\ndescription: test skill\n---\n${body}\n`;
const writeFile = (file, text) => {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
};

/** Temp home, agent dir and package root; the package ships skills alpha-skill and beta-skill. */
function fixture() {
	const root = tmpDir("xg-sd-");
	const fx = { home: path.join(root, "home"), agentDir: path.join(root, "agent"), pkg: path.join(root, "pkg") };
	fs.mkdirSync(fx.agentDir, { recursive: true });
	writeFile(path.join(fx.pkg, "package.json"), JSON.stringify({ pi: { skills: ["./skills/alpha-skill/SKILL.md", "./skills/beta-skill/SKILL.md"] } }));
	for (const name of ["alpha-skill", "beta-skill"]) writeFile(path.join(fx.pkg, "skills", name, "SKILL.md"), skillText(name));
	fx.settings = path.join(fx.agentDir, "settings.json");
	fx.pkgSource = path.relative(fx.agentDir, fx.pkg);
	fx.userDir = (where) => (where === "agents" ? path.join(fx.home, ".agents", "skills") : path.join(fx.agentDir, "skills"));
	fx.writeSettings = (value) => fs.writeFileSync(fx.settings, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
	fx.readSettings = () => JSON.parse(fs.readFileSync(fx.settings, "utf8"));
	return fx;
}

/** Runs one session_start of a fresh extension instance and returns what the UI was told. */
async function startSession(fx, env = {}, beforeSettingsLock = undefined) {
	const handlers = [];
	skillDedupeExtension({ homedir: fx.home, agentDir: fx.agentDir, packageRoot: fx.pkg, env, beforeSettingsLock })({ on: (event, handler) => void (event === "session_start" && handlers.push(handler)) });
	assert.equal(handlers.length, 1, "exactly one session_start handler");
	const notices = [];
	await handlers[0]({ type: "session_start", reason: "startup" }, { ui: { notify: (text, level) => void notices.push({ text, level }) } });
	return notices;
}

test("an identical user copy (CRLF only) gets the package copy force-excluded, keeping other settings and packages in order", async () => {
	const fx = fixture();
	writeFile(path.join(fx.userDir("agents"), "alpha-skill", "SKILL.md"), skillText("alpha-skill").replace(/\n/g, "\r\n"));
	fx.writeSettings({ theme: "dark", packages: ["npm:first@1.0.0", fx.pkgSource, { source: "npm:last", skills: ["skills/x"] }], lastKey: 1 });
	const notices = await startSession(fx);
	assert.deepEqual(fx.readSettings(), {
		theme: "dark",
		packages: ["npm:first@1.0.0", { source: fx.pkgSource, skills: ["-skills/alpha-skill"] }, { source: "npm:last", skills: ["skills/x"] }],
		lastKey: 1,
	});
	assert.deepEqual(Object.keys(fx.readSettings()), ["theme", "packages", "lastKey"]);
	assert.equal(notices.length, 1);
	assert.match(notices[0].text, /alpha-skill/);
	assert.doesNotMatch(notices[0].text, /beta-skill/);
	assert.deepEqual(fs.readdirSync(fx.agentDir), ["settings.json"], "no temp file is left behind");
});

test("pi resolves the generated filter against the package root and disables only the duplicate SKILL.md", async () => {
	const fx = fixture();
	writeFile(path.join(fx.userDir("agents"), "alpha-skill", "SKILL.md"), skillText("alpha-skill"));
	fx.writeSettings({ packages: [fx.pkgSource] });
	await startSession(fx);
	const manager = new DefaultPackageManager({ cwd: fx.home, agentDir: fx.agentDir, settingsManager: SettingsManager.inMemory(fx.readSettings()) });
	const { skills } = await manager.resolve();
	const enabled = (name) => skills.find((s) => s.path === path.join(fx.pkg, "skills", name, "SKILL.md"))?.enabled;
	assert.equal(enabled("alpha-skill"), false);
	assert.equal(enabled("beta-skill"), true);
});

test("preserves unrelated JSON numbers and settings permissions even under a restrictive umask", async () => {
	const fx = fixture();
	writeFile(path.join(fx.userDir("agents"), "alpha-skill", "SKILL.md"), skillText("alpha-skill"));
	fx.writeSettings(`{"id":9007199254740993,"packages":[${JSON.stringify(fx.pkgSource)}]}`);
	fs.chmodSync(fx.settings, 0o660);
	const mode = fs.statSync(fx.settings).mode & 0o777;
	const previous = process.umask(0o077);
	try {
		assert.equal((await startSession(fx)).length, 1);
	} finally {
		process.umask(previous);
	}
	assert.equal(fs.statSync(fx.settings).mode & 0o777, mode);
	assert.match(fs.readFileSync(fx.settings, "utf8"), /"id":\s*9007199254740993\b/);
});

test("a pre-existing temporary path is never overwritten or removed", async () => {
	const fx = fixture();
	writeFile(path.join(fx.userDir("agents"), "alpha-skill", "SKILL.md"), skillText("alpha-skill"));
	fx.writeSettings({ packages: [fx.pkgSource] });
	const existing = `${fx.settings}.${process.pid}.tmp`;
	writeFile(existing, "unrelated data");
	await startSession(fx);
	assert.equal(fs.readFileSync(existing, "utf8"), "unrelated data");
});

test("a copy in <agentDir>/skills counts too, an object entry keeps its other keys and filters, and both skills are added in one write", async () => {
	const fx = fixture();
	writeFile(path.join(fx.userDir("agent"), "alpha-skill", "SKILL.md"), skillText("alpha-skill"));
	writeFile(path.join(fx.userDir("agents"), "beta-skill", "SKILL.md"), skillText("beta-skill"));
	fx.writeSettings({ packages: [{ source: path.resolve(fx.pkg), extensions: ["extensions/a.ts"], skills: ["skills/*", "!skills/gamma"] }] });
	const notices = await startSession(fx);
	assert.deepEqual(fx.readSettings().packages, [
		{ source: path.resolve(fx.pkg), extensions: ["extensions/a.ts"], skills: ["skills/*", "!skills/gamma", "-skills/alpha-skill", "-skills/beta-skill"] },
	]);
	assert.equal(notices.length, 1);
	assert.match(notices[0].text, /alpha-skill/);
	assert.match(notices[0].text, /beta-skill/);
});

test("running again changes nothing and says nothing (idempotent); two sessions at once leave one filter", async () => {
	const fx = fixture();
	writeFile(path.join(fx.userDir("agents"), "alpha-skill", "SKILL.md"), skillText("alpha-skill"));
	fx.writeSettings({ packages: [fx.pkgSource] });
	const both = await Promise.all([startSession(fx), startSession(fx)]);
	assert.ok(both.some((n) => n.length === 1), "at least one session wrote and said so");
	const after = fs.readFileSync(fx.settings, "utf8");
	assert.deepEqual(JSON.parse(after).packages, [{ source: fx.pkgSource, skills: ["-skills/alpha-skill"] }]);
	assert.deepEqual(await startSession(fx), []);
	assert.equal(fs.readFileSync(fx.settings, "utf8"), after);
});

test("an existing empty skills array (everything disabled) is left alone: adding a - filter would enable the rest", async () => {
	const fx = fixture();
	writeFile(path.join(fx.userDir("agents"), "alpha-skill", "SKILL.md"), skillText("alpha-skill"));
	fx.writeSettings({ packages: [{ source: fx.pkgSource, skills: [] }] });
	const before = fs.readFileSync(fx.settings, "utf8");
	assert.deepEqual(await startSession(fx), []);
	assert.equal(fs.readFileSync(fx.settings, "utf8"), before);
});

test("package exclusions silence conflicts with user copies enabled by absolute paths", async () => {
	const fx = fixture();
	const skills = ["!**/.agents/skills/**"];
	const excluded = [];
	for (const name of ["alpha-skill", "beta-skill"]) {
		const file = path.join(fx.userDir("agents"), name, "SKILL.md");
		writeFile(file, skillText(name, "my own version"));
		skills.push(`+${posixPath(file)}`);
		excluded.push(`-skills/${name}`);
	}
	fx.writeSettings({ skills, packages: [{ source: fx.pkgSource, skills: excluded }] });
	const before = fs.readFileSync(fx.settings, "utf8");
	assert.deepEqual((await startSession(fx)).map(({ level }) => level), []);
	assert.equal(fs.readFileSync(fx.settings, "utf8"), before);
	fx.writeSettings({ skills, packages: [fx.pkgSource] });
	assert.deepEqual((await startSession(fx)).map(({ level }) => level), ["warning"]);
});

test("only package skills without a minus filter warn, even when plus and minus coexist", async () => {
	for (const filters of [["-skills/alpha-skill"], ["+skills/alpha-skill", "-skills/alpha-skill"]]) {
		const fx = fixture();
		for (const name of ["alpha-skill", "beta-skill"]) {
			writeFile(path.join(fx.userDir("agents"), name, "SKILL.md"), skillText(name, "my own version"));
		}
		fx.writeSettings({ packages: [{ source: fx.pkgSource, skills: filters }] });
		const notices = await startSession(fx);
		assert.deepEqual(notices.map(({ level }) => level), ["warning"]);
		assert.match(notices[0].text, /beta-skill/);
		assert.doesNotMatch(notices[0].text, /alpha-skill/);
	}
});

test("an empty package skills array silences warnings for differing copies", async () => {
	const fx = fixture();
	writeFile(path.join(fx.userDir("agents"), "alpha-skill", "SKILL.md"), skillText("alpha-skill", "my own version"));
	fx.writeSettings({ packages: [{ source: fx.pkgSource, skills: [] }] });
	assert.deepEqual(await startSession(fx), []);
});

test("only initially enabled identical package skills are candidates for automatic exclusion", async () => {
	const fx = fixture();
	for (const name of ["alpha-skill", "beta-skill"]) {
		writeFile(path.join(fx.userDir("agents"), name, "SKILL.md"), skillText(name));
	}
	fx.writeSettings({ packages: [{ source: fx.pkgSource, skills: ["-skills/alpha-skill"] }] });
	const notices = await startSession(fx, {}, () => fx.writeSettings({ packages: [fx.pkgSource] }));
	assert.deepEqual(fx.readSettings().packages, [{ source: fx.pkgSource, skills: ["-skills/beta-skill"] }]);
	assert.deepEqual(notices.map(({ level }) => level), ["info"]);
	assert.match(notices[0].text, /beta-skill/);
	assert.doesNotMatch(notices[0].text, /alpha-skill/);
});

test("different content leaves settings.json byte-identical and notifies once with both paths", async () => {
	const fx = fixture();
	const userFile = path.join(fx.userDir("agents"), "alpha-skill", "SKILL.md");
	writeFile(userFile, skillText("alpha-skill", "my own version"));
	fx.writeSettings({ packages: [fx.pkgSource] });
	const before = fs.readFileSync(fx.settings, "utf8");
	const notices = await startSession(fx);
	assert.equal(fs.readFileSync(fx.settings, "utf8"), before);
	assert.equal(notices.length, 1);
	assert.equal(notices[0].level, "warning");
	assert.ok(notices[0].text.includes(userFile), notices[0].text);
	assert.ok(notices[0].text.includes(path.join(fx.pkg, "skills", "alpha-skill", "SKILL.md")), notices[0].text);
	assert.deepEqual(await startSession(fx), [], "the same conflict is not announced twice in one process");
});

test("a differing copy takes precedence even when the other user folder has an identical copy", async () => {
	for (const [same, different] of [["agents", "agent"], ["agent", "agents"]]) {
		const fx = fixture();
		writeFile(path.join(fx.userDir(same), "alpha-skill", "SKILL.md"), skillText("alpha-skill"));
		const conflict = path.join(fx.userDir(different), "alpha-skill", "SKILL.md");
		writeFile(conflict, skillText("alpha-skill", "customized"));
		fx.writeSettings({ packages: [fx.pkgSource] });
		const before = fs.readFileSync(fx.settings, "utf8");
		const notices = await startSession(fx);
		assert.equal(fs.readFileSync(fx.settings, "utf8"), before);
		assert.equal(notices.length, 1);
		assert.equal(notices[0].level, "warning");
		assert.ok(notices[0].text.includes(conflict));
		assert.deepEqual(await startSession(fx), []);
	}
});

test("a BOM is a content difference: no write, only the notice", async () => {
	const fx = fixture();
	writeFile(path.join(fx.userDir("agents"), "alpha-skill", "SKILL.md"), `\uFEFF${skillText("alpha-skill")}`);
	fx.writeSettings({ packages: [fx.pkgSource] });
	const before = fs.readFileSync(fx.settings, "utf8");
	const notices = await startSession(fx);
	assert.equal(fs.readFileSync(fx.settings, "utf8"), before);
	assert.equal(notices.length, 1);
});

test("a user SKILL.md with another name or one that cannot be read is no collision: nothing written, nothing said", async () => {
	const fx = fixture();
	writeFile(path.join(fx.userDir("agents"), "alpha-skill", "SKILL.md"), skillText("other-name"));
	fs.mkdirSync(path.join(fx.userDir("agent"), "beta-skill", "SKILL.md"), { recursive: true });
	fx.writeSettings({ packages: [fx.pkgSource] });
	const before = fs.readFileSync(fx.settings, "utf8");
	assert.deepEqual(await startSession(fx), []);
	assert.equal(fs.readFileSync(fx.settings, "utf8"), before);
});

test("fail-closed: a missing, empty or broken settings.json, packages that is not an array, or no entry for this package are never written", async () => {
	const identical = (fx) => writeFile(path.join(fx.userDir("agents"), "alpha-skill", "SKILL.md"), skillText("alpha-skill"));
	const missing = fixture();
	identical(missing);
	assert.deepEqual(await startSession(missing), []);
	assert.equal(fs.existsSync(missing.settings), false, "settings.json is not created");
	const cases = {
		empty: "",
		broken: '{ "packages": [',
		"packages is an object": '{"packages":{"a":1}}',
		"packages missing": '{"theme":"dark"}',
		"other package only": JSON.stringify({ packages: ["npm:other@1.0.0", { source: "../nowhere" }] }),
	};
	for (const [label, text] of Object.entries(cases)) {
		const fx = fixture();
		identical(fx);
		fx.writeSettings(text);
		assert.deepEqual(await startSession(fx), [], label);
		assert.equal(fs.readFileSync(fx.settings, "utf8"), text, label);
		assert.deepEqual(fs.readdirSync(fx.agentDir), ["settings.json"], `${label}: no temp file`);
	}
});

test("absent or invalid package filters do not suppress conflict warnings", async () => {
	const cases = {
		"missing settings": undefined,
		"non-array packages": (fx) => fx.writeSettings({ packages: {} }),
		"no matching package": (fx) => fx.writeSettings({ packages: [{ source: "../nowhere", skills: [] }] }),
		"string package entry": (fx) => fx.writeSettings({ packages: [fx.pkgSource] }),
		"mixed skill filters": (fx) => fx.writeSettings({ packages: [{ source: fx.pkgSource, skills: ["-skills/alpha-skill", 1] }] }),
	};
	for (const [label, setup] of Object.entries(cases)) {
		const fx = fixture();
		writeFile(path.join(fx.userDir("agents"), "alpha-skill", "SKILL.md"), skillText("alpha-skill", "my own version"));
		setup?.(fx);
		const notices = await startSession(fx);
		assert.deepEqual(notices.map(({ level }) => level), ["warning"], label);
		assert.match(notices[0].text, /alpha-skill/, label);
	}
});

test("a settings.json that exists but cannot be read or parsed cannot judge top-level skills: a differing copy is not announced", async () => {
	const cases = {
		"unreadable settings": (fx) => fs.mkdirSync(fx.settings),
		"broken JSON": (fx) => fx.writeSettings('{ "packages": ['),
		empty: (fx) => fx.writeSettings(""),
	};
	for (const [label, setup] of Object.entries(cases)) {
		const fx = fixture();
		writeFile(path.join(fx.userDir("agents"), "alpha-skill", "SKILL.md"), skillText("alpha-skill", "my own version"));
		setup(fx);
		assert.deepEqual(await startSession(fx), [], label);
	}
});

test("a remote source containing .. segments cannot shadow this package's local path", async () => {
	const fx = fixture();
	writeFile(path.join(fx.userDir("agents"), "alpha-skill", "SKILL.md"), skillText("alpha-skill"));
	const remote = "git:example.org/team/../../../pkg";
	fx.writeSettings({ packages: [remote, fx.pkgSource] });
	await startSession(fx);
	assert.deepEqual(fx.readSettings().packages, [remote, { source: fx.pkgSource, skills: ["-skills/alpha-skill"] }]);
});

test("an invalid UTF-8 string or read-only settings file is never rewritten", async () => {
	const fx = fixture();
	writeFile(path.join(fx.userDir("agents"), "alpha-skill", "SKILL.md"), skillText("alpha-skill"));
	const valid = JSON.stringify({ packages: [fx.pkgSource], value: "?" });
	const invalid = Buffer.from(valid);
	invalid[invalid.indexOf("?")] = 0xff;
	fs.writeFileSync(fx.settings, invalid);
	assert.deepEqual(await startSession(fx), []);
	assert.deepEqual(fs.readFileSync(fx.settings), invalid);
	fx.writeSettings(valid);
	fs.chmodSync(fx.settings, 0o444);
	try {
		assert.deepEqual(await startSession(fx), []);
		assert.equal(fs.readFileSync(fx.settings, "utf8"), valid);
	} finally {
		fs.chmodSync(fx.settings, 0o600);
	}
});

test("XIEGENT_SKILL_DEDUPE=off and child sessions do nothing", async () => {
	const fx = fixture();
	writeFile(path.join(fx.userDir("agents"), "alpha-skill", "SKILL.md"), skillText("alpha-skill"));
	fx.writeSettings({ packages: [fx.pkgSource] });
	const before = fs.readFileSync(fx.settings, "utf8");
	assert.deepEqual(await startSession(fx, { XIEGENT_SKILL_DEDUPE: " Off " }), []);
	// A child registers no handler at all, so child-entry.ts and the full package stay identical there.
	const childEvents = [];
	skillDedupeExtension({ homedir: fx.home, agentDir: fx.agentDir, packageRoot: fx.pkg, env: { PI_TASK_DEPTH: "1" } })({ on: (event) => void childEvents.push(event) });
	assert.deepEqual(childEvents, [], "a child session registers no handler");
	assert.equal(fs.readFileSync(fx.settings, "utf8"), before);
	assert.equal((await startSession(fx, { XIEGENT_SKILL_DEDUPE: "on" })).length, 1, "positive control: the same setup writes when not switched off");
});

test("a user copy that top-level skills patterns disable is no duplicate: pi really disables it, and nothing is excluded or announced", async () => {
	for (const [pattern, disabled] of [["-skills/alpha-skill", true], ["-skills/alpha-skill/SKILL.md", true], ["!skills/alpha-skill", true], ["!alpha-*", true], ["-skills/other", false]]) {
		const fx = fixture();
		const userFile = path.join(fx.userDir("agent"), "alpha-skill", "SKILL.md");
		writeFile(userFile, skillText("alpha-skill"));
		fx.writeSettings({ skills: [pattern], packages: [fx.pkgSource] });
		const before = fs.readFileSync(fx.settings, "utf8");
		const manager = new DefaultPackageManager({ cwd: fx.home, agentDir: fx.agentDir, settingsManager: SettingsManager.inMemory(fx.readSettings()) });
		const { skills } = await manager.resolve();
		assert.equal(skills.find((s) => s.path === userFile)?.enabled, !disabled, `pi: ${pattern}`);
		const notices = await startSession(fx);
		if (disabled) {
			assert.deepEqual(notices, [], pattern);
			assert.equal(fs.readFileSync(fx.settings, "utf8"), before, pattern);
		} else {
			assert.equal(notices.length, 1, `positive control: ${pattern} leaves the user copy enabled, so the package copy is excluded`);
			assert.deepEqual(fx.readSettings().packages, [{ source: fx.pkgSource, skills: ["-skills/alpha-skill"] }]);
		}
	}
});

test("a differing user copy that top-level skills patterns disable is not announced either; a top-level skills that is not an array is not judged", async () => {
	const fx = fixture();
	writeFile(path.join(fx.userDir("agent"), "alpha-skill", "SKILL.md"), skillText("alpha-skill", "my own version"));
	fx.writeSettings({ skills: ["-skills/alpha-skill"], packages: [fx.pkgSource] });
	assert.deepEqual(await startSession(fx), []);
	const odd = fixture();
	writeFile(path.join(odd.userDir("agent"), "alpha-skill", "SKILL.md"), skillText("alpha-skill"));
	odd.writeSettings({ skills: "-skills/alpha-skill", packages: [odd.pkgSource] });
	const before = fs.readFileSync(odd.settings, "utf8");
	assert.deepEqual(await startSession(odd), []);
	assert.equal(fs.readFileSync(odd.settings, "utf8"), before);
});

test("a settings lock held by another process stops the write and is left alone; the next start writes and releases its own", async () => {
	const fx = fixture();
	writeFile(path.join(fx.userDir("agents"), "alpha-skill", "SKILL.md"), skillText("alpha-skill"));
	fx.writeSettings({ packages: [fx.pkgSource] });
	const before = fs.readFileSync(fx.settings, "utf8");
	const lock = `${fx.settings}.lock`;
	fs.mkdirSync(lock);
	assert.deepEqual(await startSession(fx), []);
	assert.equal(fs.readFileSync(fx.settings, "utf8"), before);
	assert.ok(fs.existsSync(lock), "the other holder's lock is not removed");
	fs.rmdirSync(lock);
	assert.equal((await startSession(fx)).length, 1, "positive control: without the lock the same setup writes");
	assert.deepEqual(fs.readdirSync(fx.agentDir), ["settings.json"], "our own lock is released");
});

test("a user copy another pi switches off after the first read is judged again under the lock: no filter is added, their save stays", async () => {
	const setup = () => {
		const fx = fixture();
		writeFile(path.join(fx.userDir("agent"), "alpha-skill", "SKILL.md"), skillText("alpha-skill"));
		fx.writeSettings({ packages: [fx.pkgSource] });
		return fx;
	};
	const fx = setup();
	const disabled = { skills: ["-skills/alpha-skill"], packages: [fx.pkgSource] };
	assert.deepEqual(await startSession(fx, {}, () => fx.writeSettings(disabled)), []);
	assert.deepEqual(fx.readSettings(), disabled, "the other pi's settings are untouched");
	assert.deepEqual(fs.readdirSync(fx.agentDir).filter((f) => f !== "skills"), ["settings.json"], "lock released, no temp file");
	const control = setup();
	assert.equal((await startSession(control, {}, () => control.writeSettings({ theme: "dark", packages: [control.pkgSource] }))).length, 1, "positive control: an unrelated save in the same window still gets the exclusion");
	assert.deepEqual(control.readSettings(), { theme: "dark", packages: [{ source: control.pkgSource, skills: ["-skills/alpha-skill"] }] });
});

const posixPath = (p) => p.split(path.sep).join("/");

/** pi's own enabled flag for a user skill file; pi reads ~/.agents from HOME, so HOME points at the fixture home meanwhile. */
async function piEnabled(fx, file) {
	const previous = process.env.HOME;
	process.env.HOME = fx.home;
	try {
		const manager = new DefaultPackageManager({ cwd: fx.home, agentDir: fx.agentDir, settingsManager: SettingsManager.inMemory(fx.readSettings()) });
		return (await manager.resolve()).skills.find((s) => s.path === file)?.enabled;
	} finally {
		if (previous === undefined) delete process.env.HOME;
		else process.env.HOME = previous;
	}
}

test("a `!` glob that a `+` exact path re-enables does not hide the duplicate: judged in pi's order (- over +, + over !)", async () => {
	const glob = "!**/.agents/skills/**";
	const cases = [
		["! glob + exact + path (the real shape)", (file) => [glob, `+${posixPath(file)}`], true],
		["! glob + relative ./ + path", () => [glob, "+./skills/alpha-skill/SKILL.md"], true],
		["! glob only", () => [glob], false],
		["! with repeated separators", () => ["!skills//alpha-skill"], false],
		["! glob + wildcard + path", () => [glob, "+skills/*/SKILL.md"], false],
		["! glob + padded + path", () => [glob, "+ skills/alpha-skill/SKILL.md "], false],
		["+ and - for the same path", (file) => [glob, `+${posixPath(file)}`, `-${posixPath(file)}`], false],
		["+ path that differs by case only", (file) => [glob, `+${posixPath(file).replace("alpha-skill", "Alpha-Skill")}`], false],
	];
	for (const [label, skills, enabled] of cases) {
		const fx = fixture();
		const userFile = path.join(fx.userDir("agents"), "alpha-skill", "SKILL.md");
		writeFile(userFile, skillText("alpha-skill"));
		fx.writeSettings({ skills: skills(userFile), packages: [fx.pkgSource] });
		const before = fs.readFileSync(fx.settings, "utf8");
		assert.equal(await piEnabled(fx, userFile), enabled, `pi: ${label}`);
		const notices = await startSession(fx);
		if (enabled) {
			assert.equal(notices.length, 1, label);
			assert.deepEqual(fx.readSettings().packages, [{ source: fx.pkgSource, skills: ["-skills/alpha-skill"] }], label);
		} else {
			assert.deepEqual(notices, [], label);
			assert.equal(fs.readFileSync(fx.settings, "utf8"), before, label);
		}
	}
});

for (const phase of ["initial scan", "locked recheck"]) {
	test(`a directory listing failure during ${phase} skips only the affected copy`, async () => {
		const fx = fixture();
		const restricted = fx.userDir("agents");
		writeFile(path.join(restricted, "alpha-skill", "SKILL.md"), skillText("alpha-skill"));
		writeFile(path.join(fx.userDir("agent"), "beta-skill", "SKILL.md"), skillText("beta-skill"));
		fx.writeSettings({ packages: [fx.pkgSource], skills: ["-skills/unrelated"] });
		// A known file is readable even when the parent cannot be listed. chmod cannot emulate this on Windows.
		let denied = phase === "initial scan";
		const list = fs.readdirSync;
		fs.readdirSync = (dir, ...args) => {
			if (denied && dir === restricted) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
			return list(dir, ...args);
		};
		syncBuiltinESMExports();
		try {
			const notices = await startSession(fx, {}, () => { denied = true; });
			assert.deepEqual(fx.readSettings().packages, [{ source: fx.pkgSource, skills: ["-skills/beta-skill"] }]);
			assert.equal(notices.length, 1);
			assert.match(notices[0].text, /beta-skill/);
			assert.doesNotMatch(notices[0].text, /alpha-skill/);
		} finally {
			fs.readdirSync = list;
			syncBuiltinESMExports();
		}
	});
}

test("override matching respects the discovered folder's case even on a case-insensitive filesystem", async () => {
	for (const skills of [["!**/.agents/skills/**", "+skills/alpha-skill/SKILL.md"], ["-skills/Alpha-Skill"]]) {
		const fx = fixture();
		const userFile = path.join(fx.userDir("agents"), "Alpha-Skill", "SKILL.md");
		writeFile(userFile, skillText("alpha-skill"));
		fx.writeSettings({ skills, packages: [fx.pkgSource] });
		const before = fs.readFileSync(fx.settings, "utf8");
		assert.equal(await piEnabled(fx, userFile), false);
		assert.deepEqual(await startSession(fx), []);
		assert.equal(fs.readFileSync(fx.settings, "utf8"), before);
	}
});

test("a `+` or `-` path that starts with ~ cannot be judged here: nothing is written", async () => {
	for (const sign of ["+", "-"]) {
		const fx = fixture();
		writeFile(path.join(fx.userDir("agents"), "alpha-skill", "SKILL.md"), skillText("alpha-skill"));
		const entry = `${sign}~/.agents/skills/alpha-skill/SKILL.md`;
		fx.writeSettings({ skills: sign === "+" ? ["!**/.agents/skills/**", entry] : [entry], packages: [fx.pkgSource] });
		const before = fs.readFileSync(fx.settings, "utf8");
		assert.deepEqual(await startSession(fx), [], sign);
		assert.equal(fs.readFileSync(fx.settings, "utf8"), before, sign);
	}
});
