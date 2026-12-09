// Unit tests for bg stopped records: S8 (no duplicate claim), S11(a-j) (boundaries, links,
// leftovers, legacy migration), and S12 (pure win32 cwd normalization).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
	canonicalSessionCwd,
	claimAndConsumeStoppedFile,
	normalizeWin32Cwd,
	recordStoppedJobs,
	stoppedRecordFile,
	stoppedRecordsDir,
	takeStoppedNotice,
} from "../extensions/xiegent-ux/bg/index.ts";
import { tmpDir } from "./tmp.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const REC_RE = /^(\d{13})-(\d{1,10})-([0-9a-f]{8})\.jsonl$/;

function removeEntry(p) {
	let st;
	try {
		st = fs.lstatSync(p);
	} catch {
		return;
	}
	if (st.isSymbolicLink()) {
		if (process.platform === "win32") {
			try {
				fs.rmdirSync(p);
				return;
			} catch {
				// Not a junction; fall through to unlinkSync for file symlinks.
			}
		}
		fs.unlinkSync(p);
		return;
	}
	if (st.isDirectory()) {
		for (const child of fs.readdirSync(p)) {
			removeEntry(path.join(p, child));
		}
		fs.rmdirSync(p);
		return;
	}
	fs.unlinkSync(p);
}

function resetRecords(t) {
	const clean = () => {
		removeEntry(stoppedRecordFile());
		removeEntry(stoppedRecordsDir());
	};
	clean();
	t.after(clean);
}

function stamp13(ms) {
	return String(Math.floor(ms)).padStart(13, "0");
}

function makeRecordLine(cwd, overrides = {}) {
	return JSON.stringify({
		v: 1,
		id: "b1",
		label: "job",
		sessionCwd: canonicalSessionCwd(cwd),
		startedAt: 1_700_000_000_000 - 5_000,
		stoppedAt: 1_700_000_000_000,
		logPath: "/tmp/job.log",
		reason: "quit",
		...overrides,
	});
}

test("S12 normalizeWin32Cwd normalizes extended-length, UNC and casing on all platforms", () => {
	assert.equal(normalizeWin32Cwd("\\\\?\\C:\\Repo"), "c:\\repo");
	assert.equal(normalizeWin32Cwd("\\\\?\\UNC\\srv\\share"), "\\\\srv\\share");
	assert.equal(normalizeWin32Cwd("C:\\Repo"), normalizeWin32Cwd("c:\\REPO"));
	assert.equal(normalizeWin32Cwd("C:\\Repo"), "c:\\repo");

	const dir = tmpDir("xg-bg-s12-");
	assert.equal(canonicalSessionCwd(dir, "win32"), canonicalSessionCwd(dir, "win32").toLowerCase());
});

test("S8 claiming the same REC file twice yields records only on the first claim", (t) => {
	resetRecords(t);
	const cwd = tmpDir("xg-bg-s8-");
	const now = 1_700_000_100_000;

	recordStoppedJobs([{ id: "b1", label: "dup-check", startedAt: now - 2000, logPath: "/tmp/b1.log" }], cwd, "quit", now);
	const files = fs.readdirSync(stoppedRecordsDir()).filter((n) => REC_RE.test(n));
	assert.equal(files.length, 1);
	const recPath = path.join(stoppedRecordsDir(), files[0]);
	const here = canonicalSessionCwd(cwd);

	const first = claimAndConsumeStoppedFile(recPath, here, now + 100);
	const second = claimAndConsumeStoppedFile(recPath, here, now + 200);
	assert.equal(first.length, 1);
	assert.equal(first[0].label, "dup-check");
	assert.deepEqual(second, []);
	assert.deepEqual(fs.readdirSync(stoppedRecordsDir()), []);

	recordStoppedJobs([{ id: "b2", label: "dup-take", startedAt: now - 2000, logPath: "/tmp/b2.log" }], cwd, "quit", now + 300);
	const notice1 = takeStoppedNotice(cwd, now + 400);
	const notice2 = takeStoppedNotice(cwd, now + 500);
	assert.ok(notice1);
	assert.match(notice1.user, /dup-take/);
	assert.equal(notice2, undefined);
});

