/**
 * Xiegent memory secret screen: stricter than xiegent-redact's redact().
 *
 * redact() is built for tool output and only masks unambiguous token shapes, so
 * `password=CorrectHorseBatteryStaple` passes through it on purpose. Memory is a
 * trust boundary with no human in the loop (Reflection writes JSON straight into
 * git), so writes are screened harder here and rejected instead of masked.
 *
 * A write is rejected when, after normalization, the text either matches a
 * redact() pattern or looks like a credential assignment. A rejected write
 * changes no file and no git state.
 *
 * Limit: shapeless secrets (a bare random string with no name) are not caught.
 */
import { Buffer } from "node:buffer";
import { hasContextCredential, redactText } from "../shared/redact.ts";

export interface ScreenResult {
	ok: boolean;
	reason?: string;
}

/** Zero-width, invisible and other format characters (Unicode Cf and Default_Ignorable_Code_Point), stripped (OmO sync/redact.ts style). */
const INVISIBLE_RE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** Non-breaking spaces, mapped to a plain space. */
const NBSP_RE = /[\u00A0\u1680\u2007\u202F]/g;

/**
 * True iff every UTF-16 code unit in `text` is 7-bit ASCII (0x00..0x7F): in UTF-8 every non-ASCII code unit
 * (including lone surrogates -> U+FFFD, 3 bytes, and surrogate pairs -> 4 bytes for 2 units) encodes to strictly
 * more bytes than its UTF-16 code-unit length. Neither INVISIBLE_RE nor NBSP_RE matches any code point <= 0x7F.
 */
const isAscii = (text: string): boolean => Buffer.byteLength(text, "utf8") === text.length;

export function normalizeForScreen(text: string): string {
	if (typeof text === "string" && isAscii(text)) return text;
	return text.replace(INVISIBLE_RE, "").replace(NBSP_RE, " ");
}

/**
 * The normalization masking and the rules parser-agreement check use (maskMemory): the original explicit list, NOT the wide
 * detection set above. Masking with the wide set stripped U+FE0F, tag characters, U+3164 and U+034F from the text the
 * parser compared, so a rules item with an emoji (a warning sign, a heart, a keycap, a flag) looked like a hidden-character
 * attack and the write was refused.
 */
const MASK_INVISIBLE_RE = /[\u200B-\u200F\u2060-\u206F\uFEFF\u00AD\u202A-\u202E\u180E]/g;
const MASK_NBSP_RE = /[\u00A0\u1680\u2007\u202F]/g;
export function normalizeForMask(text: string): string {
	return text.replace(MASK_INVISIBLE_RE, "").replace(MASK_NBSP_RE, " ");
}

const KEYWORDS = "password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credentials?";
/**
 * Global: every assignment in the text is inspected, not only the first one. The match starts at the
 * keyword (a name prefix before it changes neither the verdict nor the masked text), and the name suffix
 * after it is capped, so a long run of name characters is scanned in linear time. The old lazy unbounded
 * prefix was quadratic (40,000 characters of "a" took 3.8 s), and screenWholeText joins lines into such runs.
 */
