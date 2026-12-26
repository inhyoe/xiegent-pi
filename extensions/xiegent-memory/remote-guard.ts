/**
 * Remote safety guard for the portable env private memory repo (R2 "원격 안전 검증").
 *
 * Ensures memory and private settings are only pulled from or pushed to the user's
 * pinned private repo: never to the xiegent code repos (github.com/inhyoe/xiegent,
 * xiegent-pi, xiegent-agy) in any spelling git and GitHub resolve to them, swapped push URLs,
 * unsafe URL transports (`ext::`, `fd::`, leading `-`, `--upload-pack`, control chars),
 * non-canonical spellings, or unverified/public repositories.
 */
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { readEnvLocalState, updateEnvLocalState } from "../shared/portable-env.ts";
import { validateSafeText } from "../shared/secret-scan.ts";
import { normalizeRemote } from "./store.ts";

const execFileAsync = promisify(execFile);

/**
 * The xiegent code repos (the original, and the pi and agy repos split from it). Memory and
 * private settings must never travel to a code repo, whatever its visibility.
 */
const PUBLIC_XIEGENT_REMOTES: ReadonlySet<string> = new Set([
	"github.com/inhyoe/xiegent",
	"github.com/inhyoe/xiegent-pi",
	"github.com/inhyoe/xiegent-agy",
]);
/** Host spellings that reach the same repositories as `github.com`. */
const GITHUB_HOST_ALIASES: ReadonlySet<string> = new Set(["github.com", "www.github.com", "ssh.github.com"]);
const PRIVATE_PROOF_TTL_MS = 24 * 60 * 60 * 1000;
const GIT_TIMEOUT_MS = 10_000;
const GH_TIMEOUT_MS = 10_000;

export interface CheckRemoteOptions {
	agentDir: string;
	op: "pull" | "push";
	ghIsPrivate?: (normalizedRemote: string) => Promise<boolean | undefined>;
	/** The host name ssh connects to for a host as written in the URL (an SSH config `Host` alias resolved). */
	sshHostName?: (host: string) => Promise<string | undefined>;
	now?: () => number;
}

export type CheckRemoteResult =
	| { ok: true; remote: string }
	| { ok: false; reason: string; localOnly?: true };

type GitUrlRead =
	| { ok: true; stdout: string }
	| { ok: false; noOrigin: boolean; message: string };

async function readGitRemoteOutput(home: string, args: string[]): Promise<GitUrlRead> {
	try {
		const { stdout } = await execFileAsync("git", args, {
			cwd: home,
			timeout: GIT_TIMEOUT_MS,
			windowsHide: true,
			encoding: "utf8",
			maxBuffer: 1024 * 1024,
			env: { ...process.env, LC_ALL: "C", LANGUAGE: "C" },
		});
		return { ok: true, stdout };
	} catch (err: unknown) {
		const e = err as { stderr?: unknown; message?: string };
		const stderr = typeof e.stderr === "string" ? e.stderr : String(e.message ?? "");
		const noOrigin = /no such remote/i.test(stderr);
		return { ok: false, noOrigin, message: stderr.trim() || "git remote get-url failed" };
	}
}

function isSafeRemoteUrl(url: string): boolean {
	if (!url || !validateSafeText(url)) return false;
	if (url.startsWith("-") || url.includes("::") || /--upload-pack/i.test(url)) return false;
	return true;
}

/**
 * The one spelling the guard compares a remote by, from `normalizeRemote`'s output. Git and GitHub
 * reach one repository through spellings `normalizeRemote` keeps apart (`/./`, `//`, `x/../`, `%2D`,
 * a trailing `/.`, `www.`/`ssh.` hosts, a trailing host dot, `.GIT`, `?query`, `#frag`), so they all
 * fold here: the host is lowercased with trailing dots dropped and GitHub aliases mapped to
 * `github.com`; any `?query` or `#frag` on the path is dropped; each path segment is percent-decoded;
 * empty and `.` segments are dropped and `..` is resolved; `.git` is dropped in any case. Path case
 * is kept (pins store it as written). A local-path remote comes back unchanged. Null when no single
 * spelling exists: a bad escape, an escape that decodes to `/`, `\`, `%`, `?`, `#` or a control
 * character, a `..` above the root, a host with characters a DNS name or ssh alias cannot have, or
 * no path at all.
 */
