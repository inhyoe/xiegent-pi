// Every README language version (README.md, .ko, .ja, .zh-cn) names slash commands in backticks: each must exist (extensions registerCommand or a skill),
// or be a pi built-in. Only a lone `/name` token at the start of a backtick pair counts (not paths/URLs).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// pi built-ins, not registered by this repo.
const BUILTIN = new Set(["reload", "login"]);

function walk(dir, out = []) {
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		if (e.name === "node_modules" || e.name === ".git") continue;
		const p = path.join(dir, e.name);
		if (e.isDirectory()) walk(p, out);
		else if (e.name.endsWith(".ts")) out.push(p);
	}
	return out;
}

/** Commands named in README as `/name ...`: [{ name, line }]. Fenced code blocks are skipped. */
export function readmeCommands(text) {
	const found = [];
	let fenced = false;
	text.split(/\r?\n/).forEach((line, i) => {
		if (/^\s*```/.test(line)) {
			fenced = !fenced;
			return;
		}
		if (fenced) return;
		for (const m of line.matchAll(/`([^`]*)`/g)) {
			const c = /^\/([a-z][a-z0-9-]*(?::[a-z0-9-]+)?)(?:\s|$)/.exec(m[1]);
			if (c) found.push({ name: c[1], line: i + 1 });
		}
	});
	return found;
}

/** Command names a source file registers: string literals, or a const string passed as the first argument. */
export function commandNames(src) {
	const consts = new Map();
	for (const m of src.matchAll(/\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::\s*string\s*)?=\s*(["'])([^"'\r\n]+)\2/g)) consts.set(m[1], m[3]);
	const names = [];
	for (const m of src.matchAll(/\bregisterCommand\(\s*(?:(["'])([^"'\r\n]+)\1|([A-Za-z_$][A-Za-z0-9_$]*))\s*,/g)) {
		const name = m[2] ?? consts.get(m[3]);
		if (name) names.push(name);
	}
	return names;
}

function registered() {
	const names = new Set();
	for (const f of walk(path.join(ROOT, "extensions"))) for (const n of commandNames(fs.readFileSync(f, "utf8"))) names.add(n);
	return names;
}

/** README commands that are neither built-in, registered, nor a skill (skills/<name>, also as /skill:<name>). */
export function missingCommands(cmds, names, skillExists) {
	return cmds.filter(({ name }) => {
		if (BUILTIN.has(name)) return false;
		const skill = name.startsWith("skill:") ? name.slice(6) : name;
		return !names.has(name) && !skillExists(skill);
	});
}

const skillExists = (s) => fs.existsSync(path.join(ROOT, "skills", s, "SKILL.md"));
const fmt = (list) => list.map(({ name, line }) => `/${name} (README.md:${line})`);

test("readmeCommands: counts command tokens, not paths, URLs or fenced examples", () => {
	const md = ["`/a-b x` `/c/Users/x` `/api/x` `/` `/skill:foo`", "```", "`/fenced`", "```"].join("\n");
	assert.deepEqual(readmeCommands(md).map((c) => c.name), ["a-b", "skill:foo"]);
	assert.deepEqual(readmeCommands("```\nx\n```\n`/after` `/My Dir/a b`").map((c) => c.name), ["after"]);
});

test("commandNames: literal and const-string arguments", () => {
	const src = 'const COMMAND = "xiegent-reload";\nexport const G: string = \'gpu\';\npi.registerCommand(COMMAND, {});\npi.registerCommand(G, {});\npi.registerCommand("lit", {});\npi.registerCommand(name, {});';
	assert.deepEqual(commandNames(src), ["xiegent-reload", "gpu", "lit"]);
});

test("missingCommands: const-registered and skill commands pass, unknown fails with name and line", () => {
	const names = registered();
	const cmds = ["colab-gpu", "xiegent-reload", "xiegent-setup", "skill:xiegent-setup", "no-such-cmd"].map((name, i) => ({ name, line: i + 1 }));
	assert.deepEqual(fmt(missingCommands(cmds, names, skillExists)), ["/no-such-cmd (README.md:5)"]);
});

for (const file of ["README.md", "README.ko.md", "README.ja.md", "README.zh-cn.md"]) {
	test(`every ${file} backtick command exists`, () => {
		const names = registered();
		const cmds = readmeCommands(fs.readFileSync(path.join(ROOT, file), "utf8"));
		assert.ok(cmds.length > 0, `${file} names at least one slash command`);
		assert.deepEqual(fmt(missingCommands(cmds, names, skillExists)).map((s) => s.replace("(README.md:", `(${file}:`)), []);
	});
}
