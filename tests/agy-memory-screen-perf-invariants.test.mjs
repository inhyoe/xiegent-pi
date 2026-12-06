// Regression and invariant tests for core/memory/screen.ts fast paths.
// Every assertion verifies exact main behavior (verdicts, reason strings, joinForScreen, normalizeForScreen,
// and buffer isolation across calls) without relaxing any rule or limit.
import assert from "node:assert/strict";
import { test } from "node:test";
import { joinForScreen, maskMemory, normalizeForScreen, screenBatchTexts, screenMemory, screenWholeText } from "../extensions/xiegent-memory/screen.ts";

const B = "A1b2C3d4E5";
const GH = `ghp_${B.repeat(4)}`;
const SK = `sk-${B.repeat(3)}`;
const AWS = "AKIA1234567890ABCDEF";
const JWT = `eyJ${"a".repeat(12)}.${"b".repeat(12)}.${"c".repeat(12)}`;
const MARK_NAME = "REDACTED";
const REDACTED_SECRET = `[${MARK_NAME}:secret]`;

const RAW_SHAPE = "matches a known secret shape";
const JOINED_SHAPE = "matches a known secret shape, once list markers, line breaks, tabs and control characters are removed";
const ASSIGN_REASON = "looks like a credential assignment (a secret-like name followed by = or : and a value of 8+ characters)";

test("reason strings stay byte-exact: raw secret vs joined secret vs credential assignment vs URL/env", () => {
	// Raw token shape -> no SUFFIX
	assert.deepEqual(screenWholeText(`prefix ${GH} suffix`), { ok: false, reason: RAW_SHAPE });
	// Split token shape -> with SUFFIX
	assert.deepEqual(screenWholeText(`key\n${GH.slice(0, 7)}\n${GH.slice(7)}`), { ok: false, reason: JOINED_SHAPE });
	// URL password in raw -> RAW_SHAPE (requires ":" and "://")
	assert.deepEqual(screenWholeText("connect https://user:secretpass@db.local/app"), { ok: false, reason: RAW_SHAPE });
	// Uppercase env assignment in raw -> RAW_SHAPE (redact ENV_ASSIGN_RE runs before ASSIGN_RE)
	assert.deepEqual(screenWholeText("MY_API_KEY=abcdefgh"), { ok: false, reason: RAW_SHAPE });
	assert.deepEqual(screenWholeText("MY_API_KEY:abcdefgh"), { ok: false, reason: RAW_SHAPE });
	// Lowercase credential assignment -> ASSIGN_REASON (length 7 passes, length 8 fails)
	assert.deepEqual(screenWholeText("password=1234567"), { ok: true });
	assert.deepEqual(screenWholeText("password=12345678"), { ok: false, reason: ASSIGN_REASON });
	assert.deepEqual(screenWholeText("password: 1234567"), { ok: true });
	assert.deepEqual(screenWholeText("password: 12345678"), { ok: false, reason: ASSIGN_REASON });
	// Redacted placeholder is ignored by ENV_ASSIGN_RE negative lookahead, then caught by ASSIGN_RE (length >= 8)
	assert.deepEqual(screenWholeText(`MY_API_KEY=${REDACTED_SECRET}`), { ok: false, reason: ASSIGN_REASON });
	// ASSIGN_RE suffix cap boundary: 256 matches, 257 does not
	assert.deepEqual(screenWholeText(`password${"a".repeat(256)}=12345678`), { ok: false, reason: ASSIGN_REASON });
	assert.deepEqual(screenWholeText(`password${"a".repeat(257)}=12345678`), { ok: true });
	// ENV_ASSIGN_RE suffix cap boundary: 128 -> RAW_SHAPE, 129 -> falls through to ASSIGN_RE (<=256)
	assert.deepEqual(screenWholeText(`API_KEY${"A".repeat(128)}=12345678`), { ok: false, reason: RAW_SHAPE });
	assert.deepEqual(screenWholeText(`API_KEY${"A".repeat(129)}=12345678`), { ok: false, reason: ASSIGN_REASON });
	// No "=" or ":" -> cannot trigger URL/ENV/ASSIGN
	assert.deepEqual(screenWholeText("API_KEY PASSWORD SECRET TOKEN bearer short"), { ok: true });
});