export function canonicalRemote(normalized: string): string | null {
	if (/^(?:\/|\.\.?\/|~\/|[A-Za-z]:\/)/.test(normalized)) return normalized;
	const slash = normalized.indexOf("/");
	let host = (slash < 0 ? normalized : normalized.slice(0, slash)).toLowerCase();
	let hostEnd = host.length;
	while (hostEnd > 0 && host.charCodeAt(hostEnd - 1) === 0x2e) hostEnd--;
	host = host.slice(0, hostEnd);
	if (!/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/.test(host)) return null;
	if (GITHUB_HOST_ALIASES.has(host)) host = "github.com";
	let rawPath = slash < 0 ? "" : normalized.slice(slash + 1);
	const qm = rawPath.indexOf("?");
	const hash = rawPath.indexOf("#");
	const queryStart = qm >= 0 && hash >= 0 ? Math.min(qm, hash) : Math.max(qm, hash);
	if (queryStart >= 0) rawPath = rawPath.slice(0, queryStart);
	const segments: string[] = [];
	for (const raw of rawPath === "" ? [] : rawPath.split("/")) {
		let seg: string;
		try {
			seg = decodeURIComponent(raw);
		} catch {
			return null;
		}
		for (const ch of seg) {
			const code = ch.charCodeAt(0);
			if (code < 0x20 || code === 0x7f || ch === "/" || ch === "\\" || ch === "%" || ch === "?" || ch === "#") return null;
		}
		if (seg === "" || seg === ".") continue;
		if (seg === "..") {
			if (segments.length === 0) return null;
			segments.pop();
			continue;
		}
		segments.push(seg);
	}
	while (segments.length > 0 && /\.git$/i.test(segments[segments.length - 1])) {
		const cut = segments[segments.length - 1].slice(0, -4);
		if (cut === "" || cut === "." || cut === "..") segments.pop();
		else segments[segments.length - 1] = cut;
	}
	if (segments.length === 0) return null;
	return `${host}/${segments.join("/")}`;
}

/**
 * The host of an ssh remote as written (ssh config patterns are case-sensitive), and what git gives ssh for it: the port of
 * the URL (no port above 65535, as in git) and `user@host` (`Match` can pick another host name by either); undefined for any other transport.
 */
function sshTargetOf(url: string): { host: string; args: string[] } | undefined {
	const m = /^(?:(?:ssh|git\+ssh|ssh\+git):\/\/([^@/]*@)?([^/:]+)(?::(\d+)(?=\/|$))?|([^@/\s:]+@)?([^/:\s]{2,}):(?!\/\/))/i.exec(url.trim());
	if (!m) return undefined;
	const host = m[2] ?? m[5];
	let user = m[1] ?? m[4] ?? "";
	try {
		if (m[1]) user = decodeURIComponent(user); // git decodes a URL, not the `user@host:path` form
	} catch {
		/* a bad escape stays as written, as in git */
	}
	return { host, args: [...(Number(m[3]) < 65536 ? ["-p", m[3]] : []), "--", `${user}${host}`] };
}

