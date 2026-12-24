// R8 secret gate module (extensions/shared/secret-scan.ts): Scenarios 8-2, 8-3, 8-5 at the
// module seam. Every fake secret is assembled from fragments at run time so this file holds no
// secret-looking literal (the repo write-back guard blocks edits that add one).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { checkMcpEnvLiterals, checkSymlinkEscape, formatBlockReason, scanFile, scanSecrets, validateSafeText } from "../extensions/shared/secret-scan.ts";

const MARKER = "PRIVA" + "TE KEY";
const beginPem = "-----BEGIN " + MARKER + "-----";
const endPem = "-----END " + MARKER + "-----";
const pemBody = "MIIB" + "payload".repeat(8);
const fakeSk = "s" + "k-" + "Q".repeat(40);

function tmpDir(t) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xg-secret-scan-")));
	t.after(() => fs.rmSync(fs.realpathSync(dir), { recursive: true, force: true }));
	return dir;
}

// Whole-text scan must not depend on where a 4 KB/8 KB chunk boundary falls (R8.5, memory 11-05):
// the header itself straddles the boundary, so any chunked scan splits the detected marker.
test("scanSecrets: private key block crossing byte 4096 of a 40,000-char text", () => {
	const prefix = "n".repeat(4090); // header spans 4090..4117, across byte 4096
	assert.ok(prefix.length < 4096 && prefix.length + beginPem.length > 4096);
	const block = beginPem + "\n" + pemBody + "\n" + endPem;
	const text = prefix + block + "t".repeat(40000 - prefix.length - block.length);
	assert.equal(text.length, 40000);
	const result = scanSecrets(text);
	assert.equal(result.found, true);
	assert.deepEqual(result.rules, ["private-key"]);
	assert.equal(JSON.stringify(result).includes(pemBody), false);
	assert.equal(JSON.stringify(result).includes(beginPem), false);
});

test("scanSecrets: private key block crossing byte 8192 of a 40,000-char text", () => {
	const prefix = "n".repeat(8185); // header spans 8185..8212, across byte 8192
	assert.ok(prefix.length < 8192 && prefix.length + beginPem.length > 8192);
	const block = beginPem + "\n" + pemBody + "\n" + endPem;
	const text = prefix + block + "t".repeat(40000 - prefix.length - block.length);
	assert.equal(text.length, 40000);
	const result = scanSecrets(text);
	assert.equal(result.found, true);
	assert.deepEqual(result.rules, ["private-key"]);
	assert.equal(JSON.stringify(result).includes(pemBody), false);
	assert.equal(JSON.stringify(result).includes(beginPem), false);
});

test("scanSecrets: sk- key between markdown code fences inside a note", () => {
	const note = "# note\n\n```\n" + fakeSk + "\n```\n\nafter\n";
	const result = scanSecrets(note);
	assert.equal(result.found, true);
	assert.ok(result.rules.includes("api-key"));
	assert.equal(JSON.stringify(result).includes(fakeSk), false);
});

test("scanSecrets: plain note about OAuth flow and token budgets is clean", () => {
	const note =
		"# OAuth flow\n\nThe OAuth flow starts with a redirect and ends with an access token.\n" +
		"We keep token budgets small: each refresh costs one round trip.\n\n```bash\ncurl -s https://example.com/oauth/start\n```\n";
	const result = scanSecrets(note);
	assert.deepEqual(result, { found: false, rules: [] });
});

test("scanSecrets: Bearer token and JSON literal api key are found without leaking the value", () => {
	const bearer = "Authorization: Bearer " + "B".repeat(24);
	const json = '{"api_key": "' + "c".repeat(20) + '"}';
	const ref = '{"api_key": "${DEMO_API_KEY}"}';
	for (const bad of [bearer, json]) {
		const result = scanSecrets(bad);
		assert.equal(result.found, true);
		assert.equal(JSON.stringify(result).includes("B".repeat(24)), false);
		assert.equal(JSON.stringify(result).includes("c".repeat(20)), false);
	}
	assert.equal(scanSecrets(ref).found, false);
});

