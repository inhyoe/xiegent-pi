import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AGY_SPEC_LIMIT, SPEC_MARKER, checkAgyWorkerStart } from "../extensions/xiegent-ux/agy-spec/limit.ts";

function setup(t, units) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xg-spec-boundary-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, "worker.md");
	const payload = "\uFEFF" + SPEC_MARKER.padEnd(units - 1, "가");
	fs.writeFileSync(file, payload);
	const cmd = 'orca orchestration worker-start --agent antigravity --spec-file "' + file.replaceAll("\\", "/") + '"';
	return { dir, file, cmd, payload, opts: { cwd: dir, home: dir, env: {}, platform: process.platform, tmpDir: dir } };
}

for (const extra of [0, 1]) {
	test("disk spec with BOM counts every pasted UTF-16 unit at limit + " + extra, (t) => {
		const { dir, cmd, payload, opts } = setup(t, AGY_SPEC_LIMIT + extra);
		const before = fs.readFileSync(path.join(dir, "worker.md"));
		assert.equal(payload.length, AGY_SPEC_LIMIT + extra);
		const result = checkAgyWorkerStart(cmd, opts);
		if (extra === 0) {
			assert.equal(result.action, "pass");
			assert.deepEqual(fs.readdirSync(dir), ["worker.md"]);
		} else {
			assert.equal(result.action, "rewrote");
			assert.equal(result.units, payload.length);
			assert.deepEqual(fs.readFileSync(result.fullPath), before);
			assert.ok(fs.readFileSync(path.join(dir, "worker.md"), "utf8").startsWith(SPEC_MARKER));
		}
	});
}

test("a short spec name collision never removes another writer's file", (t) => {
	const { file, cmd, payload, opts } = setup(t, AGY_SPEC_LIMIT + 1);
	const now = Date.now();
	t.mock.method(Date, "now", () => now);
	const other = `${file}.xg-${process.pid}-${now.toString(36)}.tmp`;
	fs.writeFileSync(other, "other writer", { flag: "wx" });
	const result = checkAgyWorkerStart(cmd, opts);
	assert.equal(result.action, "block");
	assert.match(result.reason, /EEXIST/);
	assert.doesNotMatch(result.reason, /Cleanup could not confirm removal/);
	assert.equal(fs.readFileSync(file, "utf8"), payload);
	assert.equal(fs.readFileSync(other, "utf8"), "other writer");
	assert.equal(fs.existsSync(path.join(opts.cwd, "worker.full.md")), false);
});

for (const refuseCleanup of [false, true]) {
	test("a partial full copy is removed or reported: " + refuseCleanup, (t) => {
		const { file, cmd, payload, opts } = setup(t, AGY_SPEC_LIMIT + 1);
		const full = path.join(opts.cwd, "worker.full.md");
		const write = fs.writeFileSync;
		t.mock.method(fs, "writeFileSync", (target, data, options) => {
			if (!Buffer.isBuffer(data) || !data.equals(Buffer.from(payload))) return write(target, data, options);
			write(target, data.subarray(0, 5), options);
			throw Object.assign(new Error("simulated ENOSPC"), { code: "ENOSPC" });
		});
		const result = checkAgyWorkerStart(cmd, { ...opts, removeFile(p) {
			if (refuseCleanup && p === full) throw Object.assign(new Error("busy"), { code: "EBUSY" });
			fs.unlinkSync(p);
		} });
		assert.equal(result.action, "block");
		assert.match(result.reason, /simulated ENOSPC/);
		assert.equal(fs.readFileSync(file, "utf8"), payload);
		assert.equal(fs.existsSync(full), refuseCleanup);
		assert.equal(result.reason.includes("Cleanup could not confirm removal of 1 generated file(s): " + full.replaceAll("\\", "/")), refuseCleanup);
	});

	test("failed rewrite preserves original and reports a full copy only if cleanup failed: " + refuseCleanup, (t) => {
		const { file, cmd, payload, opts } = setup(t, AGY_SPEC_LIMIT + 10);
		const full = path.join(opts.cwd, "worker.full.md");
		const result = checkAgyWorkerStart(cmd, {
			...opts,
			renameFile: () => { throw new Error("simulated rename failure"); },
			removeFile: (p) => {
				if (p === full && refuseCleanup) throw Object.assign(new Error("busy"), { code: "EBUSY" });
				fs.rmSync(p, { force: true });
			},
		});
		assert.equal(result.action, "block");
		assert.match(result.reason, /simulated rename failure/);
		assert.equal(fs.readFileSync(file, "utf8"), payload);
		assert.equal(fs.existsSync(full), refuseCleanup);
		assert.equal(result.reason.includes("Cleanup could not confirm removal"), refuseCleanup);
		assert.equal(result.reason.includes(full.replaceAll("\\", "/")), refuseCleanup);
	});
}
