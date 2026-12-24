// Two real processes meet one dead owner's lock, 200 times (extensions/xiegent-memory/store.ts acquireLock).
// A dead owner's lock is taken over as soon as it is seen, so both waiters race for it at once: they must never
// both be inside, both must get in (one after the other), and no lock or reclaim marker may be left behind.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { lockPath } from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

// A takeover waits 200 ms for the dead owner's git, so five pairs share the 200 rounds: 11 s instead of 52 s.
const PAIRS = 5;
const ROUNDS = 40;
const storeUrl = pathToFileURL(fileURLToPath(new URL("../extensions/xiegent-memory/store.ts", import.meta.url))).href;

// Each child waits for round r's go-file, takes the lock, marks itself inside with an exclusive create, and
// releases it. A failed exclusive create means the other child was inside at the same time.
const CHILD = `
import fs from "node:fs";
import path from "node:path";
const [mod, base, idx, rounds] = process.argv.slice(1);
const s = await import(mod);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Ends with the test run: a killed runner sends no signal here, but its end of stdin closes.
process.stdin.on("close", () => process.exit(1)).resume();
for (let r = 0; r < Number(rounds); r++) {
	const home = path.join(base, "h" + r);
	while (!fs.existsSync(path.join(base, "go-" + r))) await sleep(1);
	let res = "ok";
	try {
		const lock = await s.acquireLock(home, 5000);
		try { fs.writeFileSync(path.join(home, "inside"), idx, { flag: "wx" }); } catch { res = "OVERLAP"; }
		fs.appendFileSync(path.join(home, "order"), idx + "\\n");
		await sleep(3);
		if (res === "ok") fs.unlinkSync(path.join(home, "inside"));
		if (!s.releaseLock(home, lock.token)) res = "LOST_LOCK";
	} catch (e) { res = "ERR " + e.message; }
	// Written whole, then renamed: the parent polls for the name and must not read a half-written result.
	fs.writeFileSync(path.join(base, "tmp-" + idx), res);
	fs.renameSync(path.join(base, "tmp-" + idx), path.join(base, "done-" + r + "-" + idx));
}
process.exit(0);
`;

const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e.code !== "ESRCH";
	}
};

/** Two children meet a dead owner's lock ROUNDS times, in homes of their own. */
async function runPair(pair, dead) {
	const base = tmpDir("xmem-takeover-race-");
	for (let r = 0; r < ROUNDS; r++) fs.mkdirSync(path.join(base, "h" + r, ".git"), { recursive: true });
	const kids = [0, 1].map((i) =>
		spawn(process.execPath, ["--input-type=module", "-e", CHILD, storeUrl, base, String(i), String(ROUNDS)], {
			stdio: ["pipe", "ignore", "inherit"],
		}),
	);
	const exited = kids.map((k) => new Promise((res) => k.on("exit", res)));
	const bad = [];
	const firsts = [0, 0];
	try {
		for (let r = 0; r < ROUNDS; r++) {
			const at = `pair ${pair} round ${r}`;
			const home = path.join(base, "h" + r);
			fs.writeFileSync(lockPath(home), JSON.stringify({ pid: dead, hostname: os.hostname(), token: `dead-${r}`, platform: process.platform }));
			fs.writeFileSync(path.join(base, `go-${r}`), "");
			const t0 = Date.now();
			while (![0, 1].every((i) => fs.existsSync(path.join(base, `done-${r}-${i}`)))) {
				if (Date.now() - t0 > 30_000) throw new Error(`${at} hung`);
				await new Promise((res) => setTimeout(res, 2));
			}
			for (const i of [0, 1]) {
				const v = fs.readFileSync(path.join(base, `done-${r}-${i}`), "utf8");
				if (v !== "ok") bad.push(`${at} child ${i}: ${v}`);
			}
			const order = fs.readFileSync(path.join(home, "order"), "utf8").trim().split("\n");
			if (order.length !== 2) bad.push(`${at}: entries ${order.join(",")}`);
			else firsts[Number(order[0])]++;
			if (fs.existsSync(lockPath(home))) bad.push(`${at}: lock left`);
			const markers = fs.readdirSync(path.join(home, ".git")).filter((n) => n.includes(".reclaim-"));
			if (markers.length > 0) bad.push(`${at}: markers ${markers.join(",")}`);
		}
	} finally {
		for (const k of kids) if (k.exitCode === null) k.kill();
		await Promise.all(exited);
	}
	return { bad, firsts };
}

test("two processes taking over one dead owner's lock are never inside together (200 rounds)", { timeout: 240_000 }, async (t) => {
	let dead = 1 << 22;
	while (alive(dead)) dead++;
	const pairs = await Promise.all(Array.from({ length: PAIRS }, (_, pair) => runPair(pair, dead)));
	const firsts = [0, 1].map((i) => pairs.reduce((n, p) => n + p.firsts[i], 0));
	t.diagnostic(`first in: child 0 ${firsts[0]} rounds, child 1 ${firsts[1]} rounds`);
	assert.deepEqual(pairs.flatMap((p) => p.bad), []);
	assert.equal(firsts[0] + firsts[1], PAIRS * ROUNDS);
});