// R8.5: any non-empty literal value counts, whatever characters or length; only a whole
// `${ENV_VAR}` reference is allowed. An empty assignment must not match the next line.
test("scanSecrets: JSON/TOML/ENV literal values with $, spaces, short values and ${VAR} plus text", () => {
	const literals = [
		'{"client_secret": "p@' + "$$w0rd1234" + '"}',
		'{"api_key": "abc' + '123"}',
		'bot_token = "' + 'sh0rt' + '"',
		'{"access_token": "Basic ' + 'dXNlcjpwYXNz"}',
		'{"api_key": "${DEMO_KEY}' + 'leaked_secret_value"}',
		"api_key='" + "envvalue1" + "'",
	];
	for (const text of literals) {
		const result = scanSecrets(text);
		assert.equal(result.found, true, text);
		assert.deepEqual(result.rules, ["literal-secret"], text);
	}
});

test("scanSecrets: an empty assignment does not match the next line", () => {
	assert.deepEqual(scanSecrets("api_key=\nPUBLIC_SETTING=" + "some_long_value"), { found: false, rules: [] });
	assert.deepEqual(scanSecrets("api_key = ${DEMO_KEY}\n"), { found: false, rules: [] });
	assert.deepEqual(scanSecrets("About access_token:\nauthorization_endpoint"), { found: false, rules: [] });
});

// A runtime-object read assigned to an UPPER_CASE name is code, not a secret (user decision, 2026-11-23):
// only that exact shape skips redact's env rule; literals, fallbacks and other prefixes stay found.
const lit = "Zq8" + "x7Lm2" + "Pw9Rt4Vy6Ns3Kd"; // 22 random-looking chars, built at runtime
const API = "API_" + "KEY";
const TOK = "SESSION_" + "TOKEN";

test("scanSecrets: runtime-object reads assigned to UPPER_CASE names are not secrets", () => {
	for (const code of [
		"const TOKEN = window.__IMPECCABLE_TOKEN__",
		"const API_KEY = process.env.PLANE_API_KEY;",
		"  SESSION_TOKEN: globalThis.cfg.sessionToken,",
		"const SECRET = import.meta.env.VITE_SECRET\r\nconst X = 1",
		"  const TOKEN = window.__IMPECCABLE_TOKEN__\n  const PORT = window.__IMPECCABLE_PORT__",
		`export const ${API} = process.env.${API};\nexport const X = 1`,
		`const cfg = {\n  ${TOK}: globalThis.cfg.sessionToken,\n  PORT: 1,\n}`,
	]) {
		assert.deepEqual(scanSecrets(code), { found: false, rules: [] }, JSON.stringify(code));
	}
});

test("scanSecrets: a 100 KB UPPER_CASE name runs in linear time; a long name with a hint is still exempt or found", (t) => {
	const longName = "TOKEN".repeat(20_000);
	let best = Infinity;
	for (let i = 0; i < 3; i++) {
		const start = performance.now();
		assert.deepEqual(scanSecrets(`const ${longName} x`), { found: false, rules: [] });
		best = Math.min(best, performance.now() - start);
	}
	t.diagnostic(`100 KB name: ${best.toFixed(1)} ms`);
	assert.ok(best < 100, `expected under 100 ms, took ${best.toFixed(1)} ms`);

	const name = "A".repeat(300) + "_TOKEN_" + "B".repeat(100);
	assert.deepEqual(scanSecrets(`const ${name} = window.app.value;`), { found: false, rules: [] });
	assert.deepEqual(scanSecrets(`const ${name} = "${"v".repeat(12)}";`), { found: true, rules: ["redact"] });
});

test("scanSecrets: an env name ending in _FILE or _PATH is clean; a key-shaped value under it is found", () => {
	for (const text of ["OPENAI_API_KEY_FILE=/run/secrets/openai", "GH_TOKEN_PATH=/etc/gh/hosts.yml"]) {
		assert.deepEqual(scanSecrets(text), { found: false, rules: [] }, text);
	}
	assert.deepEqual(scanSecrets("OPENAI_API_KEY" + "=/run/secrets/openai"), { found: true, rules: ["redact"] });
	assert.deepEqual(scanSecrets(`OPENAI_API_KEY_FILE=${fakeSk}`), { found: true, rules: ["api-key"] });
});

