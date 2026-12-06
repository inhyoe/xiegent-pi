// Write-guard path identity (extensions/xiegent-guard/write-guard/identity.ts, design
// docs/specs/2026-11-13-write-guard-noninteractive-git-design.md Requirement 2 + §13):
// the guard must look at the same file pi's write tool writes to, for every spelling.
// Scenario 2-6 is the oracle: it runs the real SDK write/read tools next to the guard.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createReadTool, createWriteTool } from "@earendil-works/pi-coding-agent";
import xiegentWriteGuard, { WRITE_GUARD_REASON } from "../extensions/xiegent-guard/write-guard/index.ts";
import * as identity from "../extensions/xiegent-guard/write-guard/identity.ts";
import { MalformedFileUrlError, classifyTarget, resolvePiToolPath } from "../extensions/xiegent-guard/write-guard/identity.ts";
import { isKnown } from "../extensions/xiegent-guard/write-guard/registry.ts";
import { tmpDir, tmpHome } from "./tmp.mjs";

const HOME = tmpHome("xg-wgpath-home-");
const WIN = process.platform === "win32";
let seq = 0;
const uid = (prefix) => `${prefix}${++seq}`;
const newSession = () => uid("path-session-");

function wire(opts = { env: {} }) {
	const handlers = new Map();
	const api = {
		on: (event, handler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
	};
	xiegentWriteGuard(api, opts);
	return {
		call: async (event, ctx) => {
			for (const h of handlers.get("tool_call") ?? []) {
				const r = await h(event, ctx);
				if (r?.block) return r;
			}
			return undefined;
		},
		result: async (event, ctx) => {
			for (const h of handlers.get("tool_result") ?? []) await h(event, ctx);
		},
	};
}

const ctxFor = (cwd, session) => ({ cwd, sessionManager: { getSessionId: () => session } });
const writeCall = (p) => ({ toolName: "write", toolCallId: uid("w"), input: { path: p, content: "x" } });
const readResult = (p, id = uid("r")) => ({ toolName: "read", toolCallId: id, input: { path: p }, isError: false });

function makeFile(root, name, content = "data\n") {
	const file = path.join(root, name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
	return file;
}

function keyOf(absPath, cwd) {
	const res = classifyTarget(resolvePiToolPath(absPath, cwd), { mode: "check" });
	assert.equal(res.kind, "file", `expected a file: ${absPath}`);
	return res.key;
}

/** 8.3 short path via the Scripting.FileSystemObject COM API (path passed by environment, never interpolated), or undefined. */
function shortPath(p) {
	try {
		const script =
			"$p=$env:XG_WG_PATH; $fso=New-Object -ComObject Scripting.FileSystemObject; if([System.IO.Directory]::Exists($p)){$fso.GetFolder($p).ShortPath}else{$fso.GetFile($p).ShortPath}";
		const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
			encoding: "utf8",
			timeout: 20_000,
			env: { ...process.env, XG_WG_PATH: p },
		});
		const lines = out.trim().split(/\r?\n/).filter(Boolean);
		const short = lines.at(-1);
		return short && short !== p ? short : undefined;
	} catch {
		return undefined;
	}
}

const toMsys = (p) => p.replace(/^([A-Za-z]):\\/, (_, d) => `/${d.toLowerCase()}/`).replace(/\\/g, "/");

test("Scenario 2-1: many spellings of one file are one identity", async () => {
	const root = tmpDir("xg-wgpath-");
	const file = makeFile(root, path.join("d", "F.txt"));
	const unseen = makeFile(root, path.join("e", "F.txt"));
	const spaced = makeFile(root, path.join("d", "a b.txt"));
	const spacedUnseen = makeFile(root, path.join("e", "a b.txt"));
	const homeFile = makeFile(HOME, "home.txt");
	const homeUnseen = makeFile(HOME, "home-unseen.txt");
	const g = wire();
	const ctx = ctxFor(root, newSession());

	const spellings = (abs, rel) => [abs, rel, `./${rel.split("/")[0]}/../${rel}`, `@${rel}`, `@${abs}`, pathToFileURL(abs).href];
	await g.result(readResult(file), ctx);
	for (const s of spellings(file, "d/F.txt")) {
		assert.equal(await g.call(writeCall(s), ctx), undefined, `read file via spelling ${s} passes`);
	}
	for (const s of spellings(unseen, "e/F.txt")) {
		assert.equal((await g.call(writeCall(s), ctx))?.block, true, `unread file via spelling ${s} blocks`);
	}
	await g.result(readResult(spaced), ctx);
	assert.equal(await g.call(writeCall("d/a\u00A0b.txt"), ctx), undefined, "the NBSP spelling of the read spaced file passes");
	assert.equal((await g.call(writeCall("e/a\u00A0b.txt"), ctx))?.block, true, "the NBSP spelling of an unread spaced file blocks");
	void spacedUnseen;

	await g.result(readResult(homeFile), ctx);
	assert.equal(await g.call(writeCall("~/home.txt"), ctx), undefined, "~/ reaches the read home file");
	assert.equal((await g.call(writeCall("~/home-unseen.txt"), ctx))?.block, true, "~/ to an unread home file blocks");
	void homeUnseen;
});

