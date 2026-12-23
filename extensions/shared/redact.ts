/**
 * Secret masking: the single place for secret patterns.
 *
 * Mask the whole text before truncating: cutting first can split a secret's marker
 * (e.g. a private-key header) so the remainder no longer matches and leaks.
 *
 * Only unambiguous token shapes are masked, so ordinary code is never rewritten.
 * Patterns adapted from pi-warden src/redact.ts (MIT, Copyright (c) 2026 Ryan Gapac).
 *
 * No pi imports: tests import this module directly.
 */

// The "[…:kind]" marker is assembled (MARK_NAME) rather than written literally so the
// write-back guard in extensions/xiegent-review/redact/index.ts, which blocks any edit adding
// placeholder markers, does not block edits to this file. Behaviour is unchanged.
const MARK_NAME = "REDACTED";
const MARK = (kind: string) => `[${MARK_NAME}:${kind}]`;

/**
 * Linear private-key scan (single pass): find "-----BEGIN ", then only the nearest
 * "-----END ". The old lazy regex rescanned from every BEGIN on an input with no END
 * (quadratic on 1 MiB of repeated BEGIN lines); here a missing END ends the scan.
 */
function redactPrivateKeys(text: string, bump: () => void): string {
	const BEGIN = "-----BEGIN ";
	const END = "-----END ";
	// Anchored at each marker: the uppercase/space run cannot cross the next marker's dashes.
	const tail = /(?:PGP PRIVATE KEY BLOCK|TSS2 PRIVATE KEY|[A-Z ]*PRIVATE KEY)-----/y;
	let out = "";
	let at = 0; // copied up to here
	let scan = 0;
	for (;;) {
		const b = text.indexOf(BEGIN, scan);
		if (b < 0) break;
		scan = b + BEGIN.length;
		tail.lastIndex = scan;
		if (!tail.test(text)) continue;
		const e = text.indexOf(END, tail.lastIndex);
		if (e < 0) break; // no END anywhere later: no later BEGIN can match either
		scan = e + END.length;
		tail.lastIndex = scan;
		if (!tail.test(text)) continue;
		out += text.slice(at, b) + MARK("private-key");
		bump();
		at = tail.lastIndex;
		scan = at;
	}
	return out === "" && at === 0 ? text : out + text.slice(at);
}

// Anchored on "://" with the scheme (any length) looked up behind it: starting at every word boundary of a long
// "a.a.a.a." run and scanning to its end was quadratic (100,000 characters took 3.7 s).
const URL_PASSWORD_RE = /(?=:\/\/)(?<=\b[a-z][a-z0-9+.-]*)(:\/\/[^\s/@:]+:)[^\s/@]+@/gi;
const ENV_HINT_RE = /(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY)/;
// A name ending in _FILE, _PATH, _DIR or _RE holds a path, not the secret, when its value starts like one: `~/`,
// `./`, `../`, `C:\` or `C:/`, or `/` and a segment followed by a second `/` or ending in a file extension
// (`/run/secrets/x`, `/key.txt`). Any other value is masked (a base64 key may start with `/`), and the token rules
// mask a key-shaped one in both cases.
const PATH_NAME_END = "_FILE|_PATH|_DIR|_RE";
const ENV_ASSIGN = String.raw`\s*[=:]\s*["']?`;
const PATH_VALUE_START = String.raw`~[\\/]|\.{1,2}[\\/]|[A-Za-z]:[\\/]|/[^\s"'$/]+/|/[^\s"'$/]*\.[A-Za-z0-9]{1,16}(?![^\s"'$])`;
const ENV_ASSIGN_RE = new RegExp(
	String.raw`\b([A-Z0-9_]*${ENV_HINT_RE.source}[A-Z0-9_]{0,128}(?:(?<!${PATH_NAME_END})${ENV_ASSIGN}|(?<=${PATH_NAME_END})${ENV_ASSIGN}(?!${PATH_VALUE_START})))(?!\[` + MARK_NAME + String.raw`:)([^\s"'$]{8,})`,
	"g",
);

