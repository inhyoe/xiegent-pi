// pi #27 (agy copy of the screen, same file): the screen of a text that is about to be split judges each line start by
// its own characters, so a token that begins on a line after a word character is refused whatever the length of the
// text or of the token. Before, the windows cut from the joined text shrank to 64 characters on a text of tens of
// thousands of lines (a split JWT passed after 40,000 repeats) and could not hold a token longer than the window.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { applyWrite, ensureRepo } from "../extensions/xiegent-memory/store.ts";
import { screenBatchTexts, screenMemory, screenWholeText } from "../extensions/xiegent-memory/screen.ts";

const B = "A1b2C3d4E5"; // base64url-ish filler
const jwt = (a, b, c) => `eyJ${"a".repeat(a)}.${"b".repeat(b)}.${"c".repeat(c)}`;
const JWT = jwt(36, 150, 43);
const GH = `ghp_${B.repeat(4)}`;
const AWS = "AKIA1234567890ABCDEF";
const SK = `sk-${B.repeat(3)}`;
const refused = (text) => assert.equal(screenWholeText(text).ok, false, `must be refused: ${JSON.stringify(text.slice(0, 60))}... (${text.length} chars)`);
const passes = (text) => assert.equal(screenWholeText(text).ok, true, `must pass: ${JSON.stringify(text.slice(0, 60))}... (${text.length} chars)`);
/** Splits `token` after `at` characters with a line break, behind a word character (so the joined copy has no boundary in front of it). */
const split = (token, at, pad = "key") => `${pad}\n${token.slice(0, at)}\n${token.slice(at)}\n`;

test("a split JWT is refused after any number of line starts (the old window shrank to 64 characters)", () => {
	for (const n of [100, 20_000, 40_000, 60_000, 200_000]) {
		refused(`pad\n${"x\n".repeat(n)}${split(JWT, 20)}`);
		refused(`pad\n${"a\nb\n".repeat(n)}key\n${JWT}`);
	}
});

test("a token longer than the old 4,096-character window is refused (a large-claims JWT, long segments)", () => {
	for (const [a, b, c] of [
		[4090, 150, 43],
		[4096, 150, 43],
		[8000, 150, 43],
		[36, 4050, 43],
		[36, 4096, 43],
		[36, 20_000, 43],
		[36, 150, 20_000],
		[5000, 5000, 5000],
	]) {
		const token = jwt(a, b, c);
		refused(`key\n${token}\n`);
		refused(split(token, 20));
		refused(split(token, token.length - 5));
		refused(`pad\n${"x\n".repeat(30_000)}${split(token, 40)}`);
	}
});

test("every token shape split at every early position, behind a word character, in a long text", () => {
	const big = `pad\n${"x\n".repeat(50_000)}`;
	const shapes = [
		GH,
		`gho_${B.repeat(4)}`,
		`ghu_${B.repeat(4)}`,
		`ghs_${B.repeat(4)}`,
		`ghr_${B.repeat(4)}`,
		AWS,
		SK,
		`sk-ant-${B.repeat(3)}`,
		`sk-proj-${B.repeat(3)}`,
		`github_pat_${B.repeat(3)}`,
		`xoxb-${B.repeat(2)}`,
		`xoxa-${B.repeat(2)}`,
		`xoxp-${B.repeat(2)}`,
		`xoxr-${B.repeat(2)}`,
		`xoxs-${B.repeat(2)}`,
		`AIza${"A".repeat(35)}`,
		`ctx7sk-${B.repeat(2)}`,
		JWT,
	];
	for (const token of shapes) {
		for (let at = 1; at < Math.min(token.length, 60); at++) refused(`${big}${split(token, at)}`);
	}
});

