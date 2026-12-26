// pi copy of agy #154: a write to a UNC path on a host that does not answer stalled every hook for about 21 seconds (a synchronous
// file-system call has no time limit) and the hook was killed by agy. A path on ANOTHER host is now opened only when the
// host answers within a short time (a child process stats the share root); this computer, WSL, loopback and every local
// drive or device are opened as before. The seams are arguments (a fake probe, cache file, clock, realpath, stat), not
// environment variables.
import { classifyTarget } from "../extensions/xiegent-guard/write-guard/identity.ts";
import { createReachable, isUnreachableNetworkPath, networkRootToProbe } from "../extensions/shared/network.ts";
import { normalizeRealPath } from "../extensions/xiegent-guard/guardrails/repo.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const BS = String.fromCharCode(92);
const WIN = process.platform === "win32";
/** A TEST-NET-3 address (documentation range, never routed): a fresh one per call. */
const unreachable = () => `203.0.113.${10 + Math.floor(Math.random() * 200)}`;
const unc = (host, ...rest) => [BS + BS + host, "share", ...rest].join(BS);
const ext = (...parts) => BS + BS + ["?", ...parts].join(BS);
/** The IPv4 addresses of this computer's own interfaces. */
const ownIpv4 = () =>
	Object.values(os.networkInterfaces())
		.flatMap((list) => list ?? [])
		.filter((e) => e.family === "IPv4" || e.family === 4)
		.map((e) => e.address);

test("#154: networkRootToProbe: the share root of a path on ANOTHER host, nothing for this computer, WSL, loopback, drives and devices", () => {
	const root = (p) => networkRootToProbe(p, "win32");
	for (const [p, want] of [
		[unc("host", "x"), BS + BS + "host" + BS + "share" + BS],
		["//host/share/x", BS + BS + "host" + BS + "share" + BS],
		[ext("UNC", "host", "share", "x"), BS + BS + "host" + BS + "share" + BS],
		[ext("GLOBALROOT", "Device", "Mup", "203.0.113.76", "share", "a.txt"), BS + BS + "203.0.113.76" + BS + "share" + BS],
		[ext("GLOBALROOT", "Device", "LanmanRedirector", "host", "share", "x"), BS + BS + "host" + BS + "share" + BS],
		[ext("GLOBALROOT", "Device", "Mup", ";LanmanRedirector", ";Z:0", "203.0.113.127", "share", "a.txt"), BS + BS + "203.0.113.127" + BS + "share" + BS],
		[ext("GLOBALROOT", "GLOBAL??", "UNC", "203.0.113.126", "share", "a.txt"), BS + BS + "203.0.113.126" + BS + "share" + BS],
		["//?/UNC/host/share/x", BS + BS + "host" + BS + "share" + BS],
		[BS + BS + "192.0.2.1" + BS + "c$" + BS + "x", BS + BS + "192.0.2.1" + BS + "c$" + BS],
		[unc("203.0.113.5", "x"), BS + BS + "203.0.113.5" + BS + "share" + BS],
		[BS + BS + "nas.example.org" + BS + "c$" + BS + "x", BS + BS + "nas.example.org" + BS + "c$" + BS],
	]) {
		assert.equal(root(p), want, p);
	}
	for (const p of [
		BS + BS + "localhost" + BS + "c$" + BS + "x",
		BS + BS + "LOCALHOST." + BS + "c$" + BS + "x",
		"//localhost/c$/x",
		BS + BS + "127.0.0.1" + BS + "c$" + BS + "x",
		BS + BS + "127.5.5.5" + BS + "x",
		BS + BS + "[::1]" + BS + "c$",
		BS + BS + "wsl.localhost" + BS + "Ubuntu" + BS + "home",
		BS + BS + "wsl$" + BS + "Ubuntu",
		BS + BS + os.hostname() + BS + "c$" + BS + "x",
		ext("UNC", "localhost", "c$", "x"),
		ext("GLOBALROOT", "Device", "Mup", "localhost", "c$", "x"),
		// three separators are no share: Windows reads them as a local path
		"///Users/alice/x",
		BS + BS + BS + "host" + BS + "share" + BS + "x",
		BS + BS + "/localhost/c$/x",
		// this computer's IPv6 literal names and its own addresses
		BS + BS + "--1.ipv6-literal.net" + BS + "c$" + BS + "x",
		BS + BS + "0-0-0-0-0-0-0-1.ipv6-literal.net" + BS + "c$",
		BS + BS + "::1" + BS + "x",
		...ownIpv4().map((a) => BS + BS + a + BS + "c$" + BS + "x"),
		ext("C:", "x"),
		BS + BS + "." + BS + "C:" + BS + "x",
		ext("Volume{01234567-89ab-cdef-0123-456789abcdef}", "x"),
		ext("GLOBALROOT", "Device", "HarddiskVolume3", "x"),
		BS + BS + "." + BS + "HarddiskVolume3" + BS + "x",
		BS + BS + "." + BS + "pipe" + BS + "x",
		"C:" + BS + "x",
		"C:/x",
		"/tmp/x",
		"x",
		"",
		os.tmpdir(),
	]) {
		assert.equal(root(p), undefined, JSON.stringify(p));
	}
	for (const v of [undefined, null, 5, {}, []]) assert.equal(networkRootToProbe(v, "win32"), undefined);
	// elsewhere a backslash path is no share
	assert.equal(networkRootToProbe(unc("host", "x"), "linux"), undefined);
	assert.equal(networkRootToProbe("//host/share/x", "linux"), undefined);
});

