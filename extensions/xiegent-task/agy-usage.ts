/**
 * Balanced spec 2026-12-06, Requirement 5: before an agy candidate runs, `agy -p /usage --output-format json` (no shell,
 * no model call) tells how much of its quota group is left. A candidate whose group has either window (5h, weekly)
 * below AGY_USAGE_MIN is skipped; a probe that cannot be read is a skip too, under another reason. Neither calls the model.
 * The check is no reservation and no guard against a 429: the real 429 handling stays as it is.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** An estimated operating threshold, not derived from the seats the user holds. */
export const AGY_USAGE_MIN = 0.25;
const AGY_USAGE_TIMEOUT_MS = 20_000;
const AGY_USAGE_MAX_BYTES = 1024 * 1024;
const WINDOWS = ["5h", "weekly"] as const;
/**
 * Keys the probe copies from the parent (R2's allow-list: login and hook locations, OS paths, locale). PATH and the temp
 * keys are not copied: the host builds them (agyAllowedEnv). Everything else of the parent is left out.
 */
/**
 * agy's documented switch for its auto-updater (antigravity.google/docs/cli/troubleshooting.md): only the exact lowercase
 * value `true` turns it off (antigravity-cli issues #942, #1046). Every agy xiegent starts gets it: the `--bg-updater`
 * agy forks (and its `--version` child) outlived the run, about 300 MB a pair, and held the run's folder (2026-12-07).
 */
export const AGY_NO_AUTO_UPDATE_ENV = "AGY_CLI_DISABLE_AUTO_UPDATE";

const COPIED_ENV = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "WINDIR", "ComSpec", "LANG", "LC_ALL"];

/** The `/usage` group an agy model name draws on: Neon and Hydrogen share "Gemini Models", agy Opus and Sonnet the other. */
export function agyUsageGroup(modelName: string): string | undefined {
	if (/^gemini-/i.test(modelName)) return "Gemini Models";
	if (/^(?:claude|gpt)-/i.test(modelName)) return "Claude and GPT models";
	return undefined;
}

const isRecord = (o: unknown): o is Record<string, unknown> => typeof o === "object" && o !== null && !Array.isArray(o);

/**
 * Judges one `/usage` answer for `group`: undefined when both windows have at least AGY_USAGE_MIN left, else the skip
 * reason. `agy-usage-low: ...` when a window is below the threshold; `agy-usage-unavailable: ...` when the answer is not
 * the structured `command.data.groups[].buckets[]` (no text written by a model stands in for it), the group or a window
 * is missing or unknown, or a fraction is not a finite number from 0 to 1.
 */
export function judgeAgyUsage(stdout: string, group: string): string | undefined {
	const unavailable = (why: string): string => `agy-usage-unavailable: ${why}`;
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return unavailable("the answer is not JSON");
	}
	const data = isRecord(parsed) && isRecord(parsed.command) ? parsed.command.data : undefined;
	if (!isRecord(data) || !Array.isArray(data.groups)) return unavailable("no command.data.groups in the answer");
	const g = data.groups.find((x) => isRecord(x) && x.name === group);
	if (!isRecord(g) || !Array.isArray(g.buckets)) return unavailable(`group "${group}" not in the answer`);
	const left = new Map<string, number>();
	for (const b of g.buckets) {
		if (!isRecord(b) || typeof b.window !== "string" || !(WINDOWS as readonly string[]).includes(b.window)) return unavailable(`unknown window in "${group}"`);
		const f = b.remaining_fraction;
		if (typeof f !== "number" || !Number.isFinite(f) || f < 0 || f > 1) return unavailable(`remaining_fraction of the ${b.window} window is not a number from 0 to 1`);
		left.set(b.window, f);
	}
	for (const w of WINDOWS) if (!left.has(w)) return unavailable(`the ${w} window of "${group}" is missing`);
	for (const w of WINDOWS) {
		const f = left.get(w)!;
		if (f < AGY_USAGE_MIN) return `agy-usage-low: "${group}" ${w} window has ${f} left (below ${AGY_USAGE_MIN})`;
	}
	return undefined;
}

/** A single absolute PATH entry, not a quoted list or a path relative to the current Windows drive. */
export function agyPathDirectory(dir: string, platform: string): boolean {
	const win = platform === "win32";
	const p = win ? path.win32 : path.posix;
	return p.isAbsolute(dir) && (!win || p.parse(dir).root.length > 1)
		&& !dir.includes(win ? ";" : ":") && !dir.includes('"');
}