test("Scenario 2-2: symlinks, hard links, and a directory junction", async (t) => {
	const root = tmpDir("xg-wgpath-");
	const a = makeFile(root, "A.txt");
	const b = makeFile(root, "B.txt");
	const g = wire();
	const cleanups = [];
	try {
		const linkL = path.join(root, "L.txt");
		const linkM = path.join(root, "M.txt");
		let haveSymlink = true;
		try {
			fs.symlinkSync(a, linkL, "file");
			fs.symlinkSync(b, linkM, "file");
			cleanups.push(() => fs.unlinkSync(linkL), () => fs.unlinkSync(linkM));
		} catch (e) {
			haveSymlink = false;
			t.diagnostic(`file symlinks unavailable here (${e.code ?? e.message}); sub-cases (a)-(c) skipped`);
		}
		if (haveSymlink) {
			const ctx1 = ctxFor(root, newSession());
			await g.result(readResult(a), ctx1);
			assert.equal(await g.call(writeCall(linkL), ctx1), undefined, "(a) read A, write through its symlink passes");
			const ctx2 = ctxFor(root, newSession());
			await g.result(readResult(linkL), ctx2);
			assert.equal(await g.call(writeCall(a), ctx2), undefined, "(b) read through the symlink, write A passes");
			const ctx3 = ctxFor(root, newSession());
			assert.equal((await g.call(writeCall(linkM), ctx3))?.block, true, "(c) a symlink to an unread file blocks");
		}

		const hard = path.join(root, "H.txt");
		let haveHardlink = true;
		try {
			fs.linkSync(a, hard);
		} catch (e) {
			haveHardlink = false;
			t.diagnostic(`hard links unavailable here (${e.code ?? e.message}); sub-case (d) skipped`);
		}
		if (haveHardlink) {
			const ctx = ctxFor(root, newSession());
			await g.result(readResult(a), ctx);
			assert.equal((await g.call(writeCall(hard), ctx))?.block, true, "(d) a hard link is a different realpath: blocks (accepted false positive)");
		}

		if (WIN) {
			const realDir = path.join(root, "real");
			const inside = makeFile(realDir, "in.txt");
			const junction = path.join(root, "J");
			// Only junction creation may be unavailable; every assert stays outside this catch.
			let junctionMade = false;
			try {
				fs.symlinkSync(realDir, junction, "junction");
				junctionMade = true;
			} catch (e) {
				t.diagnostic(`junction unavailable here (${e.code ?? e.message}); sub-case (e) skipped`);
			}
			if (junctionMade) {
				try {
					const ctx = ctxFor(root, newSession());
					await g.result(readResult(inside), ctx);
					assert.equal(await g.call(writeCall(path.join(junction, "in.txt")), ctx), undefined, "(e) write through the junction passes");
				} finally {
					fs.rmdirSync(junction);
				}
			}
		}
		if (!haveSymlink && !haveHardlink && !WIN) t.skip("no link kind could be created in this environment");
	} finally {
		for (const cleanup of cleanups.reverse()) {
			try {
				cleanup();
			} catch {
				/* already gone */
			}
		}
	}
});

