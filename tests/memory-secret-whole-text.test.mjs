// The memory write path screens the WHOLE original text before it is split into rules items,
// note description/body, worklog lines or batch items, and again with line breaks, tabs and control
// characters removed. A secret broken across pieces must not slip through. Every write goes to a
// temp memory home (tmpDir) through the `home` argument, never to the real ~/.xiegent/memory.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import * as screen from "../extensions/xiegent-memory/screen.ts";
import { applyBatch, applyWrite, ensureRepo, readNote, readRules } from "../extensions/xiegent-memory/store.ts";
import { redact } from "../extensions/shared/redact.ts";
import { tmpDir } from "./tmp.mjs";

// Secrets are assembled at run time so this file holds no literal that looks like a credential.
const GH = ["ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
const AWS = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
const SK = ["sk", "-proj-", "Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2Ji1Hg0Fe9Dc8Ba7"].join("");
const PW_HALF_A = "password=Correct";
const PW_HALF_B = "HorseBattery";

function freshHome() {
	const home = tmpDir("xmem-secret-home-");
	ensureRepo(home);
	return home;
}
const work = () => tmpDir("xmem-secret-work-");
const git = (home, ...a) =>
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: home, encoding: "utf8" }).trim();
const snapshot = (home) => `${git(home, "rev-parse", "HEAD")}|${git(home, "status", "--porcelain")}`;
const rulesReq = (text, section = "all") => ({ scope: "global", target: `rules:${section}`, action: "add", text, cwd: "." });
const noteReq = (name, text) => ({ scope: "global", target: `notes/${name}.md`, action: "add", text, cwd: "." });

/** The batch is refused as a secret and the message carries no part of the secret. */
async function refused(home, reqs, leaks) {
	let err;
	try {
		await applyBatch(home, reqs);
	} catch (e) {
		err = e;
	}
	assert.ok(err, `expected a refusal for ${JSON.stringify(reqs.map((r) => r.text?.slice(0, 40)))}`);
	assert.match(err.message, /refusing to write; .*secret screen/, err.message);
	for (const piece of leaks) {
		for (let i = 0; i + 6 <= piece.length; i += 3) assert.ok(!err.message.includes(piece.slice(i, i + 6)), `message echoes ${piece.slice(i, i + 6)}`);
	}
}

/** Refused (see refused), and the repo (HEAD, index, work tree) and the rules file are exactly as before. */
async function assertRefused(home, reqs, leaks) {
	const before = snapshot(home);
	const rulesBefore = readRules(home, "global", ".");
	await refused(home, reqs, leaks);
	assert.equal(snapshot(home), before, "a refused write changes no git state");
	assert.equal(readRules(home, "global", "."), rulesBefore, "a refused write changes no rules file");
}

async function assertWritten(home, req) {
	const res = await applyWrite(home, req);
	assert.match(res.commit, /^[0-9a-f]{40}$/);
}

const SPLIT_POINTS = [4, 5, 6, 10, 20, GH.length - 1];
const BREAKS = ["\n", "\r\n", "\r", "\t", "\n\n", "\n- ", "\n  * ", " \n", " \r\n  ","\u2028"];

test("rules add: a token split across lines, bullets, CR, CRLF or tab is refused at every split point", async () => {
	const home = freshHome();
	const before = snapshot(home);
	for (const brk of BREAKS) {
		for (const at of SPLIT_POINTS) {
			// "the key" ends in a word character, so the break in front of the secret is lost when lines are joined
			for (const lead of ["Prefer small PRs.\n", "the key\n", ""]) {
				const text = `${lead}${GH.slice(0, at)}${brk}${GH.slice(at)}`;
				await refused(home, [rulesReq(text)], [GH.slice(at), GH.slice(0, at + 1)]);
			}
		}
	}
	assert.equal(snapshot(home), before);
});

test("rules add: other shapes (AWS key, sk- key) split by a line break, and a one-line credential assignment, are refused", async () => {
	const home = freshHome();
	for (const [secret, at] of [[AWS, 8], [AWS, 4], [SK, 5], [SK, 20]]) {
		await assertRefused(home, [rulesReq(`${secret.slice(0, at)}\n${secret.slice(at)}`)], [secret.slice(at)]);
		await assertRefused(home, [rulesReq(`- ${secret.slice(0, at)}\r\n- ${secret.slice(at)}`)], [secret.slice(at)]);
	}
	// a credential assignment on one line is still refused wherever it sits in a long multi-line text
	await assertRefused(home, [rulesReq(`first\n${PW_HALF_A}${PW_HALF_B}\nlast`)], [PW_HALF_B]);
	await assertRefused(home, [noteReq("pw", `d\nline\n\t${PW_HALF_A}${PW_HALF_B}`)], [PW_HALF_B]);
});