test("a Bearer token split across lines is refused whatever separates it from the word Bearer (tab, line break, space)", () => {
	const T = "0123456789abcdefghij";
	for (const sep of [" ", "\t", "\n", " \n", "\t\n", "\r\n", "\u0000", "\u0001", "\u2028", "\u0085", " \t "]) {
		for (const word of ["Bearer", "bearer", "BEARER", "BeArEr"]) {
			for (const head of ["", "key\n", "pad\n" + "x\n".repeat(40_000), "a.", "token: "]) {
				for (let cut = 1; cut < T.length; cut += 3) {
					refused(`${head}${word}${sep}${T.slice(0, cut)}\n${T.slice(cut)}`);
				}
			}
		}
	}
	// A Bearer token with no split (the raw check), and a short value or a word that only starts like Bearer, stay as they were.
	refused("Bearer\t0123456789abcdef");
	passes("Bearer\tshort");
	passes("BearerAuthenticationProvider\nxxxxxxxxxxxxxxxxxxxx");
	passes("my bearer\nshort");
});

test("a dash or star that begins a line is not a list marker when it is part of the secret (CRLF, tab, wide space after it)", () => {
	const BODY3 = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
	const after = ["\n", "\r\n", "\r", "\t\n", " \n", "\u3000\n", "\u2003\r\n"];
	for (const eol of after) {
		const token = (tok, cut) => `key${eol}${tok.slice(0, cut)}${eol}-${eol}${tok.slice(cut + 1)}`;
		refused(token(SK, 2));
		refused(token(`ctx7sk-${B.repeat(2)}`, 6));
		refused(token(`xoxb-${B.repeat(2)}`, 4));
		refused(token(`sk-ant-${B.repeat(3)}`, 2));
		refused(`key${eol}-${eol}----BEGIN PRIVATE KEY-----${eol}${BODY3}${eol}-----END PRIVATE KEY-----${eol}`);
		refused(`key${eol}-----BEGIN PRIVATE KEY-----${eol}${BODY3}${eol}-${eol}----END PRIVATE KEY-----${eol}`);
		refused(`key${eol}- ----BEGIN PRIVATE KEY-----${eol}${BODY3}${eol}- ----END PRIVATE KEY-----${eol}`);
		refused(`key${eol}* ${SK.slice(0, 2)}${eol}-${eol}${SK.slice(3)}`);
	}
	// A real list of items is still joined as the store joins it, and honest bullets are not refused.
	passes("- first item\n- second item\n- third item\n");
	passes("- first item\r\n- second item\r\n- third item\r\n");
	passes("key\n-\nvalue\n* star\n");
});

