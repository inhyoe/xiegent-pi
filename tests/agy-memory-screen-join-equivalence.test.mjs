// The faster walk of core/memory/screen.ts (joinLines over code units into one buffer, the starts judged without a set
// or a copy per start) gives what the code-point walk it replaced gave. Each shortcut is pinned by its expected values
// over every UTF-16 code unit where it reads one: what counts as white space (`/\s/`), the character in front of a line
// start (the bearer check), the second character of a start (the shape check), and the copy itself (the old walk,
// restated below, on texts with surrogate pairs, lone halves, markers, spaces and breaks).
import assert from "node:assert/strict";
import { test } from "node:test";
import { joinForScreen, normalizeForScreen, screenBatchTexts, screenWholeText } from "../extensions/xiegent-memory/screen.ts";

const isBreak = (c) => c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029;

/** The walk screen.ts had before (one code point at a time, `/\s/` per character, an array of characters): the reference. */
function oldJoin(text) {
	const isSpace = (ch) => /\s/.test(ch);
	const cps = Array.from(normalizeForScreen(text));
	const out = [];
	let pending = "";
	let afterBreak = false;
	let lineStart = true;
	for (let i = 0; i < cps.length; i++) {
		const ch = cps[i];
		if (isBreak(ch.codePointAt(0))) {
			pending = "";
			afterBreak = true;
			lineStart = true;
			continue;
		}
		if (isSpace(ch)) {
			if (!afterBreak) pending += ch;
			continue;
		}
		if (lineStart && (ch === "-" || ch === "*") && i + 1 < cps.length && cps[i + 1] !== "\n" && isSpace(cps[i + 1])) {
			pending = "";
			afterBreak = true;
			lineStart = false;
			continue;
		}
		lineStart = false;
		if (pending !== "") out.push(pending);
		pending = "";
		afterBreak = false;
		out.push(ch);
	}
	if (pending !== "") out.push(pending);
	return out.join("");
}

test("every code unit is a break, a space or a kept character exactly as /\\s/ and the break rule say", () => {
	for (let u = 0; u <= 0xffff; u++) {
		const c = String.fromCharCode(u);
		const n = normalizeForScreen(c); // removed (""), mapped to a space, or the unit itself
		const code = n.charCodeAt(0);
		const gone = n === "" || isBreak(code);
		const space = !gone && /\s/.test(n);
		assert.equal(joinForScreen(`a${c}b`), gone ? "ab" : `a${n}b`, `a U+${u.toString(16)} b`);
		assert.equal(joinForScreen(`a${c}\nb`), gone || space ? "ab" : `a${n}b`, `a U+${u.toString(16)} LF b`);
		// a dash at a line start is a list marker when a white-space character other than LF follows it (stripBullet's rule)
		const marker = n !== "" && n !== "\n" && /\s/.test(n);
		assert.equal(joinForScreen(`-${c}x`), marker ? "x" : gone ? "-x" : `-${n}x`, `- U+${u.toString(16)} x`);
	}
});

test("the joined copy is the old code-point walk's, with surrogate pairs, lone halves, markers, spaces and breaks", () => {
	const pieces = ["😀", "\ud83d", "\ude00", "􏿿", "\u{e0020}", "- ", "* ", "-\t", "-", "*", " ", "　", " ", " ", "\n", "\r\n", "\t", "\u0000", "\u0085", " ", "x", "key", "ghp_", "Bearer", "한", "​", "﻿", "­"];
	let state = 12345;
	const rnd = (n) => {
		state = (Math.imul(state, 1103515245) + 12345) >>> 0;
		return state % n;
	};
	for (let i = 0; i < 4000; i++) {
		let s = "";
		for (let k = 0, m = 1 + rnd(14); k < m; k++) s += pieces[rnd(pieces.length)];
		assert.equal(joinForScreen(s), oldJoin(s), JSON.stringify(s));
	}
	// long texts: many short lines, one long line, a long run of spaces, wide characters
	for (const s of ["x\n".repeat(30_000), `${"y".repeat(70_000)}\n`, ` ${" ".repeat(50_000)}x`, "😀\n- 항목\r\n".repeat(5_000), "\ud83d\n\ude00".repeat(3_000)]) {
		assert.equal(joinForScreen(s), oldJoin(s));
	}
});

