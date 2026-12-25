// scripts/public-check.mjs (spec R6), run as a child process on temporary folders and a temporary git repository.
// Every private-looking value here is assembled at run time, so this file passes the check it tests.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SCRIPT = path.join(repo, "scripts", "public-check.mjs");
const OWNER = ["zq", "owner"].join("");
const TOKEN = "sk-" + "Qx7".repeat(10);
const EMPTY_PRIVATE = JSON.stringify({ literals: [], regex: [] });

function tmp() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "public-check-"));
}

/** A folder holding `files` (relative path -> text or Buffer). */
function folder(files) {
	const dir = tmp();
	for (const [rel, body] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), body);
	}
	return dir;
}

/** Runs the check; the private rule file and allow file are temporary unless given. PATH's node, not process.execPath. */
function run(args, { privateRules = EMPTY_PRIVATE, allow = { sha256: [] }, cwd = repo, env = {} } = {}) {
	const side = tmp();
	const privFile = path.join(side, "private.json");
	if (privateRules !== null) fs.writeFileSync(privFile, privateRules);
	const allowFile = path.join(side, "allow.json");
	fs.writeFileSync(allowFile, typeof allow === "string" ? allow : JSON.stringify(allow));
	const r = spawnSync("node", [SCRIPT, ...args, "--allow", allowFile], {
		cwd,
		encoding: "utf8",
		timeout: 30_000,
		env: { ...process.env, XIEGENT_PUBLIC_CHECK_PRIVATE: privFile, ...env },
	});
	return { code: r.status, out: r.stdout, err: r.stderr };
}

const checkDir = (files, opts, extra = []) => run(["--dir", folder(files), ...extra], opts);

