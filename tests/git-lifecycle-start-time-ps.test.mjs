// readProcessStartTime on macOS and other systems (issue #101, Low items): `ps` is the system one (`/bin/ps`, not
// whatever PATH finds first) and its `lstart` text is read in UTC (`TZ=UTC`), so a daylight-saving change or the
// local zone never moves the start time. The program runner is an argument (exec), no real `ps` runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePsLstart, readProcessStartTime } from "../extensions/shared/git-lifecycle.ts";

function fakePs(output) {
	const calls = [];
	const exec = async (bin, args, timeoutMs, env) => {
		calls.push({ bin, args: [...args], timeoutMs, env });
		return output;
	};
	return { exec, calls };
}

test("[#101] macOS: ps is /bin/ps, asked in the C locale and in UTC, with the pid as its own argument", async () => {
	const { exec, calls } = fakePs("Tue Dec  1 10:00:00 2026\n");
	await readProcessStartTime(4242, { platform: "darwin", exec });
	assert.equal(calls.length, 1);
	assert.equal(calls[0].bin, "/bin/ps");
	assert.deepEqual(calls[0].args, ["-o", "lstart=", "-p", "4242"]);
	assert.equal(calls[0].env?.TZ, "UTC");
	assert.equal(calls[0].env?.LC_ALL, "C");
	assert.equal(calls[0].env?.LANG, "C");
});

test("[#101] macOS: the lstart text is a UTC time, whatever the local zone of this process is", async () => {
	const expected = Date.UTC(2026, 11, 1, 10, 0, 0);
	const original = process.env.TZ;
	try {
		for (const zone of ["UTC", "Asia/Seoul", "America/Los_Angeles", "Pacific/Auckland"]) {
			process.env.TZ = zone;
			const { exec } = fakePs("Tue Dec  1 10:00:00 2026\n");
			assert.equal(await readProcessStartTime(7, { platform: "darwin", exec }), expected, zone);
		}
	} finally {
		if (original === undefined) delete process.env.TZ;
		else process.env.TZ = original;
	}
});

test("[#101] macOS: an unreadable or odd ps answer is still null", async () => {
	for (const out of [null, "", "\n", "Tue Foo  1 10:00:00 2026", "1 Dec 2026"]) {
		assert.equal(await readProcessStartTime(7, { platform: "darwin", exec: fakePs(out).exec }), null, JSON.stringify(out));
	}
});

test("[#101] parsePsLstart still reads local time by default; utc=true reads the same text as UTC", () => {
	const original = process.env.TZ;
	try {
		process.env.TZ = "Asia/Seoul"; // not UTC, so a local reading and a UTC reading differ by 9 hours
		assert.equal(parsePsLstart("Tue Dec  1 10:00:00 2026\n"), new Date(2026, 11, 1, 10, 0, 0).getTime());
		assert.equal(parsePsLstart("Tue Dec  1 10:00:00 2026\n", true), Date.UTC(2026, 11, 1, 10, 0, 0));
		assert.equal(parsePsLstart("Mon Nov 30 23:59:59 2026", true), Date.UTC(2026, 10, 30, 23, 59, 59));
		assert.notEqual(parsePsLstart("Tue Dec  1 10:00:00 2026", true), parsePsLstart("Tue Dec  1 10:00:00 2026"));
	} finally {
		if (original === undefined) delete process.env.TZ;
		else process.env.TZ = original;
	}
	for (const bad of ["", "\n", "Tue Foo  1 10:00:00 2026", "1 Dec 2026", "Tue Dec  1 10:00 2026"]) assert.equal(parsePsLstart(bad, true), null, bad);
});

test("[#101] Linux and Windows do not run ps", async () => {
	for (const platform of ["linux", "win32"]) {
		const { exec, calls } = fakePs("Tue Dec  1 10:00:00 2026\n");
		// The OS readers of these platforms do not exist on the other one, so they answer null here; what matters is no ps.
		await readProcessStartTime(7, { platform, exec });
		assert.ok(!calls.some((c) => /(^|[\\/])ps(\.exe)?$/.test(c.bin)), `${platform} asked ps`);
	}
});

test("[#101] Windows: the start-time read gets at least twice the slowest measured CIM fallback (6.9 s)", async () => {
	const { exec, calls } = fakePs("1767225600000\r\n");
	assert.equal(await readProcessStartTime(4242, { platform: "win32", exec }), 1767225600000);
	assert.ok(calls[0].timeoutMs >= 2 * 6_900, String(calls[0].timeoutMs));
});
