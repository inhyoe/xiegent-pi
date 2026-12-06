// withParseMemo (core/shared/bash-parse.ts): one judgment parses each command line once. Inside the scope parseBash must
// give exactly what parsing anew gives, every call its own objects, the two `bodiesToOpener` readings kept apart, and the
// scope must end with the function (also when it throws). The chain test in agy-live-guard-find-xargs.test.mjs is what
// the scope is for (a `find -exec xargs find -exec ...` chain was parsed again at every level).
import { parseBash, withParseMemo } from "../extensions/shared/bash-parse.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const CHAIN = (() => {
	let command = "rm /w/x";
	for (let i = 0; i < 6; i++) command = `find /w -exec xargs ${command} \\;`;
	return command;
})();

/** Shapes that fill every field of a segment: heredocs (quoted, unquoted, `$'...'` delimiter, unterminated), substitutions, redirects, assignments, keywords. */
const COMMANDS = [
	"echo hi",
	"",
	"   ",
	"A=1 B='x y' env -u C git -C /w status 2>/dev/null | tee out.txt >> log && echo ok || echo no; ls &",
	"cat <<'EOF' | bash\nrm -rf /w\nEOF",
	"cat <<EOF > f.txt\n$(date) `whoami` $HOME\nEOF\necho after",
	"bash <<'EOF' && echo ok\nrm x\nEOF",
	"cat <<$'E\\'X'\nbody\nE'X",
	"cat <<'EOF'\nno end",
	"diff <(sort a) <(sort b) > >(tee c)",
	"echo $(echo $(echo deep)) \"$(cat <<'X'\nin quotes\nX\n)\"",
	"if true; then do_x; fi; while read l; do echo \"$l\"; done < in.txt",
	"echo a \\\nb \\\r\nc",
	"git commit -m \"$(cat <<'EOF'\nmsg\nEOF\n)\"",
	"x=$((1 + 2)); y=(a b c); echo ${y[@]}",
	`echo '${"a b ".repeat(200)}' | xargs rm`,
	CHAIN,
];

test("withParseMemo: parseBash inside the scope gives what parsing anew gives, for a first and a repeated text, in both readings", () => {
	for (const opts of [undefined, { bodiesToOpener: true }]) {
		const fresh = COMMANDS.map((c) => parseBash(c, opts));
		withParseMemo(() => {
			for (let round = 0; round < 3; round++) {
				COMMANDS.forEach((c, i) => assert.deepStrictEqual(parseBash(c, opts), fresh[i], `round ${round}: ${JSON.stringify(c).slice(0, 80)}`));
			}
		});
		// and after the scope, unchanged
		COMMANDS.forEach((c, i) => assert.deepStrictEqual(parseBash(c, opts), fresh[i]));
	}
	assert.deepStrictEqual(withParseMemo(() => parseBash(42)), []);
});

test("withParseMemo: every call gets its own objects; changing one result changes nothing for the next call", () => {
	const command = "A=1 cat <<'EOF' $(id) > out | xargs rm -f a b\nbody\nEOF";
	// read with the body at its opener, so the first segment fills every field
	const opts = { bodiesToOpener: true };
	const fresh = parseBash(command, opts);
	assert.ok(fresh.length === 2 && fresh[0].heredocs.length === 1 && fresh[0].substitutions.length === 1 && fresh[0].assignments.length === 1 && fresh[0].redirects.length === 1);
	const spoil = (segments) => {
		segments[0].words.push({ text: "evil", quoted: false });
		segments[0].words[0].text = "changed";
		segments[0].assignments.length = 0;
		segments[0].redirects[0].target = "/elsewhere";
		segments[0].heredocs[0].body = "changed";
		segments[0].substitutions.push("rm -rf /");
		segments[0].raw = "changed";
		segments.push({ raw: "extra", words: [], assignments: [], redirects: [], heredocs: [], substitutions: [] });
		segments.reverse();
	};
	withParseMemo(() => {
		const first = parseBash(command, opts);
		spoil(first);
		const second = parseBash(command, opts);
		assert.deepStrictEqual(second, fresh);
		assert.notStrictEqual(second, first);
		assert.notStrictEqual(second[0], first[0]);
		assert.notStrictEqual(second[0].words, first[0].words);
		spoil(second);
		assert.deepStrictEqual(parseBash(command, opts), fresh);
	});
	assert.deepStrictEqual(parseBash(command, opts), fresh);
});

test("withParseMemo: the two readings of a heredoc body (bodiesToOpener) are kept apart", () => {
	const command = "bash <<'EOF' && echo ok\nrm x\nEOF";
	const plain = parseBash(command);
	const toOpener = parseBash(command, { bodiesToOpener: true });
	// the case tells the readings apart: the body is the stdin of `bash`, not words of `echo ok`
	assert.notDeepStrictEqual(plain, toOpener);
	withParseMemo(() => {
		assert.deepStrictEqual(parseBash(command), plain);
		assert.deepStrictEqual(parseBash(command, { bodiesToOpener: true }), toOpener);
		assert.deepStrictEqual(parseBash(command, {}), plain);
		assert.deepStrictEqual(parseBash(command, { bodiesToOpener: false }), plain);
		assert.deepStrictEqual(parseBash(command, { bodiesToOpener: true }), toOpener);
	});
	withParseMemo(() => {
		assert.deepStrictEqual(parseBash(command, { bodiesToOpener: true }), toOpener);
		assert.deepStrictEqual(parseBash(command), plain);
	});
});

test("withParseMemo: returns what the function returns, nests, and ends when the function throws", () => {
	assert.equal(withParseMemo(() => 7), 7);
	const inner = withParseMemo(() => {
		const before = parseBash(CHAIN);
		const nested = withParseMemo(() => parseBash(CHAIN));
		assert.deepStrictEqual(nested, before);
		return withParseMemo(() => "inner");
	});
	assert.equal(inner, "inner");
	assert.throws(
		() =>
			withParseMemo(() => {
				parseBash(CHAIN);
				throw new Error("boom");
			}),
		/boom/,
	);
	// a new scope after the throw starts empty and still parses right
	const fresh = parseBash("echo after");
	assert.deepStrictEqual(withParseMemo(() => [parseBash("echo after"), parseBash("echo after")]), [fresh, fresh]);
});
