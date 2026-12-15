/** Private UI preference shared by the installer and Pi. No Pi imports or project-level overrides. */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type UiLanguage = "en" | "ko";
export const UI_SETTINGS_FILE = "xiegent-ui.json";
export const uiAgentDir = (): string => process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");

export interface UiSettings {
	language?: UiLanguage;
	fingerprint: string;
}
interface Snapshot extends UiSettings {
	data?: Record<string, unknown>;
	mode?: number;
}

function signature(stat: fs.BigIntStats): string {
	if (!stat.isFile() || stat.nlink !== 1n || stat.size > 1_048_576n) throw new Error("Not a private UI settings file");
	return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") + ":";
}

function snapshot(file: string): Snapshot {
	const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
	if (!stat) return { fingerprint: "missing" };
	const identity = signature(stat);
	const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
	try {
		const check = () => {
			if (signature(fs.fstatSync(fd, { bigint: true })) !== identity) throw new Error("UI settings changed");
		};
		check();
		const bytes = Buffer.alloc(Number(stat.size));
		if (fs.readSync(fd, bytes) !== bytes.length) throw new Error("Incomplete UI settings");
		check();
		if (signature(fs.lstatSync(file, { bigint: true })) !== identity) throw new Error("UI settings changed");
		const fingerprint = createHash("sha256").update(identity).update(bytes).digest("hex");
		let data: Record<string, unknown>;
		try {
			data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
		} catch {
			throw new Error("Malformed UI settings");
		}
		if (!data || typeof data !== "object" || Array.isArray(data) || data.version !== 1 || (data.language !== "ko" && data.language !== "en")) {
			throw new Error("Invalid UI settings");
		}
		return { fingerprint, language: data.language, data, mode: Number(stat.mode & 0o600n) };
	} finally {
		fs.closeSync(fd);
	}
}

/** Omits other user preferences; the fingerprint is suitable for an install preflight, not a content dump. */
export function readUiSettings(agentDir = uiAgentDir()): UiSettings {
	const { language, fingerprint } = snapshot(path.join(agentDir, UI_SETTINGS_FILE));
	return { language, fingerprint };
}

/** The exclusive staging name serializes cooperating writers. Never clean up a file we didn't create. */
export function saveUiLanguage(agentDir: string, language: UiLanguage, expectedFingerprint: string): void {
	if (language !== "en" && language !== "ko") throw new Error("Unsupported UI language");
	const file = path.join(agentDir, UI_SETTINGS_FILE);
	const verify = () => {
		const current = snapshot(file);
		if (current.fingerprint !== expectedFingerprint) throw new Error("UI settings changed");
		return current;
	};
	const current = verify();
	if (current.language === language) return;
	const body = JSON.stringify({ ...current.data, version: 1, language }, null, 2) + "\n";
	if (Buffer.byteLength(body) > 1_048_576) throw new Error("UI settings too large");
	fs.mkdirSync(agentDir, { recursive: true });
	const temp = file + ".pending";
	const fd = fs.openSync(temp, "wx", current.mode ?? 0o600);
	let created: fs.BigIntStats | undefined;
	const ownStage = () => {
		const actual = fs.lstatSync(temp, { bigint: true, throwIfNoEntry: false });
		return actual?.isFile() && actual.dev === created?.dev && actual.ino === created.ino;
	};
	let published = false;
	try {
		try {
			created = fs.fstatSync(fd, { bigint: true });
			fs.writeFileSync(fd, body);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		if (!ownStage()) throw new Error("UI staging file changed");
		verify();
		if (current.data) {
			fs.renameSync(temp, file);
			published = true;
		} else {
			// Exclusive creation: a newly arrived setting must not be overwritten.
			fs.linkSync(temp, file);
		}
	} finally {
		if (!published) {
			try {
				if (ownStage()) fs.unlinkSync(temp);
			} catch {
				// A leftover pending file blocks future writes until the owner checks it.
			}
		}
	}
}

export function readUiLanguage(agentDir = uiAgentDir()): UiLanguage {
	try {
		return readUiSettings(agentDir).language ?? "ko";
	} catch {
		return "ko";
	}
}

// Pi can load UX and review through separate module instances. Keep only the current
// session's preference in shared memory, not in the project or conversation history.
const key = Symbol.for("xiegent.ui-language.v1");
interface SessionLanguage {
	agentDir: string;
	sessionId?: string;
	startEvent?: object;
	language: UiLanguage;
	diagnosticsShown?: boolean;
	fingerprint?: string;
}
const shared = globalThis as typeof globalThis & { [key]?: SessionLanguage };

function sameProfile(current: SessionLanguage | undefined, agentDir: string): current is SessionLanguage {
	return !!current && (current.agentDir === agentDir || path.relative(current.agentDir, agentDir) === "");
}

/** Registration-time reads do not pin a session. Only session_start does, including across /reload. */
export function getUiLanguage(agentDir = uiAgentDir()): UiLanguage {
	const current = shared[key];
	if (sameProfile(current, agentDir)) return current.language;
	return readUiLanguage(agentDir);
}

/**
 * UI extensions can bind in any order. The same host event is shared by all
 * handlers, so even without a session ID they resolve a single preference.
 */
export function startUiSession(agentDir: string, sessionId: string | undefined, reload: boolean, startEvent?: object) {
	const previous = shared[key];
	if (sameProfile(previous, agentDir) &&
		(reload || (sessionId !== undefined && previous.sessionId === sessionId) || (startEvent && previous.startEvent === startEvent))) {
		return { session: previous, first: false, invalid: !previous.fingerprint };
	}
	let settings: UiSettings | undefined;
	try {
		settings = readUiSettings(agentDir);
	} catch {
		// Do not carry another profile's preference across agent directories.
	}
	const fallback = !settings && sameProfile(previous, agentDir) ? previous.language : "ko";
	const session: SessionLanguage = {
		agentDir: path.resolve(agentDir), sessionId, startEvent, language: settings?.language ?? fallback, fingerprint: settings?.fingerprint,
	};
	shared[key] = session;
	return { session, first: true, invalid: !settings };
}