test("#154: createReachable asks once per share root, remembers a dead host across processes for a while, and ignores a bad cache file", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xg-agy-154-cache-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const cachePath = path.join(dir, "hosts.json");
	let clock = 1_000_000;
	const asked = [];
	const make = (answer) => createReachable({ probe: (r) => (asked.push(r), answer(r)), cachePath, now: () => clock, ttlMs: 30_000 });
	const dead = BS + BS + "203.0.113.9" + BS + "share" + BS;
	const alive = BS + BS + "nas" + BS + "share" + BS;
	const first = make((r) => r === alive);
	assert.equal(first(dead), false);
	assert.equal(first(dead), false);
	assert.equal(first(alive), true);
	assert.equal(first(alive), true);
	assert.deepEqual(asked, [dead, alive], "once per root in one process");
	// another process (a new reachable on the same cache file): the dead host is not asked again, the live one is
	asked.length = 0;
	const second = make((r) => r === alive);
	assert.equal(second(dead), false);
	assert.equal(second(alive), true);
	assert.deepEqual(asked, [alive], "the dead host comes from the cache file, a reachable one is never written to it");
	// after the time to remember the host is asked again (and may have come back)
	clock += 31_000;
	asked.length = 0;
	const third = make(() => true);
	assert.equal(third(dead), true);
	assert.deepEqual(asked, [dead]);
	// a cache file that is not an object, or not JSON, is no cache
	for (const junk of ["not json", "[1,2]", "42", "null", ""]) {
		fs.writeFileSync(cachePath, junk);
		asked.length = 0;
		assert.equal(make(() => false)(dead), false);
		assert.deepEqual(asked, [dead], JSON.stringify(junk));
	}
	// an entry that claims to outlast the time to remember is not believed (the file is read as data): one far in the future marks nothing
	fs.writeFileSync(cachePath, JSON.stringify({ [dead]: clock + 365 * 24 * 3600 * 1000, [alive]: clock + 1000 }));
	asked.length = 0;
	const forged = make(() => true);
	assert.equal(forged(dead), true, "a far-future entry is ignored");
	assert.equal(forged(alive), false, "an entry within the time to remember is believed");
	assert.deepEqual(asked, [dead]);
	// without a cache file named nothing is written anywhere
	const before = fs.readdirSync(dir).length;
	const memoryOnly = createReachable({ probe: () => false, now: () => clock });
	assert.equal(memoryOnly(dead), false);
	assert.equal(fs.readdirSync(dir).length, before);
	// one long process asks again too: a host that was down when pi started may be back
	let up = false;
	const session = createReachable({ probe: () => up, now: () => clock });
	assert.equal(session(dead), false);
	up = true;
	clock += 29_000;
	assert.equal(session(dead), false, "remembered for 30 seconds");
	clock += 2_000;
	assert.equal(session(dead), true, "then asked again");
	// a cache file that cannot be written does not break the answer
	const blocked = createReachable({ probe: () => false, cachePath: path.join(dir, "no-such-dir", "x", "hosts.json"), now: () => clock });
	assert.equal(blocked(dead), false);
});

test("#154: isUnreachableNetworkPath, normalizeRealPath and classifyTarget never open a path whose host does not answer, and open one that does", { skip: !WIN }, () => {
	const dead = () => false;
	const alive = () => true;
	const target = unc(unreachable(), "dir", "a.json");
	// the check
	assert.equal(isUnreachableNetworkPath(target, dead), true);
	assert.equal(isUnreachableNetworkPath(target, alive), false);
	assert.equal(isUnreachableNetworkPath(BS + BS + "localhost" + BS + "c$" + BS + "x", dead), false, "this computer is not asked");
	// normalizeRealPath
	const fake = [];
	const realpath = (p) => (fake.push(p), p);
	const t0 = Date.now();
	assert.equal(normalizeRealPath(target, realpath, dead), path.resolve(target));
	assert.equal(fake.length, 0, "no probe of a path whose host does not answer");
	assert.ok(Date.now() - t0 < 1000);
	assert.equal(normalizeRealPath(target, realpath, alive), path.resolve(target));
	assert.ok(fake.length > 0, "a host that answers is opened");
	fake.length = 0;
	normalizeRealPath(path.join(os.tmpdir(), "no-such-dir-154", "a.json"), realpath, dead);
	assert.ok(fake.length > 0, "a local path is opened whatever the probe says");
	// classifyTarget: the write guard
	const calls = [];
	const seams = { realpath: (p) => (calls.push(p), p), stat: (p) => (calls.push(p), fs.statSync(os.tmpdir())) };
	for (const [mode, kind] of [["check", "absent"], ["fill", "other"]]) {
		const res = classifyTarget(target, { mode, ...seams, reachable: dead });
		assert.equal(res.kind, kind, mode);
	}
	assert.equal(calls.length, 0, "neither seam was called for a dead host");
	classifyTarget(target, { mode: "check", ...seams, reachable: alive });
	assert.ok(calls.length > 0, "a host that answers is opened");
	// invalid input stays invalid, ahead of everything
	assert.equal(classifyTarget(target + "\0", { mode: "check", reachable: dead }).kind, "invalid");
});