/** git in `dir` with a fixed identity and no signing; asserts success and returns stdout. */
const gitIn = (dir) => (...a) => {
	const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8" });
	assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`);
	return r.stdout.trim();
};

test("allowed test names, example emails, local and documentation IPs and versions pass", () => {
	const r = checkDir({
		"a.md": [
			"C:\\Users\\alice\\x and /home/bob/y and /Users/John/z and C:\\Users\\...\\w",
			"mail a@example.com, git@github.com, n@dataclasses.dataclass, pkg@1.2.3",
			"127.0.0.1 192.168.1.50 203.0.113.9 192.0.2.1 169.254.169.254 10.0.0.1 v1.2.3.4 1.2.3.4.5",
			"a route /users/123 and ${id}/home/settings.json",
		].join("\n"),
	});
	assert.equal(r.code, 0, r.out + r.err);
	assert.equal(r.out, "", "a clean run prints nothing");
});

test("an owner home path fails with its file and line, in every spelling", () => {
	const spellings = [
		`C:\\Users\\${OWNER}\\repo`,
		`C:\\\\Users\\\\${OWNER}\\\\repo`,
		`/home/${OWNER}/repo`,
		`"/Users/${OWNER}/repo"`,
		`c:/users/${OWNER}/repo`,
		`C%3A%5CUsers%5C${OWNER}%5Crepo`,
		`\uFF23\uFF1A\uFF3C\uFF35\uFF53\uFF45\uFF52\uFF53\uFF3C${OWNER}`,
		`<code>/home/${OWNER}/docs</code>`,
	];
	for (const s of spellings) {
		const r = checkDir({ "notes/a.md": `first\r\nsecond\r\n${s}\r\n` });
		assert.equal(r.code, 1, s);
		assert.match(r.out, /^notes\/a\.md:3: home-path$/m, s);
		assert.ok(!r.out.includes(OWNER), `the name leaked: ${r.out}`);
	}
});

test("an email outside the allowed ones fails, and no part of it is printed", () => {
	const email = ["pat.doe", "corpmail.net"].join("@");
	const r = checkDir({ "a.txt": `x\n${email}\n` });
	assert.equal(r.code, 1);
	assert.match(r.out, /^a\.txt:2: email$/m);
	assert.ok(!/pat|corpmail/.test(r.out + r.err), r.out);
});

test("a public IPv4 address fails", () => {
	const r = checkDir({ "a.txt": `dns ${[93, 184, 216, 34].join(".")}\n` });
	assert.equal(r.code, 1);
	assert.equal(r.out, "a.txt:1: ipv4\n", "only the hit line, no summary");
	assert.equal(r.err, "");
	const hashed = checkDir({ "a.txt": `dns ${[93, 184, 216, 34].join(".")}\n` }, {}, ["--print-hashes"]);
	assert.match(hashed.out, /^a\.txt:1: ipv4 [0-9a-f]{64}\n$/);
	const zero = checkDir({ "a.txt": `at ${[0, 1, 2, 3].join(".")}\n` });
	assert.equal(zero.code, 1, "0.0.0.0/8 is none of the allowed ranges");
	assert.match(zero.out, /^a\.txt:1: ipv4$/m);
});

test("the unspecified address and four public resolvers pass exactly; their neighbours and a padded spelling do not", () => {
	const shared = [[0, 0, 0, 0], [8, 8, 8, 8], [8, 8, 4, 4], [1, 1, 1, 1], [1, 0, 0, 1]].map((o) => o.join("."));
	const ok = checkDir({ "a.txt": `${shared.join(" ")} --inspect=${shared[0]}:9229\n` });
	assert.equal(ok.code, 0, ok.out + ok.err);
	for (const near of [[8, 8, 8, 9], [1, 1, 1, 2], [0, 0, 0, 1], [9, 9, 9, 9]]) {
		const r = checkDir({ "a.txt": `dns ${near.join(".")}\n` });
		assert.equal(r.code, 1, near.join("."));
		assert.match(r.out, /^a\.txt:1: ipv4$/m);
	}
	const mixed = checkDir({ "a.txt": `dns ${shared[1]} and ${[93, 184, 216, 34].join(".")}\n` });
	assert.equal(mixed.code, 1, "an allowed address on the line does not clear another one");
	const padded = checkDir({ "a.txt": `dns ${["008", "008", "008", "008"].join(".")}\n` });
	assert.equal(padded.code, 1, "a zero-padded spelling is not the exact shared address");
	assert.match(padded.out, /^a\.txt:1: ipv4$/m);
});

test("a file name holding an email or a token is never printed: every line of that file names it by path hash", () => {
	const email = ["pat.doe", "corpmail.net"].join("@");
	const r = checkDir({ [email]: `x\n${email}\n` });
	assert.equal(r.code, 1, r.out);
	assert.ok(!/pat\.doe|corpmail/.test(r.out + r.err), r.out);
	assert.match(r.out, /^path#[0-9a-f]{12}:0: email$/m);
	assert.match(r.out, /^path#[0-9a-f]{12}:2: email$/m);
	const token = "ghp_" + "Zq9x".repeat(9);
	const t = checkDir({ [`${token}.txt`]: "ok\n" });
	assert.equal(t.code, 1, t.out);
	assert.ok(!t.out.includes("Zq9x"), t.out);
	assert.match(t.out, /^path#[0-9a-f]{12}:0: secret:/m);
	const folder = checkDir({ "plans/memo.md": "ok\n" });
	assert.match(folder.out, /^plans\/memo\.md:0: private-path$/m, "a private folder alone still names the path");
});

test("a one-character home name passes (a regex flag after a home source); a two-character unknown one fails", () => {
	const flag = checkDir({ "a.mjs": "assert.doesNotMatch(t, /fake-win-user|\\/home\\//i, p);\n" });
	assert.equal(flag.code, 0, flag.out + flag.err);
	const two = checkDir({ "a.txt": `/home/${"q"}${"z"}/repo\n` });
	assert.equal(two.code, 1, two.out);
	assert.match(two.out, /^a\.txt:1: home-path$/m);
});

test("every secret-scan rule counts: a literal, an env assignment, a URL password and a private key over several lines", () => {
	const cases = [
		["client_" + 'secret: "sample-value"', "secret:literal-secret"],
		["API_" + "TOKEN=" + "abcd1234efgh", "secret:secret"],
		["https://bob:" + "hunter2pass" + "@example.com/x", "secret:password"],
	];
	for (const [line, rule] of cases) {
		const r = checkDir({ "a.cfg": `x\n${line}\n` });
		assert.equal(r.code, 1, line);
		assert.deepEqual(r.out.split("\n").filter((l) => l.startsWith("a.cfg")), [`a.cfg:2: ${rule}`], `${line}: ${r.out}`);
	}
	const pem = ["-----BEGIN " + "RSA PRIVATE KEY-----", "MIIEow" + "Q".repeat(40), "-----END " + "RSA PRIVATE KEY-----"].join("\n");
	const key = checkDir({ "key.txt": `intro\n${pem}\n` });
	assert.equal(key.code, 1);
	assert.match(key.out, /^key\.txt:2: secret:private-key$/m);
	assert.ok(!key.out.includes("MIIEow"));
	const pemHash = createHash("sha256").update(pem).digest("hex");
	assert.equal(checkDir({ "key.txt": `intro\n${pem}\n` }, { allow: { sha256: [pemHash] } }).code, 0, "the whole key block is the value");
	// Two keys in a row: each whole block is its own value.
	const pem2 = pem.replace("MIIEow", "MIIEpA");
	const pem2Hash = createHash("sha256").update(pem2).digest("hex");
	const two = checkDir({ "key.txt": `intro\n${pem}\n${pem2}\n` });
	assert.deepEqual(two.out.split("\n").filter(Boolean), ["key.txt:2: secret:private-key", "key.txt:5: secret:private-key"]);
	const both = checkDir({ "key.txt": `intro\n${pem}\n${pem2}\n` }, { allow: { sha256: [pemHash, pem2Hash] } });
	assert.equal(both.code, 0, both.out);
	// A CRLF key is hashed as it is: its own sha256 passes, the LF one does not.
	const crlf = pem.replace(/\n/g, "\r\n");
	const crlfHash = createHash("sha256").update(crlf).digest("hex");
	assert.equal(checkDir({ "key.txt": `intro\r\n${crlf}\r\n` }, { allow: { sha256: [crlfHash] } }).code, 0);
	assert.equal(checkDir({ "key.txt": `intro\r\n${crlf}\r\n` }, { allow: { sha256: [pemHash] } }).code, 1);
});

test("each rule's bounds come from the original text: an inner token does not cut the outer match, a bearer spans a line break", () => {
	const token = "sk-" + "A".repeat(20);
	const first = `${"api_"}key="p:${token}/alpha"`;
	const printed = checkDir({ "a.cfg": `${first}\n` }, {}, ["--print-hashes"]);
	const hashes = [...printed.out.matchAll(/ ([0-9a-f]{64})$/gm)].map((m) => m[1]);
	assert.ok(hashes.includes(createHash("sha256").update(first).digest("hex")), `the whole literal is a value: ${printed.out}`);
	assert.equal(checkDir({ "a.cfg": `${first}\n` }, { allow: { sha256: hashes } }).code, 0);
	const other = checkDir({ "a.cfg": `${"api_"}key="p:${token}/apple"\n` }, { allow: { sha256: hashes } });
	assert.equal(other.code, 1, other.out);
	assert.match(other.out, /^a\.cfg:1: secret:literal-secret$/m);
	const bearer = checkDir({ "a.cfg": `auth: Bearer\n${"Zq9".repeat(8)}\n` });
	assert.equal(bearer.code, 1);
	assert.match(bearer.out, /^a\.cfg:1: secret:token$/m);
});

test("an env assignment, a bearer token and a URL password hash their whole match, label included", () => {
	const cases = [
		["API_" + "TOKEN=abcd1234efgh", "OTHER_" + "TOKEN=abcd1234efgh", "API_" + "TOKEN=abcd1234efgh"],
		["auth: Bearer " + "Zq9".repeat(8), "auth: bearer  " + "Zq9".repeat(8), "Bearer " + "Zq9".repeat(8)],
		["https://bob:" + "hunter2pass" + "@example.com/x", "https://eve:" + "hunter2pass" + "@example.com/x", "://bob:" + "hunter2pass" + "@"],
	];
	for (const [line, other, match] of cases) {
		const hash = createHash("sha256").update(match).digest("hex");
		const printed = checkDir({ "a.cfg": `${line}\n` }, {}, ["--print-hashes"]);
		assert.match(printed.out, new RegExp(`^a\\.cfg:1: secret:[a-z]+ ${hash}$`, "m"), `${line}: ${printed.out}`);
		assert.equal(checkDir({ "a.cfg": `${line}\n` }, { allow: { sha256: [hash] } }).code, 0, line);
		assert.equal(checkDir({ "a.cfg": `${other}\n` }, { allow: { sha256: [hash] } }).code, 1, other);
	}
});

test("a secret is allowed only by the sha256 of the whole range its rule matches, which --print-hashes shows", () => {
	const line = "client_" + 'secret: "sample-value"';
	const first = checkDir({ "a.cfg": `${line}\n` }, {}, ["--print-hashes"]);
	const hash = /^a\.cfg:1: secret:literal-secret ([0-9a-f]{64})$/m.exec(first.out)?.[1];
	assert.equal(hash, createHash("sha256").update(line).digest("hex"));
	assert.equal(checkDir({ "a.cfg": `${line}\n` }, { allow: { sha256: [hash] } }).code, 0);
	assert.equal(checkDir({ "a.cfg": "client_" + 'secret: "other-value"\n' }, { allow: { sha256: [hash] } }).code, 1);
	// An allowed value does not let another secret on the same line through.
	const both = checkDir({ "a.cfg": `${"access_" + 'token: "alpha", '}${line}\n` }, { allow: { sha256: [hash] } });
	assert.equal(both.code, 1, both.out);
	assert.deepEqual(both.out.split("\n").filter((l) => l.includes("secret:")), ["a.cfg:1: secret:literal-secret"]);
	// The whole match, not the shortest piece that still matches: allowing api_key=alpha does not allow api_key=apple.
	const alpha = createHash("sha256").update("api_" + "key=alpha").digest("hex");
	assert.equal(checkDir({ "a.cfg": "api_" + "key=alpha\n" }, { allow: { sha256: [alpha] } }).code, 0);
	const apple = checkDir({ "a.cfg": "api_" + "key=apple\n" }, { allow: { sha256: [alpha] } });
	assert.equal(apple.code, 1, apple.out);
	assert.match(apple.out, /^a\.cfg:1: secret:literal-secret$/m);
});

test("a path a private rule matches is printed as path#<sha256>, and a regex timeout names no file", () => {
	const sha12 = (s) => createHash("sha256").update(s).digest("hex").slice(0, 12);
	const rules = JSON.stringify({ literals: [], regex: ["acct-\\d+"] });
	const r = checkDir({ "notes/acct-4242.md": "ok\n" }, { privateRules: rules });
	assert.equal(r.code, 1);
	assert.match(r.out, new RegExp(`^path#${sha12("notes/acct-4242.md")}:0: private-regex$`, "m"));
	assert.ok(!/acct|4242/.test(r.out + r.err), r.out + r.err);
	// Overlapping private values: neither the shorter nor the longer one is printed.
	const ops = checkDir({ "ops/atlas/file.md": "ok\n" }, { privateRules: JSON.stringify({ literals: ["ops", "ops/atlas"], regex: [] }) });
	assert.equal(ops.code, 1);
	assert.match(ops.out, new RegExp(`^path#${sha12("ops/atlas/file.md")}:0: private-literal$`, "m"));
	assert.ok(!/ops|atlas/i.test(ops.out + ops.err), ops.out + ops.err);
	const slow = checkDir({ "acct-4242.md": `${"a".repeat(40)}!\n` }, { privateRules: JSON.stringify({ literals: [], regex: ["^(a+)+$", "acct-\\d+"] }) });
	assert.equal(slow.code, 2);
	assert.ok(!(slow.out + slow.err).includes("4242"), slow.err);
});

