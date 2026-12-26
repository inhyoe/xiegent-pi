/**
 * Paths on another host (agy #154): a synchronous file-system call has no time limit, and on Windows a UNC path on a host that does not
 * answer holds it for about 20 seconds (a hook that takes more than about 10 seconds is killed). A path on another host is therefore
 * opened only when that host answers within a short time, asked of the file system by a child process; a host that does not answer is
 * judged by the path's spelling. Light module (node built-ins only): every hook process loads it. No pi imports.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import * as path from "node:path";

/** Names that always mean this computer (or its WSL): such a path is opened without asking. */
const LOCAL_HOST_NAMES = new Set(["localhost", "localhost.localdomain", "wsl.localhost", "wsl$", "::1", "[::1]", "0.0.0.0"]);

/** An IPv6 address as eight lower-case groups without zone or leading zeros (`::1` is `0:0:0:0:0:0:0:1`), or undefined when it is none. */
function canonicalIpv6(text: string): string | undefined {
	const addr = text.replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
	if (!/^[0-9a-f:.]+$/.test(addr) || !addr.includes(":")) return undefined;
	const [head, tail, extra] = addr.split("::");
	if (extra !== undefined) return undefined;
	const groups = (x: string | undefined): string[] => (x === undefined || x === "" ? [] : x.split(":"));
	const h = groups(head);
	const t = groups(tail);
	const fill = 8 - h.length - t.length;
	if (tail === undefined ? h.length !== 8 : fill < 0) return undefined;
	const all = tail === undefined ? h : [...h, ...Array<string>(fill).fill("0"), ...t];
	if (all.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return undefined;
	return all.map((g) => g.replace(/^0+(?=.)/, "")).join(":");
}

let ownAddressSet: Set<string> | undefined;
/** The addresses of this computer's own network interfaces (IPv4 as written, IPv6 canonical). */
function ownAddresses(): Set<string> {
	if (ownAddressSet !== undefined) return ownAddressSet;
	const out = new Set<string>(["127.0.0.1", "0:0:0:0:0:0:0:1"]);
	try {
		for (const list of Object.values(networkInterfaces())) {
			for (const entry of list ?? []) {
				const v6 = canonicalIpv6(entry.address);
				out.add(v6 ?? entry.address.toLowerCase());
			}
		}
	} catch {
		// No interface list: only the names and loopback below count.
	}
	ownAddressSet = out;
	return out;
}

/** True when the host part of a share path is this computer by name, by loopback, by one of its own addresses, or by an IPv6 literal name of one. */
function isThisComputer(host: string): boolean {
	const name = host.replace(/\.+$/, "").toLowerCase();
	if (LOCAL_HOST_NAMES.has(name) || name.startsWith("127.") || name === hostname().toLowerCase()) return true;
	const literal = /^(.+)\.ipv6-literal\.net$/.exec(name);
	const v6 = canonicalIpv6(literal === null ? name : literal[1].replace(/-/g, ":").replace(/s/, "%"));
	return ownAddresses().has(v6 ?? name);
}

/**
 * The share root (`\\\\host\\share\\`) of a Windows path on ANOTHER host: `\\\\host\\share\\x`, `//host/share/x`, `\\\\?\\UNC\\host\\share\\x`, the same
 * through the device namespace (`\\\\?\\GLOBALROOT\\Device\\Mup\\host\\share`), the way Windows reads the spelling (`///x` is the local `C:\\x`).
 * Undefined for a local path: a drive (also `\\\\?\\C:\\x`, `\\\\.\\C:\\x`), a device (`\\\\?\\Volume{...}`, `\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3`,
 * `\\\\.\\HarddiskVolume3`), this computer (its name, `localhost`, loopback, one of its own addresses or IPv6 literal names, WSL), and every
 * path on another platform.
 */
export function networkRootToProbe(p: string, platform: NodeJS.Platform = process.platform): string | undefined {
	if (platform !== "win32" || typeof p !== "string" || !/^[\\/]{2}/.test(p)) return undefined;
	const norm = path.win32.resolve(p);
	let m = /^\\\\(?!\\)([^\\]+)(?:\\+([^\\]*))?/.exec(norm);
	if (m === null) return undefined;
	let host = m[1];
	let share = m[2] ?? "";
	if (host === "?" || host === ".") {
		// The extended and device namespaces: a share only as \\?\UNC\host\share or through the redirector device (also with its `;LanmanRedirector;Z:0` segments and as `GLOBAL??\UNC`), everything else is a local drive or device.
		m = /^\\\\[?.]\\(?:UNC|GLOBALROOT\\(?:Device\\(?:Mup|LanmanRedirector[^\\]*)(?:\\;[^\\]*)*|GLOBAL\?\?\\UNC))\\+([^\\]+)(?:\\+([^\\]*))?/i.exec(norm);
		if (m === null) return undefined;
		host = m[1];
		share = m[2] ?? "";
	}
	if (isThisComputer(host)) return undefined;
	return `\\\\${host}\\${share}\\`;
}

/** The real spawnSync, taken before any hook wraps it: the probe must not ask itself about its own argument. */
const realSpawnSync = spawnSync;

/** Answers whether the root of a share is reachable. */
export type Reachable = (root: string) => boolean;

const PROBE_TIMEOUT_MS = 1000;
/** How long a host that did not answer is remembered, in one process and across them (every hook is a process of its own). */
const DOWN_TTL_MS = 30_000;

/**
 * Asks a child process to stat the share root: a synchronous call has no time limit and a host that does not answer holds it for
 * about 20 seconds on Windows, so the child is killed after a second. A host that answers, or fails at once, is reachable.
 */
function childProbe(root: string): boolean {
	try {
		const res = realSpawnSync(process.execPath, ["--no-warnings", "-e", "require('node:fs').statSync(process.argv[1])", root], {
			timeout: PROBE_TIMEOUT_MS,
			windowsHide: true,
			stdio: "ignore",
			env: { ...process.env, NODE_OPTIONS: "" },
		});
		return res.error === undefined;
	} catch {
		return false;
	}
}

/**
 * A reachability check that asks `probe` once per share root for the life of the process. A host that did not answer is asked again
 * after 30 seconds (a pi session runs for days and the host may be back), remembered also in a small file of the user's temp folder, so the hooks of one tool call (each a process of its own) do not each
 * wait a second for the same dead host. The cache file is only used where the caller names one (agy: the hooks' own state folder, which the
 * model cannot write; the temp folder it can). Seams (arguments): the probe, the cache file, the clock, the time to remember.
 */
export function createReachable(opts: { probe?: (root: string) => boolean; cachePath?: string; now?: () => number; ttlMs?: number } = {}): Reachable {
	const probe = opts.probe ?? childProbe;
	const cachePath = opts.cachePath;
	const now = opts.now ?? Date.now;
	const ttl = opts.ttlMs ?? DOWN_TTL_MS;
	const up = new Set<string>();
	/** Each host that did not answer, with the time it may be asked again. */
	const down = new Map<string, number>();
	const readDown = (): Record<string, number> => {
		if (cachePath === undefined) return {};
		try {
			const v: unknown = JSON.parse(fs.readFileSync(cachePath, "utf8"));
			return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, number>) : {};
		} catch {
			return {};
		}
	};
	return (root) => {
		if (up.has(root)) return true;
		const until = down.get(root) ?? readDown()[root];
		// An entry that claims to outlast the time to remember is not ours: the file is read as data.
		if (typeof until === "number" && until > now() && until <= now() + ttl) return false;
		if (probe(root)) {
			up.add(root);
			return true;
		}
		down.set(root, now() + ttl);
		if (cachePath !== undefined) {
			try {
				fs.mkdirSync(path.dirname(cachePath), { recursive: true });
				const fresh: Record<string, number> = {};
				for (const [k, t] of Object.entries(readDown())) if (typeof t === "number" && t > now()) fresh[k] = t;
				fresh[root] = now() + ttl;
				fs.writeFileSync(cachePath, JSON.stringify(fresh));
			} catch {
				// No cache file: the next process asks again.
			}
		}
		return false;
	};
}

/** The check the shared guard functions use unless a caller passes its own. A hook process installs one that remembers across processes. */
export let defaultReachable: Reachable = createReachable();

export function setDefaultReachable(reachable: Reachable): void {
	defaultReachable = reachable;
}

/** True when `p` is on another host that does not answer in time: such a path is judged by its spelling and never opened. */
export function isUnreachableNetworkPath(p: string, reachable: Reachable = defaultReachable, platform: NodeJS.Platform = process.platform): boolean {
	const root = networkRootToProbe(p, platform);
	return root !== undefined && !reachable(root);
}