test("S11(a) records older than 7 days are deleted without a notice", (t) => {
	resetRecords(t);
	const cwd = tmpDir("xg-bg-s11a-");
	const now = 1_700_000_000_000;
	const expiredAt = now - (7 * DAY_MS + 1);

	recordStoppedJobs([{ id: "b1", label: "expired-job", startedAt: expiredAt - 5000, logPath: "/tmp/old.log" }], cwd, "quit", expiredAt);
	assert.equal(fs.readdirSync(stoppedRecordsDir()).length, 1);

	assert.equal(takeStoppedNotice(cwd, now), undefined);
	assert.deepEqual(fs.readdirSync(stoppedRecordsDir()), []);
});

test("S11(b) REC files over 64 KB are deleted without a notice", (t) => {
	resetRecords(t);
	const cwd = tmpDir("xg-bg-s11b-");
	const now = 1_700_000_000_000;
	const dir = stoppedRecordsDir();
	fs.mkdirSync(dir, { recursive: true });

	const recPath = path.join(dir, `${stamp13(now)}-1234-aabbccdd.jsonl`);
	const line = makeRecordLine(cwd, { label: "oversized-rec", stoppedAt: now });
	const filler = " ".repeat(64 * 1024 + 10);
	fs.writeFileSync(recPath, `${line}\n${filler}\n`);
	assert.ok(fs.statSync(recPath).size > 64 * 1024);

	assert.equal(takeStoppedNotice(cwd, now), undefined);
	assert.equal(fs.existsSync(recPath), false);
});

test("S11(c) 9 stopped jobs show 8 plus '외 1개' and writing splits at 48 KB", (t) => {
	resetRecords(t);
	const cwd = tmpDir("xg-bg-s11c-");
	const now = 1_700_000_000_000;

	const nine = Array.from({ length: 9 }, (_, i) => ({
		id: `b${i + 1}`,
		label: `job-${i + 1}`,
		startedAt: now - 3000,
		logPath: `/tmp/b${i + 1}.log`,
	}));
	recordStoppedJobs(nine, cwd, "quit", now);

	const notice = takeStoppedNotice(cwd, now + 100);
	assert.ok(notice);
	assert.match(notice.user, /bg 작업 9개가 중단됨/);
	assert.match(notice.user, /b8 'job-8'/);
	assert.doesNotMatch(notice.user, /b9/);
	assert.match(notice.user, /외 1개$/);
	assert.match(notice.agent, /9 bg job\(s\) stopped when the previous session closed/);
	assert.match(notice.agent, /\(\+1 more\) No completion notice will arrive/);

	// Verify 48 KB chunk splitting on write (60 jobs * ~1 KB > 48 KB).
	const bigBatch = Array.from({ length: 60 }, (_, i) => ({
		id: `b${i + 1}`,
		label: `chunk-${i + 1}-` + "x".repeat(900),
		startedAt: now - 3000,
		logPath: `/tmp/chunk-${i + 1}.log`,
	}));
	recordStoppedJobs(bigBatch, cwd, "quit", now + 200);
	const files = fs.readdirSync(stoppedRecordsDir()).filter((n) => REC_RE.test(n));
	assert.ok(files.length >= 2, `expected multiple REC chunks, got ${files.length}`);
	for (const f of files) {
		assert.ok(fs.statSync(path.join(stoppedRecordsDir(), f)).size <= 48 * 1024, `${f} exceeded 48 KB`);
	}
	const bigNotice = takeStoppedNotice(cwd, now + 300);
	assert.ok(bigNotice);
	assert.match(bigNotice.user, /bg 작업 60개가 중단됨/);
});