const ASSIGN_RE = new RegExp(
	`(?:${KEYWORDS})[A-Za-z0-9_.\\-]{0,256}?["']?\\s*[=:]\\s*([^\\n]+)`,
	"gi",
);
const assignedValue = (raw: string) => raw.trim().replace(/^["']+|["'`;,]+$/g, "");

/**
 * Per-rule boolean regexes mirroring the 9 token shapes of redact.ts (RULES[0..8]), gated by single-character
 * SIMD indexOf checks (`-`, `_`, `A`, `eyJ`, `b`/`B`) so texts without those literal anchors skip regex scans
 * completely. Drift against redact.ts RULES is pinned by tests/memory-screen-line-starts.test.mjs.
 */
const R_SK = /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/;
const R_CTX = /\bctx7sk-[A-Za-z0-9_-]{16,}/;
const R_GH = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/;
const R_GHPAT = /\bgithub_pat_[A-Za-z0-9_]{20,}/;
const R_AKIA = /\bAKIA[0-9A-Z]{16}/;
const R_XOX = /\bxox[abprs]-[A-Za-z0-9-]{10,}/;
const R_AIZA = /\bAIza[0-9A-Za-z_-]{35}/;
const R_JWT = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/;
const RAW_BEARER_RE = /\bbearer\s+[A-Za-z0-9._~+/=-]{16,}/i;

/** Exact boolean equivalent of redact.ts `redactPrivateKeys` (same scan / skip-past-invalid-END flow, no string copies). */
function hasRawPrivateKey(text: string): boolean {
	const BEGIN = "-----BEGIN ";
	const END = "-----END ";
	const TAIL = "PRIVATE KEY-----";
	const upperOrSpace = (from: number, to: number): boolean => {
		for (let i = from; i < to; i++) {
			const c = text.charCodeAt(i);
			if (!((c >= 65 && c <= 90) || c === 32)) return false;
		}
		return true;
	};
	let scan = 0;
	// The first TAIL hit after the current header (and after the current footer): reused while it is still ahead, so many
	// invalid candidates before one far TAIL do not each search for it again (linear, PR #168 review). Reusing it gives
	// the same answer: no TAIL lies between the earlier search start and the hit, so it is also the first TAIL after a later start.
	let headEnd = -1;
	let endTail = -1;
	for (;;) {
		const b = text.indexOf(BEGIN, scan);
		if (b < 0) return false;
		if (headEnd < b + BEGIN.length) {
			headEnd = text.indexOf(TAIL, b + BEGIN.length);
			if (headEnd < 0) return false;
		}
		if (!upperOrSpace(b + BEGIN.length, headEnd)) {
			scan = b + BEGIN.length;
			continue;
		}
		const e = text.indexOf(END, headEnd + TAIL.length);
		if (e < 0) return false;
		if (endTail < e + END.length) {
			endTail = text.indexOf(TAIL, e + END.length);
			if (endTail < 0) return false;
		}
		if (!upperOrSpace(e + END.length, endTail)) {
			scan = e + END.length;
			continue;
		}
		return true;
	}
}

/** Exact boolean equivalent of `redact(norm, { tokensOnly: true }).count > 0` without building masked strings. */
function hasTokenMatch(norm: string): boolean {
	if (norm.includes("-")) {
		if (norm.includes("-----BEGIN ") && hasRawPrivateKey(norm)) return true;
		if (norm.includes("sk-") && R_SK.test(norm)) return true;
		if (norm.includes("xox") && R_XOX.test(norm)) return true;
		if (norm.includes("ctx7sk-") && R_CTX.test(norm)) return true;
	}
	if (norm.includes("_")) {
		if (norm.includes("gh") && R_GH.test(norm)) return true;
		if (norm.includes("github_pat_") && R_GHPAT.test(norm)) return true;
	}
	if (norm.includes("A")) {
		if (norm.includes("AKIA") && R_AKIA.test(norm)) return true;
		if (norm.includes("AIza") && R_AIZA.test(norm)) return true;
	}
	if (norm.includes("eyJ") && R_JWT.test(norm)) return true;
	if (RAW_BEARER_RE.test(norm)) return true;
	return false;
}

export function screenMemory(text: string, opts?: { tokensOnly?: boolean }): ScreenResult {
	const norm = normalizeForScreen(text);
	const r = screenNormalized(norm, opts);
	// Also on a whole resulting file (store.ts), so a key header split over two writes is refused by the second one.
	return r.ok && hasLooseKeyMark(norm) ? { ok: false, reason: "matches a known secret shape" } : r;
}

/** What may stand in front of the text of a line: white space, quote marks, bullets and list numbers. */
const LINE_MARKERS_RE = /^(?:\s|>|[-*+](?=\s)|\d{1,9}[.)](?=\s))+/gm;
/** White space, control characters and table bars. */
const GAPS_RE = /[\s|\u0000-\u001f\u007f-\u009f]+/g;
/** A private-key header or footer without its white space; two dashes of any kind (or one long dash, as editors write `--`) are enough. */
const LOOSE_KEY_MARK_RE = /(?:[-\u2010-\u2015]{2}|[\u2014\u2015])(?:BEGIN|END)[A-Z0-9]*PRIVATEKEY(?:BLOCK)?(?:[-\u2010-\u2015]{2}|[\u2014\u2015])/;

/** True when a private-key header or footer is left once line markers, table bars and all white space are removed (#21). */
function hasLooseKeyMark(norm: string): boolean {
	if (!norm.includes("P") || !norm.includes("K") || !/[-\u2010-\u2015]/.test(norm)) return false;
	return LOOSE_KEY_MARK_RE.test(norm.replace(LINE_MARKERS_RE, "").replace(GAPS_RE, ""));
}

/** An assigned value that runs to the end of its line: an open quote at most, no closing quote, comma or semicolon. */
const OPEN_VALUE_RE = /^["'`]?([A-Za-z0-9+/_.!@#%^&*~=-]+)$/;
/** The next line when it is one unbroken run of 8+ value characters: not a list item, a sentence, an assignment, a file, version or package name, or a commit hash. */
const NEXT_LINE_VALUE_RE = /\n[ \t>]*(?!(?:[0-9a-f]{7,12}|[0-9a-f]{40})(?!\S))([A-Za-z0-9+!@#$%^&*~]{8,512}={0,2})["'`;,]*[ \t]*\r?(?:\n|$)/y;
/** A plain word, number, duration, auth scheme or usual placeholder: "none", "n/a", "TBD", "4096", "24h", "Bearer", "None". */
const PLAIN_VALUE_RE = /^(?:[a-z/_.-]+|[A-Z/_.-]+|[0-9/_.-]+[a-z]{0,2}|[^A-Za-z0-9]+|None|Null|True|False|String|Number|Empty|Hidden|Bearer|Basic|OAuth2?)$/;

/**
 * True when a credential value is wrapped onto the next line ("password=Correct", then the rest). Honest notes end a line
 * with "token: abc" and go on with a word, so the first part must be no plain word and the next line must look like a value:
 * small letters and digits mixed, or, after "=", also an inner capital or a symbol. Other wrapped values are not caught.
 */
function hasWrappedAssignment(norm: string): boolean {
	for (const m of norm.matchAll(ASSIGN_RE)) {
		const first = OPEN_VALUE_RE.exec(m[1].trim())?.[1];
		if (first === undefined || PLAIN_VALUE_RE.test(first)) continue;
		NEXT_LINE_VALUE_RE.lastIndex = m.index + m[0].length;
		const next = NEXT_LINE_VALUE_RE.exec(norm)?.[1];
		if (next === undefined) continue;
		if (/[a-z]/.test(next) && /[0-9]/.test(next)) return true;
		if (m[0].slice(0, m[0].length - m[1].length).includes("=") && /[a-z][A-Z]|[A-Za-z][!@#$%^&*+~]/.test(next)) return true;
	}
	return false;
}

/** screenMemory on a text normalizeForScreen already gave (screenWholeText normalizes once for this and for joinLines). */
function screenNormalized(norm: string, opts?: { tokensOnly?: boolean }): ScreenResult {
	if (hasTokenMatch(norm) || (norm.includes("-----") && privateKeyMarkIn(norm, " "))) {
		return { ok: false, reason: "matches a known secret shape" };
	}
	if (opts?.tokensOnly) return { ok: true };
	// URL_PASSWORD_RE (`://`), ENV_ASSIGN_RE (`[=:]`), and ASSIGN_RE (`[=:]`) all require ASCII "=" or ":".
	if (norm.includes("=") || norm.includes(":")) {
		// The token shapes already passed above. Check only the two context rules, without masking.
		if (hasContextCredential(norm)) {
			return { ok: false, reason: "matches a known secret shape" };
		}
		for (const m of norm.matchAll(ASSIGN_RE)) {
			if (assignedValue(m[1]).length >= 8) {
				return { ok: false, reason: "looks like a credential assignment (a secret-like name followed by = or : and a value of 8+ characters)" };
			}
		}
	}
	return { ok: true };
}

/** A control character that ends or breaks a line: every C0 and C1 control (NUL, TAB, CR, LF, ESC, DEL, NEL...) and the Unicode line and paragraph separators. */
const isBreak = (c: number) => c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029;
const isWordChar = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || c === 95 || (c >= 97 && c <= 122);
/**
 * The whitespace stripBullet and trim() act on (JS `\s`: also NBSP, U+3000, U+2003...), so the joined copy drops what the
 * store drops. Asked of one UTF-16 code unit: below U+00A0, `\s` is exactly TAB, LF, VT, FF, CR and the space; from U+00A0 on
 * the regex itself answers (the memory-screen-join-equivalence test compares every code unit with `/\s/`).
 */
const SPACE_RE = /\s/;
const isSpaceCode = (c: number) => (c < 0xa0 ? c === 32 || (c >= 9 && c <= 13) : SPACE_RE.test(String.fromCharCode(c)));
/** Any 7-bit ASCII control/break code unit (0x00..0x1F or 0x7F), i.e. outside printable ASCII 0x20..0x7E. */
const ASCII_BREAK_RE = /[^ -~]/;

/** Per-ASCII-byte flags: bit 0 = wordChar ([A-Za-z0-9_]), bit 1 = first character of any tokenBeginsAt shape. */
const ASCII_FLAGS = new Uint8Array(128);
for (let c = 0; c < 128; c++) {
	let f = 0;
	if (isWordChar(c)) f |= 1;
	if (c === 115 || c === 99 || c === 103 || c === 65 || c === 120 || c === 98 || c === 66 || c === 101) f |= 2;
	ASCII_FLAGS[c] = f;
}

/**
 * Expected ASCII second code unit(s) for `mayBeginToken(c, d)` when both `c` and `d` are ASCII (0 = none).
 * Checked only for printable non-space ASCII `d` (33..126), so 0 never matches.
 */
const WANT_SECOND1 = new Uint8Array(128);
const WANT_SECOND2 = new Uint8Array(128);
WANT_SECOND1[115] = 107; // sk
WANT_SECOND1[99] = 116; // ct
WANT_SECOND1[103] = 104;
WANT_SECOND2[103] = 105; // gh, gi
WANT_SECOND1[65] = 75;
WANT_SECOND2[65] = 73; // AK, AI
WANT_SECOND1[120] = 111; // xo
WANT_SECOND1[98] = 101;
WANT_SECOND2[98] = 69; // be, bE
WANT_SECOND1[66] = 101;
WANT_SECOND2[66] = 69; // Be, BE
WANT_SECOND1[101] = 121; // ey

/**
 * Reusable scratch buffers for the synchronous ASCII joinLines path (capped at 512 KiB so very large inputs never
 * retain memory). Only freshly copied JS strings escape joinLines, so no state leaks across calls.
 */
const MAX_SCRATCH_BYTES = 512 * 1024;
let scratchInBuf: Buffer = Buffer.allocUnsafe(0);
let scratchOutBuf: Buffer = Buffer.allocUnsafe(0);
let scratchInU8: Uint8Array = new Uint8Array(0);
let scratchOutU8: Uint8Array = new Uint8Array(0);

function getAsciiScratch(n: number): [Buffer, Buffer, Uint8Array, Uint8Array] {
	if (n > MAX_SCRATCH_BYTES) {
		const inBuf = Buffer.allocUnsafe(n);
		const outBuf = Buffer.allocUnsafe(n);
		return [
			inBuf,
			outBuf,
			new Uint8Array(inBuf.buffer, inBuf.byteOffset, inBuf.byteLength),
			new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength),
		];
	}
	if (scratchInBuf.length < n) {
		const cap = Math.min(MAX_SCRATCH_BYTES, Math.max(4096, n));
		scratchInBuf = Buffer.allocUnsafe(cap);
		scratchOutBuf = Buffer.allocUnsafe(cap);
		scratchInU8 = new Uint8Array(scratchInBuf.buffer, scratchInBuf.byteOffset, scratchInBuf.byteLength);
		scratchOutU8 = new Uint8Array(scratchOutBuf.buffer, scratchOutBuf.byteOffset, scratchOutBuf.byteLength);
	}
	return [scratchInBuf, scratchOutBuf, scratchInU8, scratchOutU8];
}

interface JoinLinesResult {
	joined: string;
	/** Ascending offsets in `joined` that can match either `bearerSeparatedAt` (preceded by r/R) or `mayBeginToken`. */
	candStarts: number[];
	/** Ascending offsets in `joined` of line starts after a word char whose first unit can begin `"bearer"` (b/B or >=128). */
	bearerStarts: number[];
	droppedMarker: boolean;
}

/**
 * ASCII fast path for joinLines: every code unit is 0x00..0x7F, so latin1 is an exact 1-byte representation of the
 * UTF-16 units, breaks are 0x00..0x1F and 0x7F, non-break whitespace is solely 0x20, and candidate line starts are
 * filtered inline in the same single pass via Uint8Array views and WANT_SECOND1/2 lookup tables.
 */
function joinLinesAscii(norm: string, keepMarkers: boolean, needStarts: boolean): JoinLinesResult {
	const n = norm.length;
	if (n === 0) return { joined: "", candStarts: [], bearerStarts: [], droppedMarker: false };
	if (!ASCII_BREAK_RE.test(norm)) {
		if (!keepMarkers) {
			let i = 0;
			while (i < n && norm.charCodeAt(i) === 32) i++;
			if (i + 1 < n && (norm.charCodeAt(i) === 45 || norm.charCodeAt(i) === 42) && norm.charCodeAt(i + 1) === 32) {
				let j = i + 2;
				while (j < n && norm.charCodeAt(j) === 32) j++;
				return { joined: norm.slice(j), candStarts: [], bearerStarts: [], droppedMarker: true };
			}
		}
		return { joined: norm, candStarts: [], bearerStarts: [], droppedMarker: false };
	}
	const [inBuf, outBuf, inp, out] = getAsciiScratch(n);
	inBuf.write(norm, 0, n, "latin1");
	const candStarts: number[] = [];
	const bearerStarts: number[] = [];
	let length = 0;
	let lastCode = 0;
	let pendingCount = 0;
	let afterBreak = false;
	let lineStart = true;
	let droppedMarker = false;
	let want1 = 0;
	let want2 = 0;
	for (let i = 0; i < n; i++) {
		const c = inp[i];
		if (c > 32 && c !== 127) {
			if ((c === 45 || c === 42) && !keepMarkers && lineStart && i + 1 < n) {
				const next = inp[i + 1];
				if (next === 32 || (next >= 9 && next <= 13 && next !== 10)) {
					// a list marker: `^\s*[-*]\s+`, the same rule as stripBullet
					pendingCount = 0;
					afterBreak = true;
					lineStart = false;
					droppedMarker = true;
					continue;
				}
			}
			lineStart = false;
			if (pendingCount > 0) {
				// Next joined char after prevStart is ASCII space (32): mayBeginToken(prevStart, 32) is always false.
				want1 = 0;
				if (pendingCount === 1) {
					out[length++] = 32;
				} else {
					out.fill(32, length, length + pendingCount);
					length += pendingCount;
				}
				lastCode = 32;
				pendingCount = 0;
			}
			if (want1 !== 0) {
				if (c === want1 || c === want2) candStarts.push(length - 1);
				want1 = 0;
			}
			if (afterBreak) {
				afterBreak = false;
				if (needStarts && length > 0 && (ASCII_FLAGS[lastCode] & 1) !== 0) {
					if (lastCode === 114 || lastCode === 82) candStarts.push(length);
					if (c === 98 || c === 66) bearerStarts.push(length);
					want1 = WANT_SECOND1[c];
					want2 = WANT_SECOND2[c];
				}
			}
			out[length++] = c;
			lastCode = c;
		} else if (c === 32) {
			if (!afterBreak) pendingCount++;
		} else {
			pendingCount = 0;
			afterBreak = true;
			lineStart = true;
		}
	}
	if (pendingCount > 0) {
		out.fill(32, length, length + pendingCount);
		length += pendingCount;
	}
	return { joined: outBuf.toString("latin1", 0, length), candStarts, bearerStarts, droppedMarker };
}

/**
 * One linear pass over the normalized text: list markers (as the store's stripBullet strips them), line breaks,
 * tabs, every other control character, and the whitespace next to a break are removed, so a token broken by one
 * is whole again. `candStarts` and `bearerStarts` hold the exact subset of line-start offsets after a word character
 * that `lineStartTokenMatches` and `bearerSeparatedAt` can ever act on: the break in front of such a token is gone,
 * and a secret shape needs a word boundary in front of it ("the key" + newline + "ghp_..." joins to "keyghp_...").
 * `norm` is the text normalizeForScreen gave (invisible characters removed), so what counts as the character before
 * the break is what the screen itself sees.
 *
 * The walk is over UTF-16 code units, and every unit joined is written in order to one buffer that becomes the copy at
 * the end. Both halves of a surrogate pair are kept characters that are neither a break nor a space nor a marker, so
 * walking them one by one decides exactly what walking the pair as one code point does (the start is recorded at the
 * first half, the last code is the second half). `droppedMarker` tells whether the marker rule removed anything: when it
 * did not, the walk that keeps the markers takes the same steps and gives the same copy.
 */
function joinLines(norm: string, keepMarkers = false, needStarts = true, ascii?: boolean): JoinLinesResult {
	if (ascii ?? isAscii(norm)) return joinLinesAscii(norm, keepMarkers, needStarts);
	const n = norm.length;
	const out = new Uint16Array(n); // the joined copy, `length` units of it so far
	const candStarts: number[] = [];
	const bearerStarts: number[] = [];
	let length = 0;
	let lastCode = -1; // the last code unit joined so far
	let pendingFrom = -1; // where the whitespace seen since the last kept char begins (it runs up to here), -1 for none; dropped if a break follows
	let afterBreak = false; // a break (or a list marker) was seen since the last kept char: drop whitespace, record a start
	let lineStart = true; // only whitespace so far on this line
	let droppedMarker = false;
	let prevStartCode = -1;
	for (let i = 0; i < n; i++) {
		const c = norm.charCodeAt(i);
		if (isBreak(c)) {
			pendingFrom = -1;
			afterBreak = true;
			lineStart = true;
			continue;
		}
		if (isSpaceCode(c)) {
			if (!afterBreak && pendingFrom < 0) pendingFrom = i;
			continue;
		}
		if (!keepMarkers && lineStart && (c === 45 || c === 42) && i + 1 < n) {
			const next = norm.charCodeAt(i + 1);
			if (next !== 10 && isSpaceCode(next)) {
				// a list marker: `^\s*[-*]\s+`, the same rule as stripBullet
				pendingFrom = -1;
				afterBreak = true;
				lineStart = false;
				droppedMarker = true;
				continue;
			}
		}
		lineStart = false;
		if (pendingFrom >= 0) {
			if (needStarts && prevStartCode >= 0) {
				if (mayBeginToken(prevStartCode, norm.charCodeAt(pendingFrom))) candStarts.push(length - 1);
				prevStartCode = -1;
			}
			for (let p = pendingFrom; p < i; p++) out[length++] = norm.charCodeAt(p);
			lastCode = norm.charCodeAt(i - 1);
			pendingFrom = -1;
		}
		if (needStarts) {
			if (prevStartCode >= 0) {
				if (mayBeginToken(prevStartCode, c)) candStarts.push(length - 1);
				prevStartCode = -1;
			}
			if (afterBreak) {
				afterBreak = false;
				if (length > 0 && isWordChar(lastCode)) {
					if (lastCode === 114 || lastCode === 82) candStarts.push(length);
					if (c === 98 || c === 66 || c >= 128) bearerStarts.push(length);
					if (c < 128 && (ASCII_FLAGS[c] & 2) !== 0) prevStartCode = c;
				}
			}
		} else {
			afterBreak = false;
		}
		out[length++] = c;
		lastCode = c;
	}
	if (pendingFrom >= 0) {
		if (needStarts && prevStartCode >= 0 && mayBeginToken(prevStartCode, norm.charCodeAt(pendingFrom))) {
			candStarts.push(length - 1);
		}
		for (let p = pendingFrom; p < n; p++) out[length++] = norm.charCodeAt(p);
	}
	return { joined: unitsToString(out, length), candStarts, bearerStarts, droppedMarker };
}

/**
 * The string of the first `length` code units of `units`, exactly (String.fromCharCode makes one unit of each, lone
 * surrogates too), 8,192 units per call: well below the JS call-argument limit while avoiding per-unit calls.
 */
function unitsToString(units: Uint16Array, length: number): string {
	const CHUNK = 8192;
	let s = "";
	for (let i = 0; i < length; i += CHUNK) {
		const piece: string = Reflect.apply(String.fromCharCode, null, units.subarray(i, Math.min(length, i + CHUNK)));
		s += piece;
	}
	return s;
}

/** The text with list markers, line breaks, tabs, control characters and the whitespace next to a break removed. */
export function joinForScreen(text: string): string {
	const ascii = isAscii(text);
	const norm = ascii ? text : normalizeForScreen(text);
	return joinLines(norm, false, false, ascii).joined;
}

// Character classes of the token shapes in redact.ts (RULES), as code-unit tests: a start is judged by walking its own
// characters, never by a window cut from the text, so no text length makes a start see less than its token.
const isAlnum = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isB64Url = (c: number) => isAlnum(c) || c === 45 || c === 95; // [A-Za-z0-9_-]
const isAlnumDash = (c: number) => isAlnum(c) || c === 45; // [A-Za-z0-9-]
const isAlnumUnderscore = (c: number) => isAlnum(c) || c === 95; // [A-Za-z0-9_]
const isUpperDigit = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90); // [0-9A-Z]
const isBearerChar = (c: number) => isAlnum(c) || c === 46 || c === 95 || c === 126 || c === 43 || c === 47 || c === 61 || c === 45; // [A-Za-z0-9._~+/=-]

/** True when `text` has `literal` at `at` (ASCII, optionally ignoring case). The exact case is compared code unit by code unit, with no copy. */
function hasAt(text: string, at: number, literal: string, ignoreCase = false): boolean {
	if (at + literal.length > text.length) return false;
	if (ignoreCase) return text.slice(at, at + literal.length).toLowerCase() === literal;
	for (let k = 0; k < literal.length; k++) if (text.charCodeAt(at + k) !== literal.charCodeAt(k)) return false;
	return true;
}

/** True when `min` characters from `at` all pass `ok`. Reads `min` characters at most, whatever follows. */
function runAtLeast(text: string, at: number, min: number, ok: (c: number) => boolean): boolean {
	if (at + min > text.length) return false;
	for (let i = at; i < at + min; i++) if (!ok(text.charCodeAt(i))) return false;
	return true;
}

/** `/^gh[pousr]_$/` on the four characters from `at`: g, h, one of p o u s r, then an underscore (fewer than four characters fail). */
function isGhPrefixAt(text: string, at: number): boolean {
	if (at + 4 > text.length || text.charCodeAt(at) !== 103 || text.charCodeAt(at + 1) !== 104 || text.charCodeAt(at + 3) !== 95) return false;
	const k = text.charCodeAt(at + 2);
	return k === 112 || k === 111 || k === 117 || k === 115 || k === 114;
}

/** The end of the run of `ok` characters that starts at `at`. */
function runEnd(text: string, at: number, ok: (c: number) => boolean): number {
	let i = at;
	while (i < text.length && ok(text.charCodeAt(i))) i++;
	return i;
}

/**
 * True when a token shape of redact.ts (the same list, `tokensOnly`) begins exactly at `at`: the leading word boundary
 * of the rule is taken as given, because a line start after a word character is the case this check exists for. Every
 * shape but the JWT is a prefix followed by a run of a minimum length, so it is decided by reading that minimum and
 * no more. The JWT is three runs split by dots; its `frontier` tells the caller how far the failed run reached, and no
 * start before it can match (a start inside a run sees the same suffix and fewer runs).
 *
 * The answer is one number, so a start costs no object: TOKEN_HIT when a shape begins here; otherwise the frontier of a
 * failed JWT run (an offset, 0 or more), or -1 when no JWT run was read.
 */
const TOKEN_HIT = -2;
/**
 * False when tokenBeginsAt at a start whose first two code units are `c` and `d` can only answer -1 (no shape, no JWT run
 * read): each branch of tokenBeginsAt compares the second character first (sk ct gh gi AK AI xo ey; for bearer, an ASCII
 * second unit other than e or E cannot lower-case to "e"). The loop over the starts asks this first, so a start that
 * cannot begin a shape costs two comparisons and no call. A shape added to tokenBeginsAt is added here too.
 */
function mayBeginToken(c: number, d: number): boolean {
	switch (c) {
		case 115: // sk-
			return d === 107;
		case 99: // ctx7sk-
			return d === 116;
		case 103: // gh[pousr]_  github_pat_
			return d === 104 || d === 105;
		case 65: // AKIA  AIza
			return d === 75 || d === 73;
		case 120: // xox[abprs]-
			return d === 111;
		case 98:
		case 66: // bearer, any case
			return d === 101 || d === 69 || d >= 128;
		case 101: // eyJ
			return d === 121;
		default:
			return false;
	}
}
function tokenBeginsAt(text: string, at: number, jwtFrontier: number): number {
	const c = text.charCodeAt(at);
	// sk-  ctx7sk-  ghp_ gho_ ghu_ ghs_ ghr_  github_pat_  AKIA  xox[abprs]-  AIza  eyJ  bearer
	if (c === 115) {
		if (hasAt(text, at, "sk-") && runAtLeast(text, at + 3, 20, isB64Url)) return TOKEN_HIT;
	} else if (c === 99) {
		if (hasAt(text, at, "ctx7sk-") && runAtLeast(text, at + 7, 16, isB64Url)) return TOKEN_HIT;
	} else if (c === 103) {
		if (isGhPrefixAt(text, at) && runAtLeast(text, at + 4, 20, isAlnum)) return TOKEN_HIT;
		if (hasAt(text, at, "github_pat_") && runAtLeast(text, at + 11, 20, isAlnumUnderscore)) return TOKEN_HIT;
	} else if (c === 65) {
		if (hasAt(text, at, "AKIA") && runAtLeast(text, at + 4, 16, isUpperDigit)) return TOKEN_HIT;
		if (hasAt(text, at, "AIza") && runAtLeast(text, at + 4, 35, isB64Url)) return TOKEN_HIT;
	} else if (c === 120) {
		if (hasAt(text, at, "xox") && "abprs".includes(text[at + 3] ?? "~") && text[at + 4] === "-" && runAtLeast(text, at + 5, 10, isAlnumDash)) return TOKEN_HIT;
	} else if (c === 98 || c === 66) {
		if (hasAt(text, at, "bearer", true)) {
			let i = at + 6;
			const spaceFrom = i;
			while (i < text.length && isSpaceCode(text.charCodeAt(i))) i++;
			if (i > spaceFrom && runAtLeast(text, i, 16, isBearerChar)) return TOKEN_HIT;
		}
	} else if (c === 101) {
		if (at >= jwtFrontier && hasAt(text, at, "eyJ")) {
			let at1 = at + 3;
			let end = runEnd(text, at1, isB64Url);
			if (end - at1 < 10 || text[end] !== ".") return end;
			at1 = end + 1;
			end = runEnd(text, at1, isB64Url);
			if (end - at1 < 10 || text[end] !== ".") return end;
			at1 = end + 1;
			end = runEnd(text, at1, isB64Url);
			if (end - at1 < 10) return end;
			return TOKEN_HIT;
		}
	}
	return -1;
}

/**
 * True when the text holds a private-key header or footer: "-----BEGIN" or "-----END", then capital letters (and spaces
 * when `space` is " "), ending in "PRIVATE KEY-----" (redact.ts redactPrivateKeys' header and footer shape). Either one
 * alone is enough (#25): the body after a header is key material whether or not the footer was pasted, and a footer
 * alone ends one. `space` is " " for the text as written and "" for the joined copy with all white space removed
 * ("-----BEGINRSAPRIVATEKEY-----"). One forward pass: each marker walks its own run of capitals, which ends at the next
 * "-", so a later marker never starts inside it and many markers cost no more than their own length.
 * #169: the label may hold digits ("TSS2 PRIVATE KEY"), and a PGP key ends in "PRIVATE KEY BLOCK".
 */
function privateKeyMarkIn(text: string, space: " " | ""): boolean {
	const TAILS = space === " " ? ["PRIVATE KEY", "PRIVATE KEY BLOCK"] : ["PRIVATEKEY", "PRIVATEKEYBLOCK"];
	const capitalAt = (i: number): boolean => {
		const c = text.charCodeAt(i);
		return (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || (space === " " && c === 32);
	};
	for (const word of ["-----BEGIN", "-----END"]) {
		const marker = word + space;
		let at = text.indexOf(marker);
		while (at >= 0) {
			const from = at + marker.length;
			let i = from;
			while (i < text.length && capitalAt(i)) i++;
			if (text.startsWith("-----", i) && TAILS.some((tail) => i - from >= tail.length && text.startsWith(tail, i - tail.length))) return true;
			at = text.indexOf(marker, i > at ? i : at + 1);
		}
	}
	return false;
}

/** True when the ascending list `sorted` holds `value` (binary search: the answer of `new Set(sorted).has(value)` without building the set). */
function sortedHas(sorted: number[], value: number): boolean {
	let lo = 0;
	let hi = sorted.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		const v = sorted[mid];
		if (v === value) return true;
		if (v < value) lo = mid + 1;
		else hi = mid - 1;
	}
	return false;
}

/**
 * True when the joined text has a `bearer` word that ends at `at` (a line start after it) and 16+ bearer characters from `at`.
 * `starts` is the ascending list of line starts joinLines gives. The character in front of `at` is looked at first: when it
 * is ASCII and not r or R, the six characters before `at` cannot lower-case to "bearer" (an ASCII character lower-cases to
 * one ASCII character, and the last one must become "r"), so the copy and the lower-casing are skipped.
 */
function bearerSeparatedAt(joined: string, at: number, starts: number[]): boolean {
	if (at < 6) return false;
	const r = joined.charCodeAt(at - 1);
	if (r < 128 && r !== 114 && r !== 82) return false;
	if (!hasAt(joined, at - 6, "bearer", true)) return false;
	// "bearer" stood on its own: not glued to a word before it (a break before it is gone from the joined copy too, hence the starts).
	if (at - 6 > 0 && isWordChar(joined.charCodeAt(at - 7)) && !sortedHas(starts, at - 6)) return false;
	return runAtLeast(joined, at, 16, isBearerChar);
}

/**
 * True when a token shape (the redact() list, token shapes only) begins at any line start of the joined text that
 * follows a word character: the break in front of such a token is gone from the joined text, and a secret shape needs
 * a word boundary in front of it, so the joined check cannot see it. One walk over the filtered candidate starts, each
 * judged by its own characters and not by a window cut from the text, so the verdict does not change with the length
 * of the text or of the token (an earlier version cut windows that shrank to 64 characters on a text of tens of
 * thousands of lines, and let a split JWT through, or one longer than the window). A failed JWT run is not read again
 * (`frontier`), so the work stays linear.
 */
function lineStartTokenMatches(joined: string, candStarts: number[], bearerStarts: number[]): boolean {
	let frontier = -1;
	let last = -1;
	for (const at of candStarts) {
		if (at === last || at >= joined.length) continue;
		last = at;
		// `Bearer` + tab or line break + a token that is itself split: joinLines dropped the separator, so the joined copy
		// reads "Bearer0123..." and the rule's `\s+` cannot match. This start came after the word character "r" of a
		// "bearer" that stood on its own (no word character before it), which is exactly a separator that was removed.
		if (bearerSeparatedAt(joined, at, bearerStarts)) return true;
		if (!mayBeginToken(joined.charCodeAt(at), joined.charCodeAt(at + 1))) continue;
		const r = tokenBeginsAt(joined, at, frontier);
		if (r === TOKEN_HIT) return true;
		if (r > frontier) frontier = r;
	}
	return false;
}

/** Package names with capitals or digits. Any other name with them is not told from a piece of a key, so it is no name below. */
const KNOWN_NAMES = "PyTorch|TensorFlow|NumPy|SciPy|Pandas|Matplotlib|Seaborn|Keras|Pillow|Cython|XGBoost|LightGBM|CatBoost|OpenCV|PyYAML|Jinja2|jinja2|h5py|boto3|urllib3|psycopg2";
/** A known package name, or small-letter words joined by hyphens or underscores ("learn", "numpy-array-tools"). A run of 15+ letters is no word. */
const NAME = `(?:${KNOWN_NAMES}|[a-z]{1,14}(?:[-_][a-z]{1,14})*)(?![\\w-])`;
/** An "sk-" name and up to 20 names after it (20 reach the 20 characters of the token shape whatever their length). */
const SK_NAME_RE = new RegExp(`\\bsk-(${NAME})(?=((?:\\s+(?:[-*]\\s+)?${NAME}){1,20}))`, "g");
/**
 * A comma after an "sk-" package name that a list of plain names follows ("sk-learn", then "numpy-array-tools"), so joining
 * the lines does not make an sk- token of them. Only when the names alone fill the 20 characters the shape needs: a key
 * split over lines has a capital or a digit there and is left as it is.
 */
const separateSkNames = (norm: string): string =>
	norm.includes("sk-") ? norm.replace(SK_NAME_RE, (whole, name: string, rest: string) => ((name + rest).replace(/\s+(?:[-*]\s+)?/g, "").length >= 20 ? `${whole},` : whole)) : norm;

/**
 * The screen for text that is about to be split (into rules items, a note's description and body, worklog
 * lines): run once on the WHOLE original text, then on a copy joined by joinLines (and on the line starts
 * of that copy: each judged by its own characters). Splitting first and screening each piece lets a secret that spans a boundary through.
 * The runs use the token shapes of redact.ts (screenMemory / redact, and `tokenBeginsAt`, which restates them for a
 * start: tests/memory-screen-line-starts.test.mjs fails when a rule of redact.ts changes without it); the reason
 * never quotes the text.
 *
 * The joined copy is checked for token shapes only (redact `tokensOnly`), not for credential assignments, a URL
 * password or an env assignment: joined, the value of "password: none" runs on into the next lines, so every
 * short value followed by more text ("token: abc", "secret: n/a", "http://host:3000" then "admin@host") would be
 * refused, which blocks honest notes. A value wrapped onto the next line is judged on its own (hasWrappedAssignment).
 */
export function screenWholeText(text: string): ScreenResult {
	const ascii = isAscii(text);
	const norm = ascii ? text : normalizeForScreen(text);
	const raw = screenNormalized(norm);
	if (!raw.ok) return raw;
	if (hasWrappedAssignment(norm)) return { ok: false, reason: "looks like a credential assignment (its value goes on in the next line)" };
	const SUFFIX = ", once list markers, line breaks, tabs and control characters are removed";
	if (hasLooseKeyMark(norm)) return { ok: false, reason: `matches a known secret shape${SUFFIX}` };
	const lines = separateSkNames(norm);
	const { joined, candStarts, bearerStarts, droppedMarker } = joinLines(lines, false, true, ascii);
	if (joined === text) return raw;
	const first = screenJoined(joined, candStarts, bearerStarts, ascii);
	if (first !== undefined) return { ok: false, reason: first + SUFFIX };
	// A dash or star that begins a line and is followed by white space is dropped above as a list marker, as the store drops it.
	// But when that line is only the dash (a CRLF document: "sk", "-", the token) or the dash belongs to a token or a footer
	// ("-----END"), dropping it hides the secret. The same check on a copy that keeps the markers as the characters they are.
	// When no marker was dropped, that copy is the one above (the same walk), and there is nothing more to check.
	if (!droppedMarker) return { ok: true };
	const kept = joinLines(lines, true, true, ascii);
	if (kept.joined !== joined) {
		const second = screenJoined(kept.joined, kept.candStarts, kept.bearerStarts, ascii);
		if (second !== undefined) return { ok: false, reason: second + SUFFIX };
	}
	return { ok: true };
}

/** The checks on one joined copy: its token shapes, its private key (all white space removed) and its line-start tokens. A refusal reason, or undefined. */
function screenJoined(joined: string, candStarts: number[], bearerStarts: number[], ascii: boolean): string | undefined {
	// All three checks are pure and return the exact same refusal reason ("matches a known secret shape"),
	// so checking the tiny filtered `candStarts` list first avoids scanning `joined` when a split token is caught at a line start.
	if (candStarts.length > 0 && lineStartTokenMatches(joined, candStarts, bearerStarts)) return "matches a known secret shape";
	// For pure ASCII input, `joined` is also pure ASCII so normalizeForScreen(joined) === joined.
	// For non-ASCII input, joining across a break can pair two lone surrogates into a Default_Ignorable code point,
	// so re-normalizing matches screenMemory(joined, { tokensOnly: true }) byte-for-byte.
	const j = screenNormalized(ascii ? joined : normalizeForScreen(joined), { tokensOnly: true });
	if (!j.ok) return j.reason;
	// The private-key header and footer have words ("-----BEGIN RSA PRIVATE KEY-----"), and joinLines dropped the spaces next
	// to a break, so a header or footer split by a break, a bullet or a space in any place no longer reads as one. They are
	// matched on the joined copy with ALL whitespace removed.
	if (joined.includes("-") && joined.includes("P")) {
		const compact = ascii ? (joined.includes(" ") ? joined.replace(/ +/g, "") : joined) : joined.replace(/\s+/g, "");
		if (privateKeyMarkIn(compact, "")) return "matches a known secret shape";
	}
	return undefined;
}

/** screenWholeText over the texts of one batch taken as lines of one text, so halves of a secret in two items are one secret. */
export function screenBatchTexts(texts: string[]): ScreenResult {
	return screenWholeText(texts.join("\n"));
}

/** Masking mode of the screen, for text leaving the store (prompt injection): redact() shapes plus credential assignments. */
export function maskMemory(text: string): string {
	return redactText(normalizeForMask(text)).replace(ASSIGN_RE, (whole: string, raw: string) =>
		assignedValue(raw).length >= 8 ? `${whole.slice(0, whole.length - raw.length)}[REDACTED:assignment]` : whole,
	);
}