// Review FAIL counterexamples (2026-11-23, t26): each was found before the exemption and must stay found.
test("scanSecrets: a value continuing on the next line, a non-line-shaped read, or a token in the chain stays found", () => {
	const probes = [
		// the value continues on the next line or past a CR / U+2028 / U+2029
		`const ${API} = window.cfg\n  || "${lit}"`,
		`const ${API} = window.cfg\n  ?? "${lit}"`,
		`const ${TOK} = window.cfg\n+ "${lit}"`,
		`const ${TOK} = window.cfg\r"${lit}"`,
		`const ${TOK} = window.cfg\u2028"${lit}"`,
		`const ${TOK} = window.cfg\u2029"${lit}"`,
		`const cfg = {\n  ${API}: window.cfg\n    || "${lit}",\n}`,
		`const ${TOK} = window.cfg\n  ? "${lit}"\n  : "dev"`,
		`${API}: window.cfg\n  ${lit}`,
		`${API}: window.cfg,\n    ${lit}`,
		// not a whole declaration / property line
		`${API}=window.cfg;${lit}`,
		`${API}=window.cfg,${lit}`,
		`${API}=window.cfg)${lit}`,
		`${API}=window.cfg}${lit}`,
		"const " + API + " = `p${" + TOK + " = window.cfg}" + lit + "`",
		`const SECRET = (${TOK} = window.cfg, "${lit}")`,
		`const SECRET = (${TOK} = window.cfg) || "${lit}"`,
		"f(" + "ACCESS_KEY = self.__KEY__)",
	];
	for (const code of probes) {
		const res = scanSecrets(code);
		assert.equal(res.found, true, JSON.stringify(code));
		assert.equal(JSON.stringify(res).includes(lit), false);
	}
	// token shapes hidden in the member chain: RULES see the original text
	for (const prefix of ["ghu_", "ghs_", "ghr_"]) {
		assert.deepEqual(scanSecrets(`const ${TOK} = window.${prefix}${"A".repeat(20)}`), { found: true, rules: ["github-token"] });
	}
	const jwt = ["eyJ" + "a".repeat(12), "eyJ" + "b".repeat(12), "c".repeat(12)].join(".");
	assert.deepEqual(scanSecrets(`const ${TOK} = window.${jwt}`), { found: true, rules: ["jwt"] });
});

test("scanSecrets: literals, fallbacks and look-alike prefixes next to the exemption stay found", () => {
	for (const code of [
		`API_TOKEN=${lit}`,
		`const API_TOKEN = "${lit}"`,
		`SECRET_KEY: ${lit}`,
		`const TOKEN = window.x || "${lit}"`,
		`const TOKEN = window.cfg; const API_KEY = ${lit}`,
		"const TOKEN = windowX.something",
		"const TOKEN = mywindow.abcdef",
		'const TOKEN = "window.abc12345"',
		`const TOKEN = window.abcdefgh["${lit}"]`,
		`const TOKEN = process.env.X + "${lit}"`,
		"const TOKEN = window.cfg.load()",
	]) {
		const res = scanSecrets(code);
		assert.equal(res.found, true, JSON.stringify(code));
		assert.equal(JSON.stringify(res).includes(lit), false);
	}
	// RULES run on the original text: a real key shape is found even beside an exempt line.
	assert.deepEqual(scanSecrets(`const TOKEN = window.__T__\nconst k = "${fakeSk}"`), { found: true, rules: ["api-key"] });
});

test("scanFile: an exempt runtime read in a script file is clean, a literal beside it is found", (t) => {
	const dir = tmpDir(t);
	const file = path.join(dir, "live-browser.js");
	fs.writeFileSync(file, "(() => {\n  const TOKEN = window.__IMPECCABLE_TOKEN__\n  const PORT = window.__IMPECCABLE_PORT__\n})()\n");
	assert.deepEqual(scanFile(file), { found: false, rules: [] });
	fs.appendFileSync(file, `const API_TOKEN = "${lit}"\n`);
	assert.equal(scanFile(file).found, true);
});

test("scanFile: reads the whole file and finds a fenced key", (t) => {
	const dir = tmpDir(t);
	const file = path.join(dir, "note.md");
	fs.writeFileSync(file, "# note\n\n```\n" + fakeSk + "\n```\n");
	const result = scanFile(file);
	assert.equal(result.found, true);
	assert.equal(JSON.stringify(result).includes(fakeSk), false);
});

test("scanFile: missing file fails closed as scan-error", (t) => {
	const dir = tmpDir(t);
	const result = scanFile(path.join(dir, "absent.md"));
	assert.deepEqual(result, { found: true, rules: ["scan-error"] });
});

test("scanFile: a file over 10 MB is too-large without being read", (t) => {
	const dir = tmpDir(t);
	const file = path.join(dir, "big.bin");
	fs.writeFileSync(file, "");
	fs.truncateSync(file, 10 * 1024 * 1024 + 1);
	assert.deepEqual(scanFile(file), { found: true, rules: ["too-large"] });
});