/** One word of a shell command, unquoted or quoted, without anything the shell would expand or run. */
const SHELL_WORD_RE = /[ \t]*((?:[^\s\\'"$`;&|<>()*?[\]{}#!]|\\.|'[^']*'|"(?:[^"\\$`]|\\.)*")+)(?=[ \t]|$)/y;

/** The words of a shell command made of plain words only; undefined when the shell would do more than split it. */
function plainShellWords(command: string): string[] | undefined {
	const words: string[] = [];
	const text = command.trim();
	SHELL_WORD_RE.lastIndex = 0;
	for (let end = 0; end < text.length; end = SHELL_WORD_RE.lastIndex) {
		const raw = SHELL_WORD_RE.exec(text)?.[1];
		if (raw === undefined || /^~(?!\/)/.test(raw)) return undefined;
		const word = raw.replace(/\\(.)|'([^']*)'|"((?:[^"\\]|\\.)*)"/g, (_all, escaped?: string, single?: string, double?: string) =>
			escaped ?? single ?? (double ?? "").replace(/\\([$`"\\])/g, "$1"),
		);
		words.push(raw.startsWith("~/") ? `${process.env.HOME || homedir()}${word.slice(1)}` : word);
	}
	return words;
}

/** OpenSSH by its own name or at its system path; any other program is not known to read ssh's options and settings. */
const PLAIN_SSH_RE = /^(?:\/usr\/bin\/|[a-z]:[\\/]windows[\\/]system32[\\/]openssh[\\/])?ssh(?:\.exe)?$/i;

/**
 * The `-F`, `-i`, `-o` and `-p` options of the ssh command git uses for this repository, in git's order: `GIT_SSH_COMMAND`,
 * `core.sshCommand`, `GIT_SSH` (a program, not a command line). Flags without a value (`-v`, `-4`) change no host name and are left out.
 * Undefined when that is anything but ssh with these options.
 */
async function gitSshOptions(home: string): Promise<string[] | undefined> {
	let command = process.env.GIT_SSH_COMMAND;
	if (command === undefined) {
		const read = await readGitRemoteOutput(home, ["config", "--default", "", "--get", "core.sshCommand"]);
		if (!read.ok) return undefined;
		command = read.stdout.replace(/\n$/, "") || undefined;
	}
	const words = command === undefined ? [process.env.GIT_SSH ?? "ssh"] : plainShellWords(command);
	if (!words || !PLAIN_SSH_RE.test(words[0] ?? "")) return undefined;
	const options: string[] = [];
	for (let i = 1; i < words.length; i++) {
		if (/^-[46AaCKkqTtvXxYy]+$/.test(words[i])) continue;
		const m = /^-([Fiop])(.*)$/s.exec(words[i]);
		if (!m) return undefined;
		const value = m[2] || words[++i];
		if (value === undefined) return undefined;
		options.push(`-${m[1]}`, value);
	}
	return options;
}

/**
 * The host name ssh connects to for `args` (sshTargetOf) with the ssh command and config git uses for this repository, and in
 * its folder, where git starts ssh. `ssh -G` prints the settings ssh would use and opens no connection. No other program is run: with an ssh command that cannot be read
 * the answer is undefined, and the alias is judged as written.
 */
async function defaultSshHostName(home: string, args: readonly string[]): Promise<string | undefined> {
	const options = await gitSshOptions(home);
	if (!options) return undefined;
	try {
		const { stdout } = await execFileAsync("ssh", ["-G", ...options, ...args], {
			cwd: home,
			timeout: GIT_TIMEOUT_MS,
			windowsHide: true,
			encoding: "utf8",
			maxBuffer: 1024 * 1024,
		});
		return /^hostname (\S+)\r?$/m.exec(stdout)?.[1];
	} catch {
		return undefined;
	}
}

async function defaultGhIsPrivate(normalizedRemote: string): Promise<boolean | undefined> {
	const match = normalizedRemote.match(/^github\.com\/([^/\s]+)\/([^/\s]+)$/i);
	if (!match) return undefined;
	const owner = match[1];
	const repo = match[2];
	if (
		!validateSafeText(owner) ||
		!validateSafeText(repo) ||
		owner === "." ||
		owner === ".." ||
		repo === "." ||
		repo === ".."
	) {
		return undefined;
	}
	try {
		const { stdout } = await execFileAsync(
			"gh",
			["repo", "view", `${owner}/${repo}`, "--json", "isPrivate", "--jq", ".isPrivate"],
			{
				timeout: GH_TIMEOUT_MS,
				windowsHide: true,
				encoding: "utf8",
				maxBuffer: 64 * 1024,
			},
		);
		const trimmed = stdout.trim();
		if (trimmed === "true") return true;
		if (trimmed === "false") return false;
		return undefined;
	} catch {
		return undefined;
	}
}

/**
 * Validates the memory repo's `origin` remote before pull or push in strict allowlist order:
 * 1. Missing origin -> `{ ok: false, localOnly: true }` (silent)
 * 2. Safe fetch URL (and for push, safe push URLs + exactly one push URL matching fetch URL)
 * 3. The xiegent code repos (`github.com/inhyoe/xiegent`, `-pi`, `-agy`) blocked for pull and push in
 *    any spelling (`canonicalRemote`, case-insensitive), then any non-canonical spelling and any
 *    github.com remote that is not exactly owner/repo blocked too (fail closed); an SSH host alias is
 *    resolved with `ssh -G` (user name and ssh options as git passes them) and blocked when it leads to one of the code repos
 * 4. `pinnedPrivateRemote` mismatch blocked
 * 5. Push privacy proof via 24h cache or `ghIsPrivate` (with verified-before offline fallback)
 */
export async function checkRemote(home: string, opts: CheckRemoteOptions): Promise<CheckRemoteResult> {
	// 1. Read fetch URL via git (expands insteadOf)
	const fetchRead = await readGitRemoteOutput(home, ["remote", "get-url", "--", "origin"]);
	if (!fetchRead.ok) {
		if (fetchRead.noOrigin) return { ok: false, localOnly: true, reason: "no origin remote" };
		return { ok: false, reason: "blocked remote: failed to read origin remote" };
	}
	const fetchUrl = fetchRead.stdout.replace(/\n$/, "");

	// 2. Fetch URL syntax/transport safety
	if (!isSafeRemoteUrl(fetchUrl)) {
		return { ok: false, reason: "blocked remote: unsafe origin URL" };
	}

	// 3. Push URL checks (expands pushInsteadOf; exactly one push URL matching fetch URL)
	let pushUrls: string[] = [];
	if (opts.op === "push") {
		const pushRead = await readGitRemoteOutput(home, ["remote", "get-url", "--push", "--all", "--", "origin"]);
		if (!pushRead.ok) {
			return { ok: false, reason: "blocked remote: failed to read push URL" };
		}
		const rawPush = pushRead.stdout.replace(/\n$/, "");
		pushUrls = rawPush === "" ? [] : rawPush.split("\n");
		for (const u of pushUrls) {
			if (!isSafeRemoteUrl(u)) {
				return { ok: false, reason: "blocked remote: unsafe push URL" };
			}
		}
		if (pushUrls.length !== 1) {
			return { ok: false, reason: `blocked remote: push requires exactly one URL (found ${pushUrls.length})` };
		}
	}

	const normalizedFetch = normalizeRemote(fetchUrl);
	if (!normalizedFetch) {
		return { ok: false, reason: "blocked remote: unrecognized origin URL" };
	}

	// 4. Hard-block the xiegent code repos in any spelling (case-insensitive), then accept only the
	// canonical spelling, so the block, the pin and the privacy proof all judge one string.
	const canonicalFetch = canonicalRemote(normalizedFetch);
	const lowerFetch = canonicalFetch?.toLowerCase();
	if (lowerFetch !== undefined && PUBLIC_XIEGENT_REMOTES.has(lowerFetch)) {
		return { ok: false, reason: `blocked remote: public repository ${lowerFetch} is forbidden` };
	}
	if (canonicalFetch === null || canonicalFetch !== normalizedFetch) {
		return {
			ok: false,
			reason: `blocked remote: origin URL is not in canonical form (${normalizedFetch}${canonicalFetch === null ? "" : ` -> ${canonicalFetch}`})`,
		};
	}
	if (canonicalFetch.startsWith("github.com/") && canonicalFetch.split("/").length !== 3) {
		return { ok: false, reason: `blocked remote: a github.com origin must be owner/repo (${canonicalFetch})` };
	}
	const repoPath = canonicalFetch.slice(canonicalFetch.indexOf("/"));
	if (PUBLIC_XIEGENT_REMOTES.has(`github.com${repoPath}`.toLowerCase())) {
		for (const url of new Set([fetchUrl, ...pushUrls])) {
			const ssh = sshTargetOf(url);
			if (ssh === undefined) continue;
			const hostName = await (opts.sshHostName ? opts.sshHostName(ssh.host) : defaultSshHostName(home, ssh.args));
			const target = canonicalRemote(`${hostName ?? ssh.host}${repoPath}`)?.toLowerCase();
			if (target !== undefined && PUBLIC_XIEGENT_REMOTES.has(target)) {
				return { ok: false, reason: `blocked remote: public repository ${target} is forbidden` };
			}
		}
	}

	if (opts.op === "push") {
		const normalizedPush = normalizeRemote(pushUrls[0]);
		if (!normalizedPush || normalizedPush !== normalizedFetch) {
			return {
				ok: false,
				reason: `blocked remote: push URL (${normalizedPush ?? "invalid"}) does not match fetch URL (${normalizedFetch})`,
			};
		}
	}

	// 5. Pinned remote check
	const localRead = readEnvLocalState(opts.agentDir);
	if (localRead.corrupt) {
		return { ok: false, reason: "blocked remote: local env state is corrupt" };
	}
	const state = localRead.state;
	if (
		typeof state.pinnedPrivateRemote === "string" &&
		state.pinnedPrivateRemote !== "" &&
		state.pinnedPrivateRemote !== normalizedFetch
	) {
		return {
			ok: false,
			reason: `blocked remote: origin (${normalizedFetch}) differs from pinnedPrivateRemote (${state.pinnedPrivateRemote})`,
		};
	}

	if (opts.op === "pull") {
		return { ok: true, remote: normalizedFetch };
	}

	// 6. Push privacy proof (24h cache -> ghIsPrivate -> verified-before offline fallback)
	const nowMs = (opts.now ?? Date.now)();
	const verifiedAtMs = typeof state.verifiedPrivateAt === "string" ? Date.parse(state.verifiedPrivateAt) : Number.NaN;
	const cacheValid =
		state.pinnedPrivateRemote === normalizedFetch &&
		state.verifiedPrivate === true &&
		Number.isFinite(verifiedAtMs) &&
		verifiedAtMs <= nowMs &&
		nowMs - verifiedAtMs < PRIVATE_PROOF_TTL_MS;
	if (cacheValid) {
		return { ok: true, remote: normalizedFetch };
	}

	const checkPrivate = opts.ghIsPrivate ?? defaultGhIsPrivate;
	const isPrivate = await checkPrivate(normalizedFetch);
	if (isPrivate === true) {
		updateEnvLocalState(opts.agentDir, {
			pinnedPrivateRemote: state.pinnedPrivateRemote || normalizedFetch,
			verifiedPrivate: true,
			verifiedPrivateAt: new Date(nowMs).toISOString(),
		});
		return { ok: true, remote: normalizedFetch };
	}
	if (isPrivate === false) {
		if (state.verifiedPrivate === true) {
			updateEnvLocalState(opts.agentDir, {
				verifiedPrivate: false,
				verifiedPrivateAt: new Date(nowMs).toISOString(),
			});
		}
		return { ok: false, reason: `blocked remote: ${normalizedFetch} is not private` };
	}

	// isPrivate === undefined (gh missing, offline, or non-github.com)
	if (state.pinnedPrivateRemote === normalizedFetch && state.verifiedPrivate === true) {
		return { ok: true, remote: normalizedFetch };
	}
	return {
		ok: false,
		reason: `blocked remote: cannot verify privacy of ${normalizedFetch} on initial connection`,
	};
}
