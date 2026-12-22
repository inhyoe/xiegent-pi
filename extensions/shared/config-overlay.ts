/**
 * The owner's installed config file holds its DIFFERENCES over the shipped file (plans/2026-12-09-adversarial-fixes.md, unit A).
 * Before this, ~/.pi/agent/role-model-table.json and ~/.pi/agent/xiegent-task.json were whole copies of the shipped files in the
 * private overlay, so a change to the shipped file never reached them, and a partial copy was refused. Now the shipped file in
 * the package's `config/` folder is the base and the owner's file is merged over it: an object is merged key by key, and
 * everything else (a scalar, an array, null) is the owner's value as a whole. An array is replaced, never concatenated.
 *
 * Pure apart from `readShippedJson` and `loadTaskConfigRaw`, which read the two files they are handed. No pi imports: the
 * lead's task extension, the role table reader and the login notice import this module directly.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const own = (o: Record<string, unknown>, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

export interface MergeOptions {
	/** An object path (`["agents", "reviewer"]`) whose owner entry replaces the shipped entry as a whole instead of merging into it. */
	replaceWhole?: (path: readonly string[]) => boolean;
}

export interface MergeResult {
	value: unknown;
	/** Dotted paths where the owner's value differs from a shipped value that exists (additions and equal values are not listed). */
	overridden: string[];
}

/**
 * `user` merged over `shipped`. Neither input is changed and the result shares no object with them. A `__proto__` or
 * `constructor` key of the owner's JSON stays an own key of the result (the result is built with `Object.fromEntries`, never by
 * assignment), so it can neither replace a prototype nor read one. A `user` that is not an object is returned as it is: the
 * caller's own shape check refuses it.
 */
export function mergeOverlay(shipped: unknown, user: unknown, opts: MergeOptions = {}): MergeResult {
	const overridden: string[] = [];
	const note = (path: readonly string[]): void => {
		// A `_comment` is documentation, not a value anything reads: it is merged like any key but never named as an override.
		if (path.length > 0 && path[path.length - 1] !== "_comment") overridden.push(path.join("."));
	};
	const merge = (base: unknown, mine: unknown, path: readonly string[]): unknown => {
		if (!isRecord(base) || !isRecord(mine) || opts.replaceWhole?.(path)) {
			if (base !== undefined && !isDeepStrictEqual(base, mine)) note(path);
			return structuredClone(mine);
		}
		const entries: [string, unknown][] = Object.keys(base).map((k) => [k, own(mine, k) ? merge(base[k], mine[k], [...path, k]) : structuredClone(base[k])]);
		for (const k of Object.keys(mine)) if (!own(base, k)) entries.push([k, structuredClone(mine[k])]);
		return Object.fromEntries(entries);
	};
	return { value: merge(shipped, user, []), overridden };
}

/** xiegent-task.json: an `agents.<role>` entry of the owner's file replaces that role's shipped entry as a whole (no mixed model and thinking). */
export function mergeTaskConfig(shipped: unknown, user: unknown): MergeResult {
	return mergeOverlay(shipped, user, { replaceWhole: (path) => path.length === 2 && path[0] === "agents" });
}

const MAX_NAMED_OVERRIDES = 12;

/** One line naming the shipped values the owner's `file` overrides (at most 12, then a count), or undefined when there are none. */
export function formatOverrides(paths: readonly string[], file: string): string | undefined {
	if (paths.length === 0) return undefined;
	const rest = paths.length - MAX_NAMED_OVERRIDES;
	return `${file} overrides shipped values: ${paths.slice(0, MAX_NAMED_OVERRIDES).join(", ")}${rest > 0 ? ` (+${rest} more)` : ""}`;
}

/**
 * True when this PC has not been told `line` yet, and remembers it in `markFile`. The overrides are the owner's choice: the line is
 * news when it is new or changed, not at every start. A mark that cannot be written only means that the line comes again.
 */
export function isNewNotice(line: string, markFile: string): boolean {
	const mark = createHash("sha256").update(line).digest("hex");
	try {
		if (fs.readFileSync(markFile, "utf8").trim() === mark) return false;
	} catch { /* no mark yet */ }
	try {
		fs.mkdirSync(path.dirname(markFile), { recursive: true });
		fs.writeFileSync(markFile, `${mark}\n`);
	} catch { /* told again next time */ }
	return true;
}

/**
 * The shipped JSON file as an object. A missing file (or a missing folder) is silent: `{}`, as when only `extensions/` is copied.
 * Any other failure is `{ problem }` with a short reason that carries no path, and the caller then reads the owner's file alone.
 */
export function readShippedJson(file: string): { value?: Record<string, unknown>; problem?: string } {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (e) {
		const code = (e as { code?: unknown } | null)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") return {};
		return { problem: `cannot read it (${typeof code === "string" ? code : "error"})` };
	}
	try {
		const value: unknown = JSON.parse(text);
		return isRecord(value) ? { value } : { problem: "not a JSON object" };
	} catch {
		return { problem: "not valid JSON" };
	}
}

/**
 * The raw task config the lead runs on: the owner's file merged over the shipped one (see `mergeTaskConfig`). The owner's file
 * is read and parsed like before, so a missing or broken one throws the same error; the shipped file only adds to it, and one that
 * is missing or unusable leaves the owner's file as it is (`shippedProblem` says why, a missing file is no problem).
 */
export function loadTaskConfigRaw(userFile: string, shippedFile: string): { raw: unknown; overridden: string[]; shippedProblem?: string } {
	const user: unknown = JSON.parse(fs.readFileSync(userFile, "utf8"));
	const shipped = readShippedJson(shippedFile);
	if (shipped.value === undefined) return { raw: user, overridden: [], ...(shipped.problem ? { shippedProblem: shipped.problem } : {}) };
	const { value, overridden } = mergeTaskConfig(shipped.value, user);
	return { raw: value, overridden };
}