test("a private key whose header or footer is split by a line break, or by a space then a break, is refused", () => {
	const BODY = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
	for (const kind of ["", "RSA ", "EC ", "OPENSSH ", "ENCRYPTED "]) {
		const begin = `-----BEGIN ${kind}PRIVATE KEY-----`;
		const end = `-----END ${kind}PRIVATE KEY-----`;
		refused(`${begin}\n${BODY}\n${end}\n`);
		const sepAfter = [`\n`, ` \n`, `\t\n`, `\r\n`, ` \r\n`, `\u0000`, `\u2028`, `\u0085`, `\u001b`];
		for (const sep of sepAfter) {
			// the break falls between any two words of the header and of the footer
			for (let i = 1; i < begin.length; i++) if (begin[i] === " ") refused(`pad\n${begin.slice(0, i)}${sep}${begin.slice(i + 1)}\n${BODY}\n${end}\n`);
			for (let i = 1; i < end.length; i++) if (end[i] === " ") refused(`pad\n${begin}\n${BODY}\n${end.slice(0, i)}${sep}${end.slice(i + 1)}\n`);
			refused(`${begin.replace("BEGIN ", "BEGIN" + sep)}\n${BODY}\n${end.replace("END ", "END" + sep)}\n`);
		}
		// after a long text, so no window or size rule can matter
		refused(`pad\n${"x\n".repeat(60_000)}${begin.slice(0, 10)} \n${begin.slice(11)}\n${BODY}\n${end}\n`);
	}
	// A key pasted into a list: every line carries a bullet; the header and footer may be cut in the middle of a word,
	// with any whitespace (also wide spaces) around the cut.
	const BODY2 = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
	const key = (b, e) => `${b}\n${BODY2}\n${e}\n`;
	for (const bullet of ["- ", "* ", "  - ", "-  "]) {
		const lines = ["-----BEGIN RSA PRIVATE KEY-----", BODY2, "-----END RSA PRIVATE KEY-----"];
		refused(lines.map((l) => bullet + l).join("\n"));
		const cut = ["-----BEGIN RSA PRIV", "ATE KEY-----", BODY2, "-----END RSA PRIV", "ATE KEY-----"];
		refused(cut.map((l) => bullet + l).join("\n"));
		const cut2 = ["-----BEGIN ", "RSA ", "PRIVATE ", "KEY-----", BODY2, "-----END ", "RSA ", "PRIVATE ", "KEY-----"];
		refused(cut2.map((l) => bullet + l).join("\n"));
	}
	for (const ws of [" ", "\u3000", "\u2003", "\u00a0", "\u2009", "\t", " \u3000 "]) {
		refused(key(`-----BEGIN${ws}PRIVATE${ws}KEY-----`, `-----END${ws}PRIVATE${ws}KEY-----`));
		refused(key(`-----BEGIN${ws}\nPRIVATE${ws}KEY-----`, `-----END${ws}\nPRIVATE${ws}KEY-----`));
		refused(key(`-----BEGIN PRI${ws}\nVATE KEY-----`, `-----END PRIVATE${ws}\nKEY-----`));
		refused(key(`-----BEGIN RSA${ws}\n PRIVATE KEY-----`, "-----END RSA PRIVATE KEY-----"));
	}
	// A header or footer cut both between words and inside a word (the security review's inputs).
	refused("-----BEGIN \nPRIVATE KE\nY-----\nMIIEvQIBADAN\n-----END PRIVATE KEY-----");
	refused("-----BEGIN P\nRIVATE KEY-----\nMIIE\n-----END \nPRIVATE KEY-----");
	refused("Authorization: bearer\nabcdefgh\nijklmnop0123");
	// A valid header followed by other footers or stray END words before the real footer.
	const real = "-----END PRIVATE KEY-----";
	for (const fake of ["-----END x", "-----END CERTIFICATE-----", "-----END", "-----END RSA", "-----END PRIVATE", "-----END PRIVATE KEY", "-----END p-----"]) {
		refused(`-----BEGIN PRIVATE KEY-----\n${BODY2}\n${fake}\n${BODY2}\n${real}`);
		refused(`-----BEGIN PRIVATE KEY-----\n${BODY2}\n${(fake + "\n").repeat(5000)}${real}`);
		refused(`-----BEGIN \nPRIVATE KEY-----\n${fake}-----\n${real.slice(0, 12)}\n${real.slice(12)}`);
	}
	// Fake headers and footers in front of a real pair.
	refused(`-----BEGIN x-----\n-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----\n${BODY2}\n${real}`);
	// Many fake footers with no header are not keys.
	passes(`${("-----END x" + "\n").repeat(20_000)}`);
	// #25: a valid header alone (or a footer alone) is a secret shape, even followed by many fake footers, and even in a
	// sentence that quotes it: the body after a header is key material whether or not the footer was pasted.
	refused(`-----BEGIN PRIVATE KEY-----\n${("-----END x" + "\n").repeat(20_000)}`);
	refused("Use -----BEGIN PRIVATE KEY----- headers carefully.\nThe end marker follows.");
	// honest texts about keys are not refused
	passes("BEGIN\nPRIVATE\nKEY\nrotation notes");
	passes("-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n");
});

