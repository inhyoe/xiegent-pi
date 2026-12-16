// listWikiPages reuses a parsed page while the file keeps its lstat identity: Recall lists every
// page on each prompt and each throttled edit, write and bash call, and re-reading 800 pages blocked
// the session for about a second. These tests pin both sides: an unchanged page is not opened
// again, and a changed, removed, added or replaced page is never served from the cache.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { mock, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { listWikiPages } from "../extensions/xiegent-memory/store.ts";
import { tmpDir } from "./tmp.mjs";

function wikiHome(pages = {}) {
	const home = tmpDir("xiegent-wiki-cache-");
	const topics = path.join(home, "global", "wiki", "topics");
	fs.mkdirSync(topics, { recursive: true });
	for (const [name, text] of Object.entries(pages)) fs.writeFileSync(path.join(topics, name), text);
	return { home, topics };
}

/** Runs fn and returns the files under `root` that store.ts opened meanwhile (it uses the named fs exports). */
function opensUnder(root, fn) {
	const opened = [];
	const real = fs.openSync;
	const spy = mock.method(fs, "openSync", (p, ...rest) => {
		if (String(p).startsWith(root)) opened.push(path.basename(String(p)));
		return real(p, ...rest);
	});
	try {
		syncBuiltinESMExports();
		fn();
	} finally {
		spy.mock.restore();
		syncBuiltinESMExports();
	}
	return opened.sort();
}

const bodies = (home) => listWikiPages(home, "global", home).map((p) => `${p.slug}=${p.body}`);

// A page is kept only once its last change (the later of mtime and ctime) is 2 s old, and a test
// cannot backdate ctime. So every fixture that needs a kept page is written here, and one real
// wait covers them all.
const TWO = { "alpha.md": "alpha body", "beta.md": "beta body" };
const settled = {
	hit: wikiHome(TWO),
	changed: wikiHome(TWO),
	removed: wikiHome(TWO),
	link: wikiHome({ "alpha.md": "alpha body" }),
	own: wikiHome({ "alpha.md": "alpha body" }),
};
await sleep(2300);

test("an unchanged page is read once and then served without opening the file", () => {
	const { home } = settled.hit;
	let first;
	assert.deepEqual(opensUnder(home, () => (first = listWikiPages(home, "global", home))), ["alpha.md", "beta.md"]);
	let second;
	assert.deepEqual(opensUnder(home, () => (second = listWikiPages(home, "global", home))), []);
	assert.deepEqual(second, first);
	assert.equal(second[0].rawText, "alpha body");
	assert.match(second[0].sha256, /^[0-9a-f]{64}$/);
});

test("only the page that changed is read again, with its new text and hash", () => {
	const { home, topics } = settled.changed;
	const before = listWikiPages(home, "global", home);
	fs.writeFileSync(path.join(topics, "beta.md"), "beta body, edited");
	let after;
	assert.deepEqual(opensUnder(home, () => (after = listWikiPages(home, "global", home))), ["beta.md"]);
	assert.deepEqual(after.map((p) => p.body), ["alpha body", "beta body, edited"]);
	assert.notEqual(after[1].sha256, before[1].sha256);
});

test("a same-size rewrite right after a listing is seen (a just-written page is never kept)", () => {
	const { home, topics } = wikiHome({ "fresh.md": "aaaa" });
	assert.deepEqual(bodies(home), ["fresh=aaaa"]);
	fs.writeFileSync(path.join(topics, "fresh.md"), "bbbb");
	assert.deepEqual(bodies(home), ["fresh=bbbb"]);
});

test("a same-size overwrite preserving mtime is visible within a single coarse ctime tick", () => {
	const { home, topics } = wikiHome();
	const file = path.join(topics, "saved.md");
	const saved = 946684800;
	fs.writeFileSync(file, "aaaa");
	fs.utimesSync(file, saved, saved);
	// Model a writer that restores the original timestamp on a one-second filesystem.
	const tick = BigInt(Math.floor(Date.now() / 1000));
	const real = fs.lstatSync;
	const spy = mock.method(fs, "lstatSync", (p, opts) => {
		const st = real(p, opts);
		if (p === file && opts?.bigint) {
			st.ctimeNs = tick * 1_000_000_000n;
			st.ctimeMs = tick * 1000n;
		}
		return st;
	});
	try {
		syncBuiltinESMExports();
		const [before] = listWikiPages(home, "global", home);
		fs.writeFileSync(file, "bbbb");
		fs.utimesSync(file, saved, saved);
		const [after] = listWikiPages(home, "global", home);
		assert.equal(after.rawText, "bbbb");
		assert.notEqual(after.sha256, before.sha256);
	} finally {
		spy.mock.restore();
		syncBuiltinESMExports();
	}
});

test("a removed page drops out and a new page appears", () => {
	const { home, topics } = settled.removed;
	assert.deepEqual(bodies(home), ["alpha=alpha body", "beta=beta body"]);
	fs.rmSync(path.join(topics, "alpha.md"));
	fs.writeFileSync(path.join(topics, "gamma.md"), "gamma body");
	assert.deepEqual(bodies(home), ["beta=beta body", "gamma=gamma body"]);
});

test("a kept page replaced by a link is skipped, not served from the cache", (t) => {
	const { home, topics } = settled.link;
	const file = path.join(topics, "alpha.md");
	const outside = path.join(home, "outside.md");
	fs.writeFileSync(outside, "outside body");
	assert.deepEqual(bodies(home), ["alpha=alpha body"]);
	assert.deepEqual(opensUnder(home, () => listWikiPages(home, "global", home)), [], "the page is kept before the swap");
	fs.rmSync(file);
	try {
		fs.symlinkSync(outside, file, "file");
	} catch (e) {
		if (e.code === "EPERM" || e.code === "EACCES") return t.skip("this account may not create symlinks");
		throw e;
	}
	assert.deepEqual(bodies(home), []);
});

test("each listing returns its own objects: changing one result does not reach the next", () => {
	const { home } = settled.own;
	listWikiPages(home, "global", home);
	const first = listWikiPages(home, "global", home);
	first[0].sources.push("raw/injected.md");
	first[0].body = "changed by a caller";
	const second = listWikiPages(home, "global", home);
	assert.deepEqual(second[0].sources, []);
	assert.equal(second[0].body, "alpha body");
});
