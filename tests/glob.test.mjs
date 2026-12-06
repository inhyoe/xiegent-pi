import assert from "node:assert/strict";
import { test } from "node:test";
import { globToRegExp } from "../extensions/shared/glob.ts";

test("* stays within one segment", () => {
	const re = globToRegExp("src/*.ts");
	assert.ok(re.test("src/a.ts"));
	assert.ok(!re.test("src/sub/a.ts"));
	assert.ok(!re.test("src/a.ts.bak"));
});

test("? matches exactly one non-slash char", () => {
	const re = globToRegExp("file.??.ts");
	assert.ok(re.test("file.ab.ts"));
	assert.ok(!re.test("file.a.ts"));
	assert.ok(!re.test("file.ab/c.ts"));
});

test("** matches everything", () => {
	const re = globToRegExp("**");
	assert.ok(re.test("a.ts"));
	assert.ok(re.test("x/y/a.ts"));
});

test("leading **/ matches any depth including none", () => {
	const re = globToRegExp("**/*.ts");
	assert.ok(re.test("a.ts"));
	assert.ok(re.test("x/y/a.ts"));
	assert.ok(!re.test("a.tsx"));
	assert.ok(!re.test("a.ts.bak"));
});

test("trailing /** matches the bare directory too", () => {
	const re = globToRegExp("dir/**");
	assert.ok(re.test("dir"));
	assert.ok(re.test("dir/a"));
	assert.ok(re.test("dir/a/b"));
	assert.ok(!re.test("dirx/a"));
	assert.ok(!re.test("other/dir/a"));
});

test("mid /**/ matches zero or more segments", () => {
	const re = globToRegExp("a/**/b");
	assert.ok(re.test("a/b"));
	assert.ok(re.test("a/x/b"));
	assert.ok(re.test("a/x/y/b"));
	assert.ok(!re.test("a/b/c"));
	assert.ok(!re.test("a/x"));
});

test("braces alternate", () => {
	const re = globToRegExp("src/{main,util}.ts");
	assert.ok(re.test("src/main.ts"));
	assert.ok(re.test("src/util.ts"));
	assert.ok(!re.test("src/other.ts"));
});

test("braces nest", () => {
	const re = globToRegExp("src/{a,{b,c}}.ts");
	assert.ok(re.test("src/a.ts"));
	assert.ok(re.test("src/b.ts"));
	assert.ok(re.test("src/c.ts"));
	assert.ok(!re.test("src/d.ts"));
});

test("{a,b}/** matches either dir bare or nested", () => {
	const re = globToRegExp("{a,b}/**");
	assert.ok(re.test("a"));
	assert.ok(re.test("b"));
	assert.ok(re.test("a/x"));
	assert.ok(re.test("b/y/z"));
	assert.ok(!re.test("c"));
	assert.ok(!re.test("c/x"));
});

test("dots are literal", () => {
	const re = globToRegExp("lib/a.b.dart");
	assert.ok(re.test("lib/a.b.dart"));
	assert.ok(!re.test("lib/axb.dart"));
});

test("regex specials are literal", () => {
	assert.ok(globToRegExp("a(b).ts").test("a(b).ts"));
	assert.ok(!globToRegExp("a(b).ts").test("ab.ts"));
	assert.ok(globToRegExp("a+b.ts").test("a+b.ts"));
	assert.ok(!globToRegExp("a+b.ts").test("aaab.ts"));
	assert.ok(globToRegExp("a$b.ts").test("a$b.ts"));
	assert.ok(globToRegExp("a|b.ts").test("a|b.ts"));
	assert.ok(!globToRegExp("a|b.ts").test("a.ts"));
	assert.ok(globToRegExp("a[0].ts").test("a[0].ts"));
	assert.ok(!globToRegExp("a[0].ts").test("a0.ts"));
});

test("anchored at both ends", () => {
	assert.ok(!globToRegExp("src/*.ts").test("xsrc/a.ts"));
	assert.ok(!globToRegExp("src/*.ts").test("src/a.ts.bak"));
	assert.ok(!globToRegExp("src/a.ts").test("src/a.ts/extra"));
});