test("a secret at the very start, the very end and in the middle of a text is still refused", async () => {
	const home = freshHome();
	await assertRefused(home, [rulesReq(`${GH} is the token`)], [GH]);
	await assertRefused(home, [rulesReq(`the token is ${GH}`)], [GH]);
	await assertRefused(home, [rulesReq(`one\n${GH}\ntwo`)], [GH]);
	await assertRefused(home, [rulesReq(`${GH.slice(0, 12)}\n${GH.slice(12)}`)], [GH.slice(12)]); // the whole text is the secret
	await assertRefused(home, [rulesReq(`line one\nline two\n${GH.slice(0, 12)}\n${GH.slice(12)}`)], [GH.slice(12)]); // at the end of the text
	await assertRefused(home, [rulesReq(`${GH.slice(0, 12)}\n${GH.slice(12)}\nline one\nline two`)], [GH.slice(12)]); // at the start of the text
});

test("notes add: a token split between the description line and the body, or inside the body, is refused", async () => {
	const home = freshHome();
	await assertRefused(home, [noteReq("a", `see ${GH.slice(0, 12)}\n${GH.slice(12)}`)], [GH.slice(12)]);
	await assertRefused(home, [noteReq("b", `short description\n\nbody ${GH.slice(0, 15)}\r\n${GH.slice(15)}`)], [GH.slice(15)]);
	await assertRefused(home, [noteReq("c", `short description\n\nbody ${GH.slice(0, 15)}\t${GH.slice(15)} tail`)], [GH.slice(15)]);
	await assertRefused(home, [noteReq("d", `${AWS.slice(0, 6)}\n${AWS.slice(6)}`)], [AWS.slice(6)]);
});

test("notes replace: new text that spells a token across a line break is refused", async () => {
	const home = freshHome();
	await assertWritten(home, noteReq("keep", "keep description\nbody line one\nPLACEHOLDER\n"));
	const before = readNote(home, "global", ".", "keep.md");
	await assertRefused(
		home,
		[{ scope: "global", target: "notes/keep.md", action: "replace", old: "PLACEHOLDER", text: `${GH.slice(0, 9)}\n${GH.slice(9)}`, cwd: "." }],
		[GH.slice(9)],
	);
	assert.equal(readNote(home, "global", ".", "keep.md"), before);
});

test("worklog add: a token split across lines of the entry, or by a control character, is refused", async () => {
	const home = freshHome();
	const cwd = work();
	const entry = (tail) => `- 요청: 정리\n- 한 일: 키 ${tail}\n- 결과: 완료\n- 남은 일: 없음`;
	const before = snapshot(home);
	for (const brk of ["\n", "\r\n", "\t", "\0", "\x01"]) {
		await assert.rejects(
			applyWrite(home, { scope: "project", target: "worklog", action: "add", text: entry(`${GH.slice(0, 10)}${brk}${GH.slice(10)}`), cwd }),
			(e) => /refusing to write; .*secret screen/.test(e.message) && !e.message.includes(GH.slice(10, 16)),
			`worklog break ${JSON.stringify(brk)}`,
		);
	}
	assert.equal(snapshot(home), before);
});

test("batch: halves of one secret in two items (same or different targets) are refused and the clean items are not written either", async () => {
	const home = freshHome();
	await assertRefused(home, [rulesReq(`clean rule\n${GH.slice(0, 12)}`), rulesReq(GH.slice(12))], [GH.slice(12)]);
	await assertRefused(home, [rulesReq(GH.slice(0, 12), "coding"), rulesReq(GH.slice(12), "review")], [GH.slice(12)]);
	await assertRefused(home, [rulesReq(GH.slice(0, 12)), noteReq("half", `d\n${GH.slice(12)}`)], [GH.slice(12)]);
	await assertRefused(home, [rulesReq("clean one"), rulesReq("clean two"), rulesReq(AWS.slice(0, 9)), rulesReq(AWS.slice(9))], [AWS.slice(9)]);
	assert.ok(!readRules(home, "global", ".").includes("clean one"));
});