test("a secret token fails unless its sha256 is in the allow file, and is never printed", () => {
	const files = { "cfg.env": `key ${TOKEN}\n` };
	const r = checkDir(files);
	assert.equal(r.code, 1);
	assert.match(r.out, /^cfg\.env:1: secret:api-key$/m);
	assert.ok(!r.out.includes(TOKEN) && !r.err.includes(TOKEN));
	const sha256 = createHash("sha256").update(TOKEN).digest("hex");
	assert.equal(checkDir(files, { allow: { sha256: [sha256] } }).code, 0);
});

test("a path under docs/specs, plans, bench or private-overlay-out fails; a binary file's printable runs are read", () => {
	const r = checkDir({ "docs/specs/a.md": "ok\n", "Plans/b.md": "ok\n", "bench/c.bin": Buffer.concat([Buffer.from([0, 1]), Buffer.from(`C:\\Users\\${OWNER}`)]), "docs/d.md": "ok\n" });
	assert.equal(r.code, 1);
	assert.match(r.out, /^docs\/specs\/a\.md:0: private-path$/m);
	assert.match(r.out, /^Plans\/b\.md:0: private-path$/m);
	assert.match(r.out, /^bench\/c\.bin:0: private-path$/m);
	assert.match(r.out, /^bench\/c\.bin:1: home-path$/m);
	assert.doesNotMatch(r.out, /docs\/d\.md/);
	const clean = checkDir({ "x.bin": Buffer.from([0, 1, 2, 0x89, 0x50, 0x4e, 0x47, 0, 255]) });
	assert.equal(clean.code, 0, clean.out);
});