test("the shapes this screen restates still match the rules of redact.ts (drift fails here)", () => {
	const source = fs.readFileSync(new URL("../extensions/shared/redact.ts", import.meta.url), "utf8").split(String.fromCharCode(13, 10)).join(String.fromCharCode(10));
	// Each rule of redact.ts that screen.ts's tokenBeginsAt restates, as written in RULES. If one changes, update tokenBeginsAt too.
	for (const rule of [
		"/\\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g",
		"/\\bctx7sk-[A-Za-z0-9_-]{16,}/g",
		"/\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g",
		"/\\bgithub_pat_[A-Za-z0-9_]{20,}/g",
		"/\\bAKIA[0-9A-Z]{16}/g",
		"/\\bxox[abprs]-[A-Za-z0-9-]{10,}/g",
		"/\\bAIza[0-9A-Za-z_-]{35}/g",
		"/\\beyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}/g",
		"/\\b(bearer\\s+)[A-Za-z0-9._~+/=-]{16,}/gi",
	]) {
		assert.ok(source.includes(rule), `redact.ts no longer has the rule ${rule}: update tokenBeginsAt in screen.ts and this list`);
	}
	// A rule added to redact.ts (a regex literal that starts with the word-boundary escape in the RULES list) must be restated
	// here and in tokenBeginsAt: count the token rules and compare with the list above.
	const rulesAt = source.indexOf("const RULES");
	const rulesEnd = source.indexOf("];", rulesAt);
	const tokenRules = source
		.slice(rulesAt, rulesEnd)
		.split("\n")
		.filter((l) => l.startsWith("\t[/\\b") || l === "\tredactJwts,");
	assert.equal(tokenRules.length, 9, `redact.ts RULES has ${tokenRules.length} word-boundary token rules; this test restates 9: update tokenBeginsAt and this test`);
	// And the behaviour: a sample at the minimum length is refused when split, one character less passes (per shape).
	const edges = [
		[`sk-${"a".repeat(20)}`, `sk-${"a".repeat(19)}`],
		[`ctx7sk-${"a".repeat(16)}`, `ctx7sk-${"a".repeat(15)}`],
		[`ghp_${"a".repeat(20)}`, `ghp_${"a".repeat(19)}`],
		[`github_pat_${"a".repeat(20)}`, `github_pat_${"a".repeat(19)}`],
		[`AKIA${"A".repeat(16)}`, `AKIA${"A".repeat(15)}`],
		[`xoxb-${"a".repeat(10)}`, `xoxb-${"a".repeat(9)}`],
		[`AIza${"a".repeat(35)}`, `AIza${"a".repeat(34)}`],
		[jwt(10, 10, 10), jwt(10, 10, 9)],
		[`Bearer\t${"a".repeat(16)}`, `Bearer\t${"a".repeat(15)}`],
	];
	for (const [yes, no] of edges) {
		refused(`key\n${yes.slice(0, 8)}\n${yes.slice(8)}`);
		passes(`key\n${no.slice(0, 8)}\n${no.slice(8)}!`);
	}
});

test("NUL and control characters inside or around the token cannot hide it, in a text longer than 32,767 characters", () => {
	const filler = "word\n".repeat(20_000);
	assert.ok(filler.length > 32_767);
	for (const ctl of ["\u0000", "\u0001", "\u0007", "\u001b", "\u007f", "\u0085", "\u2028", "\u2029", "\r", "\t", "\u200b", "\ufeff"]) {
		// A zero-width character is no break: "key" glued to the token has no word boundary in front of it, with or without it.
		if (!/[\u200b\ufeff]/.test(ctl)) refused(`${filler}key${ctl}${GH.slice(0, 7)}${ctl}${GH.slice(7)}`);
		refused(`${filler}key\n${GH.slice(0, 7)}${ctl}${GH.slice(7)}`);
		refused(`${filler}key${ctl}\n${JWT.slice(0, 30)}${ctl}\n${JWT.slice(30)}`);
	}
	// A NUL is itself a line break for the joiner: a token cut by one is whole again.
	refused(`${filler}k\n${AWS.slice(0, 6)}\u0000${AWS.slice(6)}`);
});