test("checkMcpEnvLiterals: literal secret env value is a violation, ${ENV_VAR} passes", () => {
	const literal = JSON.stringify({ mcpServers: { plane: { command: "node", env: { PLANE_API_KEY: "plain-secret-value" } } } });
	const literalResult = checkMcpEnvLiterals(literal);
	assert.equal(literalResult.ok, false);
	assert.deepEqual(literalResult.violations, [{ server: "plane", key: "PLANE_API_KEY" }]);
	assert.equal(JSON.stringify(literalResult).includes("plain-secret-value"), false);

	const ref = JSON.stringify({ mcpServers: { plane: { command: "node", env: { PLANE_API_KEY: "${PLANE_API_KEY}" } } } });
	assert.deepEqual(checkMcpEnvLiterals(ref), { ok: true, violations: [] });

	const plainKey = JSON.stringify({ mcpServers: { plane: { env: { LOG_LEVEL: "debug" } } } });
	assert.equal(checkMcpEnvLiterals(plainKey).ok, true);
});

test("checkMcpEnvLiterals: invalid JSON is not ok", () => {
	const result = checkMcpEnvLiterals('{"mcpServers": ');
	assert.equal(result.ok, false);
	assert.deepEqual(result.violations, [{ server: "<invalid-json>", key: "<invalid-json>" }]);
});

test("checkSymlinkEscape: link to a file outside the repo is returned, a normal file is not", (t) => {
	const base = tmpDir(t);
	const root = path.join(base, "repo");
	const outside = path.join(base, "outside");
	fs.mkdirSync(root);
	fs.mkdirSync(outside);
	fs.writeFileSync(path.join(outside, "auth.json"), "{}");
	fs.writeFileSync(path.join(root, "note.md"), "ok\n");
	try {
		fs.symlinkSync(path.join(outside, "auth.json"), path.join(root, "leak.json"), "file");
	} catch (err) {
		if (err.code === "EPERM" || err.code === "EACCES") {
			t.skip(`symlink not permitted here (${err.code}); macOS CI runs this`);
			return;
		}
		throw err;
	}
	const escaping = checkSymlinkEscape(root, ["leak.json", "note.md"]);
	assert.deepEqual(escaping, ["leak.json"]);
});

// §5.2 R8 fail-closed: a link or path that cannot be resolved must count as escaping.
test("checkSymlinkEscape: dangling symlink and unresolvable escape paths fail closed", (t) => {
	const base = tmpDir(t);
	const root = path.join(base, "repo");
	const outside = path.join(base, "outside");
	fs.mkdirSync(root);
	fs.mkdirSync(outside);
	try {
		fs.symlinkSync(path.join(outside, "missing.json"), path.join(root, "dangling.json"), "file");
		fs.symlinkSync(outside, path.join(root, "outdir"), "dir");
	} catch (err) {
		if (err.code === "EPERM" || err.code === "EACCES") {
			t.skip(`symlink not permitted here (${err.code}); macOS CI runs this`);
			return;
		}
		throw err;
	}
	const escaping = checkSymlinkEscape(root, ["dangling.json", "outdir/missing/secret.json", "../../nonexistent/sub/secret.json", "note-not-created-yet.md"]);
	assert.deepEqual(escaping, ["dangling.json", "outdir/missing/secret.json", "../../nonexistent/sub/secret.json"]);
});

test("validateSafeText: NUL, 40,000-char name and a leading dash are refused without throwing", () => {
	assert.equal(validateSafeText("plain name.md"), true);
	assert.equal(validateSafeText("https://example.com/a?b=1"), true);
	assert.equal(validateSafeText("nul\u0000name"), false);
	assert.equal(validateSafeText("tab\tname"), false);
	assert.equal(validateSafeText("del\u007fname"), false);
	assert.equal(validateSafeText("a".repeat(40000)), false);
	assert.equal(validateSafeText("a".repeat(32767)), true);
	assert.equal(validateSafeText("-r"), false);
});

test("formatBlockReason: path and rule only; an unsafe path is replaced", () => {
	assert.equal(formatBlockReason("global/rules.md", "private-key"), "blocked global/rules.md: private-key");
	const unsafe = formatBlockReason("nul\u0000" + fakeSk, "api-key");
	assert.equal(unsafe.includes(fakeSk), false);
	assert.match(unsafe, /^blocked <unsafe-path>: api-key$/);
});