test("UTF-16 text, with or without a byte order mark, is decoded and checked", () => {
	const line = `cd C:\\Users\\${OWNER}\\repo\r\n`;
	const le = checkDir({ "a.txt": Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(line, "utf16le")]) });
	assert.equal(le.code, 1, le.out);
	assert.match(le.out, /^a\.txt:1: home-path$/m);
	const be = checkDir({ "a.txt": Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(line, "utf16le").swap16()]) });
	assert.match(be.out, /^a\.txt:1: home-path$/m);
	const bare = checkDir({ "a.txt": Buffer.from(line, "utf16le") });
	assert.equal(bare.code, 1, bare.out);
	assert.match(bare.out, /^a\.txt:\d+: home-path$/m);
	assert.ok(!(le.out + be.out + bare.out).includes(OWNER));
});

test("Git Bash, WSL and WSL-share home spellings fail; a one-letter folder outside them does not", () => {
	for (const s of [`cd /c/Users/${OWNER}/repo`, `/mnt/c/Users/${OWNER}/x`, `\\\\wsl$\\Ubuntu\\home\\${OWNER}\\x`, `\\\\wsl.localhost\\Ubuntu\\home\\${OWNER}`, `/mnt/d/home/${OWNER}`]) {
		const r = checkDir({ "a.sh": `${s}\n` });
		assert.equal(r.code, 1, s);
		assert.match(r.out, /^a\.sh:1: home-path$/m, s);
	}
	const ok = checkDir({ "a.sh": "cd /c/Users/fake-win-user/repo && ls /mnt/c/Users/u\nsee example.com/v/users/123\n[ -e /home/oai ]\n" });
	assert.equal(ok.code, 0, ok.out);
});