test("NUL and other control characters inside a secret cannot hide it", async () => {
	const home = freshHome();
	const before = snapshot(home);
	for (const c of ["\0", "\x01", "\x0b", "\x0c", "\x1b", "\x7f", "\u0085"]) {
		await refused(home, [rulesReq(`${GH.slice(0, 11)}${c}${GH.slice(11)}`)], [GH.slice(11)]);
		await refused(home, [noteReq("ctl", `d\n${AWS.slice(0, 7)}${c}${AWS.slice(7)}`)], [AWS.slice(7)]);
	}
	assert.equal(snapshot(home), before);
	await assertRefused(home, [rulesReq(`\0\0${GH}\0`)], [GH]);
});

test("text longer than 32,767 characters: a split secret anywhere in it is refused, and the refusal wins over the rules cap", async () => {
	const home = freshHome();
	const filler = "Korean 한국어 filler line with ordinary words.\n".repeat(1500); // about 49,000 characters
	assert.ok(filler.length > 32767);
	await assertRefused(home, [noteReq("long", `description\n${filler}${GH.slice(0, 13)}\n${GH.slice(13)}`)], [GH.slice(13)]);
	await assertRefused(home, [rulesReq(`${filler}${GH.slice(0, 13)}\r\n${GH.slice(13)}`)], [GH.slice(13)]);
	await assertRefused(home, [noteReq("long2", `${GH.slice(0, 13)}\n${GH.slice(13)}\n${filler}`)], [GH.slice(13)]);
});

test("honest text still passes: Korean, tabbed code, long notes, words that look like key prefixes", async () => {
	const home = freshHome();
	await assertWritten(home, rulesReq("한국어로 답한다.\n- 테스트를 먼저 쓴다.\n* 작은 PR로 나눈다."));
	await assertWritten(
		home,
		noteReq("code", ["코드 예시", "", "```js", "function f(x) {", "\tif (x) {", "\t\treturn x;", "\t}", "}", "```", "task-runner skill-set ask-me tokenizer secretary passwordless sk-learn ghp is a prefix"].join("\n")),
	);
	// look-alikes: one per line with ordinary text between them, and all on one line
	await assertWritten(home, noteReq("prefixes", "AKIA alone\n일반 문장\nasks-ghp_short\n일반 문장\nsk-short\n일반 문장\nghp_tooShort\n일반 문장\nxoxb-short\n일반 문장\neyJ not a jwt\n일반 문장\nBearer x"));
	await assertWritten(home, noteReq("prefixes2", "AKIA sk-short ghp_tooShort xoxb-short eyJ.a.b Bearer x api_key password: none"));
	const longNote = `long note\n${"한 줄에 한국어와 english 단어가 섞인 평범한 문장이다.\n".repeat(1500)}`;
	assert.ok(longNote.length > 32767);
	await assertWritten(home, noteReq("longhonest", longNote));
	assert.equal(readNote(home, "global", ".", "longhonest.md").includes("평범한 문장"), true);
	await assertWritten(home, { scope: "project", target: "worklog", action: "add", text: "- 요청: x\n- 한 일: 탭\t이 있는 줄\n- 결과: 완료\n- 남은 일: 없음", cwd: work() });
});

test("honest notes that mention a short credential value, or end a line with a keyword, are not refused after joining", async () => {
	const home = freshHome();
	const honest = [
		"- password: none\n- Next steps follow",
		"token: abc\nSecond line here",
		"secret: n/a\nSee the vault",
		"Rotate the token\nNote: remember this",
		"api_key: TBD\nwho owns it",
		"한국어 비밀번호 설명\npassword: 없음\n다음 줄",
		"Prefer small PRs.\nUse sk-learn and numpy.\nSee the README",
	];
	for (const [i, text] of honest.entries()) {
		assert.equal(screen.screenWholeText(text).ok, true, JSON.stringify(text));
		await assertWritten(home, noteReq(`mention-${i}`, `description ${i}\n${text}`));
	}
});