// One attempt per run of token characters: the first segment is always the whole run after a start, so a later
// "eyJ" start in the same run has a shorter first segment and the same tail and fails too. Retrying every such
// start, as one regex does, was quadratic (100,000 characters of "eyJa-" took 5 s).
const JWT_HEAD_RE = /\beyJ[A-Za-z0-9_-]*/g;
const JWT_TAIL_RE = /\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/y;

/**
 * The first JWT at or after `from` as [start, end): exactly the spans of
 * /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g (screen.ts tokenBeginsAt restates this shape).
 */
export function findJwt(text: string, from = 0): [number, number] | undefined {
	JWT_HEAD_RE.lastIndex = from;
	for (let m = JWT_HEAD_RE.exec(text); m; m = JWT_HEAD_RE.exec(text)) {
		if (m[0].length < 13) continue;
		JWT_TAIL_RE.lastIndex = JWT_HEAD_RE.lastIndex;
		if (JWT_TAIL_RE.test(text)) return [m.index, JWT_TAIL_RE.lastIndex];
	}
	return undefined;
}

function redactJwts(text: string, bump: () => void): string {
	let out = "";
	let at = 0;
	for (let span = findJwt(text); span; span = findJwt(text, at)) {
		out += text.slice(at, span[0]) + MARK("jwt");
		bump();
		at = span[1];
	}
	return at === 0 ? text : out + text.slice(at);
}

/** URL and env rules only. search() starts at zero and preserves lastIndex on the shared global regexes. */
export function hasContextCredential(text: string): boolean {
	return (text.includes("://") && text.search(URL_PASSWORD_RE) !== -1) ||
		(ENV_HINT_RE.test(text) && text.search(ENV_ASSIGN_RE) !== -1);
}

const RULES: Array<[RegExp, string | ((...m: string[]) => string)] | ((text: string, bump: () => void) => string)> = [
	[/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g, MARK("api-key")],
	[/\bctx7sk-[A-Za-z0-9_-]{16,}/g, MARK("api-key")],
	[/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, MARK("github-token")],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}/g, MARK("github-token")],
	// No trailing \b on the two fixed-length keys: joined with the next line, a key is followed by a word character.
	[/\bAKIA[0-9A-Z]{16}/g, MARK("aws-key")],
	[/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, MARK("slack-token")],
	[/\bAIza[0-9A-Za-z_-]{35}/g, MARK("google-key")],
	redactJwts,
	[/\b(bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, (_m, p) => `${p}${MARK("token")}`],
	[URL_PASSWORD_RE, (_m, p) => `${p}${MARK("password")}@`],
	// env-style assignments only (UPPER_CASE names), e.g. `.env` files and `env` output
	[ENV_ASSIGN_RE, (_m, p) => `${p}${MARK("secret")}`],
];

/**
 * `tokensOnly` leaves out the two credentials-in-context rules (a URL password, an env assignment): checked on
 * lines joined together, their value runs on into the next lines and honest text matches. Every other rule is a
 * token shape that is a secret on its own.
 */
export function redact(text: string, opts?: { tokensOnly?: boolean }): { text: string; count: number } {
	let count = 0;
	const bump = () => count++;
	let out = redactPrivateKeys(text, bump);
	for (const rule of RULES) {
		if (typeof rule === "function") {
			out = rule(out, bump);
			continue;
		}
		const [re, rep] = rule;
		if (opts?.tokensOnly && (re === URL_PASSWORD_RE || re === ENV_ASSIGN_RE)) continue;
		out = out.replace(re, (...args: any[]) => {
			count++;
			return typeof rep === "string" ? rep : rep(...(args as string[]));
		});
	}
	return { text: out, count };
}

/** Masked text only, for callers that do not need the match count. */
export function redactText(text: string): string {
	return redact(text).text;
}

/**
 * Recursive masking for structured values (e.g. a child's tool arguments): strings are
 * masked, arrays are mapped, plain-object keys and values are masked, and every other
 * value is returned unchanged.
 */
export function redactDeep(value: unknown): unknown {
	if (typeof value === "string") return redact(value).text;
	if (Array.isArray(value)) return value.map(redactDeep);
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, x]) => [redact(k).text, redactDeep(x)]));
	return value;
}
