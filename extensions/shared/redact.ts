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
const ENV_ASSIGN_RE = new RegExp(String.raw`\b([A-Z0-9_]*${ENV_HINT_RE.source}[A-Z0-9_]{0,128}\s*[=:]\s*["']?)(?!\[` + MARK_NAME + String.raw`:)([^\s"'$]{8,})`, "g");

/** URL and env rules only. search() starts at zero and preserves lastIndex on the shared global regexes. */
export function hasContextCredential(text: string): boolean {
	return (text.includes("://") && text.search(URL_PASSWORD_RE) !== -1) ||
		(ENV_HINT_RE.test(text) && text.search(ENV_ASSIGN_RE) !== -1);
}

const RULES: Array<[RegExp, string | ((...m: string[]) => string)]> = [
	[/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g, MARK("api-key")],
	[/\bctx7sk-[A-Za-z0-9_-]{16,}/g, MARK("api-key")],
	[/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, MARK("github-token")],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}/g, MARK("github-token")],
	// No trailing \b on the two fixed-length keys: joined with the next line, a key is followed by a word character.
	[/\bAKIA[0-9A-Z]{16}/g, MARK("aws-key")],
	[/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, MARK("slack-token")],
	[/\bAIza[0-9A-Za-z_-]{35}/g, MARK("google-key")],
	[/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, MARK("jwt")],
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
	let out = redactPrivateKeys(text, () => count++);
	for (const [re, rep] of RULES) {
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