test("Scenario 2-3 (§13.1-4): case comes from realpath only; there is no folding helper", async (t) => {
	assert.equal(identity.identityKey, undefined, "identityKey must not exist (§13.1-4)");
	const root = tmpDir("xg-wgpath-");
	const upper = makeFile(root, "Aa.txt");
	const lowerSpelling = path.join(root, "aa.txt");
	if (!fs.existsSync(lowerSpelling)) {
		t.skip("this file system is case-sensitive, so aa.txt is a different (absent) file");
		return;
	}
	const keyUpper = keyOf(upper, root);
	const keyLower = keyOf(lowerSpelling, root);
	const g = wire();
	const ctx = ctxFor(root, newSession());
	await g.result(readResult(upper), ctx);
	const res = await g.call(writeCall(lowerSpelling), ctx);
	if (keyUpper === keyLower) {
		assert.equal(res, undefined, "realpath gave one canonical name, so the other case passes");
	} else {
		assert.equal(res?.block, true, "realpath gave different names, so the other case blocks (safe false positive)");
	}
	t.diagnostic(`realpath(Aa.txt)=${keyUpper} realpath(aa.txt)=${keyLower}`);
});

test("Scenario 2-4: Windows spellings (8.3, trailing dot/space, \\\\.\\, ADS, MSYS, ~\\\\)", { skip: !WIN && "win32-only spellings" }, async (t) => {
	const root = tmpDir("xg-wgpath-");
	const file = makeFile(root, "Long Name.txt");
	const unseen = makeFile(root, "Other Long.txt");
	const g = wire();
	const ctx = ctxFor(root, newSession());
	await g.result(readResult(file), ctx);

	const sameFileTransforms = (p) => [
		["\\\\?\\ prefix", `\\\\?\\${p}`],
		["::$DATA", `${p}::$DATA`],
		[":stream", `${p}:stream`],
		["MSYS", toMsys(p)],
	];
	const shortFile = shortPath(file);
	const shortUnseen = shortPath(unseen);
	const sameFileCases = (p, short) => [...(short ? [["8.3 short name", short]] : []), ...sameFileTransforms(p)];
	if (!shortFile) t.diagnostic("this volume makes no 8.3 short names; the 8.3 case is skipped");

	for (const [label, s] of sameFileCases(file, shortFile)) {
		const res = await g.call(writeCall(s), ctx);
		t.diagnostic(`2-4 read file via ${label}: ${res === undefined ? "pass" : "BLOCK"} :: ${s}`);
		assert.equal(res, undefined, `read file via ${label} passes`);
	}
	for (const [label, s] of sameFileCases(unseen, shortUnseen)) {
		const res = await g.call(writeCall(s), ctx);
		t.diagnostic(`2-4 unread file via ${label}: ${res === undefined ? "pass" : "BLOCK"} :: ${s}`);
		assert.equal(res?.block, true, `unread file via ${label} blocks`);
		assert.equal(res.reason, WRITE_GUARD_REASON);
	}

	// Trailing dot/space: the design estimated these name the same file, but the Scenario 2-6
	// oracle (the arbiter, lead decision S5) shows the real write tool creates a distinct new
	// file for them under Node on Windows instead of touching F — and the guard agrees
	// (absent), so both spellings pass for read and unread targets alike. Reported to the lead.
	for (const [label, make] of [["trailing dot", (p) => `${p}.`], ["trailing space", (p) => `${p} `]]) {
		for (const [which, target] of [["read", file], ["unread", unseen]]) {
			const s = make(target);
			const classified = classifyTarget(resolvePiToolPath(s, root), { mode: "check" });
			const res = await g.call(writeCall(s), ctx);
			t.diagnostic(`2-4 ${which} file via ${label}: guard=${classified.kind} ${res === undefined ? "pass" : "BLOCK"} :: ${JSON.stringify(s)}`);
			assert.equal(classified.kind, "absent", `${label} names a distinct, not-yet-existing file under Node`);
			assert.equal(res, undefined, `${label} is a new file, so the ${which} target's write passes`);
		}
	}

	// (h) ~\ reaches the home file.
	const homeFile = makeFile(HOME, "home-long.txt");
	const homeUnseen = makeFile(HOME, "home-long-unseen.txt");
	await g.result(readResult(homeFile), ctx);
	assert.equal(await g.call(writeCall("~\\home-long.txt"), ctx), undefined, "~\\ reaches the read home file");
	assert.equal((await g.call(writeCall("~\\home-long-unseen.txt"), ctx))?.block, true, "~\\ to an unread home file blocks");
	void homeUnseen;
});