/**
 * The environment of every agy xiegent starts (design R2 "환경 경계": the /usage probe, read, write and resume
 * children), built from an empty map: the COPIED_ENV keys of `base`; PATH made of the folders of the absolute files in
 * `exe` (the agy binary, its interpreter for a script, and any tool the host resolved for the child) and the OS folders
 * only, never an entry of the parent's PATH as such; TMP, TEMP and TMPDIR set to the run's own temp folder (left out when
 * `tmp` is undefined); the child depth; and agy's updater off (AGY_NO_AUTO_UPDATE_ENV: its `--bg-updater` outlived the
 * run and held the folder).
 */
export function agyAllowedEnv(base: NodeJS.ProcessEnv, depth: number, exe: readonly string[], tmp: string | undefined, platform: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(base)) {
		if (value !== undefined && COPIED_ENV.some((k) => k.toUpperCase() === key.toUpperCase())) env[key] = value;
	}
	const win = platform === "win32";
	const p = win ? path.win32 : path.posix;
	const sysRoot = Object.entries(base).find(([k]) => k.toUpperCase() === "SYSTEMROOT")?.[1];
	const system = win ? (sysRoot && agyPathDirectory(sysRoot, platform) ? [p.join(sysRoot, "System32"), sysRoot] : []) : ["/usr/bin", "/bin"];
	const dirs = [...exe.map((f) => p.dirname(f)).filter((d) => agyPathDirectory(d, platform)), ...system];
	env.PATH = [...new Set(dirs)].join(win ? ";" : ":");
	if (tmp !== undefined) {
		env.TMP = tmp;
		env.TEMP = tmp;
		env.TMPDIR = tmp;
	}
	env.PI_TASK_DEPTH = String(depth + 1);
	env[AGY_NO_AUTO_UPDATE_ENV] = "true";
	return env;
}

/**
 * Runs `/usage` once for `modelName` and returns the skip reason, or undefined when the candidate may run. The probe
 * runs without a shell in a fresh empty folder (removed afterwards), with the full read-only deny settings and the
 * allowed environment only; no repository, attachment, conversation or write option. A non-zero exit, a timeout or a
 * start failure is `agy-usage-unavailable`. Never throws.
 */
export async function probeAgyUsage(opts: {
	command: string;
	prefix: readonly string[];
	/** The resolved agy executable (AgyInvocation.bin): its folder is on the probe's PATH. */
	bin: string;
	modelName: string;
	settingsJson: string;
	env: NodeJS.ProcessEnv;
	depth: number;
	spawnFn?: typeof spawn;
	timeoutMs?: number;
	platform?: string;
}): Promise<string | undefined> {
	const group = agyUsageGroup(opts.modelName);
	if (!group) return `agy-usage-unavailable: no /usage group known for ${opts.modelName}`;
	let root: string | undefined;
	try {
		// One folder per probe: `cwd` stays empty for agy, `tmp` is the probe's own temp folder; both go afterwards.
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xiegent-agy-usage-")));
		const dir = path.join(root, "cwd");
		const tmp = path.join(root, "tmp");
		fs.mkdirSync(dir);
		fs.mkdirSync(tmp);
		// No hook tools on PATH here: the probe's hooks fail (and agy skips them), so a quota check never runs memory pulls.
		const env = agyAllowedEnv(opts.env, opts.depth, [opts.command, opts.bin], tmp, opts.platform ?? process.platform);
		const args = [...opts.prefix, "-p", "/usage", "--output-format", "json", "--settings", opts.settingsJson];
		const outcome = await new Promise<{ code: number | null; out: string; timedOut: boolean }>((resolve) => {
			let out = "";
			let timedOut = false;
			let proc: ChildProcess;
			try {
				proc = (opts.spawnFn ?? spawn)(opts.command, args, { cwd: dir, shell: false, stdio: ["ignore", "pipe", "ignore"], windowsHide: true, env }) as ChildProcess;
			} catch {
				resolve({ code: null, out: "", timedOut: false });
				return;
			}
			const timer = setTimeout(() => {
				timedOut = true;
				try { proc.kill("SIGKILL"); } catch { /* ignore */ }
			}, opts.timeoutMs ?? AGY_USAGE_TIMEOUT_MS);
			proc.stdout?.on("data", (d) => {
				if (out.length < AGY_USAGE_MAX_BYTES) out += d.toString();
			});
			proc.on("error", () => { clearTimeout(timer); resolve({ code: null, out, timedOut }); });
			proc.on("close", (c) => { clearTimeout(timer); resolve({ code: c, out, timedOut }); });
		});
		if (outcome.timedOut) return "agy-usage-unavailable: /usage timed out";
		if (outcome.code !== 0) return `agy-usage-unavailable: /usage exited with ${outcome.code ?? "no code"}`;
		return judgeAgyUsage(outcome.out, group);
	} catch (e) {
		return `agy-usage-unavailable: ${(e as Error).message.split("\n")[0]}`;
	} finally {
		if (root !== undefined) {
			try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
		}
	}
}