test("an address after user@ or host- fails; a public IPv6 fails, documentation, link-local and resolver ones pass", () => {
	const pub = [93, 184, 216, 34].join(".");
	for (const s of [`ssh opc@${pub}`, `host-${pub}`]) {
		const r = checkDir({ "a.txt": `${s}\n` });
		assert.equal(r.code, 1, s);
		assert.match(r.out, /^a\.txt:1: ipv4$/m, s);
	}
	const v6 = ["2a01", "4f8", "c17", "b8f", "", "2"].join(":");
	const six = checkDir({ "a.txt": `server ${v6}\n` });
	assert.equal(six.code, 1, six.out);
	assert.match(six.out, /^a\.txt:1: ipv6$/m);
	assert.ok(!six.out.includes("2a01"));
	const dot = checkDir({ "a.txt": `Address: ${v6}.\nSee ${v6}, then.\n` });
	assert.equal(dot.code, 1, dot.out);
	assert.match(dot.out, /^a\.txt:1: ipv6$/m, "a sentence's closing dot does not hide it");
	assert.match(dot.out, /^a\.txt:2: ipv6$/m);
	const fine = checkDir({ "a.txt": `${["2001", "db8", "", "1"].join(":")} ${["fe80", "", "1"].join(":")} ::1 ${["2001", "4860", "4860", "", "8888"].join(":")} a::b 12:30:45\n` });
	assert.equal(fine.code, 0, fine.out);
});