test("S11(d) when more than 200 REC files exist, oldest by 13-digit prefix are deleted on both write and read", (t) => {
	resetRecords(t);
	const cwdX = tmpDir("xg-bg-s11dx-");
	const cwdY = tmpDir("xg-bg-s11dy-");
	const base = 1_700_000_000_000;
	const dir = stoppedRecordsDir();
	fs.mkdirSync(dir, { recursive: true });

	// Seed 200 REC files for Y with timestamps base+1 .. base+200.
	for (let i = 1; i <= 200; i++) {
		const ts = base + i;
		const name = `${stamp13(ts)}-100-${i.toString(16).padStart(8, "0")}.jsonl`;
		fs.writeFileSync(path.join(dir, name), `${makeRecordLine(cwdY, { id: `b${i}`, stoppedAt: ts })}\n`);
	}

	// Write 1 more REC at base+201 -> oldest (base+1) must be pruned down to 200.
	recordStoppedJobs([{ id: "b201", label: "newest", startedAt: base, logPath: "/tmp/201.log" }], cwdY, "quit", base + 201);
	let afterWrite = fs.readdirSync(dir).filter((n) => REC_RE.test(n)).sort();
	assert.equal(afterWrite.length, 200);
	assert.equal(afterWrite[0].startsWith(stamp13(base + 2)), true, `oldest remaining should be base+2, got ${afterWrite[0]}`);
	assert.equal(afterWrite.some((n) => n.startsWith(stamp13(base + 1))), false, "base+1 was deleted on write");

	// Seed 1 extra file at base+0 -> 201 files; read from cwdX prunes oldest (base+0) before reading.
	const oldestName = `${stamp13(base)}-100-00000000.jsonl`;
	fs.writeFileSync(path.join(dir, oldestName), `${makeRecordLine(cwdY, { id: "b0", stoppedAt: base })}\n`);
	assert.equal(fs.readdirSync(dir).filter((n) => REC_RE.test(n)).length, 201);

	assert.equal(takeStoppedNotice(cwdX, base + 500), undefined);
	const afterRead = fs.readdirSync(dir).filter((n) => REC_RE.test(n)).sort();
	assert.equal(afterRead.length, 200);
	assert.equal(afterRead.includes(oldestName), false, "oldest file was deleted on read");
});

test("S11(e) deletes TMP/CLAIM/LEGACY_CLAIM older than 1h by filename timestamp only, leaving <1h and unrelated names", (t) => {
	resetRecords(t);
	const cwd = tmpDir("xg-bg-s11e-");
	const now = 1_700_010_000_000;
	const oldTs = stamp13(now - (HOUR_MS + 1));
	const freshTs = stamp13(now - (HOUR_MS - 1000));
	const exactBoundaryTs = stamp13(now - HOUR_MS);
	const ancientStoppedTs = stamp13(now - 10 * DAY_MS);
	const dir = stoppedRecordsDir();
	fs.mkdirSync(dir, { recursive: true });

	const shouldDelete = [
		`.tmp-${oldTs}-10-aaaaaaaa.jsonl`,
		`${stamp13(now)}-10-aaaaaaaa.jsonl.claim-${oldTs}-10-bbbbbbbb`,
		`legacy.claim-${oldTs}-10-cccccccc`,
	];
	const shouldKeep = [
		`.tmp-${freshTs}-10-dddddddd.jsonl`,
		// Older stoppedAt (10d) in prefix, but claimed <1h ago in suffix: must NOT be deleted.
		`${ancientStoppedTs}-10-eeeeeeee.jsonl.claim-${freshTs}-10-ffffffff`,
		`legacy.claim-${freshTs}-10-11111111`,
		`.tmp-${exactBoundaryTs}-10-22222222.jsonl`,
		"note.tmp-old.txt",
		"a.claim-1.txt",
	];

	const oldDate = new Date(now - 10 * DAY_MS);
	const freshDate = new Date(now);
	for (const name of shouldDelete) {
		const p = path.join(dir, name);
		fs.writeFileSync(p, "stale\n");
		// Set mtime to `now` to prove deletion ignores mtimeMs.
		fs.utimesSync(p, freshDate, freshDate);
	}
	for (const name of shouldKeep) {
		const p = path.join(dir, name);
		fs.writeFileSync(p, "keep\n");
		// Set mtime to 10 days ago to prove retention ignores mtimeMs.
		fs.utimesSync(p, oldDate, oldDate);
	}

	assert.equal(takeStoppedNotice(cwd, now), undefined);
	for (const name of shouldDelete) {
		assert.equal(fs.existsSync(path.join(dir, name)), false, `${name} should be deleted`);
	}
	for (const name of shouldKeep) {
		assert.equal(fs.existsSync(path.join(dir, name)), true, `${name} should remain`);
	}
});

