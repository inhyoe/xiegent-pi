import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface PublicDefaultsFsOps {
	writeExclusive?: (target: string, content: string, mode?: number) => void;
	renameSync?: (from: string, to: string) => void;
	unlinkSync?: (target: string) => void;
}

export interface ApplyPublicDefaultsOptions {
	repoDir: string;
	agentDir: string;
	homedir: string;
	/** Only PI_CODING_AGENT_DIR is read: a custom agent folder gives context-mode's command a path inside it. */
	env?: NodeJS.ProcessEnv;
	fsOps?: PublicDefaultsFsOps;
}

export interface ApplyPublicDefaultsResult {
	created: string[];
	updated: string[];
	kept: string[];
	warnings: string[];
}

const DEFAULT_THINKING_LEVEL = "high";
// Pi reads only reserveTokens, an absolute number that fits one window size; xiegent-ux/handoff applies this percentage.
const DEFAULT_COMPACTION_THRESHOLD_PERCENT = 60;
// pi's default agent-level retry is 3 attempts with 2 s exponential backoff (2+4+8 = 14 s total),
// too short for a brief network outage (e.g. getaddrinfo ENOTFOUND) and the lead stops mid-task.
// 8 attempts with the default 60 s cap wait about 2+4+8+16+32+60+60+60 = 242 s. pi also retries a
// 429 rate limit on the same account; a task child ends that retry (RPC abort_retry, child-run.ts)
// whenever another account or model is left, so account failover is not delayed.
const DEFAULT_RETRY_MAX_RETRIES = 8;
const REQUIRED_MCP_SERVER_KEY = "context-mode";
const OPEN_READ_NO_FOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

interface FileSnapshot {
	sha256: string;
	size: bigint;
	mtimeNs: bigint;
	ino: bigint;
	dev: bigint;
}

type ReadSnapshotResult =
	| { ok: true; buffer: Buffer; snapshot: FileSnapshot }
	| { ok: false; reason: "missing" | "symlink" | "not-file" | "changed" };

function sha256Hex(buf: Buffer): string {
	return crypto.createHash("sha256").update(buf).digest("hex");
}

function isEloop(err: unknown): boolean {
	return err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ELOOP";
}