// Security review round 1: the joined copy must treat a line break as a word boundary where the token begins or
// ends, drop the same whitespace and list markers the store drops, and see through invisible format characters.
const ch = (...codes) => String.fromCharCode(...codes);
const SY = ["AIza", "SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7"].join(""); // AIza + 35
const JWT = ["eyJ", "hbGciOiJIUzI1NiJ9", ".", "eyJ", "x".repeat(300), ".", "abcdefghijklmnop"].join("");

test("review H1: a fixed-length key split over lines is refused when the next line starts with a word character", async () => {
	const home = freshHome();
	const before = snapshot(home);
	await refused(home, [rulesReq(`- ${AWS.slice(0, 8)}\n- ${AWS.slice(8)}\n- Second rule`)], [AWS.slice(8)]);
	await refused(home, [noteReq("aws", `d\n${AWS.slice(0, 8)}\n${AWS.slice(8)}\nnext line`)], [AWS.slice(8)]);
	await refused(home, [rulesReq(`${SY.slice(0, 12)}\n${SY.slice(12, 25)}\n${SY.slice(25)}\nnext`)], [SY.slice(12)]);
	await refused(home, [rulesReq(`${SY.slice(0, 12)}\n${SY.slice(12)}\nnext`)], [SY.slice(12)]);
	assert.equal(snapshot(home), before);
});

test("review H2: an invisible character before the break cannot hide the token start, and a long JWT is not cut off", async () => {
	const home = freshHome();
	const before = snapshot(home);
	for (const code of [0x200b, 0x00ad, 0xfeff, 0x2060, 0x180e, 0x200e, 0x034f, 0xfe0f, 0x3164]) {
		await refused(home, [rulesReq(`the key${ch(code)}\n${GH.slice(0, 10)}\n${GH.slice(10)}`)], [GH.slice(10)]);
		await refused(home, [rulesReq(`x ${GH.slice(0, 10)}${ch(code)}${GH.slice(10)}`)], [GH.slice(10)]); // inside the token (M1)
	}
	await refused(home, [noteReq("jwt", `d\nsee\n${JWT.slice(0, 40)}\n${JWT.slice(40)}`)], [JWT.slice(40, 60)]);
	assert.equal(snapshot(home), before);
});

test("review H3: list markers and whitespace are dropped exactly as the store drops them", async () => {
	const home = freshHome();
	const before = snapshot(home);
	for (const gap of ["\n-" + ch(0xa0), "\n-" + ch(0x3000), "\n-" + ch(0x0b), "\n-" + ch(0x0c), "\n*" + ch(0x2003), "\n" + ch(0x3000), "\n" + ch(0x2003) + "- ", ch(0x3000) + "\n", "\n \t-  "]) {
		await refused(home, [rulesReq(`${GH.slice(0, 10)}${gap}${GH.slice(10)}`)], [GH.slice(10)]);
		await refused(home, [noteReq("gap", `d\n${GH.slice(0, 10)}${gap}${GH.slice(10)}`)], [GH.slice(10)]);
	}
	assert.equal(snapshot(home), before);
});

test("review H4/M3: a URL password behind a long prefix is still caught; two honest lines that only join into a URL are not refused", async () => {
	const home = freshHome();
	await assertRefused(home, [noteReq("url", `d\n${"a".repeat(40)}https://user:hunter2hunter2@db.local/x`)], ["hunter2hunter2"]);
	assert.equal(redact("-abc://u:hunter2hunter2@h").count, 1);
	assert.equal(redact(`${"a".repeat(60)}://u:hunter2hunter2@h`).count, 1);
	for (const [i, text] of ["- http://localhost:3000\n- admin@example.com", "Open http://localhost:8080\nuser@example.com for help", "CI_TOKEN\nNOTES: written down"].entries()) {
		assert.equal(screen.screenWholeText(text).ok, true, JSON.stringify(text));
		await assertWritten(home, noteReq(`join-${i}`, `description\n${text}`));
	}
});

// Review round 2, High-B: the wide invisible-character set is for DETECTION only. Masking (and the rules
// parser-agreement check built on it) keeps the original explicit list, so an emoji is not a hidden-character attack.
const cpx = (...codes) => String.fromCodePoint(...codes);
const EMOJI_ITEMS = [
	`${cpx(0x26a0, 0xfe0f)} 경고 항목`,
	`${cpx(0x2714, 0xfe0f)} 확인 항목`,
	`${cpx(0x2764, 0xfe0f)} 좋아요 항목`,
	`${cpx(0x31, 0xfe0f, 0x20e3)} 첫째 항목`,
	`${cpx(0x1f3f4, 0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f)} 국기 항목`,
	`한글 채움${cpx(0x3164)} 항목`,
	`결합${cpx(0x034f)}문자 항목`,
];