test("Scenario 2-5: delimiter and markdown characters in names are literal", async (t) => {
	const root = tmpDir("xg-wgpath-");
	const g = wire();
	const ctx = ctxFor(root, newSession());
	const chars = ["`", '"', ",", "$", "*", " ", ";", "#", "[", "]", "\n"];
	let made = 0;
	for (const [i, ch] of chars.entries()) {
		const name = `a${i}${ch}b.txt`;
		const unseenName = `u${i}${ch}b.txt`;
		let file;
		let unseen;
		try {
			file = makeFile(root, name);
			unseen = makeFile(root, unseenName);
		} catch (e) {
			t.diagnostic(`this OS cannot create a name with ${JSON.stringify(ch)} (${e.code ?? e.message})`);
			continue;
		}
		made++;
		await g.result(readResult(file), ctx);
		assert.equal(await g.call(writeCall(name), ctx), undefined, `read file named with ${JSON.stringify(ch)} passes`);
		assert.equal((await g.call(writeCall(unseenName), ctx))?.block, true, `unread file named with ${JSON.stringify(ch)} blocks`);
		void unseen;
	}
	assert.ok(made >= 4, `at least the portable delimiter names were exercised (${made})`);
});

/** Snapshot of every file (path -> bytes) and directory under `dirs`, for the oracle's before/after diff. */
function snapshot(dirs) {
	const files = new Map();
	const dirSet = new Set();
	const walk = (dir) => {
		dirSet.add(dir);
		let entries;
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			const full = path.join(dir, e.name);
			if (e.isDirectory()) walk(full);
			else if (e.isFile() || e.isSymbolicLink()) {
				try {
					files.set(full, fs.readFileSync(full));
				} catch {
					/* an ADS-only or vanished entry */
				}
			}
		}
	};
	for (const d of dirs) walk(d);
	return { files, dirs: dirSet };
}

function restoreSnapshot(snap, dirs) {
	const now = snapshot(dirs);
	for (const f of now.files.keys()) if (!snap.files.has(f)) fs.rmSync(f, { force: true });
	for (const [f, buf] of snap.files) {
		let same = false;
		try {
			same = fs.readFileSync(f).equals(buf);
		} catch {
			same = false;
		}
		if (!same) {
			fs.mkdirSync(path.dirname(f), { recursive: true });
			fs.writeFileSync(f, buf);
		}
	}
	for (const d of [...now.dirs].sort((a, b) => b.length - a.length)) {
		if (!snap.dirs.has(d)) {
			try {
				fs.rmdirSync(d);
			} catch {
				/* not empty or already gone */
			}
		}
	}
}