test("S11(f) skips everything if D is a directory link/file, and leaves REC-named link entries untouched", async (t) => {
	const now = 1_700_000_000_000;

	await t.test("D is a regular file", (t) => {
		resetRecords(t);
		const cwd = tmpDir("xg-bg-s11f-file-");
		const dir = stoppedRecordsDir();
		fs.mkdirSync(path.dirname(dir), { recursive: true });
		fs.writeFileSync(dir, "not-a-dir\n");

		recordStoppedJobs([{ id: "b1", label: "x", startedAt: now - 1000, logPath: "/tmp/x.log" }], cwd, "quit", now);
		assert.equal(takeStoppedNotice(cwd, now), undefined);
		assert.equal(fs.readFileSync(dir, "utf8"), "not-a-dir\n");
	});

	await t.test("D is a directory symlink/junction", (t) => {
		resetRecords(t);
		const cwd = tmpDir("xg-bg-s11f-dlink-");
		const target = tmpDir("xg-bg-s11f-target-");
		const dir = stoppedRecordsDir();
		fs.mkdirSync(path.dirname(dir), { recursive: true });
		try {
			fs.symlinkSync(target, dir, process.platform === "win32" ? "junction" : "dir");
		} catch (err) {
			t.skip(`cannot create directory link/junction: ${err?.code ?? err}`);
			return;
		}
		const targetRec = path.join(target, `${stamp13(now)}-1-12345678.jsonl`);
		fs.writeFileSync(targetRec, `${makeRecordLine(cwd, { stoppedAt: now })}\n`);

		recordStoppedJobs([{ id: "b2", label: "should-not-write", startedAt: now - 1000, logPath: "/tmp/b2.log" }], cwd, "quit", now);
		assert.deepEqual(fs.readdirSync(target), [path.basename(targetRec)]);
		assert.equal(takeStoppedNotice(cwd, now), undefined);
		assert.equal(fs.existsSync(targetRec), true);
	});

	await t.test("REC-named directory junction/link entry inside D is untouched", (t) => {
		resetRecords(t);
		const cwd = tmpDir("xg-bg-s11f-junc-");
		const dir = stoppedRecordsDir();
		const target = tmpDir("xg-bg-s11f-junc-target-");
		fs.mkdirSync(dir, { recursive: true });
		const linkName = `${stamp13(now - 5000)}-1-aaaaaaaa.jsonl`;
		const linkPath = path.join(dir, linkName);
		try {
			fs.symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
		} catch (err) {
			t.skip(`cannot create entry directory link/junction: ${err?.code ?? err}`);
			return;
		}
		assert.equal(takeStoppedNotice(cwd, now), undefined);
		assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
	});

	await t.test("REC-named file symlink entry inside D is untouched", (t) => {
		resetRecords(t);
		const cwd = tmpDir("xg-bg-s11f-flink-");
		const dir = stoppedRecordsDir();
		const target = path.join(tmpDir("xg-bg-s11f-ftarget-"), "outside.jsonl");
		const content = `${makeRecordLine(cwd, { label: "via-link", stoppedAt: now })}\n`;
		fs.writeFileSync(target, content);
		fs.mkdirSync(dir, { recursive: true });
		const linkPath = path.join(dir, `${stamp13(now)}-1-bbbbbbbb.jsonl`);
		try {
			fs.symlinkSync(target, linkPath, "file");
		} catch (err) {
			t.skip(`cannot create file symlink (${err?.code ?? err})`);
			return;
		}
		assert.equal(takeStoppedNotice(cwd, now), undefined);
		assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
		assert.equal(fs.readFileSync(target, "utf8"), content);
	});
});

