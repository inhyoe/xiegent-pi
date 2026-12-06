// R7: shared csearch.py resolution (arg -> CSEARCH_SCRIPT -> $CSEARCH_HOME/install.json -> default).
// Seams are arguments (csearchHome, env object); no environment variable is written by these tests.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DEFAULT_CSEARCH_SCRIPT, resolveCsearchScriptPath } from "../extensions/shared/csearch-script.ts";
import { tmpDir } from "./tmp.mjs";

const tmp = tmpDir("xg-csearch-script-");
let seq = 0;

const posix = (p) => p.split(path.sep).join("/");

function home(install) {
	const dir = path.join(tmp, `home${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	if (install !== undefined) fs.writeFileSync(path.join(dir, "install.json"), typeof install === "string" ? install : JSON.stringify(install));
	return dir;
}

function realScript(name = "csearch.py") {
	const dir = path.join(tmp, `bin${++seq}`);
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, name);
	fs.writeFileSync(file, "# fake csearch\n");
	return posix(file);
}

test("7-1 install.json pointing at an existing csearch.py wins over the default", () => {
	const script = realScript();
	const dir = home({ version: 1, script, updated_at: "2026-11-23T02:31:05Z" });
	assert.equal(resolveCsearchScriptPath({ csearchHome: dir, env: {} }), script);
});

test("7-2 argument beats env, env beats install.json", () => {
	const script = realScript();
	const dir = home({ version: 1, script });
	assert.equal(resolveCsearchScriptPath({ csearchHome: dir, env: { CSEARCH_SCRIPT: "Y:/env/csearch.py" } }), "Y:/env/csearch.py");
	assert.equal(
		resolveCsearchScriptPath({ csearchScript: "X:/arg/csearch.py", csearchHome: dir, env: { CSEARCH_SCRIPT: "Y:/env/csearch.py" } }),
		"X:/arg/csearch.py",
	);
	// baseEnv alias (csearch-mcp's existing seam name) works too.
	assert.equal(resolveCsearchScriptPath({ csearchHome: dir, baseEnv: { CSEARCH_SCRIPT: "Y:/env/csearch.py" } }), "Y:/env/csearch.py");
});

test("7-3 broken or untrustworthy install.json falls back to the default", () => {
	const evil = realScript("evil.exe");
	const upper = realScript("CSEARCH.PY");
	const folder = path.join(tmp, `dir${++seq}`, "csearch.py");
	fs.mkdirSync(folder, { recursive: true });
	const cases = [
		["broken JSON", "{bad"],
		["number script", { version: 1, script: 42 }],
		["empty script", { version: 1, script: "" }],
		["relative path", { version: 1, script: "x/csearch.py" }],
		["wrong filename", { version: 1, script: evil }],
		["missing file", { version: 1, script: posix(path.join(tmp, "nope", "csearch.py")) }],
		["a directory", { version: 1, script: posix(folder) }],
		["no install.json", undefined],
	];
	for (const [label, install] of cases) {
		assert.equal(resolveCsearchScriptPath({ csearchHome: home(install), env: {} }), DEFAULT_CSEARCH_SCRIPT, label);
		assert.equal(DEFAULT_CSEARCH_SCRIPT, path.join(os.homedir(), ".csearch", "csearch.py"), label);
		assert.ok(DEFAULT_CSEARCH_SCRIPT.replaceAll("\\", "/").endsWith("/.csearch/csearch.py"), label);
	}
	// The filename check is case-insensitive.
	assert.equal(resolveCsearchScriptPath({ csearchHome: home({ version: 1, script: upper }), env: {} }), upper);
});