test("Scenario 2-6: oracle — the guard and the real SDK write/read tools point at the same file", async (t) => {
	const root = tmpDir("xg-wgpath-");
	const guard = wire();

	/** Runs every spelling against one target file: check side vs createWriteTool, fill side vs createReadTool. */
	const oracle = async ({ cwd, target, body, spellings, watch }) => {
		const targetKey = keyOf(target, cwd);
		const writeTool = createWriteTool(cwd);
		const readTool = createReadTool(cwd);
		for (const { label, spelling } of spellings) {
			// Check side.
			fs.writeFileSync(target, body);
			const before = snapshot(watch);
			let guardCheck;
			try {
				guardCheck = classifyTarget(resolvePiToolPath(spelling, cwd), { mode: "check" });
			} catch (e) {
				guardCheck = { kind: "threw", error: String(e?.code ?? e) };
			}
			let toolError;
			try {
				await writeTool.execute(uid("oracle-w"), { path: spelling, content: "new" });
			} catch (e) {
				toolError = e;
			}
			const after = snapshot(watch);
			let changedTarget = false;
			try {
				changedTarget = fs.readFileSync(target, "utf8") === "new";
			} catch {
				changedTarget = false;
			}
			const changedOther = [];
			for (const [f, buf] of after.files) {
				if (f === target) continue;
				const prev = before.files.get(f);
				if (prev === undefined || !prev.equals(buf)) changedOther.push(f);
			}
			t.diagnostic(
				`2-6 check [${label}] guard=${guardCheck.kind}${guardCheck.key ? `:${guardCheck.key === targetKey ? "F" : "other"}` : ""} changedF=${changedTarget} other=${changedOther.length}${changedOther.length ? ` (${changedOther.map((f) => JSON.stringify(path.basename(f))).join(",")})` : ""} error=${toolError ? (toolError.code ?? toolError.message) : "-"}`,
			);
			if (changedTarget) {
				assert.equal(guardCheck.kind, "file", `[${label}] the tool changed F, so the guard must see F`);
				assert.equal(guardCheck.key, targetKey, `[${label}] the guard key is F's key`);
			} else if (changedOther.length > 0) {
				assert.equal(guardCheck.kind, "absent", `[${label}] the tool made a new file, so the guard must see absent (got ${guardCheck.kind})`);
			} else if (!toolError) {
				// Succeeded without touching F's bytes or any directory entry: an ADS stream write.
				assert.equal(guardCheck.kind, "file", `[${label}] a stream write still maps to the base file on the check side`);
				assert.equal(guardCheck.key, targetKey);
			} else {
				assert.ok(
					guardCheck.kind === "absent" || guardCheck.kind === "invalid" || guardCheck.kind === "other" || guardCheck.kind === "unreadable" || (guardCheck.kind === "file" && guardCheck.key === targetKey),
					`[${label}] the tool failed and the guard sees no different existing file (got ${guardCheck.kind})`,
				);
			}
			restoreSnapshot(before, watch);
			fs.writeFileSync(target, body);

			// Fill side (§13.3-2): if the guard credits this spelling's successful read to F,
			// the real read tool must have returned exactly F's bytes for it.
			const session = newSession();
			const ctx = ctxFor(cwd, session);
			let readText;
			let readError;
			try {
				const r = await readTool.execute(uid("oracle-r"), { path: spelling });
				readText = (r.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
			} catch (e) {
				readError = e;
			}
			await guard.result(readResult(spelling), ctx);
			const filled = isKnown(session, targetKey);
			t.diagnostic(`2-6 fill [${label}] filled=${filled} readError=${readError ? (readError.code ?? "yes") : "-"} readText=${JSON.stringify(readText)}`);
			if (filled) {
				assert.equal(readError, undefined, `[${label}] the guard filled F, so the real read must have succeeded`);
				assert.deepEqual(Buffer.from(readText ?? "", "utf8"), fs.readFileSync(target), `[${label}] the bytes read are F's bytes`);
			}
		}
	};

	const target = makeFile(root, path.join("d", "F file.txt"), "old");
	const rel = "d/F file.txt";
	const insideCodes = [0x00a0, ...Array.from({ length: 11 }, (_, i) => 0x2000 + i), 0x202f, 0x205f, 0x3000];
	const outsideCodes = [0x009f, 0x200b, 0x202e, 0x2060, 0x3001];
	const spellings = [
		{ label: "absolute", spelling: target },
		{ label: "relative", spelling: rel },
		{ label: "dotdot", spelling: "./d/../d/F file.txt" },
		{ label: "@relative", spelling: `@${rel}` },
		{ label: "@absolute", spelling: `@${target}` },
		{ label: "file-url", spelling: pathToFileURL(target).href },
		...insideCodes.map((cp) => ({ label: `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`, spelling: `d/F${String.fromCodePoint(cp)}file.txt` })),
		...outsideCodes.map((cp) => ({ label: `outside U+${cp.toString(16).toUpperCase().padStart(4, "0")}`, spelling: `d/F${String.fromCodePoint(cp)}file.txt` })),
		{ label: "@@F", spelling: `@@${rel}` },
		{ label: "FILE:// (uppercase scheme)", spelling: pathToFileURL(target).href.replace(/^file:/, "FILE:") },
		{ label: "leading space", spelling: ` ${rel}` },
		{ label: "~user/x", spelling: "~user/x.txt" },
	];
	if (WIN) {
		spellings.push(
			{ label: "trailing dot", spelling: `${target}.` },
			{ label: "trailing space", spelling: `${target} ` },
			{ label: "\\\\?\\ prefix", spelling: `\\\\?\\${target}` },
			{ label: "::$DATA", spelling: `${target}::$DATA` },
			{ label: ":stream", spelling: `${target}:stream` },
			{ label: "MSYS", spelling: toMsys(target) },
		);
		const short = shortPath(target);
		if (short) spellings.push({ label: "8.3 short name", spelling: short });
		else t.diagnostic("this volume makes no 8.3 short names; the 2-6 8.3 case is skipped");
	}
	await oracle({ cwd: root, target, body: "old", spellings, watch: [root] });

	// The ~/ spellings against their own target under the (temp) home.
	const homeTarget = makeFile(HOME, "H file.txt", "home-old");
	const homeSpellings = [
		{ label: "home absolute", spelling: homeTarget },
		{ label: "~/F", spelling: "~/H file.txt" },
		{ label: "@~/F", spelling: "@~/H file.txt" },
		{ label: "home file-url", spelling: pathToFileURL(homeTarget).href },
		...(WIN ? [{ label: "~\\F", spelling: "~\\H file.txt" }] : []),
	];
	await oracle({ cwd: root, target: homeTarget, body: "home-old", spellings: homeSpellings, watch: [root, HOME] });
});

test("Scenario 2-6 (§13.3-2): on Windows an ADS read returns the stream's body and credits nothing", { skip: !WIN && "win32 ADS only" }, async (t) => {
	const root = tmpDir("xg-wgpath-");
	const file = makeFile(root, "ads.txt", "main-body");
	try {
		fs.writeFileSync(`${file}:stream`, "ads-body");
		assert.equal(fs.readFileSync(`${file}:stream`, "utf8"), "ads-body");
		assert.equal(fs.readFileSync(file, "utf8"), "main-body", "the two bodies really differ");
	} catch (e) {
		t.skip(`this volume does not support ADS (${e.code ?? e.message})`);
		return;
	}
	const readTool = createReadTool(root);
	const r = await readTool.execute(uid("ads-r"), { path: `${file}:stream` });
	const text = (r.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
	t.diagnostic(`2-6 ADS: real read of F:stream returned ${JSON.stringify(text)}`);
	assert.equal(text, "ads-body", "the real read tool returns the stream's bytes, not F's");

	const g = wire();
	const session = newSession();
	const ctx = ctxFor(root, session);
	await g.result(readResult(`${file}:stream`), ctx);
	assert.equal(isKnown(session, keyOf(file, root)), false, "the stream read filled nothing");
	assert.equal((await g.call(writeCall(file), ctx))?.block, true, "write F still blocks: its main body was never seen");
});

test("Scenario 2-7 (§13.2): path input errors throw or classify as invalid, per kind", async () => {
	const root = tmpDir("xg-wgpath-");
	// (a) Malformed file:// URLs throw MalformedFileUrlError on every platform seam — including
	// "file:///foo%ZZ", whose raw URIError has no `.code` (the real write tool rejects it too).
	// The seam drives fileURLToPath's { windows } option, so this is host-independent.
	for (const platform of ["win32", "linux", "darwin"]) {
		for (const url of ["file://%", "file:///foo%ZZ"]) {
			assert.throws(() => resolvePiToolPath(url, root, { platform }), MalformedFileUrlError, `${url} throws on ${platform}`);
		}
	}
	// A non-localhost host is platform-specific too: POSIX conversion rejects it, while windows
	// conversion yields the UNC path (verified live; never classified here — a UNC realpath could
	// reach the network).
	for (const platform of ["linux", "darwin"]) {
		assert.throws(() => resolvePiToolPath("file://nonlocalhost/path", root, { platform }), MalformedFileUrlError, `a non-localhost host throws on ${platform}`);
	}
	assert.equal(resolvePiToolPath("file://nonlocalhost/path", root, { platform: "win32" }), "\\\\nonlocalhost\\path\\", "windows conversion yields the UNC share-root path (win32 resolve adds the root separator)");
	await assert.rejects(createWriteTool(root).execute(uid("w"), { path: "file:///foo%ZZ", content: "x" }), "the real write tool rejects file:///foo%ZZ");
	// (b) %00 and trailing-NUL file URLs are platform-specific, deterministically via the seam:
	// windows conversion rejects both; POSIX conversion decodes %00 to a NUL (which classifyTarget
	// step (0) then rejects as invalid) and strips a trailing NUL down to "/" (other, never file).
	for (const url of ["file:///a%00b", `file:///\0`]) {
		assert.throws(() => resolvePiToolPath(url, root, { platform: "win32" }), MalformedFileUrlError, `${JSON.stringify(url)} throws on win32`);
	}
	for (const platform of ["linux", "darwin"]) {
		const withNul = resolvePiToolPath("file:///a%00b", root, { platform });
		assert.equal(withNul, "/a\0b", `POSIX conversion decodes %00 to a NUL (${platform})`);
		assert.deepEqual(classifyTarget(withNul, { mode: "check", platform }), { kind: "invalid" }, `a decoded NUL is invalid (${platform})`);
		const stripped = resolvePiToolPath(`file:///\0`, root, { platform });
		assert.equal(stripped, "/", `POSIX conversion strips the trailing NUL down to the root (${platform})`);
		assert.deepEqual(classifyTarget(stripped, { mode: "check", platform }), { kind: "other" }, `the root is other, never file (${platform})`);
	}
	assert.equal(resolvePiToolPath("", root), path.resolve(root), "empty resolves to the cwd");
	assert.equal(resolvePiToolPath("~user/x", root), path.resolve(root, "~user/x"), "pi does not expand ~user");
	assert.deepEqual(classifyTarget(`${root}\0x`, { mode: "check" }), { kind: "invalid" }, "NUL is invalid");
	assert.deepEqual(classifyTarget("a".repeat(32768), { mode: "check" }), { kind: "invalid" }, "32,768 chars is invalid");
	assert.deepEqual(classifyTarget("", { mode: "check" }), { kind: "invalid" }, "empty is invalid");
});

test("Scenario 2-8 (§13.3-4): classifyTarget fails closed on filesystem errors, and so does the factory", async () => {
	const root = tmpDir("xg-wgpath-");
	const target = path.join(root, "x.txt");
	const err = (code) => Object.assign(new Error(code), { code });
	const statFile = () => ({ isFile: () => true });

	// (a) realpath EISDIR + stat says regular file -> file keyed by the unresolved target.
	assert.deepEqual(
		classifyTarget(target, { mode: "check", realpath: () => { throw err("EISDIR"); }, stat: statFile }),
		{ kind: "file", key: target },
	);
	// (b) realpath EACCES + stat EACCES -> unreadable.
	assert.deepEqual(
		classifyTarget(target, { mode: "check", realpath: () => { throw err("EACCES"); }, stat: () => { throw err("EACCES"); } }),
		{ kind: "unreadable" },
	);
	// (c) realpath ok + stat EIO -> unreadable.
	assert.deepEqual(
		classifyTarget(target, { mode: "check", realpath: (p) => p, stat: () => { throw err("EIO"); } }),
		{ kind: "unreadable" },
	);
	// (d) realpath ENOENT -> absent.
	assert.deepEqual(
		classifyTarget(target, { mode: "check", realpath: () => { throw err("ENOENT"); }, stat: statFile }),
		{ kind: "absent" },
	);

	const viaFactory = async (opts) => {
		const g = wire({ env: {}, ...opts });
		return g.call(writeCall(target), ctxFor(root, newSession()));
	};
	assert.equal((await viaFactory({ realpath: () => { throw err("EISDIR"); }, stat: statFile }))?.block, true, "(a) an unknown file blocks");
	assert.equal((await viaFactory({ realpath: () => { throw err("EACCES"); }, stat: () => { throw err("EACCES"); } }))?.block, true, "(b) unreadable blocks");
	assert.equal((await viaFactory({ realpath: (p) => p, stat: () => { throw err("EIO"); } }))?.block, true, "(c) unreadable blocks");
	assert.equal(await viaFactory({ realpath: () => { throw err("ENOENT"); }, stat: statFile }), undefined, "(d) absent passes");

	// Abnormal stat values and unexpected internal throws inside the write check still block.
	const abnormalStats = [
		() => ({}),
		() => null,
		() => ({ isFile: () => { throw new Error("weird"); } }),
		() => ({ isFile: () => "yes" }),
	];
	for (const stat of abnormalStats) {
		const res = await viaFactory({ realpath: (p) => p, stat });
		assert.deepEqual(res, { block: true, reason: WRITE_GUARD_REASON }, "an abnormal stat fails closed");
	}
	const g = wire({ env: {}, home: 12345 });
	const res = await g.call({ toolName: "write", toolCallId: uid("w"), input: { path: "~/x.txt", content: "x" } }, ctxFor(root, newSession()));
	assert.deepEqual(res, { block: true, reason: WRITE_GUARD_REASON }, "an unexpected throw while resolving fails closed");
});