test("a token a little longer than the old window is refused, at every window size the old code used", () => {
	// The old window was clamp(floor(4,000,000 / line starts), 64, 4096): n lines give that size; a token of size + k
	// characters did not fit in it. Build the n that gives each size, and a JWT of the right length.
	const jwtOfLength = (len) => {
		const rest = len - 3 - 2; // eyJ and the two dots
		const b = 12;
		const c = 12;
		return `eyJ${"a".repeat(rest - b - c)}.${"b".repeat(b)}.${"c".repeat(c)}`;
	};
	for (const size of [64, 100, 128, 256, 512, 1024, 2048, 4000, 4096]) {
		const lines = Math.ceil(4_000_000 / size);
		for (const extra of [1, 2, 10, 100]) {
			const token = jwtOfLength(size + extra);
			assert.ok(token.length > size);
			refused(`pad\n${"x\n".repeat(lines)}key\n${token.slice(0, 20)}\n${token.slice(20)}\n`);
		}
	}
});

test("a token that begins inside a failed JWT-looking run is still found, and a failed JWT does not hide the next one", () => {
	// The JWT at the first line start has no dots and fails; the sk- key begins on a later line start inside that run.
	refused(`key\neyJ${"a".repeat(40)}\n${SK.slice(0, 8)}\n${SK.slice(8)}`);
	refused(`key\neyJ${"a".repeat(40)}\n${GH.slice(0, 5)}\n${GH.slice(5)}`);
	// A failed JWT (third segment too short, ended by a character outside the token set), then a whole token split at a later line start.
	refused(`key\n${jwt(20, 20, 5)}!\nkey\n${JWT.slice(0, 15)}\n${JWT.slice(15)}`);
	refused(`key\n${jwt(20, 20, 5)}!\n${jwt(20, 20, 5)}!\nkey\n${JWT.slice(0, 15)}\n${JWT.slice(15)}`);
	// Many failed starts in a row, then a real one.
	refused(`${"key\neyJ" + "a".repeat(12) + "!\n".repeat(1)}`.repeat(2_000) + `key\n${JWT.slice(0, 15)}\n${JWT.slice(15)}`);
});

test("honest long texts are not refused: key-like words, short values, dotted names", () => {
	passes(`pad\n${"sk-a.\nghp_x.\neyJ.\nAKIA.\nbear.\n".repeat(20_000)}`);
	passes(`pad\n${"eyJ\n".repeat(60_000)}`);
	passes(`pad\n${"a.b.c\n".repeat(60_000)}`);
	passes(`note\n${"The key\nskills are\nfine\n".repeat(20_000)}`);
	passes(`한국어 노트\n${"- 항목\n".repeat(40_000)}끝`);
	passes(`${"x".repeat(100_000)}\n${"y".repeat(100_000)}\n`);
});

test("bounded time: starts that all begin like a token, very long runs, a huge number of lines", () => {
	const cases = {
		jwtStarts: "eyJ\n".repeat(150_000),
		jwtRunNoDots: `key\neyJ${"a".repeat(300_000)}\n`,
		jwtManyInRun: `key\n${"eyJabcdefghijklmnop".repeat(20_000)}\n`,
		jwtDotsRun: `key\n${"eyJaaaaaaaaaaaa.".repeat(20_000)}\n`,
		skStarts: "sk-\n".repeat(150_000),
		ghStarts: "ghp_\n".repeat(150_000),
		bearerStarts: "bearer\n".repeat(100_000),
		wordPerLine: "x\n".repeat(300_000),
		pkBegins: "-----BEGIN\n".repeat(150_000),
		pkBeginsFooters: "-----BEGIN PRIVATE KEY-----\n-----END\n".repeat(60_000),
		pkLongCapitals: `-----BEGIN${"A".repeat(500_000)}\nPRIVATE KEY-----\n`,
		pkManyFooters: "-----BEGIN PRIVATE KEY-----\n" + "-----END A\n".repeat(100_000) + "PRIVATE KEY-----\n",
		pkManyFootersFar: "-----BEGIN PRIVATE KEY-----\n" + "-----END\n".repeat(100_000),
		pkManyCapitals: "-----BEGINAAAAAAAAAAAAAAAA\n".repeat(30_000) + "PRIVATE KEY-----\n",
		spaces: ` ${" ".repeat(300_000)}x\n`,
		longLine: `${"y".repeat(500_000)}\n`,
	};
	for (const [name, text] of Object.entries(cases)) {
		const t = Date.now();
		screenWholeText(text);
		const took = Date.now() - t;
		assert.ok(took < 6000, `${name} took ${took} ms`);
	}
});