test("raw private key scan matches redactPrivateKeys control flow and reason (raw vs joined)", () => {
	const BODY = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
	// Valid raw private key -> RAW_SHAPE (no SUFFIX)
	assert.deepEqual(screenWholeText(`-----BEGIN PRIVATE KEY-----\n${BODY}\n-----END PRIVATE KEY-----`), { ok: false, reason: RAW_SHAPE });
	// Invalid END between first BEGIN and second BEGIN: redactPrivateKeys skips to after invalid END, finds second pair
	const secondPair = `-----BEGIN PRIVATE KEY-----\n${BODY}\n-----END bad! PRIVATE KEY-----\n-----BEGIN RSA PRIVATE KEY-----\n${BODY}\n-----END RSA PRIVATE KEY-----`;
	assert.deepEqual(screenWholeText(secondPair), { ok: false, reason: RAW_SHAPE });
	// Split private key header -> the raw pair does not match, but since #25 the valid footer alone is a raw shape
	const splitPk = `-----BEGIN\nPRIVATE KEY-----\n${BODY}\n-----END PRIVATE KEY-----`;
	assert.deepEqual(screenWholeText(splitPk), { ok: false, reason: RAW_SHAPE });
	// Split header and split footer -> nothing matches raw, the joined copy (all white space removed) catches it with SUFFIX
	const splitBoth = `-----BEGIN\nPRIVATE KEY-----\n${BODY}\n-----END\nPRIVATE KEY-----`;
	assert.deepEqual(screenWholeText(splitBoth), { ok: false, reason: JOINED_SHAPE });
	// Invalid raw END followed by valid END without second BEGIN: redactPrivateKeys skips past END (no raw pair match),
	// and since #25 the valid header alone is a raw shape
	const fakeEndThenReal = `-----BEGIN PRIVATE KEY-----\n${BODY}\n-----END x PRIVATE KEY-----\n-----END PRIVATE KEY-----`;
	assert.deepEqual(screenWholeText(fakeEndThenReal), { ok: false, reason: RAW_SHAPE });
});

test("non-ASCII whitespace, invisible characters, and lone surrogate joining across line breaks", () => {
	// Non-ASCII spaces and invisibles
	for (const ch of ["\u00a0", "\u1680", "\u2007", "\u202f", "\u3000", "\u2003", "\u2028", "\u2029", "\ufeff", "\u200b", "\u00ad", "\ufe0f", "\u3164", "\u034f"]) {
		const norm = normalizeForScreen(`a${ch}b`);
		assert.equal(typeof norm, "string");
		// Token split by non-ASCII space/invisible + newline
		assert.equal(screenWholeText(`key\n${GH.slice(0, 6)}${ch}\n${GH.slice(6)}`).ok, false, `ch U+${ch.codePointAt(0).toString(16)}`);
	}
	// NBSP-family mapped to plain space by normalizeForScreen
	for (const nbsp of ["\u00a0", "\u1680", "\u2007", "\u202f"]) {
		assert.equal(normalizeForScreen(`x${nbsp}y`), "x y");
	}
	// Lone high surrogate (0xDB40) + LF + lone low surrogate (0xDC20) joins into U+E0020 (Default_Ignorable_Code_Point).
	// screenJoined re-normalizes non-ASCII joined copies so U+E0020 is stripped for redact() (at a word boundary),
	// while lineStartTokenMatches reads the un-renormalized `joined` string (behind a word char -> passes, matching main).
	const splitBySurrogateTag = `${GH.slice(0, 8)}\udb40\n\udc20${GH.slice(8)}`;
	assert.deepEqual(screenWholeText(splitBySurrogateTag), { ok: false, reason: JOINED_SHAPE });
	const splitBySurrogateBehindWord = `key\n${GH.slice(0, 8)}\udb40\n\udc20${GH.slice(8)}`;
	assert.deepEqual(screenWholeText(splitBySurrogateBehindWord), { ok: true });
	// Same for non-ASCII space between words with no secret
	assert.deepEqual(screenWholeText("hello\u3000world\u00a0test"), { ok: true });
});

test("control characters between words and after list markers (\\x00-\\x1f, \\x7f, C1)", () => {
	// List marker rule: `^\s*[-*]` followed by whitespace other than LF (`\n`).
	assert.equal(joinForScreen("- x"), "x");
	assert.equal(joinForScreen("  -  x"), "x");
	assert.equal(joinForScreen("* x"), "x");
	assert.equal(joinForScreen("-\tx"), "x");
	assert.equal(joinForScreen("-\rx"), "x");
	assert.equal(joinForScreen("-\vx"), "x");
	assert.equal(joinForScreen("-\fx"), "x");
	// LF after dash is NOT a list marker: dash stays
	assert.equal(joinForScreen("-\nx"), "-x");
	// NUL / ESC / DEL after dash are breaks but NOT `\s`: dash stays
	for (const ctl of ["\x00", "\x01", "\x07", "\x1b", "\x7f", "\u0085"]) {
		assert.equal(joinForScreen(`-${ctl}x`), "-x", `ctl U+${ctl.charCodeAt(0).toString(16)}`);
	}
	// Single-line ASCII strings with no breaks: marker vs non-marker vs whitespace-only
	assert.equal(joinForScreen(""), "");
	assert.equal(joinForScreen("   "), "   ");
	assert.equal(joinForScreen("hello world"), "hello world");
	assert.equal(joinForScreen("   hello   "), "   hello   ");
	assert.equal(joinForScreen("-   "), "");
	assert.equal(joinForScreen("  *  "), "");
	assert.equal(joinForScreen("-"), "-");
	assert.equal(joinForScreen("-x"), "-x");
	// Control characters inside tokens and between Bearer and value
	for (const code of [0x00, 0x01, 0x08, 0x09, 0x0b, 0x0c, 0x0d, 0x1f, 0x7f, 0x80, 0x85, 0x9f]) {
		const c = String.fromCharCode(code);
		assert.equal(screenWholeText(`key${c}${GH.slice(0, 6)}${c}${GH.slice(6)}`).ok, false, `token ctl 0x${code.toString(16)}`);
		assert.equal(screenWholeText(`pad\nBearer${c}0123456789abcdef`).ok, false, `bearer ctl 0x${code.toString(16)}`);
	}
});