test("review round 2 High-B: rules items with emoji and other format characters are written, and masking leaves them alone", async () => {
	const home = freshHome();
	for (const item of EMOJI_ITEMS) await assertWritten(home, rulesReq(item));
	const rules = readRules(home, "global", ".");
	for (const item of EMOJI_ITEMS) assert.ok(rules.includes(item), item);
	for (const item of EMOJI_ITEMS) assert.equal(screen.maskMemory(item), item);
	assert.equal(screen.maskMemory(`a ${cpx(0x2764, 0xfe0f)} b`), `a ${cpx(0x2764, 0xfe0f)} b`);
	// a real hidden character that changes which line is a rule item is still refused
	await assert.rejects(
		applyBatch(home, [{ scope: "global", target: "rules:all", action: "replace", old: `- ${EMOJI_ITEMS[0]}`, text: `- ${EMOJI_ITEMS[0]}\n${cpx(0x200b)}- 숨은 줄`, cwd: "." }]),
		(e) => /hidden or format characters/.test(e.message),
	);
	// and the detection side still sees through the wide set
	assert.equal(screen.screenWholeText(`x ${GH.slice(0, 10)}${cpx(0xfe0f)}${GH.slice(10)}`).ok, false);
});

test("a text with tens of thousands of line starts is screened in bounded time and still refuses a split token at the end", async () => {
	const t = Date.now();
	const body = "x\n".repeat(60000);
	assert.equal(screen.screenWholeText(`${body}${GH.slice(0, 5)}\n${GH.slice(5)}`).ok, false);
	assert.equal(screen.screenWholeText(`${"- a\n".repeat(60000)}${AWS.slice(0, 5)}\n${AWS.slice(5)}\nnext`).ok, false);
	assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms`);
});

test("screenWholeText and screenBatchTexts: unit behavior", () => {
	assert.equal(typeof screen.screenWholeText, "function");
	assert.equal(typeof screen.screenBatchTexts, "function");
	assert.equal(screen.screenWholeText("hello\nworld\tok").ok, true);
	assert.equal(screen.screenWholeText(`${GH.slice(0, 7)}\n${GH.slice(7)}`).ok, false);
	assert.equal(screen.screenWholeText(`${GH.slice(0, 7)}\0${GH.slice(7)}`).ok, false);
	const r = screen.screenWholeText(`${GH.slice(0, 7)}\n${GH.slice(7)}`);
	assert.ok(!String(r.reason).includes(GH.slice(7, 13)));
	assert.equal(screen.screenBatchTexts(["a", "b"]).ok, true);
	assert.equal(screen.screenBatchTexts([GH.slice(0, 9), GH.slice(9)]).ok, false);
	assert.equal(screen.screenBatchTexts([]).ok, true);
	assert.equal(screen.screenBatchTexts([""]).ok, true);
});

// Joining the lines of a long multi-line text must not make the screen quadratic: a refused or accepted
// write holds the memory lock the whole time. Each case is far past the size where a quadratic scan takes
// many seconds, and passes in milliseconds when the scan is linear.
test("long adversarial texts are screened in bounded time", async () => {
	const home = freshHome();
	const cases = {
		wordPerLine: "x\n".repeat(60000),
		dotsPerLine: "a.\n".repeat(60000),
		plusPerLine: "a+\n".repeat(60000),
		keywordsPerLine: "PASSWORD\n".repeat(15000),
		keywordLowerPerLine: "password\n".repeat(15000),
		oneLongToken: "q".repeat(120000),
	};
	for (const [name, body] of Object.entries(cases)) {
		const t = Date.now();
		const r = screen.screenWholeText(body);
		const ms = Date.now() - t;
		assert.ok(ms < 3000, `${name}: ${ms} ms`);
		assert.equal(typeof r.ok, "boolean");
	}
	const t = Date.now();
	await assertRefused(home, [noteReq("slow", `d\n${cases.dotsPerLine}${GH.slice(0, 9)}\n${GH.slice(9)}`)], [GH.slice(9)]);
	assert.ok(Date.now() - t < 6000, `a refusal took ${Date.now() - t} ms`);
});

test("redact(): a long run that only looks like a URL scheme or a variable name is scanned in bounded time and real secrets still match", () => {
	const t = Date.now();
	redact("a.".repeat(60000));
	redact("a+".repeat(60000));
	redact("PASSWORD".repeat(12000));
	assert.ok(Date.now() - t < 3000, `${Date.now() - t} ms`);
	assert.equal(redact("postgres://user:hunter2hunter2@db.example.com/x").count, 1);
	assert.equal(redact("git+ssh://deploy:abcdefghij@host/x").count, 1);
	assert.equal(redact("MY_API_KEY=abcdefgh12345678").count, 1);
	assert.equal(redact("DATABASE_PASSWORD: abcdefgh12345678").count, 1);
});

// #25: a private-key header with no footer, or a footer with no header, is a secret shape on its own: the body after a
// header is key material whether or not the footer was pasted.
const PEM_BODY = ["b3Blbn", "NzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ"].join("");
const pem = (word, kind) => ["-----", word, " ", kind, "PRIVATE KEY", "-----"].join("");
test("#25: a private-key header alone or a footer alone is refused, in rules and notes, whole or split", async () => {
	const home = freshHome();
	const texts = [
		`${pem("BEGIN", "OPENSSH ")}\n${PEM_BODY}`,
		`${PEM_BODY}\n${pem("END", "RSA ")}`,
		pem("BEGIN", ""),
		pem("END", "EC "),
		`key: ${pem("BEGIN", "RSA ")} ${PEM_BODY}`,
		`- ${pem("BEGIN", "ENCRYPTED ")}\n- ${PEM_BODY}`,
		// split by a break or a bullet: the joined copy with all white space removed reads as one header or footer
		`-----BEGIN RSA\nPRIVATE KEY-----\n${PEM_BODY}`,
		`${PEM_BODY}\n-----END\n- RSA PRIVATE KEY-----`,
	];
	for (const text of texts) {
		assert.equal(screen.screenWholeText(text).ok, false, JSON.stringify(text));
		await assertRefused(home, [rulesReq(text)], [PEM_BODY]);
		await assertRefused(home, [noteReq("pem", text)], [PEM_BODY]);
	}
	for (const text of texts.slice(0, 6)) assert.equal(screen.screenMemory(text).ok, false, `screenMemory ${JSON.stringify(text)}`);
});

// #169: real key headers that the [A-Z ]* label rule missed: a PGP key ("PRIVATE KEY BLOCK") and a label with a digit (TSS2).
test("#169: a PGP private key block header or footer, and a label with a digit, are refused alone, whole or split", async () => {
	const home = freshHome();
	const pgp = (word) => ["-----", word, " PGP ", "PRIVATE KEY", " BLOCK-----"].join("");
	const texts = [
		`${pgp("BEGIN")}\n\n${PEM_BODY}`,
		`${PEM_BODY}\n${pgp("END")}`,
		`${pem("BEGIN", "TSS2 ")}\n${PEM_BODY}`,
		pem("END", "TSS2 "),
		// split by a break: the joined copy with all white space removed reads as one header
		`-----BEGIN PGP\nPRIVATE KEY BLOCK-----\n${PEM_BODY}`,
	];
	for (const text of texts) {
		assert.equal(screen.screenWholeText(text).ok, false, JSON.stringify(text));
		await assertRefused(home, [rulesReq(text)], [PEM_BODY]);
		await assertRefused(home, [noteReq("pem169", text)], [PEM_BODY]);
	}
	for (const text of texts.slice(0, 4)) assert.equal(screen.screenMemory(text).ok, false, `screenMemory ${JSON.stringify(text)}`);
});

test("#169: a PGP public key block and other PGP armor still pass", async () => {
	const home = freshHome();
	for (const [i, text] of [
		"-----BEGIN PGP PUBLIC KEY BLOCK-----\nmQINBF\n-----END PGP PUBLIC KEY BLOCK-----",
		"-----BEGIN PGP SIGNATURE-----\niQIz\n-----END PGP SIGNATURE-----",
		"-----BEGIN PGP MESSAGE-----\nhQEM\n-----END PGP MESSAGE-----",
		"-----BEGIN PGP PRIVATE KEY BLOCKS-----",
	].entries()) {
		assert.equal(screen.screenWholeText(text).ok, true, JSON.stringify(text));
		await assertWritten(home, noteReq(`honest-pgp-${i}`, text));
	}
});

test("#25: honest text near the private-key shape still passes", async () => {
	const home = freshHome();
	for (const [i, text] of [
		"-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----",
		"-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----",
		"the private key file starts with a BEGIN line",
		"PRIVATE KEY----- alone, and -----BEGIN RSA PRIVATE KEY without its dashes",
		"-----BEGIN rsa PRIVATE KEY----- (lower case is not the PEM shape)",
		"-----BEGIN RSA-PSS PRIVATE KEY-----",
	].entries()) {
		assert.equal(screen.screenWholeText(text).ok, true, JSON.stringify(text));
		await assertWritten(home, noteReq(`honest-pem-${i}`, text));
	}
});

test("#25: many headers or a long run of capitals after a header are screened in bounded time", () => {
	// The last one: many invalid headers and one far "PRIVATE KEY-----": the raw pair scan must not look for that far
	// tail again from every candidate (PR #168 review).
	const texts = ["-----BEGIN ".repeat(100000), `-----BEGIN ${"A".repeat(1_000_000)}`, "-----END A".repeat(100000), `-----BEGIN\n${"A\n".repeat(200000)}`];
	texts.push(`${"-----BEGIN x".repeat(200000)}PRIVATE KEY-----`);
	for (const text of texts) {
		const t = Date.now();
		const r = screen.screenWholeText(text);
		assert.ok(Date.now() - t < 3000, `${Date.now() - t} ms`);
		assert.equal(r.ok, true);
	}
});

// #28: a Bearer token whose value starts on the next line (after a bullet) or after a NUL. Already refused on main (the
// line-start check of #46 / #139); kept here as the issue's own probes.
test("#28: the issue's Bearer probes are refused", async () => {
	const home = freshHome();
	const VALUE = ["abcdef0123456789", "ABCDEFxyz"].join("");
	for (const text of [`Authorization: Bearer\n- ${VALUE}`, `Bearer\0${VALUE}`]) {
		await assertRefused(home, [rulesReq(text)], [VALUE]);
		await assertRefused(home, [noteReq("bearer", text)], [VALUE]);
	}
});

// #21: spellings of a private-key header that the exact five-dash, one-space shape missed.
test("#21: a key header with wide spaces, other dashes or line markers between its parts is refused", async () => {
	const home = freshHome();
	const [D, B, P, K] = ["-".repeat(5), "BEGIN", "PRIVATE", "KEY"];
	const wide = ch(0x3000);
	for (const text of [
		`${D}${B} RSA ${P}  ${K}${D}`,
		`${D} ${B} ${P} ${K} ${D} ${PEM_BODY}`,
		`${D}${B}${wide}${P}${ch(0x2003)}${K}${D}`,
		`---- ${B} SSH2 ENCRYPTED ${P} ${K} ----`,
		`${ch(0x2014)}${B} ${P} ${K}${ch(0x2014)}`,
		`> ${D}${B} RSA\r\n> ${P} ${K}${D}\r\n> ${PEM_BODY}`,
		`1. ${D}${B} RSA\n2. ${P} ${K}${D}`,
		`| ${D}${B} RSA |\n| ${P}${ch(0x200b)} ${K}${D} |`,
	]) {
		assert.match(screen.screenWholeText(text).reason ?? "", /^matches a known secret shape/, JSON.stringify(text));
		await assertRefused(home, [noteReq("pem21", text)], [PEM_BODY]);
	}
	for (const text of [
		`${B} ${P} ${K} is the first line of the file - see the docs`,
		`| -- | -- |\n| ${P} ${K} | ${B} |\n| -- | -- |`,
		`${D}${B} PUBLIC  ${K}${D}`,
		`---\n${B}\n---\n${P} ${K} 설명\n---\nEND\n---`,
	]) assert.equal(screen.screenWholeText(text).ok, true, JSON.stringify(text));
});

test("#21: a key header split over two writes is refused by the second write", async () => {
	const home = freshHome();
	await assertWritten(home, rulesReq(`${"-".repeat(5)}BEGIN RSA`));
	await assertRefused(home, [rulesReq(`PRIVATE KEY${"-".repeat(5)}`)], []);
});

test("#3: a credential value wrapped onto the next line is refused", async () => {
	const home = freshHome();
	for (const text of [
		`${PW_HALF_A}\n${PW_HALF_B}`,
		`${PW_HALF_A}\r\n  ${PW_HALF_B}\r\n끝`,
		`> ${PW_HALF_A}\n> ${PW_HALF_B}`,
		`\`\`\`env\nDB_${PW_HALF_A}${ch(0x200b)}\n${PW_HALF_B}\n\`\`\``,
		"token: Ab3x\nZ9y8X7w6V5",
	]) {
		assert.match(screen.screenWholeText(text).reason ?? "", /^looks like a credential assignment/, JSON.stringify(text));
		await assertRefused(home, [noteReq("wrap", text)], [PW_HALF_B]);
	}
});