test("screenBatchTexts: halves of a token in two items are refused after a long first item", () => {
	assert.equal(screenBatchTexts([`pad\n${"x\n".repeat(60_000)}key`, `${JWT.slice(0, 14)}`, JWT.slice(14)]).ok, false);
});

test("a note of 80 KB with a split JWT is refused by the store, and nothing is written", async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "xg-screen-lines-"));
	try {
		ensureRepo(home);
		const cwd = path.join(home, "proj");
		fs.mkdirSync(cwd);
		const text = `description line\n${"x\n".repeat(40_000)}key\n${JWT.slice(0, 20)}\n${JWT.slice(20)}\n`;
		assert.ok(text.length > 80_000);
		await assert.rejects(applyWrite(home, { scope: "global", target: "notes/big.md", action: "add", text, cwd }), (e) => /secret screen/.test(e.message) && !e.message.includes("eyJ"));
		assert.equal(fs.existsSync(path.join(home, "global", "notes", "big.md")), false);
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test("#144 raw single-line tokens: every anchor and exact minimum-length boundary (catches M2b JWT and M10 sk-20)", () => {
	const rawEdges = [
		[`sk-${"a".repeat(20)}`, `sk-${"a".repeat(19)}`],
		[`sk-ant-${"a".repeat(20)}`, `sk-ant-${"a".repeat(15)}`],
		[`sk-proj-${"a".repeat(20)}`, `sk-proj-${"a".repeat(14)}`],
		[`ctx7sk-${"a".repeat(16)}`, `ctx7sk-${"a".repeat(15)}`],
		[`ghp_${"a".repeat(20)}`, `ghp_${"a".repeat(19)}`],
		[`github_pat_${"a".repeat(20)}`, `github_pat_${"a".repeat(19)}`],
		[`AKIA${"A".repeat(16)}`, `AKIA${"A".repeat(15)}`],
		[`xoxb-${"a".repeat(10)}`, `xoxb-${"a".repeat(9)}`],
		[`AIza${"a".repeat(35)}`, `AIza${"a".repeat(34)}`],
		[jwt(10, 10, 10), jwt(10, 10, 9)],
		[`Bearer ${"a".repeat(16)}`, `Bearer ${"a".repeat(15)}`],
	];
	for (const [yes, no] of rawEdges) {
		assert.equal(screenMemory(yes).ok, false, `raw token must be refused: ${yes}`);
		assert.equal(screenWholeText(yes).ok, false, `single-line wholeText must refuse: ${yes}`);
		assert.equal(screenMemory(no).ok, true, `one char below min must pass: ${no}`);
		assert.equal(screenWholeText(no).ok, true, `single-line wholeText below min must pass: ${no}`);
	}
	const pem = "-----BEGIN RSA PRIVATE KEY-----abc-----END RSA PRIVATE KEY-----";
	assert.equal(screenMemory(pem).ok, false, "raw private key must be refused");
	assert.equal(screenWholeText(pem).ok, false, "single-line wholeText private key must be refused");
});

test("#144 non-string inputs: Uint8Array throws TypeError and String object is screened like a string", () => {
	assert.throws(() => screenMemory(/** @type {any} */ (new Uint8Array([1, 2, 3]))), TypeError);
	assert.equal(screenMemory(/** @type {any} */ (new String(`sk-${"a".repeat(20)}`))).ok, false);
	assert.equal(screenMemory(/** @type {any} */ (new String("plain safe note"))).ok, true);
});