test("private literals and regexes fail; without a private rule file only those are skipped, with a notice", () => {
	const files = { "a.md": "see Hidden-Repo-Name and acct-4242\n" };
	const r = checkDir(files, { privateRules: JSON.stringify({ literals: ["hidden-repo-name"], regex: ["acct-\\d+"] }) });
	assert.equal(r.code, 1);
	assert.match(r.out, /^a\.md:1: private-literal$/m);
	assert.match(r.out, /^a\.md:1: private-regex$/m);
	assert.ok(!/hidden|4242/i.test(r.out + r.err), r.out);
	const home = tmp();
	const none = checkDir(files, { privateRules: null, env: { HOME: home, USERPROFILE: home } });
	assert.equal(none.code, 0, none.out + none.err);
	assert.match(none.err, /no private rule file, private rules skipped/);
});

test("a broken allow file, a broken private file or an invalid regex exits 2", () => {
	const files = { "a.md": "ok\n" };
	assert.equal(checkDir(files, { allow: "{not json" }).code, 2);
	assert.equal(checkDir(files, { allow: { sha256: ["abc"] } }).code, 2);
	assert.equal(checkDir(files, { privateRules: "[" }).code, 2);
	assert.equal(checkDir(files, { privateRules: JSON.stringify({ literals: "x", regex: [] }) }).code, 2);
	assert.equal(checkDir(files, { privateRules: JSON.stringify({ literals: [], regex: ["("] }) }).code, 2);
});

test("a catastrophically backtracking private regex exits 2 instead of hanging", () => {
	const r = checkDir({ "a.md": `${"a".repeat(40)}!\n` }, { privateRules: JSON.stringify({ literals: [], regex: ["^(a+)+$"] }) });
	assert.equal(r.code, 2, r.out + r.err);
	assert.match(r.err, /ran over/);
});

test("a line over 1 MiB is reported, not scanned", () => {
	const r = checkDir({ "big.txt": `ok\n${"x".repeat(1024 * 1024 + 1)}\n` });
	assert.equal(r.code, 1);
	assert.match(r.out, /^big\.txt:2: line-too-long/m);
});

test("a symbolic link is not followed out of the folder", (t) => {
	const outside = folder({ "leak.md": `${["leak", "corpmail.net"].join("@")}\n` });
	const dir = folder({ "a.md": "ok\n" });
	try {
		fs.symlinkSync(outside, path.join(dir, "link"), process.platform === "win32" ? "junction" : "dir");
	} catch {
		return t.skip("cannot create a symbolic link here");
	}
	const r = run(["--dir", dir]);
	assert.doesNotMatch(r.out, /email|leak\.md/);
});

test("a --dir that is itself a symbolic link exits 2 without reading the tree it points to", (t) => {
	const outside = folder({ "leak.md": `${["leak", "corpmail.net"].join("@")}\n` });
	const link = path.join(tmp(), "link");
	try {
		fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
	} catch {
		return t.skip("cannot create a symbolic link here");
	}
	const r = run(["--dir", link]);
	assert.equal(r.code, 2);
	assert.doesNotMatch(r.out + r.err, /leak|corpmail/);
});