test("inline candidate-start invariants: cancelled pending spaces, markers between chars, split Bearer", () => {
	// Pending space cancelled by LF: `s` at line start + space + LF + `k-...` joins to `keysk-...`!
	assert.deepEqual(screenWholeText(`key\n${SK.slice(0, 1)} \n${SK.slice(1)}`), { ok: false, reason: JOINED_SHAPE });
	assert.deepEqual(screenWholeText(`key\n${GH.slice(0, 1)}   \n${GH.slice(1)}`), { ok: false, reason: JOINED_SHAPE });
	assert.deepEqual(screenWholeText(`key\n${AWS.slice(0, 1)} \r\n${AWS.slice(1)}`), { ok: false, reason: JOINED_SHAPE });
	assert.deepEqual(screenWholeText(`key\n${JWT.slice(0, 1)} \n${JWT.slice(1)}`), { ok: false, reason: JOINED_SHAPE });
	// Pending space NOT cancelled (no LF after space): `keys k-...` must NOT match `sk-...`
	assert.deepEqual(screenWholeText(`key\n${SK.slice(0, 1)} ${SK.slice(1)}`), { ok: true });
	// List marker between first and second character of token
	assert.deepEqual(screenWholeText(`key\n${SK.slice(0, 1)}\n- ${SK.slice(1)}`), { ok: false, reason: JOINED_SHAPE });
	assert.deepEqual(screenWholeText(`key\n${GH.slice(0, 1)}\n* ${GH.slice(1)}`), { ok: false, reason: JOINED_SHAPE });
	// Bearer split after its first letter `b` behind a word char + newline (must record `b` in bearerStarts)
	const T = "0123456789abcdef";
	assert.deepEqual(screenWholeText(`x\nb\nearer\n${T}`), { ok: false, reason: JOINED_SHAPE });
	assert.deepEqual(screenWholeText(`x\nB\nEARER\u0000${T}`), { ok: false, reason: JOINED_SHAPE });
	// Bearer glued to preceding word char without a break must still pass
	assert.deepEqual(screenWholeText(`xb\nearer\n${T}`), { ok: true });
	assert.deepEqual(screenWholeText(`xBearer\u0000${T}`), { ok: true });
	// Repeated single-char lines ending in 'r' followed by non-token then real split token
	assert.deepEqual(screenWholeText(`${"r\n".repeat(200)}key\n${GH.slice(0, 5)}\n${GH.slice(5)}`), { ok: false, reason: JOINED_SHAPE });
	// Non-ASCII space after 'b' at line start does not crash or alter verdict
	assert.deepEqual(screenWholeText(`x\nb\u3000earer\n${T}`), { ok: true });
	assert.deepEqual(screenWholeText(`x\nb\u3000\nearer\n${T}`), { ok: false, reason: JOINED_SHAPE });
});

test("reusable scratch buffers do not leak across calls or sizes (around 512 KiB boundary)", () => {
	const sizes = [512 * 1024 - 1, 512 * 1024, 512 * 1024 + 1, 600 * 1024];
	const saved = [];
	for (const sz of sizes) {
		const big = `${"a\n".repeat(Math.floor(sz / 2))}${sz % 2 ? "z" : ""}`;
		assert.equal(big.length, sz);
		const jBig = joinForScreen(big);
		saved.push([jBig.length, jBig.slice(0, 10), jBig.slice(-10)]);
		assert.equal(screenWholeText(big).ok, true);
		// Immediately follow with a tiny clean string and a tiny secret string
		const jSmall = joinForScreen("hi\nthere");
		assert.equal(jSmall, "hithere");
		assert.deepEqual(screenWholeText("ok\nline"), { ok: true });
		assert.deepEqual(screenWholeText(`k\n${GH.slice(0, 6)}\n${GH.slice(6)}`), { ok: false, reason: JOINED_SHAPE });
	}
	// Earlier returned strings must be immutable and untouched
	for (let i = 0; i < sizes.length; i++) {
		const sz = sizes[i];
		const expectedLen = Math.floor(sz / 2) + (sz % 2);
		assert.equal(saved[i][0], expectedLen);
	}
	// screenMemory and maskMemory basic smoke
	assert.deepEqual(screenMemory("clean note"), { ok: true });
	assert.deepEqual(screenMemory(`secret ${GH}`), { ok: false, reason: RAW_SHAPE });
	assert.equal(maskMemory("clean\u00a0note"), "clean note");
	assert.deepEqual(screenBatchTexts(["key", GH.slice(0, 5), GH.slice(5)]), { ok: false, reason: JOINED_SHAPE });
});