test("the character in front of a line start: only r or R ends a bearer word that the start completes", () => {
	// "beare" + one code unit + a NUL (a break that is not `\s`, so the raw bearer rule cannot match) + 20 token
	// characters. The bearer check at the start of the token reads the six characters in front of it; the token is
	// refused exactly when they lower-case to "bearer", which no code unit but r and R makes (the check skips the copy
	// only for an ASCII unit other than r and R, and an ASCII character lower-cases to one ASCII character).
	const T = "0123456789abcdefghij";
	for (let u = 0; u <= 0xffff; u++) {
		const c = String.fromCharCode(u);
		const refused = !screenWholeText(`x\nbeare${c}\u0000${T}`).ok;
		assert.equal(refused, c === "r" || c === "R", `beare U+${u.toString(16)}`);
	}
	// "bearer" glued to a word character in front of it is no bearer word, unless a line break stood between them (a start).
	for (const word of ["bearer", "beareR", "BEARER"]) {
		assert.equal(screenWholeText(`x${word}\u0000${T}`).ok, true, `x${word}`);
		assert.equal(screenWholeText(`x\n${word}\u0000${T}`).ok, false, `x LF ${word}`);
		assert.equal(screenWholeText(`x.${word}\u0000${T}`).ok, false, `x.${word}`);
		assert.equal(screenWholeText(`${word}\u0000${T}`).ok, false, word);
	}
});

test("the second character of a start: a split shape is refused exactly when its second character is the shape's", () => {
	const B = "A1b2C3d4E5";
	const shapes = [
		[`sk-${B.repeat(3)}`, "k"],
		[`ctx7sk-${B.repeat(2)}`, "t"],
		[`ghp_${B.repeat(4)}`, "h"],
		[`github_pat_${B.repeat(3)}`, "i"],
		["AKIA1234567890ABCDEF", "K"],
		[`AIza${"A".repeat(35)}`, "I"],
		[`xoxb-${B.repeat(2)}`, "o"],
		[`eyJ${"a".repeat(12)}.${"b".repeat(12)}.${"c".repeat(12)}`, "y"],
		["bearer\t0123456789abcdefghij", "eE"],
	];
	// Every ASCII and Latin-1 unit, the surrogates' edges, the spaces and separators, and one unit in 61 of the rest.
	const units = [];
	for (let u = 0; u <= 0xffff; u++) if (u < 0x180 || (u >= 0x2000 && u <= 0x206f) || u === 0x3000 || u === 0xfeff || (u >= 0xd7ff && u <= 0xd801) || (u >= 0xdbff && u <= 0xdc01) || u === 0xdfff || u % 61 === 0) units.push(u);
	for (const [shape, second] of shapes) {
		for (const u of units) {
			const d = String.fromCharCode(u);
			const text = `key\n${shape[0]}${d}\n${shape.slice(2)}`;
			assert.equal(!screenWholeText(text).ok, second.includes(d), `${shape.slice(0, 6)} with U+${u.toString(16)} second`);
		}
	}
});

test("a list marker that is dropped is checked again kept; a text with none needs no second copy (same verdicts)", () => {
	const SK = "sk-A1b2C3d4E5A1b2C3d4E5A1b2C3d4E5";
	for (const eol of ["\n", "\r\n", "\r", "\t\n"]) {
		assert.equal(screenWholeText(`key${eol}${SK.slice(0, 2)}${eol}-${eol}${SK.slice(3)}`).ok, false);
		assert.equal(screenWholeText(`key${eol}- ${SK.slice(0, 2)}${eol}-${eol}${SK.slice(3)}`).ok, false);
		assert.equal(screenWholeText(`- one${eol}- two${eol}* three${eol}`).ok, true);
		assert.equal(screenWholeText(`one${eol}two${eol}three${eol}`).ok, true);
	}
});

test("the screen is applied to the whole text before any split: halves of a shape in two batch items, at every cut", () => {
	const B = "A1b2C3d4E5";
	for (const token of [`ghp_${B.repeat(4)}`, `sk-ant-${B.repeat(3)}`, "AKIA1234567890ABCDEF", `xoxp-${B.repeat(2)}`, `eyJ${"a".repeat(12)}.${"b".repeat(12)}.${"c".repeat(12)}`, "Bearer 0123456789abcdefghij"]) {
		for (let at = 1; at < token.length; at++) {
			assert.equal(screenBatchTexts(["the key", token.slice(0, at), token.slice(at)]).ok, false, `${token.slice(0, 6)} cut at ${at}`);
		}
	}
});