test("without --dir the objects a push sends are checked too, and an object that cannot be read exits 2", () => {
	const dir = folder({ "tracked.md": `/home/${OWNER}/a\n` });
	const file = path.join(dir, "tracked.md");
	const git = (...a) => {
		const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8" });
		assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`);
		return r.stdout.trim();
	};
	git("init", "-q");
	git("add", "tracked.md");
	git("commit", "-qm", "a");
	const blob = git("rev-parse", "HEAD:tracked.md");
	const objectHit = new RegExp(`^tracked\\.md@${blob.slice(0, 7)}:1: home-path$`, "m");
	// Cleaned in the working tree only: the commit still holds the path.
	fs.writeFileSync(file, "clean\n");
	const edited = run([], { cwd: dir });
	assert.equal(edited.code, 1, edited.out + edited.err);
	assert.match(edited.out, objectHit);
	// Deleted in the working tree: not a read error to skip.
	fs.rmSync(file);
	assert.match(run([], { cwd: dir }).out, objectHit);
	// Cleaned by a later commit that is not pushed yet: the history still sends the old object.
	fs.writeFileSync(file, "clean\n");
	git("commit", "-qam", "b");
	const history = run([], { cwd: dir });
	assert.equal(history.code, 1, history.out + history.err);
	assert.match(history.out, objectHit);
	const obj = path.join(dir, ".git", "objects", blob.slice(0, 2), blob.slice(2));
	fs.chmodSync(obj, 0o666);
	fs.rmSync(obj);
	const missing = run([], { cwd: dir });
	assert.equal(missing.code, 2, missing.out + missing.err);
});

test("a working-tree file whose line breaks differ from the committed object does not stand in for it", () => {
	const pem = ["-----BEGIN " + "EC PRIVATE KEY-----", "MHcCAQ" + "Z".repeat(40), "-----END " + "EC PRIVATE KEY-----"];
	const dir = folder({ "key.txt": `${pem.join("\n")}\n` });
	const git = gitIn(dir);
	git("init", "-q");
	git("add", "key.txt");
	git("commit", "-qm", "a");
	const blob = git("rev-parse", "HEAD:key.txt");
	fs.writeFileSync(path.join(dir, "key.txt"), `${pem.join("\r\n")}\r\n`);
	const crlfHash = createHash("sha256").update(pem.join("\r\n")).digest("hex");
	const r = run([], { cwd: dir, allow: { sha256: [crlfHash] } });
	assert.equal(r.code, 1, r.out + r.err);
	assert.deepEqual(r.out.split("\n").filter(Boolean), [`key.txt@${blob.slice(0, 7)}:1: secret:private-key`]);
});

test("without --dir the history checked is what origin lacks, and --ci checks the tree only", () => {
	const dir = folder({ "notes.md": `/home/${OWNER}/a\n` });
	const git = gitIn(dir);
	git("init", "-q");
	git("add", "notes.md");
	git("commit", "-qm", "a");
	fs.writeFileSync(path.join(dir, "notes.md"), "clean\n");
	git("commit", "-qam", "b");
	const before = run([], { cwd: dir });
	assert.equal(before.code, 1, before.out + before.err);
	assert.match(before.out, /^notes\.md@[0-9a-f]{7}:1: home-path$/m);
	const ci = run(["--ci"], { cwd: dir });
	assert.equal(ci.code, 0, ci.out + ci.err);
	const remote = (name) => {
		const bare = tmp();
		git("init", "--bare", "-q", bare);
		git("remote", "add", name, bare);
		git("push", "-q", name, "HEAD:refs/heads/main");
	};
	remote("mirror");
	assert.equal(run([], { cwd: dir }).code, 1, "another remote holding the history is not origin");
	remote("origin");
	const after = run([], { cwd: dir });
	assert.equal(after.code, 0, after.out + after.err);
});

test("a path that a later commit renames without changing the text is still named by the history check", () => {
	const dir = folder({ "plans/memo.md": "memo\n" });
	const git = gitIn(dir);
	git("init", "-q");
	git("add", ".");
	git("commit", "-qm", "a");
	fs.mkdirSync(path.join(dir, "docs"));
	git("mv", "plans/memo.md", "docs/memo.md");
	git("commit", "-qm", "b");
	const r = run([], { cwd: dir });
	assert.equal(r.code, 1, r.out + r.err);
	assert.match(r.out, /^plans\/memo\.md@[0-9a-f]{7}:0: private-path$/m);
});

test("without --dir it checks the files git tracks, not untracked ones", () => {
	const dir = folder({ "tracked.md": `/home/${OWNER}/a\n`, "untracked.md": `/home/${OWNER}/b\n` });
	const git = (...a) => assert.equal(spawnSync("git", a, { cwd: dir }).status, 0, `git ${a.join(" ")}`);
	git("init", "-q");
	git("add", "tracked.md");
	const r = run([], { cwd: dir });
	assert.equal(r.code, 1, r.out + r.err);
	assert.match(r.out, /^tracked\.md:1: home-path$/m);
	assert.doesNotMatch(r.out, /untracked/);
});