function hasOwn(obj: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEnoent(err: unknown): boolean {
	return err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT";
}

function isEexist(err: unknown): boolean {
	return err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "EEXIST";
}

function lstatOrNull(filePath: string): fs.Stats | null {
	try {
		return fs.lstatSync(filePath);
	} catch (err) {
		if (isEnoent(err)) return null;
		throw err;
	}
}

function writeFileExclusive(filePath: string, content: string | Buffer, mode?: number): boolean {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	try {
		if (typeof content === "string") {
			fs.writeFileSync(
				filePath,
				content,
				mode !== undefined ? { encoding: "utf8", flag: "wx", mode } : { encoding: "utf8", flag: "wx" },
			);
		} else {
			fs.writeFileSync(filePath, content, mode !== undefined ? { flag: "wx", mode } : { flag: "wx" });
		}
		if (mode !== undefined && process.platform !== "win32") {
			fs.chmodSync(filePath, mode);
		}
		return true;
	} catch (err) {
		if (isEexist(err)) return false;
		throw err;
	}
}

function readRegularFileSnapshot(filePath: string): ReadSnapshotResult {
	let lstat: fs.BigIntStats;
	try {
		lstat = fs.lstatSync(filePath, { bigint: true });
	} catch (err) {
		if (isEnoent(err)) return { ok: false, reason: "missing" };
		throw err;
	}

	if (lstat.isSymbolicLink()) return { ok: false, reason: "symlink" };
	if (!lstat.isFile()) return { ok: false, reason: "not-file" };

	let fd: number;
	try {
		fd = fs.openSync(filePath, OPEN_READ_NO_FOLLOW);
	} catch (err) {
		if (isEnoent(err)) return { ok: false, reason: "missing" };
		if (isEloop(err)) return { ok: false, reason: "symlink" };
		throw err;
	}

	try {
		const fstat = fs.fstatSync(fd, { bigint: true });
		if (!fstat.isFile()) return { ok: false, reason: "not-file" };
		if (lstat.ino !== 0n && fstat.ino !== 0n && (lstat.ino !== fstat.ino || lstat.dev !== fstat.dev)) {
			return { ok: false, reason: "changed" };
		}
		const buffer = fs.readFileSync(fd);
		return {
			ok: true,
			buffer,
			snapshot: {
				sha256: sha256Hex(buffer),
				size: fstat.size,
				mtimeNs: fstat.mtimeNs,
				ino: fstat.ino,
				dev: fstat.dev,
			},
		};
	} finally {
		try {
			fs.closeSync(fd);
		} catch {
			// ignore close error
		}
	}
}

function verifySnapshotUnchanged(filePath: string, snapshot: FileSnapshot): boolean {
	let current: ReadSnapshotResult;
	try {
		current = readRegularFileSnapshot(filePath);
	} catch {
		return false;
	}
	if (!current.ok) return false;
	if (current.snapshot.size !== snapshot.size || current.snapshot.mtimeNs !== snapshot.mtimeNs) {
		return false;
	}
	if (
		snapshot.ino !== 0n &&
		current.snapshot.ino !== 0n &&
		(current.snapshot.ino !== snapshot.ino || current.snapshot.dev !== snapshot.dev)
	) {
		return false;
	}
	return current.snapshot.sha256 === snapshot.sha256;
}

function defaultWriteTmpExclusive(tmpPath: string, content: string, mode?: number): void {
	fs.writeFileSync(
		tmpPath,
		content,
		mode !== undefined ? { encoding: "utf8", flag: "wx", mode } : { encoding: "utf8", flag: "wx" },
	);
	if (mode !== undefined && process.platform !== "win32") {
		fs.chmodSync(tmpPath, mode);
	}
}

function writeFileAtomicIfUnchanged(
	filePath: string,
	content: string,
	snapshot: FileSnapshot,
	mode?: number,
	fsOps?: PublicDefaultsFsOps,
): { ok: true } | { ok: false; reason: "changed" } {
	if (!verifySnapshotUnchanged(filePath, snapshot)) {
		return { ok: false, reason: "changed" };
	}

	const writeExclusive = fsOps?.writeExclusive ?? defaultWriteTmpExclusive;
	const renameSync = fsOps?.renameSync ?? ((from, to) => fs.renameSync(from, to));
	const unlinkSync = fsOps?.unlinkSync ?? ((target) => fs.unlinkSync(target));

	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true });
	const tmp = path.join(
		dir,
		`.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
	);

	let tmpCreated = false;
	try {
		writeExclusive(tmp, content, mode);
		tmpCreated = true;

		if (!verifySnapshotUnchanged(filePath, snapshot)) {
			return { ok: false, reason: "changed" };
		}

		renameSync(tmp, filePath);
		tmpCreated = false;
		if (mode !== undefined && process.platform !== "win32") {
			fs.chmodSync(filePath, mode);
		}
		return { ok: true };
	} finally {
		if (tmpCreated) {
			try {
				unlinkSync(tmp);
			} catch {
				// cleanup best effort
			}
		}
	}
}

function applyClaudeDefault(opts: ApplyPublicDefaultsOptions, result: ApplyPublicDefaultsResult): void {
	const src = path.join(opts.repoDir, "config", "CLAUDE.md");
	const dst = path.join(opts.homedir, "CLAUDE.md");

	if (lstatOrNull(dst) !== null) {
		result.kept.push(dst);
		return;
	}

	const srcStat = lstatOrNull(src);
	if (!srcStat || !srcStat.isFile()) {
		result.warnings.push(`skipped ${dst} (missing shipped config/CLAUDE.md)`);
		return;
	}

	const bytes = fs.readFileSync(src);
	if (writeFileExclusive(dst, bytes)) {
		result.created.push(dst);
	} else {
		result.kept.push(dst);
	}
}

function loadShippedContextModeServer(repoDir: string): Record<string, unknown> | null {
	const src = path.join(repoDir, "config", "mcp.json");
	const srcStat = lstatOrNull(src);
	if (!srcStat || !srcStat.isFile()) return null;

	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(src, "utf8"));
	} catch {
		return null;
	}
	if (!isPlainObject(parsed) || !isPlainObject(parsed.mcpServers)) return null;
	const entry = parsed.mcpServers[REQUIRED_MCP_SERVER_KEY];
	return isPlainObject(entry) ? entry : null;
}

/** The context-mode command inside a custom PI_CODING_AGENT_DIR: `~/<rel>` under home, else an absolute POSIX-slash path. Undefined for no or the default folder. */
function customContextModeCommand(opts: ApplyPublicDefaultsOptions): string | undefined {
	if (!opts.env?.PI_CODING_AGENT_DIR?.trim()) return undefined;
	const agentDir = path.resolve(opts.agentDir);
	if (agentDir === path.resolve(opts.homedir, ".pi", "agent")) return undefined;
	const rel = path.relative(path.resolve(opts.homedir), agentDir);
	const bin = "npm/node_modules/.bin/context-mode";
	if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) return `~/${rel.split(path.sep).join("/")}/${bin}`;
	return `${agentDir.split(path.sep).join("/")}/${bin}`;
}

function applyMcpDefault(opts: ApplyPublicDefaultsOptions, result: ApplyPublicDefaultsResult): void {
	const dst = path.join(opts.agentDir, "mcp.json");
	const shipped = loadShippedContextModeServer(opts.repoDir);
	if (!shipped) {
		result.warnings.push(`skipped ${dst} (missing or invalid shipped config/mcp.json)`);
		return;
	}
	const command = customContextModeCommand(opts);
	const defaultServer = command === undefined ? shipped : { ...shipped, command };

	const read = readRegularFileSnapshot(dst);
	if (!read.ok) {
		if (read.reason === "missing") {
			const payload = `${JSON.stringify({ mcpServers: { [REQUIRED_MCP_SERVER_KEY]: defaultServer } }, null, 2)}\n`;
			if (writeFileExclusive(dst, payload, 0o600)) {
				result.created.push(dst);
			} else {
				result.kept.push(dst);
			}
			return;
		}
		if (read.reason === "changed") {
			result.warnings.push(`skipped ${dst} (changed during read)`);
			return;
		}
		result.warnings.push(`skipped ${dst} (not a regular file)`);
		return;
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(read.buffer.toString("utf8"));
	} catch {
		result.warnings.push(`skipped ${dst} (invalid JSON)`);
		return;
	}

	if (!isPlainObject(parsed)) {
		result.warnings.push(`skipped ${dst} (root must be a JSON object)`);
		return;
	}

	const existingServers = parsed.mcpServers;
	if (existingServers !== undefined && !isPlainObject(existingServers)) {
		result.warnings.push(`skipped ${dst} (mcpServers is not an object)`);
		return;
	}

	if (existingServers && hasOwn(existingServers, REQUIRED_MCP_SERVER_KEY)) {
		result.kept.push(dst);
		return;
	}

	const next: Record<string, unknown> = {
		...parsed,
		mcpServers: {
			...existingServers,
			[REQUIRED_MCP_SERVER_KEY]: defaultServer,
		},
	};
	const saved = writeFileAtomicIfUnchanged(dst, `${JSON.stringify(next, null, 2)}\n`, read.snapshot, 0o600, opts.fsOps);
	if (!saved.ok) {
		result.warnings.push(`skipped ${dst} (changed during update)`);
		return;
	}
	result.updated.push(dst);
}

function applySettingsDefault(opts: ApplyPublicDefaultsOptions, result: ApplyPublicDefaultsResult): void {
	const dst = path.join(opts.agentDir, "settings.json");
	const read = readRegularFileSnapshot(dst);

	if (!read.ok) {
		if (read.reason === "missing") {
			const payload = `${JSON.stringify(
				{
					defaultThinkingLevel: DEFAULT_THINKING_LEVEL,
					compaction: {
						thresholdPercent: DEFAULT_COMPACTION_THRESHOLD_PERCENT,
					},
					retry: { maxRetries: DEFAULT_RETRY_MAX_RETRIES },
				},
				null,
				2,
			)}\n`;
			if (writeFileExclusive(dst, payload)) {
				result.created.push(dst);
			} else {
				result.kept.push(dst);
			}
			return;
		}
		if (read.reason === "changed") {
			result.warnings.push(`skipped ${dst} (changed during read)`);
			return;
		}
		result.warnings.push(`skipped ${dst} (not a regular file)`);
		return;
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(read.buffer.toString("utf8"));
	} catch {
		result.warnings.push(`skipped ${dst} (invalid JSON)`);
		return;
	}

	if (!isPlainObject(parsed)) {
		result.warnings.push(`skipped ${dst} (root must be a JSON object)`);
		return;
	}

	const next: Record<string, unknown> = { ...parsed };
	let changed = false;

	if (!hasOwn(parsed, "defaultThinkingLevel")) {
		next.defaultThinkingLevel = DEFAULT_THINKING_LEVEL;
		changed = true;
	}

	if (!hasOwn(parsed, "compaction")) {
		next.compaction = { thresholdPercent: DEFAULT_COMPACTION_THRESHOLD_PERCENT };
		changed = true;
	} else if (isPlainObject(parsed.compaction)) {
		if (!hasOwn(parsed.compaction, "thresholdPercent")) {
			next.compaction = {
				...parsed.compaction,
				thresholdPercent: DEFAULT_COMPACTION_THRESHOLD_PERCENT,
			};
			changed = true;
		}
	} else {
		result.warnings.push(`kept non-object compaction in ${dst}`);
	}

	if (!hasOwn(parsed, "retry")) {
		next.retry = { maxRetries: DEFAULT_RETRY_MAX_RETRIES };
		changed = true;
	} else if (isPlainObject(parsed.retry)) {
		if (!hasOwn(parsed.retry, "maxRetries")) {
			next.retry = { ...parsed.retry, maxRetries: DEFAULT_RETRY_MAX_RETRIES };
			changed = true;
		}
	} else {
		result.warnings.push(`kept non-object retry in ${dst}`);
	}

	if (!changed) {
		result.kept.push(dst);
		return;
	}

	const saved = writeFileAtomicIfUnchanged(dst, `${JSON.stringify(next, null, 2)}\n`, read.snapshot, undefined, opts.fsOps);
	if (!saved.ok) {
		result.warnings.push(`skipped ${dst} (changed during update)`);
		return;
	}
	result.updated.push(dst);
}

/**
 * Applies public install defaults (~/CLAUDE.md, $AGENT/mcp.json context-mode stanza,
 * and missing $AGENT/settings.json keys) without overwriting existing user files or values.
 */
export function applyPublicDefaults(opts: ApplyPublicDefaultsOptions): ApplyPublicDefaultsResult {
	const result: ApplyPublicDefaultsResult = {
		created: [],
		updated: [],
		kept: [],
		warnings: [],
	};
	applyClaudeDefault(opts, result);
	applyMcpDefault(opts, result);
	applySettingsDefault(opts, result);
	return result;
}