test("S11(g) legacy file migration splits X and Y into separate REC files and removes legacy file", (t) => {
	resetRecords(t);
	const cwdX = tmpDir("xg-bg-s11gx-");
	const cwdY = tmpDir("xg-bg-s11gy-");
	const now = 1_700_000_000_000;
	const legacy = stoppedRecordFile();
	fs.mkdirSync(path.dirname(legacy), { recursive: true });
	fs.writeFileSync(
		legacy,
		[
			makeRecordLine(cwdX, { id: "b1", label: "legacy-X", stoppedAt: now - 1000 }),
			makeRecordLine(cwdY, { id: "b2", label: "legacy-Y", stoppedAt: now - 500 }),
			"",
		].join("\n"),
	);

	const noticeX = takeStoppedNotice(cwdX, now);
	assert.ok(noticeX);
	assert.match(noticeX.user, /legacy-X/);
	assert.doesNotMatch(noticeX.user, /legacy-Y/);
	assert.equal(fs.existsSync(legacy), false, "legacy file is removed after claim");

	const remaining = fs.readdirSync(stoppedRecordsDir());
	assert.equal(remaining.length, 1, "Y record remains as a REC file");
	assert.match(remaining[0], REC_RE);

	const noticeY = takeStoppedNotice(cwdY, now);
	assert.ok(noticeY);
	assert.match(noticeY.user, /legacy-Y/);
	assert.deepEqual(fs.readdirSync(stoppedRecordsDir()), []);
});

test("S11(h) legacy file over 1 MB is deleted without migrating", (t) => {
	resetRecords(t);
	const cwd = tmpDir("xg-bg-s11h-");
	const now = 1_700_000_000_000;
	const legacy = stoppedRecordFile();
	fs.mkdirSync(path.dirname(legacy), { recursive: true });
	const line = makeRecordLine(cwd, { label: "oversized-legacy", stoppedAt: now });
	const padding = " ".repeat(1024 * 1024 + 64);
	fs.writeFileSync(legacy, `${line}\n${padding}\n`);
	assert.ok(fs.statSync(legacy).size > 1024 * 1024);

	assert.equal(takeStoppedNotice(cwd, now), undefined);
	assert.equal(fs.existsSync(legacy), false);
	assert.deepEqual(fs.readdirSync(stoppedRecordsDir()), []);
});

test("S11(i) legacy file is untouched when it is a link or non-regular file", async (t) => {
	const now = 1_700_000_000_000;

	await t.test("legacy path is a directory", (t) => {
		resetRecords(t);
		const cwd = tmpDir("xg-bg-s11i-dir-");
		const legacy = stoppedRecordFile();
		fs.mkdirSync(legacy, { recursive: true });
		assert.equal(takeStoppedNotice(cwd, now), undefined);
		assert.equal(fs.lstatSync(legacy).isDirectory(), true);
	});

	await t.test("legacy path is a file symlink", (t) => {
		resetRecords(t);
		const cwd = tmpDir("xg-bg-s11i-link-");
		const legacy = stoppedRecordFile();
		fs.mkdirSync(path.dirname(legacy), { recursive: true });
		const target = path.join(tmpDir("xg-bg-s11i-target-"), "real.jsonl");
		const content = `${makeRecordLine(cwd, { label: "linked-legacy", stoppedAt: now })}\n`;
		fs.writeFileSync(target, content);
		try {
			fs.symlinkSync(target, legacy, "file");
		} catch (err) {
			t.skip(`cannot create file symlink (${err?.code ?? err})`);
			return;
		}
		assert.equal(takeStoppedNotice(cwd, now), undefined);
		assert.equal(fs.lstatSync(legacy).isSymbolicLink(), true);
		assert.equal(fs.readFileSync(target, "utf8"), content);
		assert.deepEqual(fs.readdirSync(stoppedRecordsDir()), []);
	});
});

test("S11(j) REC file mixing expired and non-expired lines announces only non-expired lines", (t) => {
	resetRecords(t);
	const cwd = tmpDir("xg-bg-s11j-");
	const now = 1_700_000_000_000;
	const dir = stoppedRecordsDir();
	fs.mkdirSync(dir, { recursive: true });

	const recPath = path.join(dir, `${stamp13(now)}-99-1234abcd.jsonl`);
	fs.writeFileSync(
		recPath,
		[
			makeRecordLine(cwd, { id: "b1", label: "too-old", stoppedAt: now - (7 * DAY_MS + 1000) }),
			makeRecordLine(cwd, { id: "b2", label: "still-fresh", stoppedAt: now - 1000 }),
			"",
		].join("\n"),
	);

	const notice = takeStoppedNotice(cwd, now);
	assert.ok(notice);
	assert.match(notice.user, /bg 작업 1개가 중단됨: b2 'still-fresh'/);
	assert.doesNotMatch(notice.user, /too-old|b1/);
	assert.equal(fs.existsSync(recPath), false);
});