test("#3: a short value followed by an ordinary next line passes", () => {
	for (const text of [
		"password: none\nJavaScript",
		"password=...\nJavaScript",
		"token=<value>\r\nsha256",
		"token=Bearer\nPostgreSQL",
		"\`\`\`env\nTOKEN=abc\nDEBUG=1\n\`\`\`",
		"| 이름 | 값 |\n| --- | --- |\n| 1 | password |\n| 2 | token |",
		"password: 금고에 있다\n다음 줄",
		"- token: OAuth\n- TypeScript",
		"token: GitHub\na1b2c3d4",
		"token=Vault\nsrc/app2.ts",
		'token = "Ab3x";\nnextStep2',
	]) assert.equal(screen.screenWholeText(text).ok, true, JSON.stringify(text));
});

test("#3: package names under an sk- name pass, and a real sk- token split over lines is still refused", async () => {
	const home = freshHome();
	const names = ["sk-learn\nnumpy-array-tools", "- sk-learn\n- numpy\n- matplotlib\n- pandas", "sk-learn\r\nPyTorch\r\nTensorFlow"];
	for (const [i, text] of names.entries()) {
		assert.equal(screen.screenWholeText(text).ok, true, JSON.stringify(text));
		await assertWritten(home, noteReq(`names-${i}`, text));
	}
	for (let at = 1; at < SK.length; at++) {
		assert.equal(screen.screenWholeText(`${names[0]}\n${SK.slice(0, at)}\n${SK.slice(at)}`).ok, false, `cut at ${at}`);
		assert.equal(screen.screenWholeText(`- ${SK.slice(0, at)}\r\n- ${SK.slice(at)}`).ok, false, `list, cut at ${at}`);
	}
});

test("an sk- token whose pieces have the shape of names with capitals or digits is refused at every cut", async () => {
	const home = freshHome();
	const token = ["sk", "-", "Abcd12", "EfghIjklMnop34"].join("");
	await assertRefused(home, [rulesReq(`${token.slice(0, 9)}\n${token.slice(9)}`)], [token.slice(9)]);
	for (const key of [token, ["sk", "-", "learn", "Zebra42", "Quick-Lion77"].join("")]) {
		for (let at = 1; at < key.length; at++) {
			for (const brk of ["\n", "\r\n", "\n- "]) assert.equal(screen.screenWholeText(`${key.slice(0, at)}${brk}${key.slice(at)}`).ok, false, `cut at ${at} ${JSON.stringify(brk)}`);
		}
	}
	for (const text of ["sk-learn\nXGBoost\nLightGBM\nh5py", "* sk-learn\n* scikit-image\n* typing_extensions\n* Jinja2"]) {
		assert.equal(screen.screenWholeText(text).ok, true, JSON.stringify(text));
	}
});

test("#21, #3: 200,000 characters of near-matches are screened in under a second", () => {
	for (const unit of ["password=Correct\nplain;x\n", "sk-learn\n", "sk-a\nb\n", "--BEGIN PRIVATE KEY\n", "> - 1. PK", "| - PK", "-PK", "\n"]) {
		const text = `${PW_HALF_A}\nx\n${unit.repeat(Math.ceil(200_000 / unit.length))}`;
		let best = Infinity;
		for (let i = 0; i < 3; i++) {
			const t = performance.now();
			screen.screenWholeText(text);
			best = Math.min(best, performance.now() - t);
		}
		assert.ok(best < 1000, `${JSON.stringify(unit)}: ${best} ms`);
	}
});
